import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreArm, type Label } from '../benchmarks/run.js';
import { bm25, chunkCorpus, citationStats } from '../baselines/common.js';
import { Corpora, makeCorpus } from '../src/corpus/corpus.js';
import type { Finding } from '../baselines/common.js';

const labels: Label[] = [
  { id: 'L1', user_path: 'src/render.js', user_line: 10, kind: 'default_change', documented: false, silent: true },
  { id: 'L2', user_path: 'src/links.js', user_line: 5, kind: 'signature', documented: true, silent: false },
  { id: 'N1', user_path: 'src/preview.js', user_line: 4, kind: 'default_change', documented: true, silent: false, negative_control: true },
];
const f = (path: string, line: number): Finding => ({ summary: 's', user_refs: [{ corpus: 'user_repo', path, start_line: line, end_line: line, quote: 'q' }], library_refs: [] });

test('scoring is deterministic code: recall, undocumented recall, precision, negative controls', () => {
  const s = scoreArm([f('src/render.js', 11), f('src/preview.js', 4), f('src/other.js', 1)], labels);
  assert.equal(s.silent_break_recall, 1); assert.equal(s.undocumented_break_recall, 1);
  assert.equal(s.precision, 1 / 3); assert.equal(s.negative_controls_reported, 1);
  const none = scoreArm([], labels); assert.equal(none.silent_break_recall, 0); assert.equal(none.precision, null);
});
test('BM25 retrieval is chunked (~1.5K tokens) and ranks the chunk containing the query terms first', () => {
  const lines = Array.from({ length: 2000 }, (_, i) => (i === 1500 ? 'const headerIds = false; // mangle option' : `filler line number ${i} lorem ipsum`));
  const c = makeCorpus('lib_diff', undefined, { 'a.js': lines.join('\n') });
  const chunks = chunkCorpus(c); assert.ok(chunks.length > 3);
  const top = bm25(chunks, 'headerIds mangle', 1)[0]; assert.ok(top.start <= 1501 && 1501 <= top.end);
});
test('citation validity is computed per corpus by the deterministic verifier', () => {
  const corpora = new Corpora().add(makeCorpus('user_repo', undefined, { 'a.js': 'x = 1\n' }));
  const good = { corpus: 'user_repo' as const, path: 'a.js', start_line: 1, end_line: 1, quote: 'x = 1' };
  const stats = citationStats([{ summary: 's', user_refs: [good, { ...good, quote: 'nope' }], library_refs: [] }], corpora);
  assert.deepEqual(stats.user_repo, { total: 2, valid: 1 });
});
