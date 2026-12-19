import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { RefusalError } from '../util/errors.js';
import { walk, readTextFile } from '../util/fsx.js';
import { sha256 } from '../util/hash.js';
import { makeCorpus, type Corpus } from '../corpus/corpus.js';
import type { Ecosystem } from '../corpus/fetchLibrary.js';

export interface IntakeResult {
  ecosystem: Ecosystem; lockfile: string; locked_version: string; from: string; to: string;
  commit: string; commit_kind: 'git' | 'tree_sha256'; dirty: boolean;
}

const EXACT = /^\d+\.\d+\.\d+([-+][\w.-]+)?$|^\d+(\.\d+)*([abrc]+\d+|\.post\d+|\.dev\d+)?$/;

export function resolveLockedVersion(appDir: string, lib: string): { eco: Ecosystem; lockfile: string; version: string } | null {
  const pl = join(appDir, 'package-lock.json');
  if (existsSync(pl)) {
    const j = JSON.parse(readFileSync(pl, 'utf8'));
    const v = j.packages?.[`node_modules/${lib}`]?.version ?? j.dependencies?.[lib]?.version;
    if (v) return { eco: 'npm', lockfile: 'package-lock.json', version: v };
  }
  const ypath = join(appDir, 'requirements.txt');
  if (existsSync(ypath)) {
    for (const l of readFileSync(ypath, 'utf8').split('\n')) {
      const m = new RegExp(`^${lib.replace(/[-_.]/g, '[-_.]')}\\s*==\\s*([^\\s;#]+)`, 'i').exec(l.trim());
      if (m) return { eco: 'pypi', lockfile: 'requirements.txt', version: m[1] };
    }
  }
  const poetry = join(appDir, 'poetry.lock');
  if (existsSync(poetry)) {
    const t = readFileSync(poetry, 'utf8');
    const m = new RegExp(`\\[\\[package\\]\\]\\s*name = "${lib}"\\s*version = "([^"]+)"`, 'i').exec(t);
    if (m) return { eco: 'pypi', lockfile: 'poetry.lock', version: m[1] };
  }
  return null;
}

/** INTAKE: pin the current version from the lockfile. R7 (stop before any model call) if it cannot be resolved exactly. */
export function intake(appDir: string, lib: string, from: string, to: string): IntakeResult {
  const r = resolveLockedVersion(appDir, lib);
  if (!r) throw new RefusalError('R7', `no lockfile entry for ${lib} in ${appDir} (package-lock.json / requirements.txt / poetry.lock); environment is unpinned`);
  if (!EXACT.test(r.version)) throw new RefusalError('R7', `locked version of ${lib} is not exact: "${r.version}"`);
  if (r.version !== from) throw new RefusalError('R7', `lockfile pins ${lib}@${r.version} but --from is ${from}`);
  if (!EXACT.test(to)) throw new RefusalError('R7', `target version is not exact: "${to}"`);
  let commit = ''; let kind: 'git' | 'tree_sha256' = 'tree_sha256'; let dirty = false;
  try {
    commit = execFileSync('git', ['-C', appDir, 'rev-parse', '--short=12', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); kind = 'git';
    dirty = execFileSync('git', ['-C', appDir, 'status', '--porcelain', '--', '.'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
  } catch { /* not a git repo: content hash below */ }
  return { ecosystem: r.eco, lockfile: r.lockfile, locked_version: r.version, from, to, commit: commit || 'tree-' + treeHash(appDir).slice(0, 12), commit_kind: kind, dirty };
}

const USER_SKIP = new Set(['node_modules', '.git', '.charon', 'dist', 'build', '.tmp', '__pycache__', '.venv', 'venv', '.next', 'coverage', '.pytest_cache']);
const USER_MAX = 500_000;

export function treeHash(appDir: string): string {
  const w = walk(appDir, { skipDirs: USER_SKIP, maxFileBytes: USER_MAX });
  return sha256(w.files.map((f) => `${f.rel}:${sha256(readFileSync(f.abs))}`).join('\n'));
}

export function loadUserCorpus(appDir: string, commit: string): { corpus: Corpus; skipped: { rel: string; reason: string }[] } {
  const w = walk(appDir, { skipDirs: USER_SKIP, maxFileBytes: USER_MAX });
  const files: [string, string][] = []; const skipped = [...w.skipped];
  for (const f of w.files) {
    const t = readTextFile(f.abs);
    if (t === null) { skipped.push({ rel: f.rel, reason: 'binary' }); continue; }
    files.push([f.rel, t]);
  }
  return { corpus: makeCorpus('user_repo', undefined, files, { commit }), skipped };
}
