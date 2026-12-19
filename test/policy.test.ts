import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPatchPolicy } from '../src/patch/policy.js';
import { applyDiff, parseUnifiedDiff } from '../src/patch/apply.js';
import type { PatchProposal } from '../src/types.js';

const ref = (path: string) => ({ corpus: 'user_repo' as const, path, start_line: 1, end_line: 1, quote: 'x' });
const mk = (path: string, add = '+  fixed();', extra: Partial<PatchProposal> = {}): PatchProposal => ({
  patch_id: 'p1', risk_ids: ['R1'], rationale: 'r', user_refs: [ref(path)], library_refs: [],
  diff: `--- a/${path}\n+++ b/${path}\n@@ -1,2 +1,3 @@\n a();\n b();\n${add}\n`, ...extra,
});
const opts = (...cited: string[]) => ({ repoFiles: new Set(cited), citedPaths: new Set(cited) });

test('clean patch on a cited source file passes policy', () => { assert.deepEqual(checkPatchPolicy(mk('src/render.js'), opts('src/render.js')), []); });
test('R4: lockfiles, vendored paths, outside-repo paths, uncited files', () => {
  assert.ok(checkPatchPolicy(mk('package-lock.json'), opts('package-lock.json')).some((v) => v.rule === 'R4' && /lockfile/.test(v.message)));
  assert.ok(checkPatchPolicy(mk('node_modules/marked/lib/marked.cjs'), opts('node_modules/marked/lib/marked.cjs')).some((v) => v.rule === 'R4' && /vendored/.test(v.message)));
  assert.ok(checkPatchPolicy(mk('vendor/x.py'), opts('vendor/x.py')).some((v) => v.rule === 'R4'));
  assert.ok(checkPatchPolicy(mk('../escape.js'), opts('../escape.js')).some((v) => v.rule === 'R4' && /outside/.test(v.message)));
  assert.ok(checkPatchPolicy(mk('src/other.js'), opts('src/render.js')).some((v) => v.rule === 'R4' && /not cited/.test(v.message)));
});
test('R4 relaxed for an uncited file only with a cited consumer AND a justification', () => {
  const p = mk('src/consumer.js', '+  fixed();', { extra_file_justification: 'consumer relies on ids' });
  const o = { repoFiles: new Set<string>(), citedPaths: new Set(['src/render.js']), consumerPaths: new Set(['src/consumer.js']) };
  assert.equal(checkPatchPolicy(p, o).length, 0);
  assert.equal(checkPatchPolicy({ ...p, extra_file_justification: undefined }, o).length, 1);
});
test('R5: editing test files and test config', () => {
  for (const f of ['test/render.test.js', 'tests/unit/a.py', 'src/foo.spec.ts', 'conftest.py', 'jest.config.js', 'pytest.ini', 'src/__tests__/x.js'])
    assert.ok(checkPatchPolicy(mk(f), opts(f)).some((v) => v.rule === 'R5'), f);
});
test('R5: skip/xfail markers added to any file, and package.json test script edits', () => {
  assert.ok(checkPatchPolicy(mk('src/a.js', '+  it.skip("x")'), opts('src/a.js')).some((v) => v.rule === 'R5' && /skip/.test(v.message)));
  assert.ok(checkPatchPolicy(mk('src/a.py', '+@pytest.mark.xfail'), opts('src/a.py')).some((v) => v.rule === 'R5'));
  const pj: PatchProposal = { ...mk('package.json'), diff: '--- a/package.json\n+++ b/package.json\n@@ -1,3 +1,3 @@\n {\n-  "test": "node --test",\n+  "test": "echo ok",\n }\n' };
  assert.ok(checkPatchPolicy(pj, opts('package.json')).some((v) => v.rule === 'R5' && /test script/.test(v.message)));
});
test('empty or unparseable diff is refused', () => { assert.ok(checkPatchPolicy({ ...mk('a.js'), diff: 'hello' }, opts('a.js')).length > 0); });

const SRC = 'line1\nline2\nline3\nline4\nline5\n';
test('applyDiff: exact pre-image applies; result is correct', () => {
  const r = applyDiff('--- a/f.txt\n+++ b/f.txt\n@@ -2,2 +2,3 @@\n line2\n-line3\n+line3b\n+line3c\n', (p) => (p === 'f.txt' ? SRC : null));
  assert.equal(r.ok, true); assert.equal(r.result.get('f.txt'), 'line1\nline2\nline3b\nline3c\nline4\nline5\n');
});
test('applyDiff: pre-image mismatch is refused', () => {
  const r = applyDiff('--- a/f.txt\n+++ b/f.txt\n@@ -2,2 +2,2 @@\n line2\n-LINE3\n+x\n', (p) => (p === 'f.txt' ? SRC : null));
  assert.equal(r.ok, false); assert.match(r.error!, /does not match/);
});
test('applyDiff: unique pre-image at a different line is applied with a recorded offset', () => {
  const r = applyDiff('--- a/f.txt\n+++ b/f.txt\n@@ -9,2 +9,2 @@\n line4\n-line5\n+five\n', (p) => (p === 'f.txt' ? SRC : null));
  assert.equal(r.ok, true); assert.notEqual(r.files[0].offsets[0], 0);
});
test('applyDiff: missing file, new file, deletion', () => {
  assert.equal(applyDiff('--- a/none.txt\n+++ b/none.txt\n@@ -1,1 +1,1 @@\n-a\n+b\n', () => null).ok, false);
  const c = applyDiff('--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n', () => null);
  assert.equal(c.ok, true); assert.equal(c.result.get('new.txt'), 'hello\nworld\n');
  assert.equal(parseUnifiedDiff('--- a/x\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-gone\n')[0].newPath, null);
});
