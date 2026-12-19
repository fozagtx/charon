import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { canonicalJson, sha256, ZERO_HASH } from '../util/hash.js';
import { ensureDir } from '../util/fsx.js';
import type { LedgerEntry, State, Usage } from '../types.js';

export interface NewEntry {
  state_from: State; state_to: State; event: string; actor: string; payload?: unknown; usage?: Usage;
  artifacts?: { name: string; content: string | Buffer }[];
}

export function hashEntry(e: Omit<LedgerEntry, 'entry_hash'>): string { return sha256(canonicalJson(e)); }

/** Append-only hash-chained JSONL ledger. */
export class Ledger {
  readonly file: string;
  private lastHash = ZERO_HASH;
  private seq = 0;
  constructor(public runDir: string, public runId: string) {
    this.file = join(runDir, 'ledger.jsonl');
    ensureDir(runDir);
    if (existsSync(this.file)) {
      const lines = readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
      if (lines.length) { const last = JSON.parse(lines[lines.length - 1]) as LedgerEntry; this.lastHash = last.entry_hash; this.seq = last.seq; }
    }
  }
  get lastSeq() { return this.seq; }

  append(n: NewEntry): LedgerEntry {
    const seq = this.seq + 1;
    const artifacts: { path: string; sha256: string }[] = [];
    for (const a of n.artifacts ?? []) {
      const rel = `artifacts/${String(seq).padStart(4, '0')}-${a.name}`;
      const abs = join(this.runDir, rel);
      ensureDir(dirname(abs));
      writeFileSync(abs, a.content);
      artifacts.push({ path: rel, sha256: sha256(typeof a.content === 'string' ? Buffer.from(a.content) : a.content) });
    }
    const base: Omit<LedgerEntry, 'entry_hash'> = {
      seq, ts: new Date().toISOString(), run_id: this.runId, state_from: n.state_from, state_to: n.state_to,
      event: n.event, actor: n.actor, payload_sha256: sha256(canonicalJson(n.payload ?? null)), artifacts,
      ...(n.usage ? { usage: n.usage } : {}), prev_hash: this.lastHash,
    };
    const entry: LedgerEntry = { ...base, entry_hash: hashEntry(base) };
    appendFileSync(this.file, JSON.stringify(entry) + '\n');
    this.lastHash = entry.entry_hash; this.seq = seq;
    return entry;
  }

  entries(): LedgerEntry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  /** Write the seal file recording the final seq and root hash (detects tail truncation). */
  seal() {
    writeFileSync(join(this.runDir, 'seal.json'), JSON.stringify({ last_seq: this.seq, root_hash: this.lastHash }, null, 2));
  }
}
