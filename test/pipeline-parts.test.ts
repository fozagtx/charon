import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Corpora, makeCorpus } from '../src/corpus/corpus.js';
import { buildLibDiff } from '../src/corpus/diff.js';
import { buildUsageIndex } from '../src/corpus/usageIndex.js';
import { buildPack } from '../src/corpus/pack.js';
import { loadUserCorpus } from '../src/intake/intake.js';
import { computeCoverage } from '../src/verify/coverage.js';
import { adjudicate } from '../src/verify/adjudicate.js';
import { parseModelJson } from '../src/savant/parse.js';
import { requireKey, keyIsSet, backendName, parseOpencodeEvents } from '../src/savant/client.js';
import { parseTap, compareTests, compareProbes, parseTests } from '../src/sandbox/compare.js';
import { doctor } from '../src/sandbox/runner.js';
import { gateSchema } from '../src/orchestrator/gates.js';
import { ALL_SCHEMAS, DeltaCatalogOut, MigrationRisk } from '../src/mcp/schemas/index.js';
import { BlockedError } from '../src/util/errors.js';
import { ROOT } from './helpers.js';
import type { MigrationRisk as Risk, RiskVerdict } from '../src/types.js';

const DOCSITE = join(ROOT, 'examples', 'docsite');

function realCorpora() {
  const { corpus: user } = loadUserCorpus(DOCSITE, 'testcommit');
  const o = makeCorpus('lib_old', '4.3.0', { 'src/defaults.js': 'export const d = {\n  headerIds: true,\n  mangle: true,\n};\n' });
  const n = makeCorpus('lib_new', '9.1.6', { 'src/defaults.js': 'export const d = {\n  gfm: true,\n};\n' });
  const { corpus: diff, stats } = buildLibDiff(o, n);
  return { user, o, n, diff, stats };
}

test('usage index (real tree-sitter on the real docsite app): finds marked usages with enclosing functions', async () => {
  const { user, diff } = realCorpora();
  const idx = await buildUsageIndex(user, 'marked', diff);
  assert.match(idx.backend, /^tree-sitter/);
  const parse = idx.symbols['marked.parse'].filter((u) => u.kind !== 'import');
  assert.ok(parse.some((u) => u.path === 'src/render.js' && u.enclosing === 'renderPage' && u.kind === 'call'));
  assert.ok(parse.some((u) => u.path === 'src/preview.js' && u.enclosing === 'renderPreview'));
  assert.ok(idx.symbols['marked.lexer'].some((u) => u.path === 'src/render.js'));
  assert.ok(idx.symbols['marked.Renderer'].some((u) => u.path === 'src/links.js'));
  assert.ok(idx.symbols['marked.parseInline'].some((u) => u.path === 'src/contact.js' && u.enclosing === 'contactFooter'));
});
test('usage index fallback (documented, forced) also works and labels itself', async () => {
  const { user, diff } = realCorpora();
  const idx = await buildUsageIndex(user, 'marked', diff, { forceFallback: true });
  assert.equal(idx.backend, 'regex-fallback'); assert.match(idx.backend_note!, /fallback/);
  assert.ok(idx.symbols['marked.parse'].some((u) => u.path === 'src/render.js'));
});
test('usage index handles Python (tree-sitter) and CommonJS require()', async () => {
  const user = makeCorpus('user_repo', undefined, {
    'a.py': 'from pydantic import BaseModel as BM, Field\nimport pydantic as pd\n\nclass User(BM):\n    n: int = Field(1)\n\ndef f():\n    return pd.parse_obj_as(int, 1)\n',
    'b.js': "const { parse, Lexer: L } = require('marked');\nfunction g(x) { return parse(x) + new L(); }\n",
  });
  const diff = makeCorpus('lib_diff', undefined, { 'x.py': '@@ -1 +1 @@\n-Field\n+parse_obj_as\n' });
  const py = await buildUsageIndex(user, 'pydantic', diff);
  assert.ok(py.symbols['Field'].some((u) => u.path === 'a.py' && u.line === 5 && u.kind === 'call'));
  assert.ok(py.symbols['parse_obj_as'].some((u) => u.enclosing === 'f'));
  assert.ok(py.changed_symbols.includes('Field') && py.changed_symbols.includes('parse_obj_as'));
  const js = await buildUsageIndex(user, 'marked', diff);
  assert.ok(js.symbols['parse'].some((u) => u.path === 'b.js' && u.enclosing === 'g' && u.kind === 'call'));
  assert.ok(js.symbols['Lexer'].some((u) => u.path === 'b.js'));
});

