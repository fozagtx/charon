import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { runPipeline } from '../src/orchestrator/pipeline.js';
import { LiveSavantClient, createSavantClient, backendAvailable } from '../src/savant/client.js';
import { runB0 } from '../baselines/b0.js';
import { runRag, type ArmInputs } from '../baselines/rag.js';
import { runB3, runB4 } from '../baselines/ablations.js';
import { blocked, citationStats, type ArmResult, type Finding } from '../baselines/common.js';
import type { Run } from '../src/orchestrator/run.js';

export interface Label { id: string; user_path: string; user_line: number; lib_path?: string; kind: string; documented: boolean; silent: boolean; negative_control?: boolean; planted?: boolean }
export interface LabelFile { status: 'LABELLED' | 'UNLABELLED'; note?: string; labels: Label[] }
export interface CaseSpec { id: string; app: string; lib: string; from: string; to: string; labels: string }

const LINE_TOL = 3;
const hits = (f: Finding, l: Label) => f.user_refs.some((r) => r.corpus === 'user_repo' && r.path === l.user_path && Math.abs(r.start_line - l.user_line) <= LINE_TOL || (r.path === l.user_path && r.start_line <= l.user_line && l.user_line <= r.end_line));

/** Deterministic scoring (code, never the model). Negative controls count as false positives if reported. */
export function scoreArm(findings: Finding[], labels: Label[]) {
  const real = labels.filter((l) => !l.negative_control);
  const found = real.filter((l) => findings.some((f) => hits(f, l)));
  const silent = real.filter((l) => l.silent); const undoc = real.filter((l) => !l.documented);
  const matching = findings.filter((f) => labels.some((l) => !l.negative_control && hits(f, l)));
  const frac = (n: number, d: number) => (d === 0 ? null : n / d);
  return {
    silent_break_recall: frac(silent.filter((l) => found.includes(l)).length, silent.length),
    undocumented_break_recall: frac(undoc.filter((l) => found.includes(l)).length, undoc.length),
    precision: frac(matching.length, findings.length), reported: findings.length, labelled_total: real.length,
    negative_controls_reported: labels.filter((l) => l.negative_control && findings.some((f) => hits(f, l))).length,
  };
}

export async function runBenchmark(casePath: string, systems: string[], outDir: string) {
  const spec: CaseSpec = JSON.parse(readFileSync(casePath, 'utf8')); const base = dirname(resolve(casePath));
  const app = resolve(base, spec.app); const labelFile: LabelFile = JSON.parse(readFileSync(resolve(base, spec.labels), 'utf8'));
  mkdirSync(outDir, { recursive: true });
  const results: any[] = [];
  const needInputs = systems.some((s) => ['b1', 'b2', 'b3', 'b4'].includes(s));
  let inputs: ArmInputs | null = null; let prepRun: Run | null = null;
  if (needInputs) {
    const r = await runPipeline(app, { lib: spec.lib, from: spec.from, to: spec.to, mode: 'analyze', skipBaseline: true, stopAfter: 'PACK' });
    prepRun = r.run;
    inputs = { lib: spec.lib, from: spec.from, to: spec.to, user: prepRun.user!, docs: (prepRun as any)._docs, diff: prepRun.diffCorpus!, libOld: prepRun.libOld!, libNew: prepRun.libNew!, corpora: prepRun.corpora };
  }
  for (const s of systems) {
    let arm: ArmResult; let corp = prepRun?.corpora;
    if (s === 'b0') arm = await runB0(app, spec.lib, spec.from, spec.to, join(outDir, 'b0-work'));
    else if (s === 'b1') {
      const m = process.env.CHARON_B1_MODEL, u = process.env.CHARON_B1_BASE_URL, k = process.env.CHARON_B1_API_KEY;
      arm = m && u && k ? await runRag('b1', new LiveSavantClient({ baseURL: u, model: m, apiKey: k, actorLabel: `short-context:${m}` }), inputs!) : blocked('b1', 'short-context model not configured (set CHARON_B1_MODEL, CHARON_B1_BASE_URL, CHARON_B1_API_KEY)');
    } else if (['b2', 'b3', 'b4'].includes(s)) {
      if (!backendAvailable().ok) arm = blocked(s, backendAvailable().reason!);
      else { const c = createSavantClient(); arm = s === 'b2' ? await runRag('b2', c, inputs!) : s === 'b3' ? await runB3(c, inputs!) : await runB4(c, inputs!); }
    } else if (s === 'charon') {
      if (!backendAvailable().ok) arm = blocked('charon', backendAvailable().reason!);
      else {
        const t0 = Date.now(); const r = await runPipeline(app, { lib: spec.lib, from: spec.from, to: spec.to, mode: 'migrate' }); corp = r.run.corpora;
        const findings: Finding[] = r.run.risks.filter((x) => x.status !== 'dismissed').map((x) => ({ summary: x.risk.behavior_after, user_refs: x.risk.user_refs, library_refs: x.risk.library_refs }));
        arm = { system: 'charon', status: r.blocked ? 'blocked' : 'ok', blocked_reason: r.blocked, findings, usage: { prompt_tokens: r.run.usageTotals.prompt, cached_tokens: r.run.usageTotals.cached, completion_tokens: r.run.usageTotals.completion, requests: r.run.requests }, wall_ms: Date.now() - t0, cost_usd: r.run.cost(),
          notes: [`patches accepted: ${r.run.patches.filter((p) => p.status === 'accepted').length}/${r.run.patches.length}`] };
      }
    } else arm = blocked(s, 'unknown system');
    const scored = arm.status === 'ok' ? (labelFile.status === 'LABELLED' ? scoreArm(arm.findings, labelFile.labels) : { note: '[measured] labels file is UNLABELLED: recall/precision not computed', reported: arm.findings.length }) : null;
    results.push({ case: spec.id, ...arm, findings: arm.findings.length, citation_validity: corp && arm.status === 'ok' ? citationStats(arm.findings, corp) : null, score: scored });
  }
  const out = { generated_at: new Date().toISOString(), case: spec, label_status: labelFile.status, label_note: labelFile.note, rows: results };
  writeFileSync(join(outDir, 'benchmark-results.json'), JSON.stringify(out, null, 2));
  return out;
}
export { existsSync };
