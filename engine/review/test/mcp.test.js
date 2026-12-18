import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { makeRepo } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('MCP server lists the review tools and runs review_diff statically', async () => {
  const root = makeRepo({ 'a.py': 'def f():\n    return 1\n' }, { 'a.py': 'from b import nope\n\ndef f():\n    return 2\n', 'b.py': 'Y = 2\n' });
  const env = { ...process.env }; delete env.ANTHROPIC_API_KEY; delete env.WRKR_API_KEY;
  const transport = new StdioClientTransport({ command: 'node', args: [path.join(here, '..', 'bin', 'wrkr-review.js'), 'mcp'], cwd: root, env });
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['apply_fix', 'explain_finding', 'review_context', 'review_diff', 'review_pr']);
  const res = await client.callTool({ name: 'review_diff', arguments: { repo: root, base: 'main', static_only: true } });
  const r = JSON.parse(res.content[0].text);
  assert.equal(r.schema, 'wrkr-review/1');
  assert.ok(r.findings.some((f) => /nope/.test(f.title)));
  const ctx = await client.callTool({ name: 'review_context', arguments: { repo: root, base: 'main' } });
  assert.match(JSON.parse(ctx.content[0].text).prompt, /CHANGED|changed regions/);
  await client.close();
});