test('G5 coverage: uncovered usages are listed; a risk range or a reasoned unaffected entry covers them', async () => {
  const { user, diff } = realCorpora();
  const idx = await buildUsageIndex(user, 'marked', diff);
  idx.changed_symbols = ['marked.parse'];
  const all = computeCoverage(idx, [], []);
  assert.ok(all.total >= 2 && all.uncovered.length === all.total);
  const u0 = all.uncovered[0];
  const risk = { risk_id: 'R1', user_refs: [{ corpus: 'user_repo', path: u0.path, start_line: u0.line, end_line: u0.line, quote: 'x' }] } as unknown as Risk;
  const one = computeCoverage(idx, [risk], []);
  assert.equal(one.uncovered.length, all.total - 1);
  const rest = computeCoverage(idx, [risk], one.uncovered.map((u) => ({ path: u.path, line: u.line, reason: 'explicit override' })));
  assert.equal(rest.uncovered.length, 0); assert.equal(rest.unaffected_marked, one.uncovered.length);
  assert.equal(computeCoverage(idx, [risk], one.uncovered.map((u) => ({ path: u.path, line: u.line, reason: '  ' }))).uncovered.length, one.uncovered.length);
});

test('R9 adjudication: dismissal needs a VERIFIED counter-citation; unverifiable claims are discarded and held', () => {
  const user = makeCorpus('user_repo', undefined, { 'src/preview.js': 'export function p(m) {\n  return marked.parse(m, { headerIds: false });\n}\n' });
  const corpora = new Corpora().add(user);
  const risk = (id: string) => ({ risk_id: id } as unknown as Risk);
  const good = { corpus: 'user_repo' as const, path: 'src/preview.js', start_line: 2, end_line: 2, quote: 'return marked.parse(m, { headerIds: false });' };
  const verdicts: RiskVerdict[] = [
    { risk_id: 'R1', verdict: 'confirmed', reasoning: 'holds', counter_refs: [] },
    { risk_id: 'R2', verdict: 'dismissed', reasoning: 'explicit override', counter_refs: [good] },
    { risk_id: 'R3', verdict: 'dismissed', reasoning: 'trust me', counter_refs: [{ ...good, quote: 'invented' }] },
    { risk_id: 'R4', verdict: 'downgraded', reasoning: 'partly', counter_refs: [] },
  ];
  const a = adjudicate([risk('R1'), risk('R2'), risk('R3'), risk('R4'), risk('R5')], verdicts, corpora);
  assert.deepEqual(a.map((x) => x.status), ['confirmed', 'dismissed', 'needs_review', 'needs_review', 'needs_review']);
  assert.equal(a[1].rule, 'R9'); assert.equal(a[2].discarded_counter_refs[0].code, 'QUOTE_MISMATCH'); assert.match(a[4].reason, /no verdict/);
});

