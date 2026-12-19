import { Corpora } from '../src/corpus/corpus.js';
import { ARM_SYSTEM, askArm, bm25, chunkCorpus, finish, type ArmResult, type Finding } from './common.js';
import type { SavantClient } from '../src/savant/client.js';
import type { Corpus } from '../src/corpus/corpus.js';

export interface ArmInputs { lib: string; from: string; to: string; user: Corpus; docs: Corpus; diff: Corpus; libOld: Corpus; libNew: Corpus; corpora: Corpora }

/** B1 (short-context LLM) and B2 (Savant): same retrieval. Per user file: BM25 top-k chunks (~1.5K tokens) over lib_diff + lib_docs. */
export async function runRag(system: 'b1' | 'b2', client: SavantClient, i: ArmInputs, k = 8): Promise<ArmResult> {
  const t0 = Date.now(); const usage = { prompt_tokens: 0, cached_tokens: 0, completion_tokens: 0, requests: 0 }; const findings: Finding[] = [];
  const chunks = [...chunkCorpus(i.diff), ...chunkCorpus(i.docs)];
  for (const f of i.user.files.values()) {
    if (!/\.(m|c)?(j|t)sx?$|\.py$/.test(f.path)) continue;
    const top = bm25(chunks, f.text, k);
    const ctx = top.map((c) => `<chunk corpus="${c.corpus}" path="${c.path}" lines="${c.start}-${c.end}">\n${c.text}\n</chunk>`).join('\n');
    const user = `<corpus name="user_repo"><file path="${f.path}">\n${f.lines.map((l, n) => `${n + 1}| ${l}`).join('\n')}\n</file></corpus>\nRETRIEVED LIBRARY CHUNKS:\n${ctx}`;
    findings.push(...(await askArm(client, ARM_SYSTEM(i.lib, i.from, i.to), user, usage)));
  }
  return finish(system, findings, usage, t0, [`BM25 top-${k} chunks per user file over lib_diff+lib_docs; retrieval is deterministic code`]);
}
