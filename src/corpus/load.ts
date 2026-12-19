import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Corpora, makeCorpus } from './corpus.js';
import { walk } from '../util/fsx.js';
import { sha256 } from '../util/hash.js';
import type { CorpusName } from '../types.js';

/** Reload persisted corpora from a run directory and check each file against corpus-manifest.json (hash). */
export function loadCorporaFromRun(runDir: string): { corpora: Corpora; mismatches: string[] } {
  const corpora = new Corpora(); const mismatches: string[] = [];
  const base = join(runDir, 'corpus');
  if (!existsSync(base)) return { corpora, mismatches };
  const manifestArt = readdirSync(join(runDir, 'artifacts')).find((f) => f.endsWith('corpus-manifest.json'));
  const hashes = new Map<string, string>();
  if (manifestArt) for (const c of JSON.parse(readFileSync(join(runDir, 'artifacts', manifestArt), 'utf8')).corpora) for (const f of c.files) hashes.set(`${c.corpus}${c.version ? '@' + c.version : ''}/${f.path}`, f.sha256);
  for (const dir of readdirSync(base)) {
    const [name, version] = dir.split('@');
    const w = walk(join(base, dir), { skipDirs: new Set() });
    const files: [string, string][] = [];
    for (const f of w.files) {
      const t = readFileSync(f.abs, 'utf8'); files.push([f.rel, t]);
      const want = hashes.get(`${dir}/${f.rel}`); if (want && want !== sha256(t)) mismatches.push(`${dir}/${f.rel}`);
    }
    corpora.add(makeCorpus(name as CorpusName, version, files));
  }
  return { corpora, mismatches };
}
