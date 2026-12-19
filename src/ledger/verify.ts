import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { sha256, ZERO_HASH } from '../util/hash.js';
import { hashEntry } from './ledger.js';
import { isLegal } from '../orchestrator/stateMachine.js';
import type { LedgerEntry, State } from '../types.js';

export interface VerifyResult { ok: boolean; entries: number; first_bad?: { seq: number | null; line: number; reason: string }; checked_artifacts: number }

/** Verify the chain at `runDir`. Reports the FIRST bad record. */
export function verifyLedger(runDir: string): VerifyResult {
  const file = join(runDir, 'ledger.jsonl');
  const fail = (line: number, seq: number | null, reason: string, entries: number, ca: number): VerifyResult => ({ ok: false, entries, first_bad: { seq, line, reason }, checked_artifacts: ca });
  if (!existsSync(file)) return fail(0, null, 'ledger.jsonl missing', 0, 0);
  const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.length);
  let prev = ZERO_HASH; let state: State = 'INIT'; let arts = 0;
  const root = resolve(runDir);
  for (let i = 0; i < lines.length; i++) {
    let e: LedgerEntry;
    try { e = JSON.parse(lines[i]); } catch { return fail(i + 1, null, 'unparseable JSON line', i, arts); }
    if (e.seq !== i + 1) return fail(i + 1, e.seq ?? null, `seq discontinuity: expected ${i + 1}, found ${e.seq}`, i, arts);
    if (e.prev_hash !== prev) return fail(i + 1, e.seq, 'prev_hash does not match previous entry_hash', i, arts);
    const { entry_hash, ...rest } = e;
    if (hashEntry(rest) !== entry_hash) return fail(i + 1, e.seq, 'entry_hash mismatch (entry edited)', i, arts);
    for (const a of e.artifacts ?? []) {
      const abs = resolve(root, a.path);
      if (!abs.startsWith(root + sep)) return fail(i + 1, e.seq, `artifact path escapes run dir: ${a.path}`, i, arts);
      if (!existsSync(abs)) return fail(i + 1, e.seq, `artifact missing: ${a.path}`, i, arts);
      if (sha256(readFileSync(abs)) !== a.sha256) return fail(i + 1, e.seq, `artifact hash mismatch: ${a.path}`, i, arts);
      arts++;
    }
    if (e.state_from !== state) return fail(i + 1, e.seq, `state_from ${e.state_from} does not follow previous state ${state}`, i, arts);
    if (!isLegal(e.state_from, e.state_to)) return fail(i + 1, e.seq, `illegal transition ${e.state_from} -> ${e.state_to}`, i, arts);
    state = e.state_to; prev = e.entry_hash;
  }
  const sealFile = join(runDir, 'seal.json');
  if (existsSync(sealFile)) {
    const seal = JSON.parse(readFileSync(sealFile, 'utf8'));
    if (seal.last_seq !== lines.length || seal.root_hash !== prev) return fail(lines.length, seal.last_seq, 'ledger does not match seal (truncated or extended after sealing)', lines.length, arts);
  }
  return { ok: true, entries: lines.length, checked_artifacts: arts };
}
