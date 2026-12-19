import { existsSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';

export interface Hunk { oldStart: number; oldCount: number; newStart: number; newCount: number; lines: string[] }
export interface FilePatch { oldPath: string | null; newPath: string | null; hunks: Hunk[] }

export function parseUnifiedDiff(diff: string): FilePatch[] {
  const lines = diff.replace(/\r\n?/g, '\n').split('\n');
  const files: FilePatch[] = []; let cur: FilePatch | null = null; let h: Hunk | null = null;
  const strip = (p: string) => { p = p.split('\t')[0].trim(); if (p === '/dev/null') return null; return p.replace(/^[ab]\//, ''); };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const inHunk = h !== null && countLeft(h) > 0;
    if (!inHunk && l.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      cur = { oldPath: strip(l.slice(4)), newPath: strip(lines[i + 1].slice(4)), hunks: [] }; files.push(cur); h = null; i++; continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (m && cur) { h = { oldStart: +m[1], oldCount: m[2] === undefined ? 1 : +m[2], newStart: +m[3], newCount: m[4] === undefined ? 1 : +m[4], lines: [] }; cur.hunks.push(h); continue; }
    if (h && inHunk && (l[0] === ' ' || l[0] === '+' || l[0] === '-' || l === '')) { h.lines.push(l === '' ? ' ' : l); continue; }
  }
  return files;
}
// lines of the hunk still expected (old+new accounting)
function countLeft(h: Hunk): number {
  let o = 0, n = 0;
  for (const l of h.lines) { if (l[0] === ' ') { o++; n++; } else if (l[0] === '-') o++; else if (l[0] === '+') n++; }
  return Math.max(h.oldCount - o, 0) + Math.max(h.newCount - n, 0);
}

export interface ApplyResult { ok: boolean; error?: string; files: { path: string; created?: boolean; deleted?: boolean; offsets: number[] }[]; result: Map<string, string | null> }

/** Apply a diff against a file reader. Every hunk's pre-image must match current content (exact, or unique offset search). */
export function applyDiff(diff: string, read: (path: string) => string | null): ApplyResult {
  const result = new Map<string, string | null>(); const files: ApplyResult['files'] = [];
  let fps: FilePatch[];
  try { fps = parseUnifiedDiff(diff); } catch (e: any) { return { ok: false, error: `unparseable diff: ${e.message}`, files, result }; }
  if (!fps.length) return { ok: false, error: 'no file patches found', files, result };
  for (const fp of fps) {
    const path = fp.newPath ?? fp.oldPath!;
    const base = fp.oldPath === null ? '' : read(fp.oldPath);
    if (base === null) return { ok: false, error: `pre-image file missing: ${fp.oldPath}`, files, result };
    const eol = base.includes('\r\n') ? '\r\n' : '\n';
    const src = base.replace(/\r\n/g, '\n').split('\n');
    const trailing = src.length > 0 && src[src.length - 1] === '' ? (src.pop(), true) : base === '' ? true : false;
    let out: string[] = []; let pos = 0; const offsets: number[] = [];
    for (const h of fp.hunks) {
      const pre = h.lines.filter((l) => l[0] !== '+').map((l) => l.slice(1));
      const post = h.lines.filter((l) => l[0] !== '-').map((l) => l.slice(1));
      const want = Math.max(h.oldStart - 1, 0);
      const matchAt = (at: number) => at >= pos && at + pre.length <= src.length && pre.every((p, k) => src[at + k] === p);
      let at = -1;
      if (pre.length === 0) at = want;
      else if (matchAt(want)) at = want;
      else { const c: number[] = []; for (let s = pos; s + pre.length <= src.length; s++) if (matchAt(s)) c.push(s); if (c.length === 1) at = c[0]; else return { ok: false, error: `hunk @@ -${h.oldStart} pre-image ${c.length ? 'is ambiguous' : 'does not match'} in ${path}`, files, result }; }
      offsets.push(at - want);
      out = out.concat(src.slice(pos, at), post); pos = at + pre.length;
    }
    out = out.concat(src.slice(pos));
    const deleted = fp.newPath === null;
    const text = deleted ? null : out.join('\n') + (trailing || out.length ? '\n' : '');
    result.set(path, text);
    files.push({ path, created: fp.oldPath === null, deleted, offsets });
    if (text !== null && eol === '\r\n') result.set(path, text.replace(/\n/g, '\r\n'));
  }
  return { ok: true, files, result };
}

export function applyDiffToDir(dir: string, diff: string): ApplyResult {
  const r = applyDiff(diff, (p) => { const a = join(dir, p); return existsSync(a) ? readFileSync(a, 'utf8') : null; });
  if (!r.ok) return r;
  for (const [p, t] of r.result) {
    const a = join(dir, p);
    if (t === null) rmSync(a, { force: true });
    else { mkdirSync(dirname(a), { recursive: true }); writeFileSync(a, t); }
  }
  return r;
}

export function diffTouchedPaths(diff: string): string[] {
  return [...new Set(parseUnifiedDiff(diff).flatMap((f) => [f.oldPath, f.newPath]).filter((x): x is string => !!x))];
}
