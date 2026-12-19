import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Ecosystem } from './corpus/fetchLibrary.js';

export interface AppConfig {
  build?: string | null; typecheck?: string | null;
  test: { cmd: string; format: 'tap' | 'pytest' | 'exitcode' };
  probes: string[];
  codemod?: string | null;
  install?: { old?: string; new?: string };
  sandbox: { image: string };
  coupledDeps?: { name: string; from: string; to: string }[];
  extraTestPatterns?: string[];
}

export function defaultConfig(eco: Ecosystem): AppConfig {
  return eco === 'npm'
    ? { build: null, typecheck: null, test: { cmd: 'npm test --silent', format: 'exitcode' }, probes: [], sandbox: { image: 'node:22-slim' },
        install: { old: 'npm ci --ignore-scripts --no-audit --no-fund', new: 'npm install --ignore-scripts --no-audit --no-fund {lib}@{to}' } }
    : { build: null, typecheck: null, test: { cmd: 'python -m pytest -q -rA', format: 'pytest' }, probes: [], sandbox: { image: 'python:3.12-slim' },
        install: { old: 'pip install -q -r requirements.txt', new: 'pip install -q {lib}=={to}' } };
}

export function loadConfig(appDir: string, eco: Ecosystem): AppConfig {
  const d = defaultConfig(eco);
  const f = join(appDir, 'charon.config.json');
  if (!existsSync(f)) return d;
  const u = JSON.parse(readFileSync(f, 'utf8'));
  return { ...d, ...u, test: { ...d.test, ...(u.test ?? {}) }, sandbox: { ...d.sandbox, ...(u.sandbox ?? {}) }, install: { ...d.install, ...(u.install ?? {}) } };
}
