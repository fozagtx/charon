import AjvModule from 'ajv';
const Ajv: any = (AjvModule as any).default ?? AjvModule;
import type { RefError } from '../types.js';

export type GateId = 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7' | 'G8';
export interface GateResult { gate: GateId; ok: boolean; detail: string }

const ajv = new Ajv({ allErrors: true, strict: false });
const cache = new Map<object, ReturnType<typeof ajv.compile>>();

/** G1: payload valid against JSON Schema. */
export function gateSchema(schema: object, payload: unknown): GateResult & { errors: string[] } {
  let v = cache.get(schema);
  if (!v) { v = ajv.compile(schema); cache.set(schema, v); }
  const ok = v(payload) as boolean;
  const errors = ok ? [] : (v.errors ?? []).map((e: any) => `${e.instancePath || '/'} ${e.message}`);
  return { gate: 'G1', ok, detail: ok ? 'schema valid' : errors.slice(0, 5).join('; '), errors };
}
export const gateCitation = (errs: RefError[]): GateResult => ({ gate: 'G2', ok: !errs.some((e) => e.rule === 'R1'), detail: errs.filter((e) => e.rule === 'R1').map((e) => e.code).join(',') || 'all refs resolve and match' });
export const gateDual = (errs: RefError[]): GateResult => ({ gate: 'G3', ok: !errs.some((e) => e.rule === 'R2'), detail: errs.filter((e) => e.rule === 'R2').map((e) => e.code).join(',') || 'user and library refs present' });
export const gateDelta = (errs: RefError[]): GateResult => ({ gate: 'G4', ok: !errs.some((e) => e.code === 'UNKNOWN_DELTA'), detail: errs.some((e) => e.code === 'UNKNOWN_DELTA') ? 'UNKNOWN_DELTA' : 'all delta ids accepted' });
export const gateCoverage = (uncovered: number, total: number): GateResult => ({ gate: 'G5', ok: uncovered === 0, detail: `${total - uncovered}/${total} indexed usages covered` });
export const gateAdversary = (unreviewed: number): GateResult => ({ gate: 'G6', ok: unreviewed === 0, detail: unreviewed ? `${unreviewed} risks without adversary verdict` : 'every risk has an adversary verdict' });
export const gatePolicy = (violations: number): GateResult => ({ gate: 'G7', ok: violations === 0, detail: violations ? `${violations} policy violations (R4/R5)` : 'patch policy holds' });
export const gateSandbox = (ok: boolean, detail: string): GateResult => ({ gate: 'G8', ok, detail });
