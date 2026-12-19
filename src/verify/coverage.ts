import type { MigrationRisk, UsageIndex, UsageRef } from '../types.js';

export interface Unaffected { path: string; line: number; reason: string }
export interface CoverageResult { total: number; covered: number; uncovered: UsageRef[]; unaffected_marked: number }

/** G5: every indexed (non-import) usage of a changed symbol is covered by a risk's user_ref range or marked unaffected with a reason. */
export function computeCoverage(index: UsageIndex, risks: MigrationRisk[], unaffected: Unaffected[]): CoverageResult {
  const usages = index.changed_symbols.flatMap((s) => index.symbols[s] ?? []).filter((u) => u.kind !== 'import');
  const uniq = new Map(usages.map((u) => [`${u.path}:${u.line}:${u.symbol}`, u]));
  const uncovered: UsageRef[] = []; let covered = 0; let un = 0;
  for (const u of uniq.values()) {
    const byRisk = risks.some((r) => (r.user_refs ?? []).some((x) => x.corpus === 'user_repo' && x.path === u.path && x.start_line <= u.line && u.line <= x.end_line));
    const byUn = unaffected.some((x) => x.path === u.path && x.line === u.line && (x.reason ?? '').trim().length > 0);
    if (byRisk) covered++; else if (byUn) { covered++; un++; } else uncovered.push(u);
  }
  return { total: uniq.size, covered, uncovered, unaffected_marked: un };
}
