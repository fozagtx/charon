import { join } from 'node:path';
import { ensureDir } from '../src/util/fsx.js';
import { Sandbox } from '../src/sandbox/runner.js';
import { SandboxWorkflow } from '../src/sandbox/workflow.js';
import { loadConfig } from '../src/config.js';
import { resolveLockedVersion } from '../src/intake/intake.js';
import { blocked, type ArmResult, type Finding } from './common.js';
import { BlockedError } from '../src/util/errors.js';

/** B0: official codemod (if the app config names one) + build + tests on the upgraded tree. Findings = user file:line locations in failure output. */
export async function runB0(app: string, lib: string, from: string, to: string, work: string): Promise<ArmResult> {
  const t0 = Date.now();
  try {
    const eco = resolveLockedVersion(app, lib)?.eco ?? 'npm'; const cfg = loadConfig(app, eco);
    const sb = Sandbox.create(cfg.sandbox.image); sb.prepare();
    ensureDir(work);
    const wf = new SandboxWorkflow(sb, cfg, lib, from, to);
    const r = cfg.codemod ? await wf.codemodBaseline(app, work) : await wf.rawUpgrade(app, work);
    const stage = r.stage; const findings: Finding[] = [];
    const log = stage.steps.filter((s) => !s.ok).map((s) => s.log).join('\n');
    const re = /((?:src|lib|app)\/[\w./-]+\.(?:js|mjs|ts|py)):(\d+)/g; let m: RegExpExecArray | null; const seen = new Set<string>();
    while ((m = re.exec(log))) { const k = `${m[1]}:${m[2]}`; if (seen.has(k)) continue; seen.add(k); findings.push({ summary: `location named in build/test failure output`, user_refs: [{ corpus: 'user_repo', path: m[1], start_line: +m[2], end_line: +m[2], quote: '(not a model citation)' }], library_refs: [] }); }
    return { system: 'b0', status: 'ok', findings, usage: { prompt_tokens: 0, cached_tokens: 0, completion_tokens: 0, requests: 0 }, wall_ms: Date.now() - t0, cost_usd: 0,
      notes: [`${cfg.codemod ? 'codemod' : 'no official codemod configured: raw upgrade'}; build/test ok=${stage.ok}; tests ${stage.tests?.passed} pass/${stage.tests?.failed} fail`] };
  } catch (e: any) { if (e instanceof BlockedError) return blocked('b0', e.message); throw e; }
}
export { join };
