import test from 'node:test';
import assert from 'node:assert/strict';
import { Corpora, makeCorpus } from '../src/corpus/corpus.js';
import { buildLibDiff } from '../src/corpus/diff.js';
import { verifyRefs, verifyRisk, verifyDelta, stripAnchors } from '../src/verify/evidenceRefs.js';
import type { EvidenceRef, MigrationRisk, BehaviorDelta } from '../src/types.js';

const OLD = `export const defaults = {\n  headerIds: true,\n  mangle: true,\n  gfm: true,\n};\n\nexport function parse(src) {\n  return render(src);\n}\n`;
const NEW = `export const defaults = {\n  gfm: true,\n  breaks: false,\n};\n\nexport function parse(src) {\n  return render(src);\n}\n`;
const USER = `import { marked } from 'marked';\n\nexport function renderPage(md) {\n  const html = marked.parse(md);\n  return html;\n}\n\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\n`;

function setup() {
  const o = makeCorpus('lib_old', '1.0.0', { 'src/defaults.js': OLD });
  const n = makeCorpus('lib_new', '2.0.0', { 'src/defaults.js': NEW });
  const { corpus: diff } = buildLibDiff(o, n);
  const docs = makeCorpus('lib_docs', undefined, { 'CHANGELOG.md': '# Changelog\n\n## 2.0.0\n\n- gfm stays on\n' });
  const user = makeCorpus('user_repo', undefined, { 'src/render.js': USER });
  return { corpora: new Corpora().add(o).add(n).add(diff).add(docs).add(user), diff };
}
const ref = (p: Partial<EvidenceRef>): EvidenceRef => ({ corpus: 'user_repo', path: 'src/render.js', start_line: 4, end_line: 4, quote: 'const html = marked.parse(md);', ...p });

test('valid ref passes', () => { assert.deepEqual(verifyRefs([ref({})], setup().corpora).errors, []); });
test('MISSING_FILE', () => { assert.equal(verifyRefs([ref({ path: 'nope.js' })], setup().corpora).errors[0].code, 'MISSING_FILE'); });
test('UNKNOWN_CORPUS (dep_internals absent, and wrong version)', () => {
  const { corpora } = setup();
  assert.equal(verifyRefs([ref({ corpus: 'dep_internals' })], corpora).errors[0].code, 'UNKNOWN_CORPUS');
  assert.equal(verifyRefs([ref({ corpus: 'lib_new', version: '9.9.9', path: 'src/defaults.js', quote: 'gfm: true' })], corpora).errors[0].code, 'UNKNOWN_CORPUS');
});
test('RANGE (zero, beyond end, inverted)', () => {
  const { corpora } = setup();
  for (const [s, e] of [[0, 1], [4, 99], [5, 4]]) assert.equal(verifyRefs([ref({ start_line: s, end_line: e })], corpora).errors[0].code, 'RANGE');
});
test('QUOTE_MISMATCH: identifiers are never fuzzy-matched', () => {
  const { corpora } = setup();
  assert.equal(verifyRefs([ref({ quote: 'const html = marked.parseInline(md);' })], corpora).errors[0].code, 'QUOTE_MISMATCH');
});
test('whitespace and CRLF differences are normalized', () => {
  const { corpora } = setup();
  assert.equal(verifyRefs([ref({ quote: '  const   html =\r\n marked.parse(md);  ' })], corpora).errors.length, 0);
});
test('anchors copied from the packed prompt are stripped only when every line carries one', () => {
  assert.equal(stripAnchors('4|   const html = marked.parse(md);'), '  const html = marked.parse(md);');
  assert.equal(stripAnchors('4| a\nplain'), '4| a\nplain');
});

