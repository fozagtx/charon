import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { OpencodeSavantClient } from './client.js';

const WORDS = 'render heading anchor option default token parser lexer inline block list table escape sanitize link image code span emphasis strong quote break soft hard line text node tree walk visit hook plugin extension renderer slugger'.split(' ');

/** Deterministic readable filler (so the probe measures context capacity, not tokenizer quirks of random hex). */
function filler(approxTokens: number): string {
  const out: string[] = []; let n = 0; let i = 0;
  while (n < approxTokens) { const l = `${i}| ` + Array.from({ length: 10 }, (_, k) => WORDS[(i * 7 + k * 3) % WORDS.length]).join(' ') + ';'; out.push(l); n += Math.ceil(l.length / 4); i++; }
  return out.join('\n');
}

export interface ProbeRow { requested_est_tokens: number; ok: boolean; measured_prompt_tokens?: number; needle_start_found?: boolean; needle_end_found?: boolean; seconds: number; error?: string }

/** Real probe: attach a file with a needle at the start and one at the end; the free model must return both. */
export async function probeContext(sizes: number[], outDir: string): Promise<ProbeRow[]> {
  const client = new OpencodeSavantClient({ timeoutMs: 15 * 60_000 });
  mkdirSync(outDir, { recursive: true }); const rows: ProbeRow[] = [];
  for (const size of sizes) {
    const a = 'ALPHA-' + Math.random().toString(36).slice(2, 8).toUpperCase(); const z = 'OMEGA-' + Math.random().toString(36).slice(2, 8).toUpperCase();
    const body = `START MARKER CODE: ${a}\n` + filler(size) + `\nEND MARKER CODE: ${z}\n`;
    const t0 = Date.now();
    try {
      const r = await client.complete({ task: 'probe', messages: [{ role: 'system', content: 'You answer with JSON only.' }, { role: 'user', content: body + '\n\nReturn JSON {"start":"<START MARKER CODE>","end":"<END MARKER CODE>"} copied exactly from the text above.' }] });
      rows.push({ requested_est_tokens: size, ok: true, measured_prompt_tokens: r.usage.prompt_tokens, needle_start_found: r.content.includes(a), needle_end_found: r.content.includes(z), seconds: (Date.now() - t0) / 1000 });
    } catch (e: any) { rows.push({ requested_est_tokens: size, ok: false, seconds: (Date.now() - t0) / 1000, error: String(e.message).slice(0, 300) }); }
    writeFileSync(join(outDir, 'context-probe.json'), JSON.stringify({ model: 'opencode/subq-savant-1.4-free', via: 'opencode run (transcript on stdin)', measured_at: new Date().toISOString(), note: 'prompt tokens include OpenCode overhead (~53K)', rows }, null, 2));
    console.log(JSON.stringify(rows[rows.length - 1]));
  }
  return rows;
}
