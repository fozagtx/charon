import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Ledger } from '../ledger/ledger.js';
import { isLegal, nextAllowed, TERMINAL } from './stateMachine.js';
import * as G from './gates.js';
import { intake, loadUserCorpus, type IntakeResult } from '../intake/intake.js';
import { loadConfig, type AppConfig } from '../config.js';
import { fetchLibraryDir, loadLibraryCorpora, buildDocsCorpus } from '../corpus/fetchLibrary.js';
import { buildLibDiff, type DiffStats } from '../corpus/diff.js';
import { buildUsageIndex } from '../corpus/usageIndex.js';
import { buildPack, type PackResult } from '../corpus/pack.js';
import { Corpora, makeCorpus, renderCorpus, type Corpus } from '../corpus/corpus.js';
import { systemPrompt, TASK, PROMPT_VERSION } from '../savant/prompts/index.js';
import { parseModelJson } from '../savant/parse.js';
import { type SavantClient, type ChatMessage } from '../savant/client.js';
import { DeltaCatalogOut, ImpactMapOut, NarrativeOut, PatchNarrativeOut, PatchPlanOut } from '../mcp/schemas/index.js';
import { verifyDelta, verifyRisk, verifyPatchRefs, verifyRefs } from '../verify/evidenceRefs.js';
import { computeCoverage, type Unaffected } from '../verify/coverage.js';
import { adjudicate, type Adjudication } from '../verify/adjudicate.js';
import { checkPatchPolicy } from '../patch/policy.js';
import { applyDiff } from '../patch/apply.js';
import { Sandbox } from '../sandbox/runner.js';
import { SandboxWorkflow, type StageResult } from '../sandbox/workflow.js';
import { compareTests, compareProbes } from '../sandbox/compare.js';
import { RefusalError, BlockedError } from '../util/errors.js';
import { sha256, canonicalJson } from '../util/hash.js';
import { ensureDir } from '../util/fsx.js';
import { costUsd } from '../util/tokens.js';
import type { BehaviorDelta, MigrationRisk, PatchProposal, RefError, RiskStatus, State, UsageIndex, Usage } from '../types.js';

export interface RunOptions {
  lib: string; from: string; to: string; mode: 'analyze' | 'migrate';
  windowTokens?: number; skipBaseline?: boolean; cacheDir?: string; stopAfter?: State;
}
export interface RiskRecord { risk: MigrationRisk; status: RiskStatus; adjudication?: Adjudication; group: string }
export interface PatchRecord {
  patch: PatchProposal; group: string; status: 'proposed' | 'accepted' | 'rejected' | 'manual' | 'flagged'; revisions: number; reason?: string;
  attempts: { n: number; outcome: string; detail: unknown }[]; violations?: unknown[];
}
export interface GateLog { phase: string; gate: string; ok: boolean; detail: string }

const TOOL_VERSION = '0.1.0';

export class Run {
  runId: string; runDir: string; ledger: Ledger; state: State = 'INIT';
  appDir!: string; cfg!: AppConfig; intakeRes?: IntakeResult;
  corpora = new Corpora(); user?: Corpus; libOld?: Corpus; libNew?: Corpus; diffCorpus?: Corpus; diffStats?: DiffStats; usage?: UsageIndex;
  pack?: PackResult; baseline?: { install: unknown; stage: StageResult } ; raw?: StageResult; codemod?: StageResult;
  deltas: { delta: BehaviorDelta; status: 'accepted' | 'needs_review' | 'rejected'; errors?: RefError[]; note?: string }[] = [];
  risks: RiskRecord[] = []; rejectedRisks: { risk: any; errors: RefError[] }[] = []; unaffected: Unaffected[] = [];
  coverage?: { total: number; covered: number; uncovered: number; gaps: unknown[] };
  patches: PatchRecord[] = []; gates: GateLog[] = []; finalSandbox?: unknown; postPatch?: unknown;
  convs = new Map<string, ChatMessage[]>(); client: SavantClient | null = null; usageTotals = { prompt: 0, cached: 0, completion: 0, calls: 0 };
  /** Payloads submitted by an MCP host (instead of the server-side Savant call); validated by the same gates. */
  injected = new Map<string, unknown>();
  system = '';
  requests = 0; notes: string[] = []; sandboxKind?: string; limitations: string[] = [];

  private constructor(public opts: RunOptions, runDir: string, runId: string) {
    this.runDir = runDir; this.runId = runId; this.ledger = new Ledger(runDir, runId);
  }

  /** INIT: create the run and write the ledger genesis entry. */
  static create(appDir: string, opts: RunOptions, client: SavantClient | null): Run {
    const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + randomBytes(3).toString('hex');
    const dir = join(resolve(appDir), '.charon', 'runs', runId);
    ensureDir(dir);
    const r = new Run(opts, dir, runId);
    r.appDir = resolve(appDir); r.client = client;
    r.ledger.append({
      state_from: 'INIT', state_to: 'INIT', event: 'genesis', actor: 'orchestrator',
      payload: { tool: 'charon', version: TOOL_VERSION, node: process.version, prompts: PROMPT_VERSION, opts, config_hash: null },
      artifacts: [{ name: 'run-config.json', content: JSON.stringify({ tool: 'charon', version: TOOL_VERSION, node: process.version, prompts: PROMPT_VERSION, opts, model: client?.actor ?? null }, null, 2) }],
    });
    return r;
  }

