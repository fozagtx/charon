import { readdirSync, readFileSync, statSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, relative, dirname, sep } from 'node:path';

export const toPosix = (p: string) => p.split(sep).join('/');
export function ensureDir(p: string) { mkdirSync(p, { recursive: true }); }
export function writeFileEnsured(p: string, data: string | Buffer) { ensureDir(dirname(p)); writeFileSync(p, data); }
export const readJson = <T = any>(p: string): T => JSON.parse(readFileSync(p, 'utf8'));
export const exists = existsSync;

export interface WalkOpts { skipDirs?: Set<string>; maxFileBytes?: number }
export interface Walked { files: { rel: string; abs: string; size: number }[]; skipped: { rel: string; reason: string }[] }

export function walk(root: string, opts: WalkOpts = {}): Walked {
  const skipDirs = opts.skipDirs ?? new Set(['node_modules', '.git', '.charon', 'dist', '.tmp']);
  const out: Walked = { files: [], skipped: [] };
  const rec = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const st = statSync(abs);
      const rel = toPosix(relative(root, abs));
      if (st.isDirectory()) { if (skipDirs.has(name)) out.skipped.push({ rel, reason: 'skipped_dir' }); else rec(abs); continue; }
      if (!st.isFile()) continue;
      if (opts.maxFileBytes && st.size > opts.maxFileBytes) { out.skipped.push({ rel, reason: `too_large(${st.size})` }); continue; }
      out.files.push({ rel, abs, size: st.size });
    }
  };
  rec(root);
  return out;
}

/** Heuristic: text if no NUL byte in first 8KB and valid-ish utf8. */
export function readTextFile(abs: string): string | null {
  const buf = readFileSync(abs);
  const head = buf.subarray(0, 8192);
  if (head.includes(0)) return null;
  return buf.toString('utf8');
}
