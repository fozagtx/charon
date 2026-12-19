import { Corpora, makeCorpus, renderCorpus, renderFile, type Corpus } from './corpus.js';
import { countTokens, TOKEN_COUNT_KIND } from '../util/tokens.js';
import { sha256 } from '../util/hash.js';
import type { UsageIndex } from '../types.js';
import type { DiffStats } from './diff.js';

export const WINDOW = 4_194_304;
export const BUDGET = { instructions: 12_000, lib_docs: 150_000, lib_diff: 400_000, lib: 1_600_000, dep_internals: 400_000, usage_baseline: 150_000, output_reserve: 64_000, safety: 50_000 };

export interface Exclusion { corpus: string; path: string; tokens: number; reason: string }
export interface SegmentReport { name: string; tokens: number; cap?: number; files: number; dropped_files: number }
export interface PackInputs {
  system: string; user: Corpus; docs: Corpus; diff: Corpus; diffStats: DiffStats; libOld: Corpus; libNew: Corpus; dep?: Corpus;
  usage: UsageIndex; baselineSummary: string; libName: string; from: string; to: string; commit: string; windowTokens?: number;
}
export interface PackResult {
  mode: 'single' | 'hierarchical'; token_count_kind: typeof TOKEN_COUNT_KIND; window: number;
  prefixText: string; libraryOnlyText: string; corpora: Corpora; segments: SegmentReport[]; exclusions: Exclusion[];
  total_tokens: number; fits: boolean; prompt_sha256: string; partitions: string[][];
  renderPartition: (paths: string[]) => string; limitations: string[];
}

const tok = (c: Corpus) => countTokens(renderCorpus(c));
const fileTok = (f: { path: string; lines: string[] }) => countTokens(renderFile(f as any));

function fit(c: Corpus, cap: number, exclusions: Exclusion[], reason: string, keep?: (p: string) => boolean): Corpus {
  if (tok(c) <= cap) return c;
  const files = [...c.files.values()];
  const order = files.filter((f) => !(keep?.(f.path))).sort((a, b) => fileTok(b) - fileTok(a));
  const dropped = new Set<string>(); let total = tok(c);
  for (const f of order) { if (total <= cap) break; total -= fileTok(f); dropped.add(f.path); exclusions.push({ corpus: c.name, path: f.path, tokens: fileTok(f), reason }); }
  return makeCorpus(c.name, c.version, files.filter((f) => !dropped.has(f.path)).map((f) => [f.path, f.text] as [string, string]), c.meta);
}
const only = (c: Corpus, ok: (p: string) => boolean, exclusions: Exclusion[], reason: string): Corpus => {
  const kept: [string, string][] = [];
  for (const f of c.files.values()) if (ok(f.path)) kept.push([f.path, f.text]); else exclusions.push({ corpus: c.name, path: f.path, tokens: fileTok(f), reason });
  return makeCorpus(c.name, c.version, kept, c.meta);
};

export function renderUsageAndBaseline(u: UsageIndex, baseline: string, cap = BUDGET.usage_baseline): string {
  let s = `<usage_index backend="${u.backend}" note="produced by a parser, not by the model; ${u.changed_symbols.length} symbol(s) treated as changed (over-approximate)">\n`;
  for (const sym of Object.keys(u.symbols).sort()) {
    s += `${sym}${u.changed_symbols.includes(sym) ? ' [changed]' : ''}:\n`;
    for (const x of u.symbols[sym]) if (x.kind !== 'import') s += `  ${x.path}:${x.line} in ${x.enclosing ?? '<module>'} (${x.kind}) ${x.text}\n`;
  }
  s += `</usage_index>\n<baseline>\n${baseline}\n</baseline>\n`;
  return countTokens(s) > cap ? s.slice(0, cap * 4) + '\n[truncated to budget]\n</baseline>\n' : s;
}

