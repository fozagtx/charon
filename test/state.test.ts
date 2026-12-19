import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLegal, nextAllowed, LEGAL } from '../src/orchestrator/stateMachine.js';
import { Run } from '../src/orchestrator/run.js';
import { verifyLedger } from '../src/ledger/verify.js';
import { runPipeline } from '../src/orchestrator/pipeline.js';
import { RefusalError, BlockedError } from '../src/util/errors.js';
import { ROOT, tmp } from './helpers.js';
import type { State } from '../src/types.js';

const CHAIN: State[] = ['INIT', 'INTAKE', 'BASELINE', 'CORPUS_BUILD', 'PACK', 'DELTA_CATALOG', 'IMPACT_MAP', 'EVIDENCE_GATE', 'ALT_NARRATIVE', 'PATCH_PLAN', 'SANDBOX_VERIFY', 'REPORT', 'SEALED'];

test('every forward step in the PRD chain is legal', () => { for (let i = 0; i + 1 < CHAIN.length; i++) assert.ok(isLegal(CHAIN[i], CHAIN[i + 1]), `${CHAIN[i]} -> ${CHAIN[i + 1]}`); });
test('skipping states is illegal', () => {
  for (const [a, b] of [['INIT', 'PACK'], ['INTAKE', 'DELTA_CATALOG'], ['CORPUS_BUILD', 'ALT_NARRATIVE'], ['PACK', 'SANDBOX_VERIFY'], ['REPORT', 'INIT'], ['SANDBOX_VERIFY', 'IMPACT_MAP']] as [State, State][]) assert.equal(isLegal(a, b), false, `${a} -> ${b}`);
});
test('the two PRD back-edges exist: SANDBOX_VERIFY->PATCH_PLAN and EVIDENCE_GATE->IMPACT_MAP', () => {
  assert.ok(isLegal('SANDBOX_VERIFY', 'PATCH_PLAN')); assert.ok(isLegal('EVIDENCE_GATE', 'IMPACT_MAP'));
});
test('any non-terminal state may go to FAILED or ABORTED; terminal states go nowhere', () => {
  for (const s of CHAIN.slice(0, -1)) { assert.ok(isLegal(s, 'FAILED')); assert.ok(isLegal(s, 'ABORTED')); }
  for (const t of ['SEALED', 'FAILED', 'ABORTED'] as State[]) { assert.deepEqual(LEGAL[t], []); assert.equal(isLegal(t, t), false); assert.equal(isLegal(t, 'INTAKE'), false); }
  assert.deepEqual(nextAllowed('INIT').sort(), ['ABORTED', 'FAILED', 'INTAKE']);
});

function app(files: Record<string, string>) {
  const d = tmp('app');
  for (const [p, t] of Object.entries(files)) { mkdirSync(join(d, p, '..'), { recursive: true }); writeFileSync(join(d, p), t); }
  return d;
}
const lock = (v: string) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/marked': { version: v } } });

test('R10: a phase requested out of order is refused AND logged; the chain still verifies', async () => {
  const d = app({ 'package.json': '{}', 'package-lock.json': lock('4.3.0') });
  const run = Run.create(d, { lib: 'marked', from: '4.3.0', to: '9.1.6', mode: 'analyze' }, null);
  assert.throws(() => run.runPack(), (e: any) => e instanceof RefusalError && e.rule === 'R10');
  await assert.rejects(() => run.runDeltaCatalog(), (e: any) => e instanceof RefusalError && e.rule === 'R10');
  assert.equal(run.state, 'INIT');
  const entries = run.ledger.entries().filter((e) => e.event === 'illegal_transition_refused');
  assert.equal(entries.length, 2);
  assert.equal(verifyLedger(run.runDir).ok, true);
});
test('R7: no lockfile entry stops before any model call, ledger records FAILED', () => {
  const d = app({ 'package.json': '{}' });
  const run = Run.create(d, { lib: 'marked', from: '4.3.0', to: '9.1.6', mode: 'analyze' }, null);
  assert.throws(() => run.runIntake(), (e: any) => e instanceof RefusalError && e.rule === 'R7');
  assert.equal(run.state, 'FAILED'); assert.equal(run.usageTotals.calls, 0);
  assert.equal(verifyLedger(run.runDir).ok, true);
  assert.ok(run.ledger.entries().some((e) => e.event === 'refused_R7'));
});
test('R7: lockfile version differs from --from, or is not exact', () => {
  for (const [lv, from] of [['4.2.0', '4.3.0'], ['^4.3.0', '^4.3.0'], ['4.3.0', '4.x']]) {
    const d = app({ 'package.json': '{}', 'package-lock.json': lock(lv) });
    const run = Run.create(d, { lib: 'marked', from, to: '9.1.6', mode: 'analyze' }, null);
    assert.throws(() => run.runIntake(), (e: any) => e.rule === 'R7', `${lv} vs ${from}`);
  }
});
test('R7: python requirements.txt pins are honoured, unpinned ranges refused', () => {
  const ok = Run.create(app({ 'requirements.txt': 'pydantic==1.10.13\n' }), { lib: 'pydantic', from: '1.10.13', to: '2.10.0', mode: 'analyze' }, null);
  ok.runIntake(); assert.equal(ok.state, 'INTAKE'); assert.equal(ok.intakeRes!.ecosystem, 'pypi');
  const bad = Run.create(app({ 'requirements.txt': 'pydantic>=1.10\n' }), { lib: 'pydantic', from: '1.10.13', to: '2.10.0', mode: 'analyze' }, null);
  assert.throws(() => bad.runIntake(), (e: any) => e.rule === 'R7');
});
test('fail fast: with the direct-API backend and no key a model run is BLOCKED before any run directory exists', async () => {
  const name = 'SUBQ_API_KEY'; const saved = process.env[name]; delete process.env[name];
  const sb = process.env.SAVANT_BACKEND; process.env.SAVANT_BACKEND = 'api';
  try {
    const d = app({ 'package.json': '{}', 'package-lock.json': lock('4.3.0') });
    await assert.rejects(() => runPipeline(d, { lib: 'marked', from: '4.3.0', to: '9.1.6', mode: 'analyze' }), (e: any) => e instanceof BlockedError && /SUBQ_API_KEY not set/.test(e.message));
    assert.equal(existsSync(join(d, '.charon')), false);
  } finally { if (saved !== undefined) process.env[name] = saved; if (sb === undefined) delete process.env.SAVANT_BACKEND; else process.env.SAVANT_BACKEND = sb; }
});
test('REAL example app intake: docsite pins marked 4.3.0 from its package-lock.json', () => {
  const run = Run.create(join(ROOT, 'examples', 'docsite'), { lib: 'marked', from: '4.3.0', to: '9.1.6', mode: 'analyze' }, null);
  run.runIntake(); assert.equal(run.state, 'INTAKE'); assert.equal(run.intakeRes!.locked_version, '4.3.0');
  assert.equal(readFileSync(join(run.runDir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).length, 2);
});