  // ---------- state helpers ----------
  private log(event: string, payload?: unknown, extra: { artifacts?: { name: string; content: string }[]; usage?: Usage; actor?: string } = {}) {
    return this.ledger.append({ state_from: this.state, state_to: this.state, event, actor: extra.actor ?? 'orchestrator', payload, artifacts: extra.artifacts, usage: extra.usage });
  }
  private go(to: State, event: string, payload?: unknown, artifacts?: { name: string; content: string }[], actor = 'orchestrator') {
    if (!isLegal(this.state, to) || this.state === to) throw new RefusalError('R10', `illegal transition ${this.state} -> ${to}`);
    this.ledger.append({ state_from: this.state, state_to: to, event, actor, payload, artifacts });
    this.state = to; this.persist();
  }
  /** R10: refuse and log a phase requested out of order. */
  private need(...allowed: State[]) {
    if (!allowed.includes(this.state)) {
      this.log('illegal_transition_refused', { requested_from: allowed, current: this.state, rule: 'R10' });
      throw new RefusalError('R10', `phase requires state ${allowed.join('|')} but run is in ${this.state}; next allowed: ${nextAllowed(this.state).join(', ') || 'none'}`);
    }
  }
  private gate(phase: string, g: G.GateResult) { this.gates.push({ phase, gate: g.gate, ok: g.ok, detail: g.detail }); }
  fail(reason: string, event = 'failed') {
    if (TERMINAL.includes(this.state)) return;
    this.ledger.append({ state_from: this.state, state_to: 'FAILED', event, actor: 'orchestrator', payload: { reason } });
    this.state = 'FAILED'; this.notes.push(reason); this.persist();
  }
  abort(reason: string) {
    if (TERMINAL.includes(this.state)) return;
    this.ledger.append({ state_from: this.state, state_to: 'ABORTED', event: 'aborted', actor: 'orchestrator', payload: { reason } });
    this.state = 'ABORTED'; this.persist();
  }
  status() {
    return { run_id: this.runId, state: this.state, next_allowed: nextAllowed(this.state), gates: this.gates, mode: this.pack?.mode ?? null, tokens: this.pack?.total_tokens ?? null,
      deltas: this.deltas.length, risks: this.risks.length, patches: this.patches.length, ledger_entries: this.ledger.lastSeq };
  }
  persist() {
    try {
      writeFileSync(join(this.runDir, 'run.json'), JSON.stringify({ run_id: this.runId, app: this.appDir, opts: this.opts, state: this.state, intake: this.intakeRes, sandbox: this.sandboxKind,
        pack: this.pack ? { mode: this.pack.mode, total_tokens: this.pack.total_tokens, token_count_kind: this.pack.token_count_kind, segments: this.pack.segments, exclusions: this.pack.exclusions, prompt_sha256: this.pack.prompt_sha256, partitions: this.pack.partitions.length, limitations: this.pack.limitations } : null,
        usage: this.usageTotals, cost_usd: this.cost(), notes: this.notes }, null, 2));
    } catch { /* best effort convenience file; the ledger is the record */ }
  }
  cost() { return costUsd({ prompt_tokens: this.usageTotals.prompt, cached_tokens: this.usageTotals.cached, completion_tokens: this.usageTotals.completion }); }

  // ---------- phases ----------
  runIntake() {
    this.need('INIT');
    try {
      this.cfg = (this.cfg ?? undefined) as any;
      const res = intake(this.appDir, this.opts.lib, this.opts.from, this.opts.to);
      this.intakeRes = res; this.cfg = loadConfig(this.appDir, res.ecosystem);
      this.go('INTAKE', 'intake_ok', res, [{ name: 'intake.json', content: JSON.stringify(res, null, 2) }]);
    } catch (e: any) {
      if (e instanceof RefusalError) { this.log('refusal', { rule: e.rule, message: e.message }); this.fail(e.message, 'refused_' + e.rule); }
      throw e;
    }
  }

