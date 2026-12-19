import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, basename, posix } from 'node:path';
import type { Sandbox } from './runner.js';
import type { AppConfig } from '../config.js';
import { parseTests, type TestResults, type ProbeSnapshot } from './compare.js';
import { applyDiffToDir } from '../patch/apply.js';
import { canonicalJson } from '../util/hash.js';
import type { PatchProposal } from '../types.js';

export interface StepResult { name: string; cmd: string | null; skipped: boolean; ok: boolean; code: number; ms: number; log: string }
export interface StageResult { dir: string; steps: StepResult[]; tests: TestResults | null; probes: ProbeSnapshot; ok: boolean }

const COPY_SKIP = new Set(['node_modules', '.git', '.charon', 'dist', '.tmp', '__pycache__', '.venv']);

export function copyRepo(src: string, dest: string) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  cpSync(src, dest, { recursive: true, filter: (p) => !COPY_SKIP.has(basename(p)) });
}

const sub = (t: string, v: Record<string, string>) => t.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? `{${k}}`);

export function expandProbeFiles(dir: string, patterns: string[]): string[] {
  const out: string[] = [];
  for (const pat of patterns) {
    const d = posix.dirname(pat); const base = posix.basename(pat);
    if (!base.includes('*')) { if (existsSync(join(dir, pat))) out.push(pat); continue; }
    const re = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    const full = join(dir, d);
    if (existsSync(full) && statSync(full).isDirectory()) for (const f of readdirSync(full).sort()) if (re.test(f)) out.push(posix.join(d, f));
  }
  return out;
}

export class SandboxWorkflow {
  constructor(private sb: Sandbox, private cfg: AppConfig, private lib: string, private from: string, private to: string) {}

  private async step(dir: string, name: string, cmd: string | null | undefined, network: boolean): Promise<StepResult> {
    if (!cmd) return { name, cmd: null, skipped: true, ok: true, code: 0, ms: 0, log: '(not configured)' };
    const r = await this.sb.exec(dir, cmd, { network, timeoutMs: 15 * 60_000 });
    return { name, cmd, skipped: false, ok: r.code === 0 && !r.timedOut, code: r.code, ms: r.ms, log: `$ ${cmd}\n${r.stdout}${r.stderr ? '\n[stderr]\n' + r.stderr : ''}${r.timedOut ? '\n[TIMED OUT]' : ''}` };
  }

  async install(dir: string, which: 'old' | 'new'): Promise<StepResult> {
    const t = which === 'old' ? this.cfg.install?.old : this.cfg.install?.new;
    return this.step(dir, `install_${which}`, t ? sub(t, { lib: this.lib, from: this.from, to: this.to }) : null, true);
  }

  async runProbes(dir: string, files: string[]): Promise<ProbeSnapshot> {
    const snap: ProbeSnapshot = {};
    for (const f of files) {
      const runner = f.endsWith('.py') ? 'python' : 'node';
      const r = await this.sb.exec(dir, `${runner} ${f}`, { network: false, timeoutMs: 120_000 });
      snap[`__exit__:${f}`] = String(r.code);
      for (const line of r.stdout.split('\n')) {
        const t = line.trim(); if (!t.startsWith('{')) continue;
        try { const o = JSON.parse(t); if (typeof o.key === 'string') snap[o.key] = canonicalJson(o.value); } catch { /* ignore non-probe lines */ }
      }
      const se = r.stderr.trim(); if (se) snap[`__stderr__:${f}`] = se.slice(0, 2000);
    }
    return snap;
  }

  /** build -> typecheck -> tests -> characterization (network disabled). */
  async stage(dir: string, extraProbeFiles: string[] = []): Promise<StageResult> {
    const steps: StepResult[] = [];
    steps.push(await this.step(dir, 'build', this.cfg.build, false));
    steps.push(await this.step(dir, 'typecheck', this.cfg.typecheck, false));
    const t = await this.step(dir, 'test', this.cfg.test.cmd, false); steps.push(t);
    const tests = parseTests(this.cfg.test.format, t.log, t.code);
    const probes = await this.runProbes(dir, [...expandProbeFiles(dir, this.cfg.probes), ...extraProbeFiles]);
    return { dir, steps, tests, probes, ok: steps.every((s) => s.ok) };
  }

  /** BASELINE: old versions installed. */
  async baseline(repo: string, work: string): Promise<{ install: StepResult; stage: StageResult }> {
    const dir = join(work, 'baseline'); copyRepo(repo, dir);
    const install = await this.install(dir, 'old');
    return { install, stage: await this.stage(dir) };
  }

  /** RAW UPGRADE: new versions installed, no changes. */
  async rawUpgrade(repo: string, work: string) {
    const dir = join(work, 'raw'); copyRepo(repo, dir);
    const i1 = await this.install(dir, 'old'); const i2 = await this.install(dir, 'new');
    return { install: [i1, i2], stage: await this.stage(dir), dir };
  }

  async codemodBaseline(repo: string, work: string) {
    const dir = join(work, 'codemod'); copyRepo(repo, dir);
    const i1 = await this.install(dir, 'old'); const i2 = await this.install(dir, 'new');
    const cm = await this.step(dir, 'codemod', this.cfg.codemod, false);
    return { install: [i1, i2], codemod: cm, stage: await this.stage(dir) };
  }

  /** Fresh repo copy per patch set: install NEW, apply the diff host-side (pre-image checked), write probes, run the stage. */
  async patchStage(repo: string, work: string, tag: string, patches: PatchProposal[]) {
    const dir = join(work, `patch-${tag}`); copyRepo(repo, dir);
    const installs = [await this.install(dir, 'old'), await this.install(dir, 'new')];
    const applied: { patch_id: string; ok: boolean; error?: string }[] = [];
    const probeFiles: string[] = [];
    for (const p of patches) {
      const r = applyDiffToDir(dir, p.diff);
      applied.push({ patch_id: p.patch_id, ok: r.ok, error: r.error });
      if (!r.ok) continue;
      for (const pr of p.probes ?? []) { const dest = join(dir, pr.path); mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, pr.content); probeFiles.push(pr.path); }
    }
    const stage = applied.every((a) => a.ok) ? await this.stage(dir, probeFiles) : null;
    return { dir, installs, applied, stage, probeFiles };
  }

  /** Run Savant-proposed probes against the OLD install so they have an old-version snapshot. */
  async probesOnOld(baselineDir: string, probes: { path: string; content: string }[]): Promise<ProbeSnapshot> {
    const files: string[] = [];
    for (const pr of probes) { const dest = join(baselineDir, pr.path); mkdirSync(dirname(dest), { recursive: true }); writeFileSync(dest, pr.content); files.push(pr.path); }
    return this.runProbes(baselineDir, files);
  }
}
export { existsSync, readFileSync };
