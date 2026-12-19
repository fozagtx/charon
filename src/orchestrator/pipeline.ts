import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Run, type RunOptions } from './run.js';
import { createSavantClient, backendName, OPENCODE_WINDOW_EST, type SavantClient } from '../savant/client.js';
import { renderReport } from '../report/render.js';
import { BlockedError, RefusalError } from '../util/errors.js';
import { verifyLedger } from '../ledger/verify.js';

export interface PipelineResult { run: Run; reportPath?: string; verified?: boolean; blocked?: string; refused?: string }

/**
 * Drive the whole state machine. Model phases need SUBQ_API_KEY: without it (and without stopAfter) this throws
 * BlockedError BEFORE any run is created (fail fast). No stand-in client exists.
 */
export async function runPipeline(appDir: string, opts: RunOptions, client?: SavantClient): Promise<PipelineResult> {
  const modelNeeded = !opts.stopAfter || !['PACK', 'CORPUS_BUILD', 'BASELINE', 'INTAKE'].includes(opts.stopAfter);
  let c = client ?? null;
  if (modelNeeded) c = c ?? createSavantClient();
  if (modelNeeded && opts.windowTokens === undefined && backendName() === 'opencode') opts = { ...opts, windowTokens: OPENCODE_WINDOW_EST };
  const run = Run.create(appDir, opts, c);
  const stop = (s: string) => opts.stopAfter === s;
  try {
    run.runIntake(); if (stop('INTAKE')) return finishPartial(run, 'INTAKE');
    await run.runBaseline(); if (stop('BASELINE')) return finishPartial(run, 'BASELINE');
    await run.runCorpusBuild(); if (stop('CORPUS_BUILD')) return finishPartial(run, 'CORPUS_BUILD');
    run.runPack(); if (stop('PACK')) return finishPartial(run, 'PACK');
    await run.runDeltaCatalog();
    await run.runImpactMap();
    await run.runEvidenceGate();
    if (run.state === 'EVIDENCE_GATE') await run.runAltNarrative();
    if (run.state === 'ALT_NARRATIVE' && opts.mode === 'migrate') await run.runPatchPlan();
    if (run.state === 'PATCH_PLAN') await run.runSandboxVerify();
    if (run.state === 'ALT_NARRATIVE' || run.state === 'EVIDENCE_GATE' || run.state === 'PATCH_PLAN') run.enterReport();
    const html = renderReport(run);
    const reportPath = join(run.runDir, 'report.html');
    writeFileSync(reportPath, html);
    run.sealWith(html);
    const v = verifyLedger(run.runDir);
    return { run, reportPath, verified: v.ok };
  } catch (e: any) {
    if (e instanceof BlockedError) { run.fail(e.message, 'blocked'); return { run, blocked: e.message }; }
    if (e instanceof RefusalError) { return { run, refused: e.message }; }
    run.fail(String(e?.message ?? e)); throw e;
  }
}

function finishPartial(run: Run, at: string): PipelineResult {
  run.abort(`stopped after ${at} by request (model phases not run)`);
  return { run, verified: verifyLedger(run.runDir).ok };
}
