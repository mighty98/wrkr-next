#!/usr/bin/env node
// The graph tools as an MCP server (stdio), handed to the coding agent in ACP
// session/new so it can explore the code graph while it reviews. Same tools and
// same budget as the API path (src/graphtools.js). Read-only, repository-scoped.
//   node graph-mcp.js --root <repo> --base <sha> --head <sha> [--langs a,b] [--budget 12]
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Repo } from '../source/repo.js';
import { graphTools } from './graphtools.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const repo = new Repo({ root: arg('root', process.cwd()), base: arg('base'), head: arg('head') });
const g = graphTools(repo, { langs: (arg('langs', '') || '').split(',').filter(Boolean), budget: Number(arg('budget', 12)) });

const server = new Server({ name: 'wrkr-graph', version: '0.1.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: g.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.input_schema, annotations: { readOnlyHint: true } })),
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const r = await g.call(req.params.name, req.params.arguments || {});
  return { content: [{ type: 'text', text: r.text }], ...(r.error ? { isError: true } : {}) };
});
await server.connect(new StdioServerTransport());
