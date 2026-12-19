#!/usr/bin/env node
import { createServer } from 'node:http';
import { writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Run } from '../orchestrator/run.js';
import { createSavantClient, backendAvailable, keyIsSet, OPENCODE_WINDOW_EST } from '../savant/client.js';
import { verifyLedger } from '../ledger/verify.js';
import { renderReport } from '../report/render.js';
import { loadCorporaFromRun } from '../corpus/load.js';
import { verifyRefs } from '../verify/evidenceRefs.js';
import { doctor } from '../sandbox/runner.js';
import { RefusalError, BlockedError } from '../util/errors.js';
import type { EvidenceRef } from '../types.js';

const runs = new Map<string, Run>();
const text = (o: unknown, isError = false) => ({ content: [{ type: 'text' as const, text: typeof o === 'string' ? o : JSON.stringify(o, null, 2) }], ...(isError ? { isError: true } : {}) });

function get(id: string): Run {
  const r = runs.get(id);
  if (!r) throw new Error(`unknown run_id ${id} in this server process (runs live in memory; ledger verify and evidence lookup work on any run directory)`);
  return r;
}

/** Every tool goes through here: refusals and blocks are returned as structured results, never as crashes. */
async function guard(fn: () => Promise<unknown> | unknown) {
  try { return text(await fn()); }
  catch (e: any) {
    if (e instanceof RefusalError) return text({ refused: true, rule: e.rule, message: e.message }, true);
    if (e instanceof BlockedError) return text({ blocked: true, message: e.message }, true);
    return text({ error: String(e?.message ?? e) }, true);
  }
}

const refSchema = z.object({ corpus: z.string(), version: z.string().optional(), path: z.string(), start_line: z.number().int(), end_line: z.number().int(), quote: z.string(), symbol: z.string().optional() });

