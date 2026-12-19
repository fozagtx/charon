import OpenAI from 'openai';
import { BlockedError } from '../util/errors.js';
import type { Usage } from '../types.js';

export const SAVANT_BASE_URL = 'https://api.subq.ai/v1';
export const SAVANT_MODEL = 'subq-savant-1.4';

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface CompleteRequest {
  messages: ChatMessage[];
  /** JSON Schema for the expected output; sent as response_format when the endpoint accepts it. */
  schema?: object & { $id?: string };
  /** Phase label (for logs and ledger only). */
  task: string;
  maxOutputTokens?: number;
}
export interface CompleteResponse { content: string; usage: Usage; model: string; latency_ms: number }

/** Interface every Savant client implements. The only implementation is the live OpenAI-SDK client. */
export interface SavantClient { readonly actor: string; complete(req: CompleteRequest): Promise<CompleteResponse> }

export const keyIsSet = (): boolean => !!process.env.SUBQ_API_KEY && process.env.SUBQ_API_KEY.trim().length > 0;

export function requireKey(): void {
  if (!keyIsSet()) throw new BlockedError('SUBQ_API_KEY not set: model phases cannot run (BLOCKED). Export SUBQ_API_KEY and re-run.');
}

export class LiveSavantClient implements SavantClient {
  actor = `savant:${SAVANT_MODEL}`;
  private oai: OpenAI;
  private useSchema = true;
  constructor(opts: { baseURL?: string; model?: string; apiKey?: string; actorLabel?: string } = {}) {
    if (!opts.apiKey) requireKey();
    if (opts.actorLabel) this.actor = opts.actorLabel;
    this.oai = new OpenAI({ apiKey: opts.apiKey ?? process.env.SUBQ_API_KEY!, baseURL: opts.baseURL ?? SAVANT_BASE_URL, maxRetries: 2, timeout: 20 * 60_000 });
    this.model = opts.model ?? SAVANT_MODEL;
  }
  private model: string;

  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    const t0 = Date.now();
    const body: any = { model: this.model, messages: req.messages, max_tokens: req.maxOutputTokens ?? 64_000 };
    if (req.schema && this.useSchema) body.response_format = { type: 'json_schema', json_schema: { name: String(req.schema.$id ?? 'out'), schema: req.schema, strict: false } };
    let res;
    try { res = await this.oai.chat.completions.create(body); }
    catch (e: any) {
      if (body.response_format && e?.status === 400) { this.useSchema = false; delete body.response_format; res = await this.oai.chat.completions.create(body); }
      else throw sanitize(e);
    }
    const u: any = res.usage ?? {};
    return {
      content: res.choices[0]?.message?.content ?? '', model: res.model ?? this.model, latency_ms: Date.now() - t0,
      usage: { prompt_tokens: u.prompt_tokens ?? 0, cached_tokens: u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens, completion_tokens: u.completion_tokens ?? 0 },
    };
  }
}

function sanitize(e: any): Error {
  const key = process.env.SUBQ_API_KEY ?? '';
  let msg = String(e?.message ?? e);
  if (key) msg = msg.split(key).join('[redacted]');
  const err = new Error(`Savant API error${e?.status ? ` (HTTP ${e.status})` : ''}: ${msg}`);
  (err as any).fatal = e?.status === 401 || e?.status === 402 || e?.status === 403;
  return err;
}

// ---------------------------------------------------------------------------------------------
// Keyless backend: the real `opencode run` CLI with the free Savant model. No API key involved.
// ---------------------------------------------------------------------------------------------
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';

/** Measured (docs/opencode-context-probe.json): full-context calls via opencode are reliable to 3.5M est tokens; above that OpenCode compacts or errors. */
export const OPENCODE_WINDOW_EST = 3_400_000;
export const OPENCODE_MODEL = 'opencode/subq-savant-1.4-free';
export type BackendName = 'opencode' | 'api';

/** SAVANT_BACKEND=opencode|api. Default: api when SUBQ_API_KEY is set, otherwise opencode (keyless). */
export function backendName(): BackendName {
  const b = (process.env.SAVANT_BACKEND ?? '').toLowerCase();
  if (b === 'api' || b === 'opencode') return b;
  return keyIsSet() ? 'api' : 'opencode';
}

