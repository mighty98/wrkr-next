#!/usr/bin/env node
// The review engine as a program: `wrkr review` starts it (cli/mcp-tools.js), in a git repository.
//   (no command)         review the current branch (+ uncommitted changes) against its base
//   context --json       the context pack only, for an agent that brings its own model
//   ask --request FILE   explain | fix | ask | describe, answered with the change's review context
//   dismissed            findings of any check and what the team dismissed before (stdin): which of the reasons hold
import { newFiles, writeProject } from '../../../project.js';
import { applyAiPolicy, requireAllowed } from '../model/ai-policy.js';
import fs from 'node:fs';
import path from 'node:path';
import { askStarter } from '../../../reading/starter.js';
import { execFileSync } from 'node:child_process';
import { review, SHOW, VERSION } from '../core/review.js';
import { loadConfig } from '../config/config.js';
import { repoRoot, defaultBase, git, EMPTY_TREE } from '../source/git.js';
import { toSarif, toText, summaryMarkdown } from '../report/output.js';
import { toReport } from '../report/v1.js';
import { aiSource, closeAgent } from '../model/llm.js';

const SEV = { none: 99, critical: 4, high: 3, medium: 2, low: 1 };

export function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) {
      const [k, v] = t.slice(2).split('=');
      const key = k.replace(/-(\w)/g, (_, c) => c.toUpperCase());
      if (v !== undefined) a[key] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--') && !['json', 'noLlm', 'help', 'version', 'exactBase', 'quiet', 'legacyJson', 'whole', 'early'].includes(key)) a[key] = argv[++i];
      else a[key] = true;
    } else a._.push(t);
  }
  return a;
}

/** What a person waits for: `wrkr review` shows these lines while it runs (cli/mcp-tools.js), the rest only when it fails. */
export const SAID = '... ';
export async function runReview(args, { log = (m) => process.stderr.write(m + '\n') } = {}) {
  const root = repoRoot(path.resolve(args.repo || args.path || process.cwd()));
  const cfg = loadConfig(root, args.config);
  if (args.show) { if (!SHOW.includes(args.show)) throw new Error(`--show takes ${SHOW.join(', ')}`); cfg.show = args.show; }
  if (args.effort) cfg.effort = args.effort;
  let base = args.base;
  let head = args.head;
  let title = args.title || '';
  let body = args.body || '';
  if (args.pr) {
    const num = String(args.pr).match(/(\d+)\s*$/)[1];
    git(root, ['fetch', '-q', 'origin', `pull/${num}/head:refs/wrkr/pr-${num}`]);
    head = `refs/wrkr/pr-${num}`;
    const meta = ghJSON(root, ['pr', 'view', num, '--json', 'title,body,baseRefName']);
    if (meta) {
      title = title || meta.title; body = body || meta.body || '';
      if (!base) { git(root, ['fetch', '-q', 'origin', meta.baseRefName], { allowFail: true }); base = `origin/${meta.baseRefName}`; }
    }
  }
  // --whole: every file as it is now, not a change (with --files: only those files or folders).
  if (args.whole) base = EMPTY_TREE;
  if (!base) base = defaultBase(root);
  if (!base) throw new Error('No base branch found. Pass --base <ref>.');
  if (!head) {
    const dirty = (git(root, ['status', '--porcelain', '--untracked-files=no'], { allowFail: true }) || '').trim();
    head = dirty ? 'WORKTREE' : 'HEAD';
  }
  const unseen = args.pr || args.head ? '' : newFiles(root);
  if (unseen) log(unseen);
  log(base === EMPTY_TREE ? `wrkr review ${VERSION}: whole files${args.files ? ` in ${args.files}` : ''}` : `wrkr review ${VERSION}: ${base}..${head === 'WORKTREE' ? 'working tree' : head}`);

  // Only what the AI policy allows stays in the environment (WRKR_AI_ALLOW / WRKR_AI_AGENTS from the wrkr CLI).
  if (!args.noLlm) applyAiPolicy(process.env);
  const ai = process.env.WRKR_AI;
  const agent = process.env.WRKR_AGENT || process.env.WRKR_AGENT_CMD;
  const noLlm = !!args.noLlm || (ai === 'none' && !agent);
  log(noLlm ? 'AI: off (static checks only)' : `AI: ${aiSource().text}`);
  // --only-lines <file.json> ({ "path": [newLine, ...] }): review only those lines (incremental re-review of new commits).
  const onlyLines = args.onlyLines ? new Map(Object.entries(JSON.parse(fs.readFileSync(args.onlyLines, 'utf8'))).map(([p, ls]) => [p, new Set(ls.map(Number))])) : null;
  const r = await review({ root, base, head, title, body, prNumber: args.pr ? String(args.pr) : null, config: cfg, prove: args.prove ?? askStarter(), noLlm, say: (s) => log(`${SAID}${s}`), early: !!args.early, exactBase: !!args.exactBase, includePacks: !!args.includePacks, models: pickModels(args), ...(onlyLines ? { onlyLines } : {}), ...(args.files ? { files: String(args.files).split(',').map((s) => s.trim()).filter(Boolean) } : {}) });
  if (unseen) r.new_files = unseen;
  if (onlyLines) r.incremental = { files: onlyLines.size, lines: [...onlyLines.values()].reduce((n, s) => n + s.size, 0) };
  return r;
}

