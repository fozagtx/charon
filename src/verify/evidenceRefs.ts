import type { Corpora, CorpusFile } from '../corpus/corpus.js';
import { normPath } from '../corpus/corpus.js';
import { LIBRARY_CORPORA, type EvidenceRef, type MigrationRisk, type RefError, type BehaviorDelta, type PatchProposal } from '../types.js';

/** Whitespace/line-ending normalization only. Identifiers are never fuzzy-matched. */
export const squash = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();

/** If every non-empty quoted line starts with an anchor like "123| ", strip those anchors (copying from the packed prompt). */
export function stripAnchors(q: string): string {
  const ls = q.split('\n').filter((l) => l.trim().length);
  if (ls.length && ls.every((l) => /^\s*\d+\|( |$)/.test(l))) return q.split('\n').map((l) => l.replace(/^\s*\d+\|( |$)/, '')).join('\n');
  return q;
}

const marker = (l: string): { m: string; rest: string } => {
  if (l.startsWith('@@')) return { m: '@', rest: l };
  if (l[0] === '+' || l[0] === '-') return { m: l[0], rest: l.slice(1) };
  return { m: ' ', rest: l[0] === ' ' ? l.slice(1) : l };
};

/** lib_diff match: each quoted line must match a contiguous actual line with the SAME +/-/context side. */
export function diffQuoteMatches(actual: string[], quote: string): boolean {
  const q = quote.replace(/\r\n?/g, '\n').split('\n').filter((l) => l.trim().length).map(marker).map((x) => ({ m: x.m, r: squash(x.rest) }));
  const a = actual.map(marker).map((x) => ({ m: x.m, r: squash(x.rest) }));
  if (!q.length) return false;
  for (let i = 0; i + q.length <= a.length; i++) {
    if (q.every((ql, k) => ql.m === a[i + k].m && (k === 0 || k === q.length - 1 ? a[i + k].r.includes(ql.r) : a[i + k].r === ql.r))) return true;
  }
  return false;
}

export function quoteMatches(file: CorpusFile, corpus: string, start: number, end: number, quote: string): boolean {
  const actualLines = file.lines.slice(start - 1, end);
  const q = stripAnchors(quote);
  if (corpus === 'lib_diff') return diffQuoteMatches(actualLines, q);
  const a = squash(actualLines.join('\n'));
  const s = squash(q);
  return s.length > 0 && (a === s || a.includes(s));
}

export interface RelocationNote { ref_index: number; from: [number, number]; to: [number, number]; shift: number }
export interface RefsResult { errors: RefError[]; relocations: RelocationNote[]; refs: EvidenceRef[] }

/** Verify refs against corpora. Returns normalized refs (relocated within +-3 lines when needed; recorded). */
export function verifyRefs(refs: EvidenceRef[], corpora: Corpora, field = 'refs', window = 3): RefsResult {
  const errors: RefError[] = []; const relocations: RelocationNote[] = []; const out: EvidenceRef[] = [];
  refs.forEach((r, i) => {
    out.push({ ...r });
    const err = (code: RefError['code'], message: string) => errors.push({ code, ref_index: i, field, rule: 'R1', message });
    const c = corpora.get(r.corpus, r.version);
    if (!c) return err('UNKNOWN_CORPUS', `corpus ${r.corpus}${r.version ? '@' + r.version : ''} not in this run`);
    const f = c.files.get(normPath(r.path));
    if (!f) return err('MISSING_FILE', `${r.corpus}:${r.path} does not exist`);
    if (!(Number.isInteger(r.start_line) && Number.isInteger(r.end_line) && r.start_line >= 1 && r.start_line <= r.end_line && r.end_line <= f.lineCount))
      return err('RANGE', `${r.path}:${r.start_line}-${r.end_line} outside 1..${f.lineCount}`);
    if (quoteMatches(f, r.corpus, r.start_line, r.end_line, r.quote)) return;
    const span = r.end_line - r.start_line;
    for (let k = 1; k <= window; k++) for (const sh of [-k, k]) {
      const s = r.start_line + sh; const e = s + span;
      if (s >= 1 && e <= f.lineCount && quoteMatches(f, r.corpus, s, e, r.quote)) {
        relocations.push({ ref_index: i, from: [r.start_line, r.end_line], to: [s, e], shift: sh });
        out[i] = { ...r, start_line: s, end_line: e };
        return;
      }
    }
    err('QUOTE_MISMATCH', `quote does not match ${r.corpus}:${r.path}:${r.start_line}-${r.end_line}${r.corpus === 'lib_diff' ? ' (lib_diff quotes must carry the correct +/- side)' : ''}`);
  });
  return { errors, relocations, refs: out };
}

