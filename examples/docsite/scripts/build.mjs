// "Build" step: syntax-check every source file and make sure the module graph links.
import { readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
for (const f of readdirSync('src')) execFileSync('node', ['--check', `src/${f}`], { stdio: 'inherit' });
await import('../src/index.js');
console.log('build ok');
