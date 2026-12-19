import { posix } from 'node:path';
import { parseUnifiedDiff, diffTouchedPaths } from './apply.js';
import type { PatchProposal } from '../types.js';

export interface PolicyViolation { rule: 'R4' | 'R5'; message: string; path?: string }

export const LOCKFILES = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'Cargo.lock', 'go.sum'];
export const VENDORED = ['node_modules', 'vendor', 'third_party', 'dist', 'build', '.git', '.charon', 'site-packages', '.venv'];
export const TEST_PATH_RES = [/(^|\/)(tests?|__tests__|spec|specs)\//i, /\.(test|spec)\.[cm]?[jt]sx?$/, /(^|\/)test_[^/]*\.py$/, /_test\.py$/, /(^|\/)conftest\.py$/, /(^|\/)(jest|vitest|playwright|karma)\.config\.[cm]?[jt]s$/, /(^|\/)(pytest\.ini|tox\.ini|setup\.cfg|\.mocharc[^/]*)$/];
const SKIP_MARKER_RES = [/\b(it|test|describe)\.(skip|todo)\b/, /\bx(it|describe|test)\(/, /@pytest\.mark\.(skip|xfail)/, /\bpytest\.(skip|xfail)\(/, /@unittest\.skip/, /\bt\.(skip|todo)\(/, /\{\s*skip\s*:\s*true/];

export const isTestPath = (p: string) => TEST_PATH_RES.some((r) => r.test(p));

export interface PolicyOptions { repoFiles: Set<string>; citedPaths: Set<string>; consumerPaths?: Set<string>; extraTestPatterns?: RegExp[] }

export function checkPatchPolicy(p: PatchProposal, o: PolicyOptions): PolicyViolation[] {
  const v: PolicyViolation[] = [];
  let fps; try { fps = parseUnifiedDiff(p.diff); } catch { return [{ rule: 'R4', message: 'diff unparseable' }]; }
  if (!fps.length) return [{ rule: 'R4', message: 'diff contains no file patches' }];
  for (const path of diffTouchedPaths(p.diff)) {
    const n = posix.normalize(path);
    if (n.startsWith('..') || posix.isAbsolute(n) || path.includes('\0')) { v.push({ rule: 'R4', message: 'path outside the repository', path }); continue; }
    const parts = n.split('/');
    if (LOCKFILES.includes(parts[parts.length - 1])) v.push({ rule: 'R4', message: 'lockfile touched', path });
    if (parts.some((s) => VENDORED.includes(s))) v.push({ rule: 'R4', message: 'vendored/generated path touched', path });
    if (isTestPath(n) || o.extraTestPatterns?.some((r) => r.test(n))) v.push({ rule: 'R5', message: 'test or test-config file edited', path });
  }
  for (const f of fps) {
    if (f.newPath === 'package.json' || f.newPath?.endsWith('/package.json')) {
      for (const h of f.hunks) for (const l of h.lines) if (/^[+-]\s*"(test|pretest|posttest)"\s*:/.test(l)) v.push({ rule: 'R5', message: 'test script changed in package.json', path: f.newPath });
    }
    for (const h of f.hunks) for (const l of h.lines) if (l[0] === '+' && SKIP_MARKER_RES.some((r) => r.test(l))) v.push({ rule: 'R5', message: `added test-skip marker: ${l.slice(1).trim()}`, path: f.newPath ?? undefined });
  }
  // Touch only cited files unless justified by a cited consumer.
  for (const path of diffTouchedPaths(p.diff)) {
    if (!o.citedPaths.has(path) && !(o.consumerPaths?.has(path) && p.extra_file_justification)) {
      v.push({ rule: 'R4', message: 'file is not cited by the patch and no consumer justification given', path });
    }
  }
  return v;
}
