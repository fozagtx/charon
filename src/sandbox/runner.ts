import { spawn, spawnSync } from 'node:child_process';
import { BlockedError } from '../util/errors.js';

export type SandboxKind = 'docker' | 'bwrap';
export interface DoctorReport {
  docker: { installed: boolean; daemon: boolean; detail: string };
  bwrap: { installed: boolean; detail: string };
  chosen: SandboxKind | null; summary: string;
}

function run(cmd: string, args: string[], timeout = 15000) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout });
  return { code: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

/** Real checks only. There is no substitute sandbox: if neither Docker nor bubblewrap works, sandbox phases are BLOCKED. */
export function doctor(): DoctorReport {
  const dv = run('docker', ['--version']);
  const installed = dv.code === 0;
  let daemon = false; let detail = installed ? dv.out.trim() : 'docker CLI not found';
  if (installed) {
    const di = run('docker', ['info', '--format', '{{.ServerVersion}}'], 20000);
    daemon = di.code === 0 && di.out.trim().length > 0;
    detail += daemon ? `; daemon ${di.out.trim()}` : '; daemon NOT reachable (start Docker Desktop / dockerd)';
  }
  const bw = process.platform === 'linux' ? run('bwrap', ['--version']) : { code: 1, out: 'bubblewrap is Linux-only' };
  const chosen: SandboxKind | null = daemon ? 'docker' : bw.code === 0 ? 'bwrap' : null;
  return {
    docker: { installed, daemon, detail }, bwrap: { installed: bw.code === 0, detail: bw.out.trim().split('\n')[0] }, chosen,
    summary: chosen ? `sandbox: ${chosen}` : 'sandbox: UNAVAILABLE (Docker daemon not reachable and bubblewrap not usable); sandbox phases are BLOCKED',
  };
}

export interface ExecResult { code: number; stdout: string; stderr: string; ms: number; timedOut: boolean }
export interface ExecOpts { network: boolean; timeoutMs?: number; env?: Record<string, string> }

export class Sandbox {
  constructor(public kind: SandboxKind, public image: string) {}

  static create(image: string): Sandbox {
    const d = doctor();
    if (!d.chosen) throw new BlockedError(d.summary);
    return new Sandbox(d.chosen, image);
  }

  /** Ensure the toolchain image exists locally (pull needs network; done once before the install phase). */
  prepare(): void {
    if (this.kind !== 'docker') return;
    if (run('docker', ['image', 'inspect', this.image]).code !== 0) {
      const p = run('docker', ['pull', this.image], 600000);
      if (p.code !== 0) throw new BlockedError(`cannot pull image ${this.image}: ${p.out.slice(-300)}`);
    }
  }

  exec(dir: string, cmd: string, o: ExecOpts): Promise<ExecResult> {
    const uid = process.getuid?.() ?? 1000; const gid = process.getgid?.() ?? 1000;
    let bin: string; let args: string[];
    if (this.kind === 'docker') {
      bin = 'docker';
      args = ['run', '--rm', '--network', o.network ? 'bridge' : 'none', '--memory', '2g', '--cpus', '2', '--pids-limit', '512', '--user', `${uid}:${gid}`,
        '-e', 'HOME=/tmp', '-e', 'npm_config_cache=/tmp/.npm', '-e', 'CI=1', ...Object.entries(o.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
        '-v', `${dir}:/work`, '-w', '/work', this.image, 'sh', '-c', cmd];
    } else {
      bin = 'bwrap';
      args = ['--ro-bind', '/usr', '/usr', '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--ro-bind-try', '/bin', '/bin', '--ro-bind-try', '/etc', '/etc', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
        '--bind', dir, '/work', '--chdir', '/work', '--unshare-pid', ...(o.network ? [] : ['--unshare-net']), '--die-with-parent', 'sh', '-c', cmd];
    }
    return new Promise((resolve) => {
      const t0 = Date.now(); let out = ''; let err = ''; let timedOut = false;
      const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const to = setTimeout(() => { timedOut = true; p.kill('SIGKILL'); }, o.timeoutMs ?? 600_000);
      p.stdout.on('data', (d) => { out += d; if (out.length > 4_000_000) out = out.slice(-4_000_000); });
      p.stderr.on('data', (d) => { err += d; if (err.length > 4_000_000) err = err.slice(-4_000_000); });
      p.on('close', (code) => { clearTimeout(to); resolve({ code: code ?? -1, stdout: out, stderr: err, ms: Date.now() - t0, timedOut }); });
      p.on('error', (e) => { clearTimeout(to); resolve({ code: -1, stdout: out, stderr: err + String(e), ms: Date.now() - t0, timedOut }); });
    });
  }
}
