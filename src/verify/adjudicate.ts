import type { Corpora } from '../corpus/corpus.js';
import type { MigrationRisk, RefError, RiskStatus, RiskVerdict } from '../types.js';
import { verifyRefs } from './evidenceRefs.js';

export interface Adjudication { risk_id: string; status: RiskStatus; rule?: 'R9'; reason: string; adversary_verdict?: string; verified_counter_refs: number; discarded_counter_refs: RefError[] }

/**
 * Code adjudicates the adversary (the model never changes state):
 *  - dismissal needs >=1 verified counter-citation (R9), else it becomes needs_review
 *  - unverifiable counter-claims are discarded and logged
 *  - missing verdict or downgrade => needs_review (never patched automatically)
 */
export function adjudicate(risks: MigrationRisk[], verdicts: RiskVerdict[], corpora: Corpora): Adjudication[] {
  const byId = new Map(verdicts.map((v) => [v.risk_id, v]));
  return risks.map((r): Adjudication => {
    const v = byId.get(r.risk_id);
    if (!v) return { risk_id: r.risk_id, status: 'needs_review', reason: 'adversary returned no verdict', verified_counter_refs: 0, discarded_counter_refs: [] };
    const res = verifyRefs(v.counter_refs ?? [], corpora, 'counter_refs');
    const bad = new Set(res.errors.map((e) => e.ref_index));
    const good = res.refs.filter((_, i) => !bad.has(i)).length;
    const base = { risk_id: r.risk_id, adversary_verdict: v.verdict, verified_counter_refs: good, discarded_counter_refs: res.errors };
    if (v.verdict === 'confirmed') return { ...base, status: 'confirmed', reason: v.reasoning };
    if (v.verdict === 'dismissed') {
      if (good >= 1) return { ...base, status: 'dismissed', rule: 'R9', reason: v.reasoning };
      return { ...base, status: 'needs_review', reason: 'dismissal had no verified counter-citation; unresolved disagreement: ' + v.reasoning };
    }
    return { ...base, status: 'needs_review', reason: 'downgraded by adversary: ' + v.reasoning };
  });
}
