import type { State } from '../types.js';

export const TERMINAL: State[] = ['SEALED', 'FAILED', 'ABORTED'];

const CHAIN: State[] = ['INIT', 'INTAKE', 'BASELINE', 'CORPUS_BUILD', 'PACK', 'DELTA_CATALOG', 'IMPACT_MAP', 'EVIDENCE_GATE', 'ALT_NARRATIVE', 'PATCH_PLAN', 'SANDBOX_VERIFY', 'REPORT', 'SEALED'];

/** Legal transition table. Self-transitions (events inside a state) are always legal for non-terminal states. */
export const LEGAL: Record<State, State[]> = (() => {
  const t = {} as Record<State, State[]>;
  for (let i = 0; i < CHAIN.length; i++) t[CHAIN[i]] = i + 1 < CHAIN.length ? [CHAIN[i + 1]] : [];
  t.FAILED = []; t.ABORTED = [];
  for (const s of CHAIN) if (!TERMINAL.includes(s)) t[s] = [...t[s], 'FAILED', 'ABORTED'];
  t.SANDBOX_VERIFY.push('PATCH_PLAN');        // revision loop (max 2 per patch)
  t.EVIDENCE_GATE.push('IMPACT_MAP');         // one re-ask for fixable citation errors
  t.ALT_NARRATIVE.push('REPORT');             // analyze mode / nothing to patch
  t.PATCH_PLAN.push('REPORT');                // no patchable risks
  t.BASELINE.push('CORPUS_BUILD');            // (already in chain) kept explicit
  t.EVIDENCE_GATE.push('REPORT');             // zero accepted risks: nothing to challenge
  for (const k of Object.keys(t) as State[]) t[k] = [...new Set(t[k])];
  return t;
})();

export function isLegal(from: State, to: State): boolean {
  if (from === to) return !TERMINAL.includes(from);
  return LEGAL[from]?.includes(to) ?? false;
}

export function nextAllowed(from: State): State[] { return LEGAL[from] ?? []; }