  async runBaseline() {
    this.need('INTAKE');
    if (this.opts.skipBaseline) {
      this.go('BASELINE', 'baseline_skipped', { reason: 'skipBaseline option' }); this.limitations.push('Baseline skipped: no sandbox comparison is possible; patches cannot be verified (G8).'); return;
    }
    let sb: Sandbox;
    try { sb = Sandbox.create(this.cfg.sandbox.image); sb.prepare(); } catch (e: any) {
      this.log('blocked', { phase: 'BASELINE', reason: e.message }); this.fail(`BASELINE blocked: ${e.message}`, 'blocked'); throw e;
    }
    this.sandboxKind = sb.kind;
    const wf = new SandboxWorkflow(sb, this.cfg, this.opts.lib, this.opts.from, this.opts.to);
    const work = join(this.runDir, 'sandbox'); ensureDir(work);
    const b = await wf.baseline(this.appDir, work);
    this.baseline = b;
    const logs = [b.install, ...b.stage.steps].map((s: any) => ({ name: `baseline-${s.name}.log`, content: s.log }));
    this.go('BASELINE', 'baseline_recorded', { sandbox: sb.kind, steps: [b.install, ...b.stage.steps].map((s: any) => ({ name: s.name, ok: s.ok, skipped: s.skipped, code: s.code })), tests: b.stage.tests && { passed: b.stage.tests.passed, failed: b.stage.tests.failed }, probes: Object.keys(b.stage.probes).length },
      [...logs, { name: 'baseline-snapshot.json', content: JSON.stringify({ tests: b.stage.tests, probes: b.stage.probes }, null, 2) }]);
    if (!(b.install as any).ok) this.notes.push('baseline install failed; downstream comparison is unreliable');
    // RAW UPGRADE and CODEMOD BASELINE are recorded as in-state events (state stays BASELINE; they precede corpus build).
    if (this.opts.mode === 'migrate') {
      const raw = await wf.rawUpgrade(this.appDir, work); this.raw = raw.stage;
      this.log('raw_upgrade_recorded', { steps: raw.stage.steps.map((s) => ({ name: s.name, ok: s.ok, code: s.code })), tests: raw.stage.tests && { passed: raw.stage.tests.passed, failed: raw.stage.tests.failed }, probes_differing: compareProbes(b.stage.probes, null, raw.stage.probes, []).differs_from_old },
        { artifacts: [...raw.install, ...raw.stage.steps].map((s) => ({ name: `raw-${s.name}.log`, content: s.log })).concat([{ name: 'raw-snapshot.json', content: JSON.stringify({ tests: raw.stage.tests, probes: raw.stage.probes }, null, 2) }]) });
      if (this.cfg.codemod) {
        const cm = await wf.codemodBaseline(this.appDir, work); this.codemod = cm.stage;
        this.log('codemod_baseline_recorded', { codemod_ok: cm.codemod.ok, tests: cm.stage.tests && { passed: cm.stage.tests.passed, failed: cm.stage.tests.failed }, probes_differing: compareProbes(b.stage.probes, null, cm.stage.probes, []).differs_from_old },
          { artifacts: [cm.codemod, ...cm.stage.steps].map((s) => ({ name: `codemod-${s.name}.log`, content: s.log })) });
      }
    }
  }

  async runCorpusBuild() {
    this.need('BASELINE');
    const { lib, from, to } = this.opts; const eco = this.intakeRes!.ecosystem;
    const cache = this.opts.cacheDir ?? join(this.appDir, '.charon', 'cache');
    ensureDir(cache);
    const [oldDir, newDir] = [await fetchLibraryDir(eco, lib, from, cache), await fetchLibraryDir(eco, lib, to, cache)];
    const o = loadLibraryCorpora(oldDir, from, 'lib_old'); const n = loadLibraryCorpora(newDir, to, 'lib_new');
    const docs = buildDocsCorpus(o.docs, n.docs, from, to);
    const { corpus: diff, stats } = buildLibDiff(o.src, n.src);
    const u = loadUserCorpus(this.appDir, this.intakeRes!.commit);
    const usage = await buildUsageIndex(u.corpus, lib, diff);
    this.user = u.corpus; this.libOld = o.src; this.libNew = n.src; this.diffCorpus = diff; this.diffStats = stats; this.usage = usage;
    let dep: Corpus | undefined;
    for (const d of this.cfg.coupledDeps ?? []) {
      const dd = loadLibraryCorpora(await fetchLibraryDir(eco, d.name, d.to, cache), d.to, 'lib_new');
      dep = makeCorpus('dep_internals', undefined, [...(dep?.files.values() ?? [])].map((f) => [f.path, f.text] as [string, string]).concat([...dd.src.files.values()].map((f) => [`${d.name}@${d.to}/${f.path}`, f.text] as [string, string])));
    }
    (this as any)._docs = docs; (this as any)._dep = dep;
    const manifest = [this.user, this.libOld, this.libNew, diff, docs, ...(dep ? [dep] : [])].map((c) => ({
      corpus: c.name, version: c.version, files: [...c.files.values()].map((f) => ({ path: f.path, sha256: f.sha256, lines: f.lineCount })),
    }));
    // Persist corpora so evidence can be re-fetched later and artifact hashes verified.
    for (const c of [this.user, this.libOld, this.libNew, diff, docs, ...(dep ? [dep] : [])]) {
      const base = join(this.runDir, 'corpus', `${c.name}${c.version ? '@' + c.version : ''}`);
      for (const f of c.files.values()) { const p = join(base, f.path); ensureDir(dirname(p)); writeFileSync(p, f.text); }
    }
    this.go('CORPUS_BUILD', 'corpus_built', { diff: stats, usage_backend: usage.backend, user_skipped: u.skipped.length, lib_skipped: o.skipped.length + n.skipped.length },
      [{ name: 'corpus-manifest.json', content: JSON.stringify({ lib, from, to, user_commit: this.intakeRes!.commit, corpora: manifest, skipped: { user: u.skipped, lib_old: o.skipped, lib_new: n.skipped } }, null, 2) },
       { name: 'usage-index.json', content: JSON.stringify(usage, null, 2) }, { name: 'lib-diff-stats.json', content: JSON.stringify(stats, null, 2) }]);
  }

