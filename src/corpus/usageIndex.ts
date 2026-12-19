import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Corpus } from './corpus.js';
import type { UsageIndex, UsageRef } from '../types.js';

const require_ = createRequire(import.meta.url);
type TSNode = any;

let tsState: { Parser: any; langs: Record<string, any> } | null | undefined;
let tsFailure = '';

/** Load tree-sitter (WASM) grammars for JS/TS/TSX/Python. Returns null (with reason) when unavailable. */
async function loadTreeSitter(): Promise<typeof tsState> {
  if (tsState !== undefined) return tsState;
  try {
    const mod: any = await import('web-tree-sitter');
    await mod.Parser.init();
    const wasmDir = join(dirname(require_.resolve('tree-sitter-wasms/package.json')), 'out');
    const langs: Record<string, any> = {};
    for (const g of ['javascript', 'typescript', 'tsx', 'python']) langs[g] = await mod.Language.load(join(wasmDir, `tree-sitter-${g}.wasm`));
    tsState = { Parser: mod.Parser, langs };
  } catch (e: any) { tsFailure = String(e?.message ?? e); tsState = null; }
  return tsState;
}

const langFor = (path: string): string | null => {
  if (/\.(m|c)?jsx?$/.test(path)) return 'javascript';
  if (/\.tsx$/.test(path)) return 'tsx';
  if (/\.(m|c)?ts$/.test(path)) return 'typescript';
  if (/\.py$/.test(path)) return 'python';
  return null;
};

interface Binding { local: string; symbol: string; kind: 'named' | 'namespace' }

const unq = (s: string) => s.replace(/^['"`]|['"`]$/g, '');
const matchesLib = (mod: string, lib: string) => mod === lib || mod.startsWith(lib + '/') || mod.startsWith(lib + '.');

function jsBindings(root: TSNode, lib: string): { bindings: Binding[]; importNodes: Set<number> } {
  const bindings: Binding[] = []; const importNodes = new Set<number>();
  for (const n of root.descendantsOfType('import_statement')) {
    const src = n.childForFieldName('source'); if (!src || !matchesLib(unq(src.text), lib)) continue;
    importNodes.add(n.id);
    for (const sp of n.descendantsOfType('import_specifier')) {
      const name = sp.childForFieldName('name'); const alias = sp.childForFieldName('alias');
      if (name) bindings.push({ local: (alias ?? name).text, symbol: name.text, kind: 'named' });
    }
    for (const ns of n.descendantsOfType('namespace_import')) { const id = ns.descendantsOfType('identifier')[0]; if (id) bindings.push({ local: id.text, symbol: '*', kind: 'namespace' }); }
    for (const c of n.namedChildren) if (c.type === 'import_clause') for (const d of c.namedChildren) if (d.type === 'identifier') bindings.push({ local: d.text, symbol: 'default', kind: 'namespace' });
  }
  for (const d of root.descendantsOfType('variable_declarator')) {
    const v = d.childForFieldName('value'); const name = d.childForFieldName('name');
    if (!v || !name || v.type !== 'call_expression') continue;
    const fn = v.childForFieldName('function'); const args = v.childForFieldName('arguments');
    if (fn?.text !== 'require' || !args?.namedChildren[0] || !matchesLib(unq(args.namedChildren[0].text), lib)) continue;
    importNodes.add(d.id);
    if (name.type === 'identifier') bindings.push({ local: name.text, symbol: '*', kind: 'namespace' });
    else for (const c of name.namedChildren) {
      if (c.type === 'shorthand_property_identifier_pattern') bindings.push({ local: c.text, symbol: c.text, kind: 'named' });
      else if (c.type === 'pair_pattern') bindings.push({ local: c.childForFieldName('value').text, symbol: c.childForFieldName('key').text, kind: 'named' });
    }
  }
  return { bindings, importNodes };
}

function pyBindings(root: TSNode, lib: string): { bindings: Binding[]; importNodes: Set<number> } {
  const bindings: Binding[] = []; const importNodes = new Set<number>();
  for (const n of root.descendantsOfType('import_from_statement')) {
    const mod = n.childForFieldName('module_name'); if (!mod || !matchesLib(mod.text, lib)) continue;
    importNodes.add(n.id);
    for (const c of n.children) {
      if (c.id === mod.id) continue;
      if (c.type === 'dotted_name' && c.startIndex > mod.endIndex) bindings.push({ local: c.text, symbol: c.text, kind: 'named' });
      else if (c.type === 'aliased_import') bindings.push({ local: c.childForFieldName('alias').text, symbol: c.childForFieldName('name').text, kind: 'named' });
      else if (c.type === 'wildcard_import') bindings.push({ local: '*', symbol: '*', kind: 'named' });
    }
  }
  for (const n of root.descendantsOfType('import_statement')) {
    for (const c of n.namedChildren) {
      const nameNode = c.type === 'aliased_import' ? c.childForFieldName('name') : c;
      if (!nameNode || !matchesLib(nameNode.text, lib)) continue;
      importNodes.add(n.id);
      const alias = c.type === 'aliased_import' ? c.childForFieldName('alias').text : nameNode.text.split('.')[0];
      bindings.push({ local: alias, symbol: '*', kind: 'namespace' });
    }
  }
  return { bindings, importNodes };
}

const FN_TYPES = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'function_definition', 'generator_function_declaration', 'function']);
function enclosingName(n: TSNode): string | null {
  for (let p = n.parent; p; p = p.parent) {
    if (!FN_TYPES.has(p.type)) continue;
    const nm = p.childForFieldName('name'); if (nm) return nm.text;
    const par = p.parent;
    if (par?.type === 'variable_declarator') return par.childForFieldName('name')?.text ?? null;
    if (par?.type === 'pair' || par?.type === 'assignment_expression' || par?.type === 'assignment') return (par.childForFieldName('key') ?? par.childForFieldName('left'))?.text ?? null;
    return '<anonymous>';
  }
  return null;
}
const insideAny = (n: TSNode, ids: Set<number>) => { for (let p = n; p; p = p.parent) if (ids.has(p.id)) return true; return false; };

