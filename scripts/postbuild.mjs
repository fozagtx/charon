import { writeFileSync, mkdirSync } from 'node:fs';
const { ALL_SCHEMAS } = await import('../dist/src/mcp/schemas/index.js');
mkdirSync('src/mcp/schemas', { recursive: true });
for (const [name, s] of Object.entries(ALL_SCHEMAS)) writeFileSync(`src/mcp/schemas/${name}.schema.json`, JSON.stringify(s, null, 2) + '\n');