  runPack() {
    this.need('CORPUS_BUILD');
    const { lib, from, to } = this.opts;
    const sysP = systemPrompt(lib, from, to);
    const b = this.baseline?.stage;
    const baselineSummary = b ? `old version ${lib}@${from}: ${b.steps.map((s) => `${s.name}=${s.skipped ? 'n/a' : s.ok ? 'ok' : 'FAIL'}`).join(' ')}; tests passed=${b.tests?.passed} failed=${b.tests?.failed}; characterization probes=${Object.keys(b.probes).length}` : 'baseline not recorded';
    this.pack = buildPack({ system: sysP, user: this.user!, docs: (this as any)._docs, diff: this.diffCorpus!, diffStats: this.diffStats!, libOld: this.libOld!, libNew: this.libNew!, dep: (this as any)._dep,
      usage: this.usage!, baselineSummary, libName: lib, from, to, commit: this.intakeRes!.commit, windowTokens: this.opts.windowTokens });
    this.corpora = this.pack.corpora;
    if (this.pack.limitations.length) this.limitations.push(...this.pack.limitations);
    this.system = sysP;
    this.go('PACK', 'packed', { mode: this.pack.mode, total_tokens: this.pack.total_tokens, token_count_kind: this.pack.token_count_kind, window: this.pack.window, prompt_sha256: this.pack.prompt_sha256 },
      [{ name: 'packed-prompt.txt', content: sysP + '\n\n' + this.pack.prefixText },
       { name: 'pack-manifest.json', content: JSON.stringify({ mode: this.pack.mode, token_count_kind: this.pack.token_count_kind, window: this.pack.window, total_tokens: this.pack.total_tokens, segments: this.pack.segments, exclusions: this.pack.exclusions, partitions: this.pack.partitions.length, prompt_sha256: this.pack.prompt_sha256, limitations: this.pack.limitations }, null, 2) }]);
  }

  // ---------- model calls ----------
  private async ask<T>(groupKey: string, firstMessage: () => string, task: string, userText: string, schema: any, eventLabel: string): Promise<{ value: T; raw: string }> {
    const inj = this.injected.get(task);
    if (inj !== undefined) {
      this.injected.delete(task);
      const raw = JSON.stringify(inj); const p = parseModelJson<T>(raw, schema);
      this.log(`external_submission:${eventLabel}`, { task }, { actor: 'host', artifacts: [{ name: `${eventLabel}.external.json`, content: raw }] });
      if (!p.ok) throw new Error(`submitted payload for ${task} failed schema validation (G1): ${p.errors.join('; ')}`);
      return { value: p.value, raw };
    }
    if (!this.client) throw new BlockedError('no Savant backend available (set SAVANT_BACKEND=opencode with the opencode CLI installed, or SUBQ_API_KEY for the direct API)');
    const sys = this.system;
    let conv = this.convs.get(groupKey);
    if (!conv) { conv = [{ role: 'system', content: sys }]; this.convs.set(groupKey, conv); conv.push({ role: 'user', content: firstMessage() + '\n\n' + userText }); }
    else conv.push({ role: 'user', content: userText });
    let lastErr: string[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      this.requests++;
      const res = await this.client.complete({ messages: conv, schema, task });
      this.usageTotals.prompt += res.usage.prompt_tokens; this.usageTotals.cached += res.usage.cached_tokens ?? 0; this.usageTotals.completion += res.usage.completion_tokens; this.usageTotals.calls++;
      this.log(`model_call:${eventLabel}`, { task, attempt, latency_ms: res.latency_ms, group: groupKey }, { actor: this.client.actor, usage: res.usage, artifacts: [{ name: `${eventLabel}.response.${attempt}.txt`, content: res.content }] });
      const p = parseModelJson<T>(res.content, schema);
      conv.push({ role: 'assistant', content: res.content });
      if (p.ok) return { value: p.value, raw: res.content };
      lastErr = p.errors;
      this.log('parse_rejected', { task, errors: lastErr });
      conv.push({ role: 'user', content: `Your response was rejected by the strict parser: ${lastErr.join('; ')}. Respond again with ONE valid JSON object matching the schema, nothing else.` });
    }
    throw new Error(`Savant output for ${task} failed strict parsing after 3 attempts: ${lastErr.join('; ')}`);
  }
  private groups(): { key: string; first: () => string }[] {
    if (this.pack!.mode === 'single') return [{ key: 'main', first: () => this.pack!.prefixText }];
    return this.pack!.partitions.map((paths, i) => ({ key: `part${i + 1}`, first: () => this.pack!.renderPartition(paths) }));
  }

  async runDeltaCatalog() {
    this.need('PACK');
    this.go('DELTA_CATALOG', 'delta_catalog_started');
    const lib = this.pack!.mode === 'single' ? { key: 'main', first: () => this.pack!.prefixText } : { key: 'lib', first: () => this.pack!.libraryOnlyText };
    const { value, raw } = await this.ask<{ deltas: BehaviorDelta[] }>(lib.key, lib.first, 'delta_catalog', TASK.delta_catalog, DeltaCatalogOut, 'delta_catalog');
    const seen = new Set<string>(); const rejected: unknown[] = []; const accepted: BehaviorDelta[] = [];
    for (const d of value.deltas) {
      if (seen.has(d.delta_id)) { this.deltas.push({ delta: d, status: 'rejected', errors: [{ code: 'UNKNOWN_DELTA', rule: 'R1', message: 'duplicate delta_id' }] }); continue; }
      seen.add(d.delta_id);
      const r = verifyDelta(d, this.corpora);
      this.deltas.push({ delta: r.item, status: r.status, errors: r.errors, note: (r as any).note });
      this.gate('DELTA_CATALOG', G.gateCitation(r.errors));
      if (r.status === 'accepted') accepted.push(r.item); else rejected.push({ delta: d, status: r.status, errors: r.errors, note: (r as any).note });
    }
    this.log('deltas_verified', { accepted: accepted.length, held_or_rejected: rejected.length, relocations: 0 }, { artifacts: [
      { name: 'deltas.raw.json', content: raw }, { name: 'deltas.accepted.json', content: JSON.stringify(accepted, null, 2) }, { name: 'deltas.rejected.json', content: JSON.stringify(rejected, null, 2) }] });
  }