function collectAst(path: string, text: string, lang: string, lib: string, ts: NonNullable<typeof tsState>): UsageRef[] {
  const parser = new ts.Parser(); parser.setLanguage(ts.langs[lang]);
  const tree = parser.parse(text); const root = tree.rootNode;
  const { bindings, importNodes } = lang === 'python' ? pyBindings(root, lib) : jsBindings(root, lib);
  if (!bindings.length) { tree.delete(); parser.delete(); return []; }
  const lines = text.split('\n'); const out: UsageRef[] = [];
  const byLocal = new Map(bindings.map((b) => [b.local, b]));
  const idTypes = lang === 'python' ? ['identifier'] : ['identifier', 'shorthand_property_identifier'];
  for (const id of root.descendantsOfType(idTypes)) {
    const b = byLocal.get(id.text); if (!b) continue;
    const par = id.parent;
    const line = id.startPosition.row + 1;
    if (insideAny(id, importNodes)) { out.push({ path, line, symbol: b.kind === 'named' ? b.symbol : '*', local: b.local, enclosing: null, text: lines[line - 1].trim(), kind: 'import' }); continue; }
    // skip property names / keyword args / declarations of other things named the same
    if (par && ((par.type === 'member_expression' && par.childForFieldName('property')?.id === id.id) || (par.type === 'attribute' && par.childForFieldName('attribute')?.id === id.id) || par.type === 'keyword_argument' && par.childForFieldName('name')?.id === id.id)) continue;
    let symbol = b.symbol; let expr: TSNode = id;
    if (par && ((par.type === 'member_expression' && par.childForFieldName('object')?.id === id.id) || (par.type === 'attribute' && par.childForFieldName('object')?.id === id.id))) {
      const member = (par.childForFieldName('property') ?? par.childForFieldName('attribute')).text;
      symbol = b.kind === 'namespace' ? member : `${b.symbol}.${member}`; expr = par;
    } else if (b.kind === 'namespace' && b.symbol === '*') symbol = '*';
    const ep = expr.parent;
    const isCall = !!ep && (ep.type === 'call_expression' || ep.type === 'call' || ep.type === 'new_expression') && (ep.childForFieldName('function') ?? ep.childForFieldName('constructor'))?.id === expr.id;
    out.push({ path, line, symbol, local: b.local, enclosing: enclosingName(id), text: lines[line - 1].trim(), kind: isCall ? 'call' : 'reference' });
  }
  tree.delete(); parser.delete();
  return out;
}

