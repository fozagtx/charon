import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ledger, hashEntry } from '../src/ledger/ledger.js';
import { verifyLedger } from '../src/ledger/verify.js';
import { sha256, ZERO_HASH } from '../src/util/hash.js';
import { tmp } from './helpers.js';

function build(): string {
  const dir = tmp('ledger'); const l = new Ledger(dir, 'run1');
  l.append({ state_from: 'INIT', state_to: 'INIT', event: 'genesis', actor: 'orchestrator', payload: { a: 1 } });
  l.append({ state_from: 'INIT', state_to: 'INTAKE', event: 'intake', actor: 'orchestrator', artifacts: [{ name: 'intake.json', content: '{"ok":true}' }] });
  l.append({ state_from: 'INTAKE', state_to: 'BASELINE', event: 'baseline', actor: 'orchestrator' });
  l.append({ state_from: 'BASELINE', state_to: 'CORPUS_BUILD', event: 'corpus', actor: 'orchestrator', usage: { prompt_tokens: 10, completion_tokens: 2 } });
  return dir;
}
const lines = (d: string) => readFileSync(join(d, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean);
const write = (d: string, ls: string[]) => writeFileSync(join(d, 'ledger.jsonl'), ls.join('\n') + '\n');

test('intact ledger verifies; genesis prev_hash is 64 zeros', () => {
  const d = build(); const r = verifyLedger(d);
  assert.equal(r.ok, true); assert.equal(r.entries, 4); assert.equal(r.checked_artifacts, 1);
  assert.equal(JSON.parse(lines(d)[0]).prev_hash, ZERO_HASH);
});
test('EDIT is detected at the first bad record', () => {
  const d = build(); const ls = lines(d); const e = JSON.parse(ls[2]); e.event = 'tampered'; ls[2] = JSON.stringify(e); write(d, ls);
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.equal(r.first_bad!.seq, 3); assert.match(r.first_bad!.reason, /entry_hash mismatch/);
});
test('EDIT with recomputed entry hash still breaks the next link', () => {
  const d = build(); const ls = lines(d); const e = JSON.parse(ls[1]); e.event = 'tampered'; const { entry_hash, ...rest } = e; e.entry_hash = hashEntry(rest); ls[1] = JSON.stringify(e); write(d, ls);
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.equal(r.first_bad!.seq, 3); assert.match(r.first_bad!.reason, /prev_hash/);
});
test('DELETE of a middle entry is detected', () => {
  const d = build(); const ls = lines(d); ls.splice(1, 1); write(d, ls);
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.equal(r.first_bad!.seq, 3); assert.match(r.first_bad!.reason, /seq discontinuity/);
});
test('REORDER is detected', () => {
  const d = build(); const ls = lines(d); [ls[1], ls[2]] = [ls[2], ls[1]]; write(d, ls);
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.equal(r.first_bad!.seq, 3); assert.match(r.first_bad!.reason, /seq discontinuity/);
});
test('artifact tamper is detected', () => {
  const d = build(); writeFileSync(join(d, 'artifacts', '0002-intake.json'), '{"ok":false}');
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.match(r.first_bad!.reason, /artifact hash mismatch/);
});
test('artifact path escaping the run dir is rejected', () => {
  const d = build(); const ls = lines(d); const e = JSON.parse(ls[3]); e.artifacts = [{ path: '../outside.txt', sha256: sha256('x') }];
  const { entry_hash, ...rest } = e; e.entry_hash = hashEntry(rest); ls[3] = JSON.stringify(e); write(d, ls);
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.match(r.first_bad!.reason, /escapes run dir/);
});
test('illegal transition in an otherwise valid chain is detected (replay against the table)', () => {
  const d = build(); const l = new Ledger(d, 'run1');
  l.append({ state_from: 'CORPUS_BUILD', state_to: 'ALT_NARRATIVE', event: 'skip_ahead', actor: 'orchestrator' });
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.equal(r.first_bad!.seq, 5); assert.match(r.first_bad!.reason, /illegal transition CORPUS_BUILD -> ALT_NARRATIVE/);
});
test('state_from that does not follow the previous state is detected', () => {
  const d = build(); const l = new Ledger(d, 'run1');
  l.append({ state_from: 'PACK', state_to: 'DELTA_CATALOG', event: 'x', actor: 'orchestrator' });
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.match(r.first_bad!.reason, /does not follow previous state/);
});
test('seal detects tail truncation and trailing additions', () => {
  const d = build(); const l = new Ledger(d, 'run1'); l.seal(); assert.equal(verifyLedger(d).ok, true);
  const ls = lines(d); write(d, ls.slice(0, -1));
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.match(r.first_bad!.reason, /seal/);
});
test('unparseable line is reported', () => {
  const d = build(); appendFileSync(join(d, 'ledger.jsonl'), 'not json\n');
  const r = verifyLedger(d); assert.equal(r.ok, false); assert.match(r.first_bad!.reason, /unparseable/);
});