  private acceptedDeltaIds() { return new Set(this.deltas.filter((d) => d.status === 'accepted').map((d) => d.delta.delta_id)); }

  async runImpactMap() {
    this.need('DELTA_CATALOG');
    this.go('IMPACT_MAP', 'impact_map_started');
    const ids = [...this.acceptedDeltaIds()];
    const raws: unknown[] = []; this.submitted = [];
    if (ids.length) {
      const catalog = JSON.stringify(this.deltas.filter((d) => d.status === 'accepted').map((d) => d.delta));
      for (const g of this.groups()) {
        const text = TASK.impact_map(ids) + (this.pack!.mode === 'hierarchical' ? `\nACCEPTED DELTA CATALOG (derived from the library side):\n${catalog}` : '');
        const { value } = await this.ask<{ risks: MigrationRisk[]; unaffected?: Unaffected[] }>(g.key, g.first, 'impact_map', text, ImpactMapOut, `impact_map.${g.key}`);
        for (const r of value.risks) { if (this.pack!.mode === 'hierarchical') r.risk_id = `${g.key}-${r.risk_id}`; this.submitted.push({ risk: r, group: g.key }); }
        this.unaffected.push(...(value.unaffected ?? [])); raws.push({ group: g.key, ...value });
      }
    } else this.log('impact_map_skipped', { reason: 'no accepted deltas' });
    this.go('EVIDENCE_GATE', 'risks_submitted', { count: this.submitted.length }, [{ name: 'risks.raw.json', content: JSON.stringify(raws, null, 2) }], this.client?.actor ?? 'savant');
  }
  private submitted: { risk: MigrationRisk; group: string }[] = [];

  private verifySubmitted(items: { risk: MigrationRisk; group: string }[]) {
    const rejected: { risk: any; errors: RefError[] }[] = []; const dIds = this.acceptedDeltaIds(); const reloc: unknown[] = [];
    for (const it of items) {
      if (this.risks.some((r) => r.risk.risk_id === it.risk.risk_id)) { rejected.push({ risk: it.risk, errors: [{ code: 'UNKNOWN_DELTA', rule: 'R1', message: `duplicate risk_id ${it.risk.risk_id}` }] }); continue; }
      const r = verifyRisk(it.risk, dIds, this.corpora);
      this.gate('EVIDENCE_GATE', G.gateCitation(r.errors)); this.gate('EVIDENCE_GATE', G.gateDual(r.errors)); this.gate('EVIDENCE_GATE', G.gateDelta(r.errors));
      if (r.ok) { this.risks.push({ risk: r.item, status: 'unreviewed', group: it.group }); if (r.relocations.length) reloc.push({ risk_id: it.risk.risk_id, relocations: r.relocations }); }
      else rejected.push({ risk: it.risk, errors: r.errors });
    }
    return { rejected, reloc };
  }

  /** EVIDENCE_GATE: deterministic verification, coverage (G5), at most ONE re-ask (fixable citation errors and uncovered usages together). */
  async runEvidenceGate() {
    this.need('EVIDENCE_GATE');
    let { rejected, reloc } = this.verifySubmitted(this.submitted);
    const cov = () => computeCoverage(this.usage!, this.risks.map((r) => r.risk), this.unaffected);
    let c = this.acceptedDeltaIds().size ? cov() : { total: 0, covered: 0, uncovered: [], unaffected_marked: 0 };
    const fixable = rejected.filter((x) => x.errors.every((e) => e.rule === 'R1' || e.rule === 'R2') && !x.errors.some((e) => e.message.startsWith('duplicate')));
    this.log('gate_result', { accepted: this.risks.length, rejected: rejected.length, coverage: { total: c.total, covered: c.covered }, relocations: reloc }, { artifacts: [{ name: 'risks.rejected.pass1.json', content: JSON.stringify(rejected, null, 2) }] });
    if ((fixable.length || c.uncovered.length) && this.client) {
      this.go('IMPACT_MAP', 'reask', { fixable: fixable.length, uncovered: c.uncovered.length });
      const text = TASK.impact_reask(fixable.map((f) => ({ id: f.risk.risk_id, errors: f.errors })), c.uncovered.map((u) => ({ path: u.path, line: u.line, symbol: u.symbol, text: u.text })));
      const gk = this.groups()[0].key; const g = this.groups()[0];
      const { value } = await this.ask<{ risks: MigrationRisk[]; unaffected?: Unaffected[] }>(gk, g.first, 'impact_map', text, ImpactMapOut, 'impact_map.reask');
      this.unaffected.push(...(value.unaffected ?? []));
      const fixedIds = new Set(fixable.map((f) => f.risk.risk_id));
      const items = value.risks.map((r) => ({ risk: r, group: gk }));
      this.go('EVIDENCE_GATE', 'risks_resubmitted', { count: items.length }, [{ name: 'risks.reask.raw.json', content: JSON.stringify(value, null, 2) }], this.client.actor);
      const second = this.verifySubmitted(items);
      rejected = rejected.filter((x) => !fixedIds.has(x.risk.risk_id) || second.rejected.some((s) => s.risk.risk_id === x.risk.risk_id)).concat(second.rejected.filter((s) => !rejected.some((x) => x.risk.risk_id === s.risk.risk_id)));
      reloc = reloc.concat(second.reloc);
      c = cov();
    }
    this.rejectedRisks = rejected;
    this.coverage = { total: c.total, covered: c.covered, uncovered: c.uncovered.length, gaps: c.uncovered };
    this.gate('EVIDENCE_GATE', G.gateCoverage(c.uncovered.length, c.total));
    this.log('evidence_gate_final', { accepted: this.risks.length, rejected: rejected.length, coverage: this.coverage }, { artifacts: [
      { name: 'risks.accepted.json', content: JSON.stringify(this.risks.map((r) => r.risk), null, 2) }, { name: 'risks.rejected.json', content: JSON.stringify(rejected, null, 2) },
      { name: 'coverage.json', content: JSON.stringify({ ...this.coverage, unaffected: this.unaffected }, null, 2) }] });
    if (!this.risks.length) { this.go('REPORT', 'no_accepted_risks'); return; }
  }

