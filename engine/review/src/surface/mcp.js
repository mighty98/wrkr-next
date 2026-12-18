// MCP server (stdio). Lets Claude Code, Cursor or any MCP client run the
// review. Two ways to use it:
//   - review_diff / review_pr: the full pipeline with the user's own key (BYOK) or wrkr Cloud
//   - review_context: no key at all; returns the packed context + instructions so the
//     calling agent's own model does the review
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { runReview } from './cli.js';
import { contextOnly, explain, applyFix } from '../core/agent.js';
import { VERSION } from '../core/review.js';
import { hasAI } from '../model/llm.js';

const lastFile = path.join(os.tmpdir(), 'wrkr-review-last.json');
// No key, no agent, no cloud: the agent calling us IS the model. Hand it the
// packed context and the instructions so it writes the review itself.
const anyAI = () => hasAI() || (!!process.env.WRKR_API_KEY && process.env.WRKR_AI !== 'none' && process.env.WRKR_AI !== 'key');
async function youReview(args) {
  const pack = await contextOnly(args);
  return text({
    note: 'No AI key is set for thewrkr, so you (the calling agent) do the review with your own model: follow `instructions`, read `prompt`, and answer with JSON matching `output_schema`. The free static results are already in `static`.',
    ...pack,
  });
}
const text = (obj) =>({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });

export async function runMcp() {
  const server = new McpServer({ name: 'wrkr-review', version: VERSION });
  const common = {
    repo: z.string().optional().describe('Path to the git repository (default: current directory)'),
    base: z.string().optional().describe('Base ref (default: origin/HEAD, main or master)'),
    head: z.string().optional().describe('Head ref (default: HEAD, or the working tree when it has uncommitted changes)'),
    static_only: z.boolean().optional().describe('Skip the AI review: blast radius, checked facts and bloat only (free)'),
  };

  server.registerTool('review_diff', {
    title: 'Review a diff',
    description: 'Review the changes between base and head (default: current branch vs main, including uncommitted changes). Returns wrkr-review/1 JSON: findings (line, why, failing scenario, confidence, verified/checked/suspected, suggested fix), blast radius, bloat and cost.',
    inputSchema: common,
  }, async (a) => {
    if (!a.static_only && !anyAI()) return youReview({ repo: a.repo, base: a.base, head: a.head });
    const r = await runReview({ repo: a.repo, base: a.base, head: a.head, noLlm: !!a.static_only }, { log: () => {} });
    fs.writeFileSync(lastFile, JSON.stringify(r));
    return text(r);
  });

  server.registerTool('review_pr', {
    title: 'Review a pull request',
    description: 'Fetch GitHub pull request <number> from origin and review it. Same output as review_diff.',
    inputSchema: { repo: common.repo, pr: z.union([z.number(), z.string()]).describe('PR number or URL'), static_only: common.static_only },
  }, async (a) => {
    if (!a.static_only && !anyAI()) return youReview({ repo: a.repo, pr: String(a.pr) });
    const r = await runReview({ repo: a.repo, pr: String(a.pr), noLlm: !!a.static_only }, { log: () => {} });
    fs.writeFileSync(lastFile, JSON.stringify(r));
    return text(r);
  });

  server.registerTool('review_context', {
    title: 'Review context (bring your own model)',
    description: 'No AI key needed. Returns the reviewer instructions, the packed context (changed functions, callers, definitions, tests) and the output schema, so you can perform the review with your own model. Also returns the free static results (checked facts, bloat, blast radius).',
    inputSchema: { repo: common.repo, base: common.base, head: common.head },
  }, async (a) => text(await contextOnly({ repo: a.repo, base: a.base, head: a.head })));

  server.registerTool('explain_finding', {
    title: 'Explain a finding',
    description: 'Explain one finding from the last review (or from a result file) in plain words, optionally answering a question about it.',
    inputSchema: { id: z.string().describe('Finding id (F1...) or fingerprint'), question: z.string().optional(), result_file: z.string().optional() },
  }, async (a) => text((await explain(a.result_file || lastFile, a.id, a.question)).text));

  server.registerTool('apply_fix', {
    title: 'Apply a suggested fix',
    description: 'Apply the suggested fix of one finding to the working tree. Refuses if the lines changed since the review.',
    inputSchema: { id: z.string(), result_file: z.string().optional(), repo: common.repo },
  }, async (a) => text(applyFix(a.result_file || lastFile, a.id, a.repo)));

  const transport = new StdioServerTransport();
  const closed = new Promise((resolve) => { transport.onclose = resolve; process.stdin.on('end', resolve); });
  await server.connect(transport);
  await closed; // keep serving until the client disconnects
}