export interface ItemResult { ok: boolean; errors: RefError[]; relocations: RelocationNote[]; item: any }

export function verifyRisk(risk: MigrationRisk, acceptedDeltaIds: Set<string>, corpora: Corpora): ItemResult {
  const u = verifyRefs(risk.user_refs ?? [], corpora, 'user_refs');
  const l = verifyRefs(risk.library_refs ?? [], corpora, 'library_refs');
  const c = verifyRefs(risk.consumer_refs ?? [], corpora, 'consumer_refs');
  const errors = [...u.errors, ...l.errors, ...c.errors];
  if (!(risk.user_refs ?? []).some((r) => r.corpus === 'user_repo')) errors.push({ code: 'NO_USER_REF', rule: 'R2', field: 'user_refs', message: 'risk cites no user_repo location' });
  if (!(risk.library_refs ?? []).some((r) => LIBRARY_CORPORA.includes(r.corpus))) errors.push({ code: 'NO_LIBRARY_REF', rule: 'R2', field: 'library_refs', message: 'risk cites no library-side location' });
  for (const d of risk.delta_ids ?? []) if (!acceptedDeltaIds.has(d)) errors.push({ code: 'UNKNOWN_DELTA', rule: 'R1', field: 'delta_ids', message: `delta ${d} does not exist or was not accepted` });
  const item = { ...risk, user_refs: u.refs, library_refs: l.refs, ...(risk.consumer_refs ? { consumer_refs: c.refs } : {}) };
  return { ok: errors.length === 0, errors, relocations: [...u.relocations, ...l.relocations, ...c.relocations], item };
}

export interface DeltaResult extends ItemResult { status: 'accepted' | 'needs_review' | 'rejected'; note?: string }

/** Deltas must cite resolvable library lines. R3: only doc citations for a claimed code change => needs_review. */
export function verifyDelta(d: BehaviorDelta, corpora: Corpora): DeltaResult {
  const l = verifyRefs(d.library_refs ?? [], corpora, 'library_refs');
  const dr = verifyRefs(d.doc_refs ?? [], corpora, 'doc_refs');
  const errors = [...l.errors, ...dr.errors];
  if (!(d.library_refs ?? []).length) errors.push({ code: 'NO_LIBRARY_REF', rule: 'R2', field: 'library_refs', message: 'delta cites no library lines' });
  else if (!(d.library_refs ?? []).every((r) => LIBRARY_CORPORA.includes(r.corpus))) errors.push({ code: 'NO_LIBRARY_REF', rule: 'R2', field: 'library_refs', message: 'delta cites a non-library corpus' });
  const item = { ...d, library_refs: l.refs, ...(d.doc_refs ? { doc_refs: dr.refs } : {}) };
  if (errors.length) return { ok: false, errors, relocations: [], item, status: 'rejected' };
  const hasCode = l.refs.some((r) => ['lib_old', 'lib_new', 'lib_diff', 'dep_internals'].includes(r.corpus));
  if (!hasCode) return { ok: true, errors: [], relocations: [...l.relocations, ...dr.relocations], item, status: 'needs_review', note: 'R3: unanchored delta (only lib_docs cited for a claimed code change)' };
  return { ok: true, errors: [], relocations: [...l.relocations, ...dr.relocations], item, status: 'accepted' };
}

export function verifyPatchRefs(p: PatchProposal, acceptedRiskIds: Set<string>, corpora: Corpora): ItemResult {
  const u = verifyRefs(p.user_refs ?? [], corpora, 'user_refs');
  const l = verifyRefs(p.library_refs ?? [], corpora, 'library_refs');
  const c = verifyRefs(p.consumer_refs ?? [], corpora, 'consumer_refs');
  const errors = [...u.errors, ...l.errors, ...c.errors];
  if (!(p.user_refs ?? []).some((r) => r.corpus === 'user_repo')) errors.push({ code: 'NO_USER_REF', rule: 'R2', field: 'user_refs', message: 'patch cites no user_repo location' });
  if (!(p.library_refs ?? []).some((r) => LIBRARY_CORPORA.includes(r.corpus))) errors.push({ code: 'NO_LIBRARY_REF', rule: 'R2', field: 'library_refs', message: 'patch cites no library-side location' });
  for (const r of p.risk_ids ?? []) if (!acceptedRiskIds.has(r)) errors.push({ code: 'UNKNOWN_DELTA', rule: 'R1', field: 'risk_ids', message: `risk ${r} is not an accepted, confirmed risk` });
  return { ok: errors.length === 0, errors, relocations: [...u.relocations, ...l.relocations, ...c.relocations], item: { ...p, user_refs: u.refs, library_refs: l.refs } };
}
