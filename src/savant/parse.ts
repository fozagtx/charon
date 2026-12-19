import { gateSchema } from '../orchestrator/gates.js';

export interface ParseOk<T> { ok: true; value: T }
export interface ParseErr { ok: false; errors: string[] }

/** Strict parse: the whole response must be one JSON object (a single surrounding ``` fence is tolerated). */
export function parseModelJson<T = any>(content: string, schema: object): ParseOk<T> | ParseErr {
  let s = content.trim();
  const fence = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(s);
  if (fence) s = fence[1].trim();
  let v: unknown;
  try { v = JSON.parse(s); } catch (e: any) { return { ok: false, errors: [`response is not a single valid JSON object: ${e.message}`] }; }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return { ok: false, errors: ['response must be a JSON object'] };
  const g = gateSchema(schema, v);
  return g.ok ? { ok: true, value: v as T } : { ok: false, errors: g.errors };
}