  async runAltNarrative() {
    this.need('EVIDENCE_GATE');
    this.go('ALT_NARRATIVE', 'alt_narrative_started');
    const all: Adjudication[] = []; const raws: unknown[] = [];
    for (const g of this.groups()) {
      const rs = this.risks.filter((r) => r.group === g.key); if (!rs.length) continue;
      const { value } = await this.ask<{ verdicts: any[] }>(g.key, g.first, 'alternative_narrative', TASK.narrative(rs.map((r) => r.risk)), NarrativeOut, `narrative.${g.key}`);
      raws.push(value);
      const adj = adjudicate(rs.map((r) => r.risk), value.verdicts, this.corpora);
      for (const a of adj) { const rec = this.risks.find((r) => r.risk.risk_id === a.risk_id)!; rec.status = a.status; rec.adjudication = a; }
      all.push(...adj);
    }
    this.gate('ALT_NARRATIVE', G.gateAdversary(this.risks.filter((r) => r.status === 'unreviewed').length));
    this.log('adjudicated', { confirmed: all.filter((a) => a.status === 'confirmed').length, dismissed: all.filter((a) => a.status === 'dismissed').length, needs_review: all.filter((a) => a.status === 'needs_review').length },
      { artifacts: [{ name: 'narrative.raw.json', content: JSON.stringify(raws, null, 2) }, { name: 'adjudication.json', content: JSON.stringify(all, null, 2) }] });
    if (this.opts.mode === 'analyze' || !this.risks.some((r) => r.status === 'confirmed')) this.go('REPORT', this.opts.mode === 'analyze' ? 'analyze_mode_no_patching' : 'nothing_to_patch');
  }

  private validatePatch(p: PatchProposal, confirmed: Set<string>): { ok: boolean; errors: RefError[]; violations: unknown[]; reason?: string; item: PatchProposal } {
    const rr = verifyPatchRefs(p, confirmed, this.corpora);
    this.gate('PATCH_PLAN', G.gateCitation(rr.errors)); this.gate('PATCH_PLAN', G.gateDual(rr.errors));
    const item = rr.item as PatchProposal;
    const cited = new Set([...item.user_refs, ...(item.consumer_refs ?? [])].filter((r) => r.corpus === 'user_repo').map((r) => r.path));
    const consumerPaths = new Set((item.consumer_refs ?? []).filter((r) => r.corpus === 'user_repo').map((r) => r.path));
    const viol = checkPatchPolicy(item, { repoFiles: new Set(this.user!.files.keys()), citedPaths: cited, consumerPaths, extraTestPatterns: (this.cfg.extraTestPatterns ?? []).map((s) => new RegExp(s)) });
    this.gate('PATCH_PLAN', G.gatePolicy(viol.length));
    let reason: string | undefined;
    if (rr.errors.length) reason = 'citation/grounding: ' + rr.errors.map((e) => e.code).join(',');
    else if (viol.length) reason = viol.map((v) => `${v.rule}:${v.message}${v.path ? ' (' + v.path + ')' : ''}`).join('; ');
    else {
      const ap = applyDiff(item.diff, (path) => this.user!.files.get(path)?.text ?? null);
      if (!ap.ok) reason = `diff does not apply: ${ap.error}`;
    }
    return { ok: !reason, errors: rr.errors, violations: viol, reason, item };
  }