export function buildServer(): McpServer {
  const s = new McpServer({ name: 'charon-mcp', version: '0.1.0' });
  const rid = { run_id: z.string() };

  s.registerTool('charon_start', { description: 'Create a run (INIT) and run INTAKE: pin the current version from the lockfile. Refuses with R7 if unpinned.', inputSchema: { app: z.string(), lib: z.string(), from: z.string(), to: z.string(), mode: z.enum(['analyze', 'migrate']).default('analyze'), window_tokens: z.number().int().optional() } },
    ({ app, lib, from, to, mode, window_tokens }) => guard(() => {
      const be = backendAvailable(); const client = be.ok ? createSavantClient() : null;
      const run = Run.create(app, { lib, from, to, mode, windowTokens: window_tokens ?? (be.backend === 'opencode' ? OPENCODE_WINDOW_EST : undefined) }, client);
      runs.set(run.runId, run);
      run.runIntake();
      return { ...run.status(), model_phases: client ? `available via ${be.backend}` : `BLOCKED: ${be.reason}` };
    }));

  s.registerTool('charon_status', { description: 'Current state, gate results and next allowed transitions.', inputSchema: rid }, ({ run_id }) => guard(() => get(run_id).status()));
  s.registerTool('charon_baseline', { description: 'BASELINE: build, typecheck, tests, characterization on the old version in the sandbox (plus raw upgrade and codemod baseline in migrate mode).', inputSchema: { ...rid, skip: z.boolean().optional().describe('Record baseline_skipped (sandbox not available). Disables patch verification; stated in the report.') } }, ({ run_id, skip }) => guard(async () => { const r = get(run_id); if (skip) r.opts.skipBaseline = true; await r.runBaseline(); return r.status(); }));
  s.registerTool('charon_build_corpus', { description: 'CORPUS_BUILD: fetch and hash both library versions, compute lib_diff, docs, usage index.', inputSchema: rid }, ({ run_id }) => guard(async () => { const r = get(run_id); await r.runCorpusBuild(); return { ...r.status(), usage_backend: r.usage?.backend, diff: r.diffStats }; }));
  s.registerTool('charon_pack', { description: 'PACK: produce the anchored dual-corpus prompt and token budget (estimated).', inputSchema: rid }, ({ run_id }) => guard(() => { const r = get(run_id); r.runPack(); return { ...r.status(), segments: r.pack!.segments, exclusions: r.pack!.exclusions.length, prompt_sha256: r.pack!.prompt_sha256 }; }));

  const submit = (name: string, desc: string, task: string, runner: (r: Run) => Promise<unknown>) =>
    s.registerTool(name, { description: desc, inputSchema: { ...rid, payload: z.any().optional().describe('Artifact proposed by the host. Omit to have the server ask Savant. Either way it passes the same gates.') } },
      ({ run_id, payload }) => guard(async () => { const r = get(run_id); if (payload !== undefined) r.injected.set(task, payload); await runner(r); return { ...r.status(), gates: r.gates.slice(-12) }; }));
  submit('charon_submit_deltas', 'DELTA_CATALOG: submit (or request) the behavioral-delta catalog; validated against the library corpus.', 'delta_catalog', (r) => r.runDeltaCatalog());
  submit('charon_submit_risks', 'IMPACT_MAP + EVIDENCE_GATE: submit (or request) migration risks; dual-corpus evidence_refs validation and coverage gate G5.', 'impact_map', async (r) => { await r.runImpactMap(); await r.runEvidenceGate(); });
  submit('charon_submit_narrative', 'ALT_NARRATIVE: submit (or request) adversary verdicts with counter-citations; code adjudicates.', 'alternative_narrative', (r) => r.runAltNarrative());
  submit('charon_submit_patch', 'PATCH_PLAN: submit (or request) minimal unified diffs; policy checks R4 and R5 apply.', 'patch_plan', (r) => r.runPatchPlan());

  s.registerTool('charon_verify_patch', { description: 'SANDBOX_VERIFY: apply each patch on a fresh sandbox copy; run build, typecheck, tests, characterization vs baseline; accept, revise (max 2) or reject.', inputSchema: rid },
    ({ run_id }) => guard(async () => { const r = get(run_id); await r.runSandboxVerify(); return { ...r.status(), patches: r.patches.map((p) => ({ id: p.patch.patch_id, status: p.status, reason: p.reason })) }; }));

  s.registerTool('charon_get_evidence', { description: 'Fetch the exact anchored lines for a ref from either corpus (reloads persisted corpora; checks file hashes).', inputSchema: { run_dir: z.string(), ref: refSchema } },
    ({ run_dir, ref }) => guard(() => {
      const { corpora, mismatches } = loadCorporaFromRun(resolve(run_dir));
      const res = verifyRefs([ref as EvidenceRef], corpora);
      const f = corpora.get(ref.corpus, ref.version)?.files.get(ref.path);
      return { verified: res.errors.length === 0, errors: res.errors, relocations: res.relocations, hash_mismatches: mismatches,
        lines: f ? f.lines.slice(Math.max(0, ref.start_line - 1), ref.end_line).map((t, i) => `${ref.start_line + i}| ${t}`) : [] };
    }));

  s.registerTool('charon_report', { description: 'REPORT + SEAL: render the HTML report, write it to the run directory and seal the ledger.', inputSchema: { ...rid, out: z.string().optional() } },
    ({ run_id, out }) => guard(() => {
      const r = get(run_id); r.enterReport();
      const html = renderReport(r); const path = out ? resolve(out) : join(r.runDir, 'report.html');
      writeFileSync(path, html); r.sealWith(html);
      return { report: path, ...verifyLedger(r.runDir) };
    }));

  s.registerTool('charon_ledger_verify', { description: 'Verify the hash chain, artifact hashes, seal and legal transitions of a run directory. Reports the first bad record.', inputSchema: { run_dir: z.string() } },
    ({ run_dir }) => guard(() => { const d = resolve(run_dir); if (!existsSync(d)) throw new Error('run_dir not found'); return verifyLedger(d); }));

  s.registerTool('charon_doctor', { description: 'Report whether the real sandbox (Docker daemon / bubblewrap) and SUBQ_API_KEY are available. Never prints the key.', inputSchema: {} },
    () => guard(() => ({ ...doctor(), subq_api_key: keyIsSet() ? 'set' : 'not set', savant_backend: backendAvailable() })));
  return s;
}

async function main() {
  const args = process.argv.slice(2);
  const hi = args.indexOf('--http');
  if (hi >= 0) {
    const port = Number(args[hi + 1] ?? 8787);
    const srv = createServer(async (req, res) => {
      const server = buildServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    });
    srv.listen(port, '127.0.0.1', () => process.stderr.write(`charon-mcp streamable HTTP on 127.0.0.1:${port}\n`));
    return;
  }
  await buildServer().connect(new StdioServerTransport());
}
if (process.argv[1] && /server\.js$/.test(process.argv[1])) main().catch((e) => { process.stderr.write(String(e) + '\n'); process.exit(1); });
