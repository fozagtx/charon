import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export function tmp(prefix = 't'): string {
  const base = join(ROOT, '.tmp'); mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix + '-'));
}