  async runPatchPlan() {
    this.need('ALT_NARRATIVE');
    this.go('PATCH_PLAN', 'patch_plan_started');
    const confirmedIds = new Set(this.risks.filter((r) => r.status === 'confirmed').map((r) => r.risk.risk_id));
    const raws: unknown[] = [];
    for (const g of this.groups()) {
      const rs = this.risks.filter((r) => r.group === g.key && r.status === 'confirmed'); if (!rs.length) continue;
      const { value } = await this.ask<{ patches: PatchProposal[] }>(g.key, g.first, 'patch_plan', TASK.patch_plan(rs.map((r) => r.risk)), PatchPlanOut, `patch_plan.${g.key}`);
      raws.push(value);
      for (const p of value.patches) {
        if (this.patches.some((x) => x.patch.patch_id === p.patch_id)) continue;
        const v = this.validatePatch(p, confirmedIds);
        this.patches.push({ patch: v.item, group: g.key, status: v.ok ? 'proposed' : 'rejected', revisions: 0, reason: v.reason, attempts: [], violations: v.violations });
        if (!v.ok) this.log('patch_refused', { patch_id: p.patch_id, reason: v.reason, violations: v.violations, errors: v.errors }, { artifacts: [{ name: `patch-${p.patch_id}.refused.diff`, content: p.diff }] });
      }
    }
    // adversary on the surviving proposals
    for (const g of this.groups()) {
      const ps = this.patches.filter((p) => p.group === g.key && p.status === 'proposed'); if (!ps.length) continue;
      const { value } = await this.ask<{ verdicts: any[] }>(g.key, g.first, 'patch_narrative', TASK.patch_narrative(ps.map((p) => ({ patch_id: p.patch.patch_id, risk_ids: p.patch.risk_ids, diff: p.patch.diff, rationale: p.patch.rationale }))), PatchNarrativeOut, `patch_narrative.${g.key}`);
      for (const v of value.verdicts) {
        const rec = ps.find((p) => p.patch.patch_id === v.patch_id); if (!rec) continue;
        const res = verifyRefs(v.counter_refs ?? [], this.corpora, 'counter_refs');
        const good = v.counter_refs.length - new Set(res.errors.map((e) => e.ref_index)).size;
        if (v.verdict === 'unintended_change' && good >= 1) { rec.status = 'rejected'; rec.reason = 'adversary: ' + v.reasoning; }
        else if (v.verdict === 'unintended_change') this.log('counter_claim_discarded', { patch_id: v.patch_id, errors: res.errors });
      }
    }
    this.log('patch_plan_final', { proposed: this.patches.length, surviving: this.patches.filter((p) => p.status === 'proposed').length }, { artifacts: [{ name: 'patches.raw.json', content: JSON.stringify(raws, null, 2) },
      { name: 'patches.state.json', content: JSON.stringify(this.patches.map((p) => ({ id: p.patch.patch_id, status: p.status, reason: p.reason })), null, 2) }] });
    if (!this.patches.some((p) => p.status === 'proposed')) this.go('REPORT', 'no_patches_survived');
  }

