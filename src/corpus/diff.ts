import { structuredPatch } from 'diff';
import type { Corpus } from './corpus.js';
import { makeCorpus } from './corpus.js';

export interface DiffStats { changed_files: string[]; added_files: string[]; removed_files: string[]; unchanged_files: number }

/** Normalized unified diff per changed file (3 lines of context, no timestamps). Renames are NOT detected (add+remove). */
export function buildLibDiff(oldC: Corpus, newC: Corpus): { corpus: Corpus; stats: DiffStats } {
  const out: [string, string][] = [];
  const stats: DiffStats = { changed_files: [], added_files: [], removed_files: [], unchanged_files: 0 };
  const paths = new Set([...oldC.files.keys(), ...newC.files.keys()]);
  for (const p of [...paths].sort()) {
    const o = oldC.files.get(p); const n = newC.files.get(p);
    if (o && n && o.sha256 === n.sha256) { stats.unchanged_files++; continue; }
    const sp = structuredPatch(`a/${p}`, `b/${p}`, o?.text ?? '', n?.text ?? '', '', '', { context: 3 });
    if (!sp.hunks.length) { stats.unchanged_files++; continue; }
    const lines = [`--- ${o ? 'a/' + p : '/dev/null'}`, `+++ ${n ? 'b/' + p : '/dev/null'}`];
    for (const h of sp.hunks) {
      lines.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
      for (const l of h.lines) if (!l.startsWith('\\')) lines.push(l);
    }
    out.push([p, lines.join('\n') + '\n']);
    (o && n ? stats.changed_files : n ? stats.added_files : stats.removed_files).push(p);
  }
  return { corpus: makeCorpus('lib_diff', undefined, out, { from: oldC.version, to: newC.version }), stats };
}
