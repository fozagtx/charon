import type { Run } from '../orchestrator/run.js';
import { verifyLedger } from '../ledger/verify.js';
import type { EvidenceRef } from '../types.js';
import { TEMPLATE } from './template.js';

const esc = (s: string) => s.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

/** Context lines around a cited range so the viewer can show it side by side without the whole corpus. */
function snippet(run: Run, r: EvidenceRef) {
  const c = run.corpora.get(r.corpus, r.version);
  const f = c?.files.get(r.path);
  if (!f) return { ...r, missing: true, lines: [] as { n: number; t: string; hit: boolean }[] };
  const a = Math.max(1, r.start_line - 4); const b = Math.min(f.lineCount, r.end_line + 4);
  return { ...r, lines: f.lines.slice(a - 1, b).map((t, i) => ({ n: a + i, t, hit: a + i >= r.start_line && a + i <= r.end_line })) };
}

export interface BenchmarkSummary { generated_at: string; rows: unknown[] }

export function buildReportData(run: Run, bench?: BenchmarkSummary) {
  const ledger = run.ledger.entries();
  const v = verifyLedger(run.runDir);
  const refsOf = (x: any): EvidenceRef[] => [...(x.user_refs ?? []), ...(x.library_refs ?? []), ...(x.consumer_refs ?? []), ...(x.doc_refs ?? [])];
  return {
    header: {
      run_id: run.runId, repo: run.appDir, commit: run.intakeRes?.commit, library: run.opts.lib, from: run.opts.from, to: run.opts.to, mode: run.pack?.mode ?? '[not packed]',
      requests: run.requests, tokens_in_request: run.pack?.total_tokens ?? null, token_count_kind: run.pack?.token_count_kind, window: run.pack?.window, cost_usd: run.requests ? run.cost() : null,
      usage: run.usageTotals, sandbox: run.sandboxKind ?? 'not run', ledger_status: v.ok ? `verified (${v.entries} entries at render time; final verification runs after sealing)` : `FAILED at seq ${v.first_bad?.seq}: ${v.first_bad?.reason}`,
      usage_backend: run.usage?.backend, usage_backend_note: run.usage?.backend_note, limitations: run.limitations, exclusions: run.pack?.exclusions ?? [], segments: run.pack?.segments ?? [],
    },
    timeline: ledger.map((e) => ({ seq: e.seq, ts: e.ts, from: e.state_from, to: e.state_to, event: e.event, actor: e.actor, usage: e.usage, hash: e.entry_hash.slice(0, 12) })),
    gates: run.gates,
    deltas: run.deltas.map((d) => ({ ...d, refs: refsOf(d.delta).map((r) => snippet(run, r)) })),
    risks: run.risks.map((r) => ({ ...r, refs: refsOf(r.risk).map((x) => snippet(run, x)), patch: run.patches.filter((p) => p.patch.risk_ids.includes(r.risk.risk_id)).map((p) => ({ id: p.patch.patch_id, status: p.status })) })),
    rejected_risks: run.rejectedRisks,
    coverage: run.coverage, unaffected: run.unaffected,
    patches: run.patches.map((p) => ({ id: p.patch.patch_id, status: p.status, reason: p.reason, risks: p.patch.risk_ids, diff: p.patch.diff, rationale: p.patch.rationale, attempts: p.attempts, revisions: p.revisions, violations: p.violations })),
    final_sandbox: run.finalSandbox,
    baseline: run.baseline ? { steps: run.baseline.stage.steps.map((s) => ({ name: s.name, ok: s.ok, skipped: s.skipped })), tests: run.baseline.stage.tests && { passed: run.baseline.stage.tests.passed, failed: run.baseline.stage.tests.failed } } : null,
    raw: run.raw ? { steps: run.raw.steps.map((s) => ({ name: s.name, ok: s.ok, skipped: s.skipped })), tests: run.raw.tests && { passed: run.raw.tests.passed, failed: run.raw.tests.failed } } : null,
    codemod: run.codemod ? { tests: run.codemod.tests && { passed: run.codemod.tests.passed, failed: run.codemod.tests.failed } } : null,
    benchmark: bench ?? null,
  };
}

export function renderReport(run: Run, bench?: BenchmarkSummary): string {
  return TEMPLATE.replace('/*DATA*/', () => esc(JSON.stringify(buildReportData(run, bench))));
}