export function buildPack(i: PackInputs): PackResult {
  const window = i.windowTokens ?? WINDOW; const ex: Exclusion[] = []; const lim: string[] = [];
  const diffTouched = new Set([...i.diffStats.changed_files, ...i.diffStats.removed_files, ...i.diffStats.added_files]);
  const docs = fit(i.docs, BUDGET.lib_docs, ex, 'lib_docs over budget (largest dropped first)');
  const diff = fit(i.diff, BUDGET.lib_diff, ex, 'lib_diff over budget (largest dropped first)');
  let libOld = i.libOld; let libNew = i.libNew;
  if (tok(libOld) + tok(libNew) > BUDGET.lib) {
    libOld = only(libOld, (p) => diffTouched.has(p), ex, 'lib_old restricted to files touched by the diff (lib_old+lib_new over 1.6M)');
    if (tok(libOld) + tok(libNew) > BUDGET.lib) libNew = fit(libNew, BUDGET.lib - tok(libOld), ex, 'lib_new over budget (untouched files dropped, largest first)', (p) => diffTouched.has(p));
  } else {
    // PRD order puts "lib_old changed files"; with budget to spare we keep lib_old complete.
  }
  const dep = i.dep ? fit(i.dep, BUDGET.dep_internals, ex, 'dep_internals over budget') : undefined;
  const ub = renderUsageAndBaseline(i.usage, i.baselineSummary);
  const sysT = countTokens(i.system);
  if (sysT > BUDGET.instructions) lim.push(`system prompt ${sysT} tokens exceeds ${BUDGET.instructions} instruction budget`);
  const fixedParts = [docs, diff, libOld, libNew, ...(dep ? [dep] : [])];
  const header = (name: string, extra = '') => `<${name}${extra}>\n`;
  const corporaText = (user: string) =>
    renderCorpus(docs, { lib: i.libName }) + renderCorpus(diff, { lib: i.libName, from: i.from, to: i.to }) + renderCorpus(libOld, { lib: i.libName }) +
    renderCorpus(libNew, { lib: i.libName }) + (dep ? renderCorpus(dep) : '') + user;
  void header;
  const userRender = (paths?: string[]) => renderCorpus(i.user, { commit: i.commit }, paths ? (p) => paths.includes(p) : undefined);
  const libOnly = corporaText('');
  const fixedTok = countTokens(libOnly) + sysT + countTokens(ub) + BUDGET.output_reserve + BUDGET.safety;
  const userTok = tok(i.user);
  const remainder = window - fixedTok;
  const fits = userTok <= remainder;
  const mode: 'single' | 'hierarchical' = fits ? 'single' : 'hierarchical';

  const partitions: string[][] = [];
  if (!fits) {
    if (remainder <= 0) lim.push('R8: library side alone exceeds the window after caps; hierarchical mode cannot partition the user repo');
    const budget = Math.max(remainder - 20_000 /* catalog headroom */, 1);
    let cur: string[] = []; let t = 0;
    for (const f of [...i.user.files.values()].sort((a, b) => a.path.localeCompare(b.path))) {
      const ft = fileTok(f);
      if (ft > budget) { ex.push({ corpus: 'user_repo', path: f.path, tokens: ft, reason: 'R8: single file larger than a partition' }); continue; }
      if (t + ft > budget && cur.length) { partitions.push(cur); cur = []; t = 0; }
      cur.push(f.path); t += ft;
    }
    if (cur.length) partitions.push(cur);
  }

  const corpora = new Corpora().add(i.user).add(docs).add(diff).add(libOld).add(libNew);
  if (dep) corpora.add(dep);
  const prefixText = corporaText(userRender()) + ub;
  const segments: SegmentReport[] = [
    { name: 'instructions', tokens: sysT, cap: BUDGET.instructions, files: 0, dropped_files: 0 },
    { name: 'lib_docs', tokens: tok(docs), cap: BUDGET.lib_docs, files: docs.files.size, dropped_files: ex.filter((e) => e.corpus === 'lib_docs').length },
    { name: 'lib_diff', tokens: tok(diff), cap: BUDGET.lib_diff, files: diff.files.size, dropped_files: ex.filter((e) => e.corpus === 'lib_diff').length },
    { name: 'lib_old', tokens: tok(libOld), files: libOld.files.size, dropped_files: ex.filter((e) => e.corpus === 'lib_old').length },
    { name: 'lib_new', tokens: tok(libNew), cap: BUDGET.lib, files: libNew.files.size, dropped_files: ex.filter((e) => e.corpus === 'lib_new').length },
    { name: 'dep_internals', tokens: dep ? tok(dep) : 0, cap: BUDGET.dep_internals, files: dep?.files.size ?? 0, dropped_files: ex.filter((e) => e.corpus === 'dep_internals').length },
    { name: 'user_repo', tokens: userTok, cap: remainder, files: i.user.files.size, dropped_files: ex.filter((e) => e.corpus === 'user_repo').length },
    { name: 'usage_index+baseline', tokens: countTokens(ub), cap: BUDGET.usage_baseline, files: 0, dropped_files: 0 },
    { name: 'output_reserve', tokens: BUDGET.output_reserve, files: 0, dropped_files: 0 },
    { name: 'safety_margin', tokens: BUDGET.safety, files: 0, dropped_files: 0 },
  ];
  if (ex.length) lim.push(`${ex.length} file(s) excluded from the packed context (see manifest exclusions); the context is NOT lossless`);
  void fixedParts;
  return {
    mode, token_count_kind: TOKEN_COUNT_KIND, window, prefixText, libraryOnlyText: libOnly + ub, corpora, segments, exclusions: ex,
    total_tokens: sysT + countTokens(prefixText), fits, prompt_sha256: sha256(i.system + '\n' + prefixText), partitions,
    renderPartition: (paths) => corporaText(userRender(paths)) + ub, limitations: lim,
  };
}