  async runSandboxVerify() {
    this.need('PATCH_PLAN');
    this.go('SANDBOX_VERIFY', 'sandbox_verify_started');
    if (!this.baseline) { const msg = 'SANDBOX_VERIFY blocked: no baseline recorded (sandbox unavailable or baseline skipped)'; this.log('blocked', { reason: msg }); this.fail(msg, 'blocked'); throw new BlockedError(msg); }
    const sb = Sandbox.create(this.cfg.sandbox.image); sb.prepare();
    const wf = new SandboxWorkflow(sb, this.cfg, this.opts.lib, this.opts.from, this.opts.to);
    const work = join(this.runDir, 'sandbox'); const base = this.baseline.stage;
    const confirmedIds = new Set(this.risks.filter((r) => r.status === 'confirmed').map((r) => r.risk.risk_id));
    for (const rec of this.patches.filter((p) => p.status === 'proposed')) {
      for (let attempt = 0; attempt <= 2; attempt++) {
        const tag = `${rec.patch.patch_id}-r${attempt}`;
        const ps = await wf.patchStage(this.appDir, work, tag, [rec.patch]);
        const logs = [...ps.installs, ...(ps.stage?.steps ?? [])].map((s) => ({ name: `${tag}-${s.name}.log`, content: s.log }));
        let outcome: 'accept' | 'revise' | 'reject' | 'manual' = 'reject'; let detail: any = {};
        if (!ps.stage) detail = { reason: 'patch did not apply in sandbox copy', applied: ps.applied };
        else {
          const tc = compareTests(base.tests!, ps.stage.tests!);
          const oldProbes = { ...base.probes, ...(rec.patch.probes?.length ? await wf.probesOnOld(join(work, 'baseline'), rec.patch.probes) : {}) };
          const targets = rec.patch.target_probe_keys ?? [];
          const pc = compareProbes(oldProbes, this.raw?.probes ?? null, ps.stage.probes, targets);
          const stepsOk = ps.stage.steps.every((s) => s.ok || s.skipped) || true;
          const buildFail = ps.stage.steps.filter((s) => !s.ok && !s.skipped && s.name !== 'test').map((s) => s.name);
          const fixedSomething = tc.fixed.length > 0 || (this.raw ? compareTests(base.tests!, this.raw.tests!).regressions.some((k) => !tc.regressions.includes(k)) : false) || pc.targeted_restored.length > 0;
          detail = { tests: tc, probes: pc, build_failures: buildFail, steps_ok: stepsOk };
          const regress = tc.regressions.length > 0 || pc.regressions.length > 0 || buildFail.length > 0;
          const targetsOk = targets.length > 0 ? pc.targeted_not_restored.length === 0 : true;
          if (!regress && targetsOk && (targets.length > 0 || fixedSomething)) outcome = 'accept';
          else if (!regress && targets.length === 0 && !fixedSomething) outcome = 'manual';
          else outcome = attempt < 2 ? 'revise' : 'reject';
        }
        rec.attempts.push({ n: attempt, outcome, detail });
        this.log('patch_verified', { patch_id: rec.patch.patch_id, attempt, outcome, detail }, { artifacts: logs });
        this.gate('SANDBOX_VERIFY', G.gateSandbox(outcome === 'accept', `${rec.patch.patch_id}#${attempt}: ${outcome}`));
        if (outcome === 'accept') { rec.status = 'accepted'; break; }
        if (outcome === 'manual') { rec.status = 'manual'; rec.reason = 'no observable behavior to verify (no targeted probe restored and no test fixed); needs review'; break; }
        if (outcome === 'reject' || !ps.stage) { rec.status = 'rejected'; rec.reason = 'sandbox: ' + JSON.stringify(detail).slice(0, 400); break; }
        // revise: SANDBOX_VERIFY -> PATCH_PLAN (max 2 revisions per patch)
        this.go('PATCH_PLAN', 'revision_requested', { patch_id: rec.patch.patch_id, attempt });
        const failure = JSON.stringify(detail).slice(0, 6000) + '\n' + (ps.stage.steps.filter((s) => !s.ok && !s.skipped).map((s) => s.log.slice(-3000)).join('\n'));
        this.corpora.add(makeCorpus('test_output', undefined, [[`${tag}.log`, failure]]));
        const g = this.groups().find((x) => x.key === rec.group)!;
        const { value } = await this.ask<{ patches: PatchProposal[] }>(g.key, g.first, 'patch_revise', TASK.patch_revise(rec.patch.patch_id, failure), PatchPlanOut, `patch_revise.${rec.patch.patch_id}.${attempt + 1}`);
        const np = value.patches.find((p) => p.patch_id === rec.patch.patch_id);
        const v = np ? this.validatePatch(np, confirmedIds) : null;
        rec.revisions++;
        if (!np || !v || !v.ok) { rec.status = 'rejected'; rec.reason = `revision refused: ${v?.reason ?? 'no revised patch returned'}`; this.go('SANDBOX_VERIFY', 'revision_refused', { patch_id: rec.patch.patch_id }); break; }
        rec.patch = v.item; this.go('SANDBOX_VERIFY', 'revision_submitted', { patch_id: rec.patch.patch_id, revision: rec.revisions }, [{ name: `${rec.patch.patch_id}.rev${rec.revisions}.diff`, content: rec.patch.diff }]);
      }
    }
    // Combined accepted patches -> full run -> final comparison.
    const accepted = this.patches.filter((p) => p.status === 'accepted');
    if (accepted.length) {
      const ps = await wf.patchStage(this.appDir, work, 'combined', accepted.map((a) => a.patch));
      const tc = ps.stage ? compareTests(base.tests!, ps.stage.tests!) : null;
      const pc = ps.stage ? compareProbes(base.probes, this.raw?.probes ?? null, ps.stage.probes, accepted.flatMap((a) => a.patch.target_probe_keys ?? [])) : null;
      this.finalSandbox = { applied: ps.applied, tests: tc, probes: pc, steps: ps.stage?.steps.map((s) => ({ name: s.name, ok: s.ok, skipped: s.skipped })) };
      this.log('combined_verified', this.finalSandbox, { artifacts: [...ps.installs, ...(ps.stage?.steps ?? [])].map((s) => ({ name: `combined-${s.name}.log`, content: s.log })).concat([{ name: 'accepted.patch', content: accepted.map((a) => a.patch.diff).join('\n') }]) });
      // post-patch adversary on the patched files (same cached prefix; patched files appended, not a full repack)
      const touched = new Set(accepted.flatMap((a) => (a.patch.diff.match(/^\+\+\+ b\/(.+)$/gm) ?? []).map((l) => l.slice(6))));
      const patched = [...touched].map((p) => { const f = join(ps.dir, p); return existsSync(f) ? [p, readFileSync(f, 'utf8')] as [string, string] : null; }).filter((x): x is [string, string] => !!x);
      const pcorp = makeCorpus('user_repo', undefined, patched, { patched: true });
      for (const g of this.groups()) {
        const gp = accepted.filter((a) => a.group === g.key); if (!gp.length) continue;
        const { value } = await this.ask<{ verdicts: any[] }>(g.key, g.first, 'post_patch', TASK.post_patch(renderCorpus(pcorp, { state: 'patched' })), PatchNarrativeOut, `post_patch.${g.key}`);
        for (const v of value.verdicts) {
          const rec = gp.find((p) => p.patch.patch_id === v.patch_id); if (!rec || v.verdict !== 'unintended_change') continue;
          const res = verifyRefs(v.counter_refs ?? [], this.corpora, 'counter_refs');
          if (v.counter_refs.length - new Set(res.errors.map((e) => e.ref_index)).size >= 1) { rec.status = 'flagged'; rec.reason = 'post-patch adversary: ' + v.reasoning; }
        }
        this.postPatch = value;
      }
      this.gate('SANDBOX_VERIFY', G.gateSandbox(!!tc && tc.regressions.length === 0 && (pc?.regressions.length ?? 0) === 0, 'combined run vs baseline'));
    }
    this.go('REPORT', 'sandbox_verify_done', { accepted: this.patches.filter((p) => p.status === 'accepted').length });
  }

  /** Called by the report module after rendering. */
  sealWith(reportHtml: string, reportName = 'report.html') {
    this.need('REPORT');
    this.log('report_written', { sha256: sha256(reportHtml) }, { artifacts: [{ name: reportName, content: reportHtml }] });
    this.go('SEALED', 'sealed', { entries: this.ledger.lastSeq + 1 });
    this.ledger.seal(); this.persist();
  }
  reportPending() { return this.state === 'REPORT'; }
  summaryHash() { return sha256(canonicalJson({ risks: this.risks.map((r) => [r.risk.risk_id, r.status]), patches: this.patches.map((p) => [p.patch.patch_id, p.status]) })); }
  /** Enter REPORT from states where it is legal but not yet entered. */
  enterReport() { if (this.state !== 'REPORT') { this.need('ALT_NARRATIVE', 'PATCH_PLAN', 'EVIDENCE_GATE'); this.go('REPORT', 'report_requested'); } }
}

export { readdirSync, mkdirSync };