export function backendAvailable(): { ok: boolean; backend: BackendName; reason?: string } {
  const backend = backendName();
  if (backend === 'api') return keyIsSet() ? { ok: true, backend } : { ok: false, backend, reason: 'SUBQ_API_KEY not set: model phases cannot run via the direct API backend (BLOCKED)' };
  const r = spawnSync('opencode', ['--version'], { encoding: 'utf8', timeout: 15000 });
  return r.status === 0 ? { ok: true, backend } : { ok: false, backend, reason: 'opencode CLI not found or not runnable (BLOCKED)' };
}

export function createSavantClient(): SavantClient {
  const a = backendAvailable();
  if (!a.ok) throw new BlockedError(a.reason!);
  return a.backend === 'api' ? new LiveSavantClient() : new OpencodeSavantClient();
}

export interface OpencodeEvents { text: string; usage: Usage; error?: string; sessionID?: string }

/** Parse `opencode run --format json` JSON-lines output. */
export function parseOpencodeEvents(out: string): OpencodeEvents {
  let text = ''; const usage: Usage = { prompt_tokens: 0, cached_tokens: 0, completion_tokens: 0 }; let error: string | undefined; let sessionID: string | undefined;
  for (const line of out.split('\n')) {
    const t = line.trim(); if (!t.startsWith('{')) continue;
    let e: any; try { e = JSON.parse(t); } catch { continue; }
    sessionID ??= e.sessionID;
    if (e.type === 'text' && typeof e.part?.text === 'string') text += e.part.text;
    else if (e.type === 'step_finish' && e.part?.tokens) {
      const k = e.part.tokens; usage.prompt_tokens += (k.input ?? 0) + (k.cache?.read ?? 0); usage.cached_tokens = (usage.cached_tokens ?? 0) + (k.cache?.read ?? 0); usage.completion_tokens += (k.output ?? 0) + (k.reasoning ?? 0);
    } else if (e.type === 'error') error = JSON.stringify(e.error ?? e).slice(0, 500);
  }
  return { text, usage, error, sessionID };
}

/**
 * Savant through the OpenCode CLI. The whole conversation (system + turns, with anchored corpora) is piped to `opencode run` on
 * stdin; the CLI is run from the OS temp dir so this repo's opencode.json (MCP tools) is NOT loaded
 * into the reasoning call. Usage is what OpenCode reports (it includes OpenCode's own ~53K-token system/tool overhead).
 */
export class OpencodeSavantClient implements SavantClient {
  actor: string;
  constructor(private opts: { model?: string; timeoutMs?: number } = {}) {
    this.actor = `savant:${opts.model ?? process.env.CHARON_OPENCODE_MODEL ?? OPENCODE_MODEL}@opencode`;
  }
  complete(req: CompleteRequest): Promise<CompleteResponse> {
    const model = this.opts.model ?? process.env.CHARON_OPENCODE_MODEL ?? OPENCODE_MODEL;
    const instruction = 'The text below is a conversation transcript (SYSTEM instructions, then USER/ASSISTANT turns). Act as the assistant for the LAST USER turn. Do not use any tools. Reply with ONLY the single JSON object that turn asks for: no prose, no markdown fences.';
    // The transcript goes through stdin: `opencode run -f` refuses attachments over 10 MiB (measured), stdin carried 11.8 MB.
    const body = instruction + '\n\n' + req.messages.map((m) => `===== ${m.role.toUpperCase()} =====\n${m.content}`).join('\n\n') + '\n\n===== END OF TRANSCRIPT =====\n' + instruction + '\n';
    const t0 = Date.now();
    return new Promise((res, rej) => {
      const p = spawn('opencode', ['run', '-m', model, '--format', 'json'], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      const to = setTimeout(() => p.kill('SIGKILL'), this.opts.timeoutMs ?? 30 * 60_000);
      p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
      p.stdin.on('error', () => { /* child may exit early; surfaced via close */ });
      p.stdin.end(body);
      p.on('error', (e) => { clearTimeout(to); rej(new Error(`failed to start opencode: ${e.message}`)); });
      p.on('close', (code) => {
        clearTimeout(to);
        const ev = parseOpencodeEvents(out);
        if (ev.error || (code !== 0 && !ev.text)) return rej(Object.assign(new Error(`opencode backend error (exit ${code}): ${ev.error ?? err.slice(-400)}`), { fatal: false }));
        res({ content: ev.text, usage: ev.usage, model, latency_ms: Date.now() - t0 });
      });
    });
  }
}
