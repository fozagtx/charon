import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { makeCorpus, type Corpus } from './corpus.js';
import { walk, readTextFile } from '../util/fsx.js';
import type { CorpusName } from '../types.js';

export type Ecosystem = 'npm' | 'pypi';

const safe = (s: string) => s.replace(/[^\w.@-]/g, '_');

/** Fetch the real published package at an exact version (npm pack / PyPI sdist) into the cache and return the extracted dir. */
export async function fetchLibraryDir(eco: Ecosystem, name: string, version: string, cacheDir: string): Promise<string> {
  const dest = join(cacheDir, `${eco}-${safe(name)}-${safe(version)}`);
  if (existsSync(join(dest, '.complete'))) return join(dest, 'pkg');
  mkdirSync(dest, { recursive: true });
  const pkg = join(dest, 'pkg'); mkdirSync(pkg, { recursive: true });
  if (eco === 'npm') {
    const out = execFileSync('npm', ['pack', `${name}@${version}`, '--pack-destination', dest, '--json', '--ignore-scripts'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const file = JSON.parse(out)[0].filename as string;
    execFileSync('tar', ['-xzf', join(dest, file), '-C', pkg, '--strip-components=1']);
  } else {
    const meta: any = await (await fetch(`https://pypi.org/pypi/${encodeURIComponent(name)}/${encodeURIComponent(version)}/json`)).json();
    const sd = (meta.urls ?? []).find((u: any) => u.packagetype === 'sdist');
    if (!sd) throw new Error(`no sdist on PyPI for ${name}==${version}`);
    const buf = Buffer.from(await (await fetch(sd.url)).arrayBuffer());
    const tgz = join(dest, 'sdist.tar.gz'); writeFileSync(tgz, buf);
    execFileSync('tar', ['-xzf', tgz, '-C', pkg, '--strip-components=1']);
  }
  writeFileSync(join(dest, '.complete'), 'ok');
  return pkg;
}

const SRC_EXT = /\.(m|c)?(j|t)sx?$|\.py$|\.pyi$|\.json$/;
const DOC_RE = /(^|\/)(changelog|changes|history|news|releases?|migrat\w*|upgrad\w*|breaking\w*|readme|deprecat\w*)[^/]*\.(md|markdown|rst|txt)$|(^|\/)docs?\/.+\.(md|markdown|rst)$/i;
const SKIP_PATH = /(^|\/)(node_modules|test|tests|__tests__|spec|examples?|benchmarks?|\.github)\//i;
const MAX_FILE = 1_500_000;

export interface LibCorpusResult { src: Corpus; docs: [string, string][]; skipped: { rel: string; reason: string }[] }

export function loadLibraryCorpora(dir: string, version: string, name: 'lib_old' | 'lib_new'): LibCorpusResult {
  const w = walk(dir, { maxFileBytes: MAX_FILE });
  const src: [string, string][] = []; const docs: [string, string][] = []; const skipped = [...w.skipped];
  for (const f of w.files) {
    if (DOC_RE.test(f.rel)) { const t = readTextFile(f.abs); if (t !== null) docs.push([f.rel, t]); continue; }
    if (SKIP_PATH.test(f.rel)) { skipped.push({ rel: f.rel, reason: 'test/example path' }); continue; }
    if (!SRC_EXT.test(f.rel) || /\.min\.[cm]?js$/.test(f.rel) || /(^|\/)package-lock\.json$/.test(f.rel)) { skipped.push({ rel: f.rel, reason: 'not source' }); continue; }
    const t = readTextFile(f.abs); if (t === null) { skipped.push({ rel: f.rel, reason: 'binary' }); continue; }
    src.push([f.rel, t]);
  }
  return { src: makeCorpus(name as CorpusName, version, src), docs, skipped };
}

/** lib_docs: new-version docs at their path; old-version docs that differ or are absent from new, under old/. */
export function buildDocsCorpus(oldDocs: [string, string][], newDocs: [string, string][], from: string, to: string): Corpus {
  const n = new Map(newDocs); const out: [string, string][] = [...newDocs];
  for (const [p, t] of oldDocs) if (n.get(p) !== t) out.push([`old/${p}`, t]);
  return makeCorpus('lib_docs', undefined, out, { from, to });
}
export { readdirSync, renameSync };
