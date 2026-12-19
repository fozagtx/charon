#!/usr/bin/env node
import { resolve, dirname, join } from 'node:path';
import { existsSync, statSync, copyFileSync } from 'node:fs';
import { runPipeline } from './orchestrator/pipeline.js';
import { verifyLedger } from './ledger/verify.js';
import { loadCorporaFromRun } from './corpus/load.js';
import { doctor } from './sandbox/runner.js';
import { backendAvailable, keyIsSet } from './savant/client.js';
import { BlockedError } from './util/errors.js';
import type { State } from './types.js';

function parse(argv: string[]) {
  const pos: string[] = []; const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const n = argv[i + 1]; if (n !== undefined && !n.startsWith('--')) { flags[k] = n; i++; } else flags[k] = true; } else pos.push(a);
  }
  return { pos, flags };
}

const USAGE = `charon <command>
  analyze <app> --lib <name> --from <v> --to <v> [--window <tokens>] [--skip-baseline] [--stop-after pack]
  migrate <app> --lib <name> --from <v> --to <v> [same flags]
  report  <run_dir> [--html out.html]      copy the sealed report of a run
  verify  <run_dir|ledger.jsonl>           verify hash chain, artifacts, seal, transitions (exit 1 on failure)
  bench   <case.json> [--systems b0,b1,b2,b3,b4,charon] [--out dir]
  probe-context [tokens...] [--out dir]    measure the free OpenCode Savant model's accepted context with a real needle probe
  doctor                                   sandbox (Docker/bwrap) and Savant backend availability
Model phases use the free OpenCode model (opencode/subq-savant-1.4-free) unless SUBQ_API_KEY is set.`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { pos, flags } = parse(rest);
  if (!cmd || cmd === '--help' || cmd === 'help') { console.log(USAGE); return; }

  if (cmd === 'doctor') {
    const d = doctor();
    console.log(JSON.stringify({ ...d, subq_api_key: keyIsSet() ? 'set' : 'not set', savant_backend: backendAvailable(), node: process.version }, null, 2));
    return;
  }
  if (cmd === 'probe-context') {
    const { probeContext } = await import('./savant/probe.js');
    const sizes = pos.map(Number).filter((n) => n > 0);
    await probeContext(sizes.length ? sizes : [100_000, 400_000, 1_000_000], resolve(typeof flags.out === 'string' ? flags.out : '.charon/probe'));
    return;
  }
  if (cmd === 'verify') {
    const t = resolve(pos[0] ?? '.'); const dir = existsSync(t) && statSync(t).isFile() ? dirname(t) : t;
    const r = verifyLedger(dir); const { mismatches } = existsSync(join(dir, 'corpus')) ? loadCorporaFromRun(dir) : { mismatches: [] as string[] };
    if (mismatches.length && r.ok) { console.log(JSON.stringify({ ok: false, first_bad: { reason: `corpus file hash mismatch: ${mismatches[0]}` } }, null, 2)); process.exit(1); }
    console.log(r.ok ? `charon verify: OK (${r.entries} entries, ${r.checked_artifacts} artifacts re-hashed, corpus files re-hashed, transitions legal)` : `charon verify: FAILED at seq ${r.first_bad?.seq} (line ${r.first_bad?.line}): ${r.first_bad?.reason}`);
    process.exit(r.ok ? 0 : 1);
  }
  if (cmd === 'report') {
    const dir = resolve(pos[0] ?? '.'); const src = join(dir, 'report.html');
    if (!existsSync(src)) { console.error('no report.html in run dir (run did not reach REPORT/SEALED)'); process.exit(1); }
    const out = typeof flags.html === 'string' ? resolve(flags.html) : src; if (out !== src) copyFileSync(src, out);
    console.log(out); return;
  }
  if (cmd === 'bench') {
    const { runBenchmark } = await import('../benchmarks/run.js');
    const systems = typeof flags.systems === 'string' ? flags.systems.split(',') : ['b0', 'b1', 'b2', 'b3', 'b4', 'charon'];
    const out = await runBenchmark(resolve(pos[0]), systems, resolve(typeof flags.out === 'string' ? flags.out : '.charon/bench'));
    for (const r of out.rows) console.log(`${r.system}: ${r.status}${r.blocked_reason ? ' (' + r.blocked_reason + ')' : ''} findings=${r.findings}`);
    return;
  }
  if (cmd === 'analyze' || cmd === 'migrate') {
    const app = pos[0]; const lib = flags.lib as string; const from = flags.from as string; const to = flags.to as string;
    if (!app || !lib || !from || !to) { console.error(USAGE); process.exit(2); }
    const stop = typeof flags['stop-after'] === 'string' ? (String(flags['stop-after']).toUpperCase() as State) : undefined;
    try {
      const r = await runPipeline(resolve(app), { lib, from, to, mode: cmd, windowTokens: typeof flags.window === 'string' ? Number(flags.window) : undefined, skipBaseline: !!flags['skip-baseline'], stopAfter: stop });
      const stoppedEarly = stop && r.run.state === 'ABORTED' && !r.refused && !r.blocked;
      console.log(`run: ${r.run.runDir}\nstate: ${stoppedEarly ? `stopped after ${stop} (requested)` : r.run.state}`);
      if (r.refused) { console.error(`REFUSED: ${r.refused}`); process.exit(3); }
      if (r.blocked) { console.error(`BLOCKED: ${r.blocked}`); process.exit(4); }
      if (r.run.pack) console.log(`packed: mode=${r.run.pack.mode} tokens=${r.run.pack.total_tokens} (${r.run.pack.token_count_kind}) exclusions=${r.run.pack.exclusions.length}`);
      if (r.reportPath) console.log(`report: ${r.reportPath}`);
      console.log(`ledger verify: ${r.verified ? 'OK' : 'FAILED'}`);
      process.exit(r.verified ? 0 : 1);
    } catch (e: any) {
      if (e instanceof BlockedError) { console.error(`BLOCKED: ${e.message}`); process.exit(4); }
      throw e;
    }
  }
  console.error(USAGE); process.exit(2);
}
main().catch((e) => { console.error(String(e?.stack ?? e)); process.exit(1); });