test('pack: anchored line numbers, budget table, fits in the 4,194,304 window for the real app', () => {
  const { user, o, n, diff, stats } = realCorpora();
  const docs = makeCorpus('lib_docs', undefined, { 'CHANGELOG.md': '# c\n' });
  const usage = { backend: 't', symbols: {}, changed_symbols: [] };
  const p = buildPack({ system: 'SYS', user, docs, diff, diffStats: stats, libOld: o, libNew: n, usage, baselineSummary: 'b', libName: 'marked', from: '4.3.0', to: '9.1.6', commit: 'c' });
  assert.equal(p.mode, 'single'); assert.equal(p.token_count_kind, 'estimated'); assert.equal(p.window, 4_194_304);
  assert.match(p.prefixText, /<file path="src\/render.js">\n1\| import \{ marked \} from 'marked';/);
  assert.match(p.prefixText, /<corpus name="lib_diff"/);
  assert.deepEqual(p.segments.map((s) => s.name).slice(0, 3), ['instructions', 'lib_docs', 'lib_diff']);
  assert.ok(p.corpora.get('lib_diff') && p.corpora.get('user_repo'));
});
test('pack: tiny window triggers hierarchical mode with partitions; oversized cap records exclusions (not lossless)', () => {
  const { user, o, n, diff, stats } = realCorpora();
  const docs = makeCorpus('lib_docs', undefined, { 'CHANGELOG.md': '# c\n' });
  const usage = { backend: 't', symbols: {}, changed_symbols: [] };
  const p = buildPack({ system: 'S', user, docs, diff, diffStats: stats, libOld: o, libNew: n, usage, baselineSummary: 'b', libName: 'marked', from: '4.3.0', to: '9.1.6', commit: 'c', windowTokens: 100_000 });
  assert.equal(p.mode, 'hierarchical'); assert.equal(p.partitions.length, 0, 'reserves alone exceed the window -> limitation, no partitions');
  assert.ok(p.limitations.some((l) => l.includes('R8')));
  const big = makeCorpus('lib_new', '9.1.6', { 'src/huge.js': 'x'.repeat(4 * 1_700_000) });
  const p2 = buildPack({ system: 'S', user, docs, diff, diffStats: { ...stats, changed_files: [] }, libOld: o, libNew: big, usage, baselineSummary: 'b', libName: 'marked', from: '4.3.0', to: '9.1.6', commit: 'c' });
  assert.ok(p2.exclusions.some((e) => e.path === 'src/huge.js' && /over budget/.test(e.reason)));
  assert.ok(p2.limitations.some((l) => /NOT lossless/.test(l)));
});
test('pack: when only the user repo is too big, hierarchical mode partitions it and every file lands in a partition', () => {
  const files: Record<string, string> = {}; for (let i = 0; i < 6; i++) files[`src/f${i}.js`] = 'y'.repeat(4 * 30_000);
  const user = makeCorpus('user_repo', undefined, files); const o = makeCorpus('lib_old', '1', { 'a.js': 'a' }); const n = makeCorpus('lib_new', '2', { 'a.js': 'b' });
  const { corpus: diff, stats } = buildLibDiff(o, n); const docs = makeCorpus('lib_docs', undefined, { 'C.md': '#' });
  const usage = { backend: 't', symbols: {}, changed_symbols: [] };
  const p = buildPack({ system: 'S', user, docs, diff, diffStats: stats, libOld: o, libNew: n, usage, baselineSummary: 'b', libName: 'l', from: '1', to: '2', commit: 'c', windowTokens: 64_000 + 50_000 + 120_000 });
  assert.equal(p.mode, 'hierarchical'); assert.ok(p.partitions.length >= 2);
  assert.deepEqual(p.partitions.flat().sort(), Object.keys(files).sort());
  assert.ok(!p.renderPartition(p.partitions[0]).includes(p.partitions[1][0] + '"'));
});

test('strict parser: one JSON object only; a single fence is tolerated; schema violations are reported', () => {
  assert.equal(parseModelJson('{"deltas":[]}', DeltaCatalogOut).ok, true);
  assert.equal(parseModelJson('```json\n{"deltas":[]}\n```', DeltaCatalogOut).ok, true);
  assert.equal(parseModelJson('Sure! {"deltas":[]}', DeltaCatalogOut).ok, false);
  assert.equal(parseModelJson('[]', DeltaCatalogOut).ok, false);
  const bad = parseModelJson('{"deltas":[{"delta_id":"D1"}]}', DeltaCatalogOut);
  assert.equal(bad.ok, false); assert.ok(!bad.ok && bad.errors.length > 0);
});
test('JSON Schemas: all compile; MigrationRisk requires user_refs>=1; emitted JSON files match the TS objects', () => {
  for (const [name, s] of Object.entries(ALL_SCHEMAS)) assert.equal(gateSchema(s, {}).gate, 'G1', name);
  const ref = { corpus: 'user_repo', path: 'a', start_line: 1, end_line: 1, quote: 'q' };
  const base = { risk_id: 'R1', delta_ids: ['D1'], user_refs: [ref], library_refs: [{ ...ref, corpus: 'lib_new' }], behavior_before: 'a', behavior_after: 'b', observability: 'silent', confidence: 0.5 };
  assert.equal(gateSchema(MigrationRisk, base).ok, true);
  assert.equal(gateSchema(MigrationRisk, { ...base, user_refs: [] }).ok, false);
  assert.equal(gateSchema(MigrationRisk, { ...base, confidence: 2 }).ok, false);
  for (const name of Object.keys(ALL_SCHEMAS)) {
    const f = JSON.parse(readFileSync(join(ROOT, 'src', 'mcp', 'schemas', `${name}.schema.json`), 'utf8'));
    assert.deepEqual(f, JSON.parse(JSON.stringify((ALL_SCHEMAS as any)[name])), name);
  }
});

