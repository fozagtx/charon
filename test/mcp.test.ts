import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../src/mcp/server.js';
import { Ledger } from '../src/ledger/ledger.js';
import { ROOT, tmp } from './helpers.js';

const EXPECTED = ['charon_start', 'charon_status', 'charon_baseline', 'charon_build_corpus', 'charon_pack', 'charon_submit_deltas', 'charon_submit_risks', 'charon_submit_narrative', 'charon_submit_patch', 'charon_verify_patch', 'charon_get_evidence', 'charon_report', 'charon_ledger_verify'];
const body = (r: any) => JSON.parse(r.content[0].text);

async function connect() {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = buildServer(); await server.connect(a);
  const client = new Client({ name: 't', version: '0' }); await client.connect(b);
  return client;
}

test('MCP (official SDK, in-memory transport): all PRD charon_* tools are registered', async () => {
  const c = await connect(); const names = (await c.listTools()).tools.map((t) => t.name);
  for (const n of EXPECTED) assert.ok(names.includes(n), n);
});
test('MCP: charon_start refuses an unpinned environment (R7) as a structured result', async () => {
  const d = tmp('mcpapp'); writeFileSync(join(d, 'package.json'), '{}');
  const c = await connect();
  const r: any = await c.callTool({ name: 'charon_start', arguments: { app: d, lib: 'marked', from: '4.3.0', to: '9.1.6', mode: 'analyze' } });
  assert.equal(r.isError, true); assert.equal(body(r).rule, 'R7');
});
test('MCP: out-of-order tools are refused with R10 (pack before intake of a started run)', async () => {
  const c = await connect();
  const s: any = await c.callTool({ name: 'charon_start', arguments: { app: join(ROOT, 'examples', 'docsite'), lib: 'marked', from: '4.3.0', to: '9.1.6', mode: 'analyze' } });
  const st = body(s); assert.equal(st.state, 'INTAKE');
  const r: any = await c.callTool({ name: 'charon_pack', arguments: { run_id: st.run_id } });
  assert.equal(r.isError, true); assert.equal(body(r).rule, 'R10');
  const sub: any = await c.callTool({ name: 'charon_submit_risks', arguments: { run_id: st.run_id, payload: { risks: [] } } });
  assert.equal(sub.isError, true); assert.equal(body(sub).rule, 'R10');
});
test('MCP: charon_ledger_verify detects tampering in a run directory', async () => {
  const d = tmp('mcpl'); mkdirSync(d, { recursive: true });
  const l = new Ledger(d, 'r'); l.append({ state_from: 'INIT', state_to: 'INIT', event: 'genesis', actor: 'o' }); l.append({ state_from: 'INIT', state_to: 'INTAKE', event: 'i', actor: 'o' });
  const c = await connect();
  assert.equal(body(await c.callTool({ name: 'charon_ledger_verify', arguments: { run_dir: d } })).ok, true);
  const f = join(d, 'ledger.jsonl'); const ls = (await import('node:fs')).readFileSync(f, 'utf8').replace('"event":"i"', '"event":"x"'); writeFileSync(f, ls);
  assert.equal(body(await c.callTool({ name: 'charon_ledger_verify', arguments: { run_dir: d } })).ok, false);
});
test('MCP over real stdio: the compiled server process lists its tools', async () => {
  const t = new StdioClientTransport({ command: process.execPath, args: [join(ROOT, 'dist', 'src', 'mcp', 'server.js')] });
  const c = new Client({ name: 't', version: '0' }); await c.connect(t);
  const names = (await c.listTools()).tools.map((x) => x.name);
  assert.ok(EXPECTED.every((n) => names.includes(n)));
  await c.close();
});
