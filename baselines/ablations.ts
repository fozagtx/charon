import { renderCorpus } from '../src/corpus/corpus.js';
import { ARM_SYSTEM, askArm, finish, type ArmResult, type Finding } from './common.js';
import type { SavantClient } from '../src/savant/client.js';
import type { ArmInputs } from './rag.js';

/** B3: Savant, whole user repo + release notes/docs only (no library internals). One request. */
export async function runB3(client: SavantClient, i: ArmInputs): Promise<ArmResult> {
  const t0 = Date.now(); const usage = { prompt_tokens: 0, cached_tokens: 0, completion_tokens: 0, requests: 0 };
  const f = await askArm(client, ARM_SYSTEM(i.lib, i.from, i.to), renderCorpus(i.docs) + renderCorpus(i.user), usage);
  return finish('b3', f, usage, t0, ['no lib_diff, lib_old or lib_new in context']);
}

/** B4: Savant with the full library side, user repo chunked file by file (no cross-file view of the user side). */
export async function runB4(client: SavantClient, i: ArmInputs): Promise<ArmResult> {
  const t0 = Date.now(); const usage = { prompt_tokens: 0, cached_tokens: 0, completion_tokens: 0, requests: 0 }; const findings: Finding[] = [];
  const lib = renderCorpus(i.docs) + renderCorpus(i.diff) + renderCorpus(i.libOld) + renderCorpus(i.libNew);
  for (const f of i.user.files.values()) {
    if (!/\.(m|c)?(j|t)sx?$|\.py$/.test(f.path)) continue;
    findings.push(...(await askArm(client, ARM_SYSTEM(i.lib, i.from, i.to), lib + `<corpus name="user_repo"><file path="${f.path}">\n${f.lines.map((l, n) => `${n + 1}| ${l}`).join('\n')}\n</file></corpus>`, usage)));
  }
  return finish('b4', findings, usage, t0, ['one request per user file; library side complete in each']);
}