test('TAP parsing, test regression detection (R6) and probe comparison', () => {
  const tap = 'TAP version 13\n# Subtest: a\n    ok 1 - one\n    not ok 2 - two\n    1..2\nnot ok 1 - a\nok 2 - b\n# pass 1\n';
  const r = parseTap(tap); assert.equal(r.tests['b'], 'pass'); assert.equal(r.tests['  one'], 'pass'); assert.equal(r.tests['  two'], 'fail');
  assert.equal(parseTests('tap', '', 1).tests['<suite>'], 'fail');
  const base = { format: 'tap', tests: { a: 'pass', b: 'pass', c: 'fail' } as any, passed: 2, failed: 1 };
  const after = { format: 'tap', tests: { a: 'fail', b: 'pass', c: 'pass' } as any, passed: 2, failed: 1 };
  assert.deepEqual(compareTests(base, after), { regressions: ['a'], still_failing: [], fixed: ['c'] });
  const old = { k1: '"a"', k2: '"b"', k3: '"c"' }; const raw = { k1: '"X"', k2: '"b"', k3: '"c"' };
  const ok = compareProbes(old, raw, { k1: '"a"', k2: '"b"', k3: '"c"' }, ['k1']);
  assert.deepEqual([ok.regressions, ok.targeted_restored, ok.raw_differs], [[], ['k1'], ['k1']]);
  const bad = compareProbes(old, raw, { k1: '"a"', k2: '"CHANGED"', k3: '"c"' }, ['k1']);
  assert.deepEqual(bad.regressions, ['k2']);
  assert.deepEqual(compareProbes(old, raw, { k1: '"X"', k2: '"b"', k3: '"c"' }, ['k1']).targeted_not_restored, ['k1']);
});

test('Savant client: without a key it is BLOCKED with a clear message (no stand-in client exists)', () => {
  const name = 'SUBQ_API_KEY'; const saved = process.env[name]; delete process.env[name];
  try {
    assert.equal(keyIsSet(), false);
    assert.throws(() => requireKey(), (e: any) => e instanceof BlockedError && /SUBQ_API_KEY not set/.test(e.message));
  } finally { if (saved !== undefined) process.env[name] = saved; }
});
test('doctor reports real sandbox availability honestly (no substitute)', () => {
  const d = doctor();
  assert.equal(typeof d.docker.installed, 'boolean');
  assert.ok(d.chosen === null || d.chosen === 'docker' || d.chosen === 'bwrap');
  if (d.chosen === null) assert.match(d.summary, /BLOCKED/);
});

test('backend selection: keyless default is opencode; SAVANT_BACKEND=api is honoured', () => {
  const k = 'SUBQ_API_KEY'; const savedK = process.env[k]; const savedB = process.env.SAVANT_BACKEND; delete process.env[k]; delete process.env.SAVANT_BACKEND;
  try {
    assert.equal(backendName(), 'opencode');
    process.env.SAVANT_BACKEND = 'api'; assert.equal(backendName(), 'api');
  } finally { if (savedK !== undefined) process.env[k] = savedK; if (savedB === undefined) delete process.env.SAVANT_BACKEND; else process.env.SAVANT_BACKEND = savedB; }
});
test('opencode JSON-lines output parser (format captured from the real CLI)', () => {
  const out = '{"type":"step_start","sessionID":"ses_1","part":{"type":"step-start"}}\n{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"{\\"ok\\":"}}\n{"type":"text","sessionID":"ses_1","part":{"type":"text","text":"true}"}}\n{"type":"step_finish","part":{"tokens":{"input":53163,"output":7,"reasoning":10,"cache":{"read":1664,"write":0}}}}\n';
  const e = parseOpencodeEvents(out);
  assert.equal(e.text, '{"ok":true}'); assert.equal(e.usage.prompt_tokens, 53163 + 1664); assert.equal(e.usage.cached_tokens, 1664); assert.equal(e.usage.completion_tokens, 17);
  assert.match(parseOpencodeEvents('{"type":"error","error":{"message":"boom"}}').error!, /boom/);
});
