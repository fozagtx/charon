import { sha256 } from '../util/hash.js';
import { countTokens } from '../util/tokens.js';
import type { CorpusName } from '../types.js';

export interface CorpusFile { path: string; text: string; lines: string[]; sha256: string; lineCount: number }
export interface Corpus { name: CorpusName; version?: string; files: Map<string, CorpusFile>; meta?: Record<string, unknown> }

export const normPath = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');

export function makeFile(path: string, text: string): CorpusFile {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return { path: normPath(path), text, lines, sha256: sha256(text), lineCount: lines.length };
}
export function makeCorpus(name: CorpusName, version: string | undefined, files: Record<string, string> | [string, string][], meta?: Record<string, unknown>): Corpus {
  const entries = Array.isArray(files) ? files : Object.entries(files);
  const m = new Map<string, CorpusFile>();
  for (const [p, t] of entries) m.set(normPath(p), makeFile(p, t));
  return { name, version, files: m, meta };
}

/** Registry of corpora addressed by (name, version). */
export class Corpora {
  private byKey = new Map<string, Corpus>();
  add(c: Corpus) { this.byKey.set(`${c.name}@${c.version ?? ''}`, c); return this; }
  /** version omitted => accept the single corpus registered under that name. */
  get(name: string, version?: string): Corpus | undefined {
    if (version !== undefined && version !== '') return this.byKey.get(`${name}@${version}`) ?? [...this.byKey.values()].find((c) => c.name === name && c.version === undefined);
    return [...this.byKey.values()].find((c) => c.name === name);
  }
  all(): Corpus[] { return [...this.byKey.values()]; }
}

/** Anchored, line-numbered serialization used inside the packed prompt. */
export function renderFile(f: CorpusFile): string {
  return `<file path="${f.path}">\n` + f.lines.map((l, i) => `${i + 1}| ${l}`).join('\n') + `\n</file>\n`;
}
export function renderCorpus(c: Corpus, attrs: Record<string, string> = {}, only?: (p: string) => boolean): string {
  const a = Object.entries(attrs).map(([k, v]) => ` ${k}="${v}"`).join('');
  const body = [...c.files.values()].filter((f) => !only || only(f.path)).map(renderFile).join('');
  return `<corpus name="${c.name}"${c.version ? ` version="${c.version}"` : ''}${a}>\n${body}</corpus>\n`;
}
export const corpusTokens = (c: Corpus) => countTokens(renderCorpus(c));
