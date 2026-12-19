import { writeFileSync } from 'node:fs';
import { Corpora, type Corpus } from '../src/corpus/corpus.js';
import { verifyRefs } from '../src/verify/evidenceRefs.js';
import { parseModelJson } from '../src/savant/parse.js';
import type { SavantClient } from '../src/savant/client.js';
import type { EvidenceRef } from '../src/types.js';
import { costUsd, countTokens } from '../src/util/tokens.js';

export interface Finding { summary: string; user_refs: EvidenceRef[]; library_refs: EvidenceRef[] }
export interface ArmResult {
  system: string; status: 'ok' | 'blocked'; blocked_reason?: string; findings: Finding[];
  usage: { prompt_tokens: number; cached_tokens: number; completion_tokens: number; requests: number }; wall_ms: number; cost_usd: number | null; notes?: string[];
}

export const ArmOut = {
  $id: 'ArmOut', type: 'object', additionalProperties: false, required: ['findings'],
  properties: { findings: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['summary', 'user_refs', 'library_refs'], properties: {
    summary: { type: 'string' },
    user_refs: { type: 'array', items: { type: 'object', required: ['corpus', 'path', 'start_line', 'end_line', 'quote'] } },
    library_refs: { type: 'array', items: { type: 'object', required: ['corpus', 'path', 'start_line', 'end_line', 'quote'] } } } } } },
};

export const ARM_SYSTEM = (lib: string, from: string, to: string) => `You find migration risks for upgrading ${lib} ${from} -> ${to}. Report places in the USER code whose behavior may silently change, citing user lines and library lines as {corpus,path,start_line,end_line,quote} (quote = exact text without "<n>| " anchors; lib_diff quotes keep the +/- marker). Respond with ONE JSON object {"findings":[{"summary","user_refs","library_refs"}]}.`;

export function blocked(system: string, reason: string): ArmResult {
  return { system, status: 'blocked', blocked_reason: reason, findings: [], usage: { prompt_tokens: 0, cached_tokens: 0, completion_tokens: 0, requests: 0 }, wall_ms: 0, cost_usd: null };
}

export async function askArm(client: SavantClient, system: string, user: string, acc: ArmResult['usage']): Promise<Finding[]> {
  const res = await client.complete({ task: 'arm', schema: ArmOut, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] });
  acc.prompt_tokens += res.usage.prompt_tokens; acc.cached_tokens += res.usage.cached_tokens ?? 0; acc.completion_tokens += res.usage.completion_tokens; acc.requests++;
  const p = parseModelJson<{ findings: Finding[] }>(res.content, ArmOut);
  return p.ok ? p.value.findings : [];
}

export const finish = (system: string, findings: Finding[], usage: ArmResult['usage'], t0: number, notes: string[] = []): ArmResult =>
  ({ system, status: 'ok', findings, usage, wall_ms: Date.now() - t0, cost_usd: costUsd(usage), notes });

// ---------- retrieval (B1/B2): chunked BM25 over the library side ----------
export interface Chunk { corpus: string; path: string; start: number; end: number; text: string; tokens: string[] }
const tokenize = (s: string) => (s.toLowerCase().match(/[a-z_$][a-z0-9_$]{2,}/g) ?? []);

export function chunkCorpus(c: Corpus, targetTokens = 1500): Chunk[] {
  const out: Chunk[] = [];
  for (const f of c.files.values()) {
    let start = 0;
    while (start < f.lines.length) {
      let end = start; let t = 0;
      while (end < f.lines.length && t < targetTokens) { t += countTokens(f.lines[end]) + 1; end++; }
      const text = f.lines.slice(start, end).map((l, i) => `${start + i + 1}| ${l}`).join('\n');
      out.push({ corpus: c.name, path: f.path, start: start + 1, end, text, tokens: tokenize(f.lines.slice(start, end).join('\n')) });
      start = end;
    }
  }
  return out;
}
export function bm25(chunks: Chunk[], query: string, k: number): Chunk[] {
  const q = [...new Set(tokenize(query))]; const N = chunks.length || 1;
  const df = new Map<string, number>(); for (const c of chunks) for (const t of new Set(c.tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  const avg = chunks.reduce((a, c) => a + c.tokens.length, 0) / N || 1;
  const score = (c: Chunk) => { const tf = new Map<string, number>(); for (const t of c.tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    return q.reduce((s, t) => { const f = tf.get(t) ?? 0; if (!f) return s; const idf = Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5)); return s + idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * c.tokens.length / avg)); }, 0); };
  return chunks.map((c) => ({ c, s: score(c) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, k).map((x) => x.c);
}

export function citationStats(findings: Finding[], corpora: Corpora) {
  const per: Record<string, { total: number; valid: number }> = {};
  for (const f of findings) for (const r of [...f.user_refs, ...f.library_refs]) {
    const e = verifyRefs([r], corpora).errors.length === 0; const k = r.corpus; (per[k] ??= { total: 0, valid: 0 }).total++; if (e) per[k].valid++;
  }
  return per;
}
export const saveJson = (p: string, o: unknown) => writeFileSync(p, JSON.stringify(o, null, 2));