/** Documented lower-fidelity fallback used when tree-sitter grammars cannot load: line scanning, no scope/string awareness. */
function collectRegex(path: string, text: string, lang: string, lib: string): UsageRef[] {
  const lines = text.split('\n'); const bindings: Binding[] = [];
  const esc = lib.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const l of lines) {
    let m: RegExpExecArray | null;
    if (lang === 'python') {
      if ((m = new RegExp(`^\\s*from\\s+${esc}[\\w.]*\\s+import\\s+(.+)$`).exec(l))) for (const part of m[1].replace(/[()]/g, '').split(',')) { const [a, , b] = part.trim().split(/\s+(as)\s+/); if (a) bindings.push({ local: b ?? a, symbol: a, kind: 'named' }); }
      if ((m = new RegExp(`^\\s*import\\s+${esc}(?:\\.\\w+)*(?:\\s+as\\s+(\\w+))?`).exec(l))) bindings.push({ local: m[1] ?? lib, symbol: '*', kind: 'namespace' });
    } else {
      if ((m = new RegExp(`import\\s+(?:(\\w+)\\s*,?\\s*)?(?:\\*\\s+as\\s+(\\w+)|\\{([^}]*)\\})?\\s*from\\s*['"]${esc}(?:/[^'"]*)?['"]`).exec(l))) {
        if (m[1]) bindings.push({ local: m[1], symbol: 'default', kind: 'namespace' });
        if (m[2]) bindings.push({ local: m[2], symbol: '*', kind: 'namespace' });
        if (m[3]) for (const part of m[3].split(',')) { const [a, b] = part.trim().split(/\s+as\s+/); if (a) bindings.push({ local: b ?? a, symbol: a, kind: 'named' }); }
      }
      if ((m = new RegExp(`(?:const|let|var)\\s+(?:(\\w+)|\\{([^}]*)\\})\\s*=\\s*require\\(\\s*['"]${esc}(?:/[^'"]*)?['"]\\s*\\)`).exec(l))) {
        if (m[1]) bindings.push({ local: m[1], symbol: '*', kind: 'namespace' });
        if (m[2]) for (const part of m[2].split(',')) { const [a, b] = part.trim().split(/\s*:\s*/); if (a) bindings.push({ local: b ?? a, symbol: a, kind: 'named' }); }
      }
    }
  }
  const out: UsageRef[] = []; const fnRe = lang === 'python' ? /^\s*(?:async\s+)?def\s+(\w+)/ : /(?:function\s*\*?\s*(\w+)|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>|^\s*(?:async\s+)?(\w+)\s*\([^)]*\)\s*\{)/;
  let enclosing: string | null = null;
  lines.forEach((l, i) => {
    const fm = fnRe.exec(l); if (fm) enclosing = fm[1] ?? fm[2] ?? fm[3] ?? enclosing;
    const isImp = /^\s*(import|from)\b/.test(l) || /require\(/.test(l);
    for (const b of bindings) {
      const re = new RegExp(`(?<![\\w$.])${b.local.replace(/\$/g, '\\$')}(?![\\w$])(\\.(\\w+))?(\\s*\\()?`, 'g'); let m: RegExpExecArray | null;
      while ((m = re.exec(l))) {
        const sym = b.kind === 'namespace' ? (m[2] ?? '*') : (m[2] ? `${b.symbol}.${m[2]}` : b.symbol);
        out.push({ path, line: i + 1, symbol: sym, local: b.local, enclosing: isImp ? null : enclosing, text: l.trim(), kind: isImp ? 'import' : (m[3] ? 'call' : 'reference') });
      }
    }
  });
  return out;
}

/** Symbols treated as "changed": appear as a whole word in any lib_diff line, or are the stem of a changed file. Over-approximate by design. */
export function deriveChangedSymbols(libDiff: Corpus, candidateSymbols: string[]): string[] {
  const words = new Set<string>(); const stems = new Set<string>();
  for (const f of libDiff.files.values()) {
    stems.add(f.path.split('/').pop()!.replace(/\.[^.]+$/, ''));
    for (const l of f.lines) for (const w of l.match(/[A-Za-z_$][\w$]*/g) ?? []) words.add(w);
  }
  // A qualified usage like "marked.parse" is judged by its member name; a bare symbol by its own name.
  return candidateSymbols.filter((s) => { if (s === '*' || s === 'default') return false; const last = s.split('.').pop()!; return words.has(last) || stems.has(last); });
}

export async function buildUsageIndex(user: Corpus, lib: string, libDiff: Corpus, opts: { forceFallback?: boolean } = {}): Promise<UsageIndex> {
  const ts = opts.forceFallback ? null : await loadTreeSitter();
  const all: UsageRef[] = [];
  for (const f of user.files.values()) {
    const lang = langFor(f.path); if (!lang) continue;
    all.push(...(ts ? collectAst(f.path, f.text, lang, lib, ts) : collectRegex(f.path, f.text, lang, lib)));
  }
  const symbols: Record<string, UsageRef[]> = {};
  for (const u of all) (symbols[u.symbol] ??= []).push(u);
  const changed = deriveChangedSymbols(libDiff, Object.keys(symbols));
  return { backend: ts ? 'tree-sitter(web-tree-sitter + tree-sitter-wasms)' : 'regex-fallback', backend_note: ts ? undefined : `tree-sitter unavailable: ${opts.forceFallback ? 'forced' : tsFailure}; line-scanning fallback (no scope or string awareness)`, symbols, changed_symbols: changed };
}