function pickModels(a) {
  const m = {};
  if (a.model) m.ask = m.judge = a.model;
  if (a.judgeModel) m.judge = a.judgeModel;
  return m;
}

function ghJSON(root, args) {
  try { return JSON.parse(execFileSync('gh', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch { return null; }
}

function writeOutputs(r, a) {
  if (a.out) writeProject(process.cwd(), a.out, JSON.stringify(a.legacyJson ? r : toReport(r), null, 2));
  if (a.sarif) writeProject(process.cwd(), a.sarif, JSON.stringify(toSarif(r), null, 2));
  if (a.md) writeProject(process.cwd(), a.md, summaryMarkdown(r, { inline: false }));
}

const HELP = `The review engine behind \`wrkr review\` (version ${VERSION}). People run \`wrkr review\`.

Usage:
  wrkr-review.js [options]                 review the current branch against its base
  wrkr-review.js context [options]         print the review context pack (bring your own model)
  wrkr-review.js ask --request <file.json> explain | fix | ask | describe, with the change's context
  wrkr-review.js dismissed                 { findings, cases } on stdin: whether the reason somebody gave
                                           for an earlier finding holds for one of these

Options:
  --base <ref>        base to diff against (default: origin/HEAD, main, master)
  --whole             review files as they are, not a change (every file, or those in --files)
  --files <a,b>       only these files or folders
  --head <ref>        head to review (default: HEAD, or the working tree when it has changes)
  --pr <n|url>        review GitHub PR n from origin
  --repo <path>       repository path (default: cwd; --path is the same)
  --json              print the result as JSON (schema wrkr.report/v1) to stdout
  --legacy-json       print the older wrkr-review/1 JSON instead
  --out <file>        also write JSON;  --sarif <file>  SARIF 2.1.0;  --md <file>  Markdown summary
  --early             on the first look at a project, say at once what is certain from what the change reaches
  --no-llm            static analysis only: blast radius, checked facts (free, no key)
  --show <what>       brief: what gives somebody a wrong result, and how many less important things there
                      are (default); all: those too, on their lines
  --fail-on <sev>     exit 1 when something breaks, at or above critical|high|medium|low
  --model <id>        the model that reviews (default claude-haiku-5-5); --judge-model for the one that settles
  --effort <level>    how hard it thinks about each part (default medium)
  --agent <name>      run the AI on your own coding agent, no key: claude | codex | gemini | copilot | opencode
  --config <file>     config file (default .wrkr.yml)

Who runs the AI (first match wins):
  --agent / WRKR_AGENT     your coding agent on this computer, over ACP; your plan pays, no key
  WRKR_AGENT_CMD           any other ACP agent, e.g. "my-agent --acp"
  ANTHROPIC_API_KEY        your own key
  nothing                  static checks only (free)`;

export async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  const cmd = a._[0] || 'review';
  if (a.help || cmd === 'help') { process.stdout.write(HELP + '\n'); return 0; }
  if (a.version) { process.stdout.write(VERSION + '\n'); return 0; }
  if (typeof a.agent === 'string') { process.env.WRKR_AGENT = a.agent; delete process.env.WRKR_AGENT_CMD; }
  try {
    if (typeof a.agent === 'string') requireAllowed('agent', a.agent);
    if (cmd === 'review') {
      const r = await runReview(a);
      writeOutputs(r, a);
      process.stdout.write(a.json || a.legacyJson ? JSON.stringify(a.legacyJson ? r : toReport(r), null, 2) + '\n' : toText(r) + '\n');
      const gate = SEV[a.failOn || loadConfig(r.repo).failOn || 'none'];
      return r.findings.some((f) => f.kind === 'breaks' && SEV[f.severity] >= gate) ? 1 : 0;
    }
    if (cmd === 'context') {
      const { contextOnly } = await import('../core/agent.js');
      const r = await contextOnly(a);
      process.stdout.write(a.json ? JSON.stringify(r, null, 2) + '\n' : r.prompt + '\n');
      return 0;
    }
    if (cmd === 'ask') {
      // ask --request <file.json>: explain | fix | ask | describe, answered with the change's review context.
      const { ask } = await import('../core/ask.js');
      const r = await ask({ ...a, request: JSON.parse(fs.readFileSync(a.request, 'utf8')) });
      process.stdout.write(JSON.stringify(r, null, a.json ? 2 : 0) + '\n');
      return r.error ? 2 : 0;
    }
    if (cmd === 'dismissed') {
      // { findings, cases, same } on stdin; answered with { held: [{ n, case, holds, because, line, page?, added }], failed, cost }.
      const { heldFrom } = await import('../core/held.js');
      process.stdout.write(JSON.stringify(await heldFrom({ ...a, ...JSON.parse(fs.readFileSync(0, 'utf8')) })) + '\n');
      return 0;
    }
    process.stderr.write(`unknown command ${cmd}\n${HELP}\n`);
    return 2;
  } catch (e) {
    if (a.json) process.stdout.write(JSON.stringify({ schema: 'wrkr.report/v1', check: 'review', error: String(e.message || e) }) + '\n');
    process.stderr.write(`wrkr review: ${e.message || e}\n`);
    return 2;
  } finally {
    closeAgent();
  }
}