test('lib_diff: removed default must be cited on the "-" side', () => {
  const { corpora, diff } = setup();
  const f = diff.files.get('src/defaults.js')!;
  const idx = f.lines.findIndex((l) => l.includes('headerIds')) + 1;
  assert.ok(f.lines[idx - 1].startsWith('-'), 'real diff has headerIds on a removed line');
  const mk = (q: string) => ({ corpus: 'lib_diff' as const, path: 'src/defaults.js', start_line: idx, end_line: idx, quote: q });
  assert.equal(verifyRefs([mk('-  headerIds: true,')], corpora).errors.length, 0);
  assert.equal(verifyRefs([mk('+  headerIds: true,')], corpora).errors[0].code, 'QUOTE_MISMATCH');   // wrong side
  assert.equal(verifyRefs([mk('  headerIds: true,')], corpora).errors[0].code, 'QUOTE_MISMATCH');    // context side
});
test('lib_diff: added line cited with "+" passes, with "-" fails', () => {
  const { corpora, diff } = setup();
  const f = diff.files.get('src/defaults.js')!;
  const idx = f.lines.findIndex((l) => l.includes('breaks')) + 1;
  const mk = (q: string) => ({ corpus: 'lib_diff' as const, path: 'src/defaults.js', start_line: idx, end_line: idx, quote: q });
  assert.equal(verifyRefs([mk('+  breaks: false,')], corpora).errors.length, 0);
  assert.equal(verifyRefs([mk('-  breaks: false,')], corpora).errors[0].code, 'QUOTE_MISMATCH');
});

test('relocation within +-3 lines is accepted AND recorded; beyond 3 is rejected', () => {
  const { corpora } = setup();
  const near = verifyRefs([ref({ start_line: 7, end_line: 7 })], corpora);          // truth is line 4: shift of -3
  assert.equal(near.errors.length, 0);
  assert.deepEqual(near.relocations.map((r) => [r.from, r.to, r.shift]), [[[7, 7], [4, 4], -3]]);
  assert.deepEqual([near.refs[0].start_line, near.refs[0].end_line], [4, 4]);
  const far = verifyRefs([ref({ start_line: 8, end_line: 8 })], corpora);           // shift 4
  assert.equal(far.errors[0].code, 'QUOTE_MISMATCH');
  assert.equal(far.relocations.length, 0);
});

const risk = (p: Partial<MigrationRisk> = {}): MigrationRisk => ({
  risk_id: 'R1', delta_ids: ['D1'], user_refs: [ref({})],
  library_refs: [{ corpus: 'lib_diff', path: 'src/defaults.js', start_line: 4, end_line: 4, quote: '-  headerIds: true,' }],
  behavior_before: 'ids', behavior_after: 'no ids', observability: 'silent', confidence: 0.9, ...p,
});
test('risk: NO_USER_REF and NO_LIBRARY_REF (R2 single-corpus)', () => {
  const { corpora, diff } = setup();
  const idx = diff.files.get('src/defaults.js')!.lines.findIndex((l) => l.includes('headerIds')) + 1;
  const lib = [{ corpus: 'lib_diff' as const, path: 'src/defaults.js', start_line: idx, end_line: idx, quote: '-  headerIds: true,' }];
  const d = new Set(['D1']);
  assert.equal(verifyRisk(risk({ library_refs: lib }), d, corpora).ok, true);
  const noUser = verifyRisk(risk({ library_refs: lib, user_refs: [{ corpus: 'lib_docs', path: 'CHANGELOG.md', start_line: 1, end_line: 1, quote: '# Changelog' }] }), d, corpora);
  assert.ok(noUser.errors.some((e) => e.code === 'NO_USER_REF' && e.rule === 'R2'));
  const noLib = verifyRisk(risk({ library_refs: [ref({})] }), d, corpora);
  assert.ok(noLib.errors.some((e) => e.code === 'NO_LIBRARY_REF' && e.rule === 'R2'));
});
test('risk: UNKNOWN_DELTA', () => {
  const { corpora } = setup();
  assert.ok(verifyRisk(risk(), new Set(['D9']), corpora).errors.some((e) => e.code === 'UNKNOWN_DELTA'));
});
test('delta: R3 unanchored (only docs cited) is held as needs_review, not rejected', () => {
  const { corpora } = setup();
  const d: BehaviorDelta = { delta_id: 'D1', kind: 'default_change', title: 't', description: 'd', documented: true, symbols: ['parse'], library_refs: [{ corpus: 'lib_docs', path: 'CHANGELOG.md', start_line: 3, end_line: 3, quote: '## 2.0.0' }] };
  assert.equal(verifyDelta(d, corpora).status, 'needs_review');
  const bad = verifyDelta({ ...d, library_refs: [{ ...d.library_refs[0], quote: 'invented' }] }, corpora);
  assert.equal(bad.status, 'rejected');
});
