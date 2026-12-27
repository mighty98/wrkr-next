#!/usr/bin/env node
// The one command line of the wrkr: `wrkr` (npm package thewrkr). Everything runs on this computer: no
// login, no upload. Accessibility and agent readiness keep their full options in cli/accessibility.js.
import '../engine/env.js';
import { complete } from '../engine/first.js';
import { newFiles, ownPlace, projectFile, readProject, trust, trusted, writeProject } from '../engine/project.js';
import { existsSync, statSync, readFileSync, appendFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { loadConfig } from '#config';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const COMMANDS = ['init', 'check', 'review', 'security', 'accessibility', 'verify', 'fix', 'explain', 'dismiss', 'report', 'learnings', 'address-rate', 'ai', 'mcp', 'config', 'trust', 'doctor', 'hook', 'ui', 'status', 'stop', 'resume'];
const ALIASES = { a11y: 'accessibility', agents: 'agent-readiness' };
// Older commands: still here, not in the help (accessibility's own: wrkr accessibility --help).
const LEGACY = ['scan', 'map', 'agent', 'ledger', 'render', 'install-browser', 'pr'];

export const HELP = `the wrkr ${VERSION}: code review, test & verify, security, and accessibility for people and agents

Usage
  wrkr                           what is here, and the one next command
  wrkr init [--agents]           writes .wrkr.yml and .wrkr/.gitignore, and reads your code into the graph
                                 every check uses (--agents: also a block in AGENTS.md)
  wrkr check                     every check enabled in .wrkr.yml, one exit code, one report; or only some:
                                 wrkr check --review --security --verify --a11y
  wrkr review                    code review of your changes
  wrkr security                  security: dependencies, secrets, code
  wrkr accessibility <url>       WCAG 2.2 A/AA for people, with evidence (alias a11y)
  wrkr accessibility <url> --agents  can AI agents find, read and use your site (alias agents)
  wrkr verify                    prove your change works: starts your app before and after it, uses what
                                 it touches in both, and reports what it broke, with a test to rerun
                                 (--start "npm run dev" or --url http://localhost:3000 say how, when
                                 the project does not)
  wrkr fix <id|report.json>      a proven fix: patch by your AI (--agent claude); a test fails before and
                                 passes after, build green, re-scanned; diff shown, applied on yes (--yes in CI);
                                 --pr opens a fix pull request (--pr N: into pull request N), --commit commits
                                 and pushes this branch; wrkr fix --deps [report.json]: dependency upgrades
  wrkr ui                        the wrkr in your browser (on this computer only): start checks, choose
                                 what they look at, watch them run, read and fix what they found
  wrkr <check> --background      run it without the terminal (a long whole-app check, say); then
  wrkr status | stop | resume    see where it is, stop it (what it learned is kept), go on from there
  wrkr explain <id>              why it is a problem, how it was checked, how sure
  wrkr dismiss <id> <reason>     not a problem here: learned for this repository (.wrkr/learnings.json)
  wrkr learnings [delete <n>]    what this repository learned from dismissals; delete one
  wrkr address-rate [--weeks 8]  share of the wrkr's PR comments authors addressed before merge, weekly (GitHub)
  wrkr report [--format md|html]  the WCAG 2.2 conformance report (VPAT layout) from the last accessibility run
  wrkr ai [signin|use <agent>]   your coding agents (signed in or not), keys, the order used; sign in to
                                 one, or choose the one to use (claude, codex, gemini, opencode, copilot)
  wrkr mcp [install claude|cursor|vscode|codex]
                                 the MCP server for your coding agent; install writes its settings
  wrkr config check|migrate      check .wrkr.yml, or rewrite an old one as version 1
  wrkr trust [off]               yes to this project: what it brings (its linters, its agent settings, its app)
                                 may run while you look at it
  wrkr doctor                    what is installed and set up here
  wrkr hook install|uninstall|status
                                 git hooks: secrets on commit, secrets + review + security on push

Flags
  --ai auto|agent[:name]|key|endpoint[:url]|none
                                 who runs the AI (default auto: your coding agent, your key, your
                                 endpoint, else none)
  --scope change|whole           what to look at: what changed, or the whole project (default: decided
                                 from where you are: a pull request, a hook or local changes mean the change;
                                 CI on the default branch, no git or nothing changed mean the whole project)
  --only a,b                     only these files, folders or routes (/cart): the whole of each
  --show brief|all               with review: what gives somebody a wrong result, and how many less important
                                 things there are (default); or those too, among the problems
  --base REF   --pr N            what to compare with; a pull request instead of local changes
  --json   --sarif               machine output on stdout
  --checks a,b                   with check: only these checks (review, security, accessibility, agent-readiness, verify)
  --out <dir>                    with check: also write wrkr-check.json and wrkr.sarif there
  --post                         with --pr N: put the result on that pull request, with your own git token
                                 (GITHUB_TOKEN, GITLAB_TOKEN, ... or WRKR_GIT_TOKEN; on GitHub also gh's):
                                 one status "the wrkr", one summary, inline comments
  --start CMD  --url URL  --base-url URL  --goal TEXT
                                 with verify: how to run your app, or where it runs; what the change should do
  --repro FILE                   with verify: rerun a repro test (.wrkr/verify/*.json) against --url

Everything runs on this computer. Exit codes: 0 pass, 1 blocking findings, 2 could not run.`;

// wrkr check --review --verify: only these checks, each by its own name.
const PICK = { review: 'review', security: 'security', accessibility: 'accessibility', a11y: 'accessibility', verify: 'verify' };
const GLOBAL_VALUE = ['ai', 'base', 'pr', 'path', 'diff', 'url', 'goal', 'agent', 'out', 'checks', 'start', 'base-url', 'repro', 'scope', 'only', 'show', 'weeks', 'format', 'product', 'port'];
const GLOBAL_FLAG = ['pre-commit', 'pre-push', 'commit', 'deps', 'json', 'sarif', 'apply', 'force', 'agents', 'yes', 'help', 'version', 'quiet', 'no-open', 'write', 'dry-run', 'post', 'whole', 'background', ...Object.keys(PICK)];

export function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') o.help = true;
    else if (a === '-v' || a === '--version') o.version = true;
    else if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (GLOBAL_FLAG.includes(k)) o[k] = inline ?? true;
      // wrkr fix --pr: open a fix pull request (--pr N: into pull request N's branch)
      else if (k === 'pr' && inline === undefined && o._[0] === 'fix' && (argv[i + 1] === undefined || argv[i + 1].startsWith('-') || !/^\d+$|^https?:/.test(argv[i + 1]))) o.pr = true;
      // (wrkr fix <folder> has options of its own: cli/accessibility.js reads them.)
      else if (!GLOBAL_VALUE.includes(k) && o._[0] !== 'fix') throw new Error(`unknown option --${k} (wrkr --help lists them)`);
      else if (GLOBAL_VALUE.includes(k) || inline !== undefined) { const v = inline ?? argv[++i]; if (v === undefined) throw new Error(`--${k} needs a value`); o[k] = v; }
      else o[k] = argv[i + 1] && !argv[i + 1].startsWith('-') ? argv[++i] : true;
    } else o._.push(a);
  }
  return o;
}

import { baseRef, changedFiles, deadWorkflow, DEAD_WORKFLOW, readiness, readinessLines } from './trust.js';

function fail(msg, code = 2) { console.error(`wrkr: ${msg}`); process.exit(code); }
const out = (s) => process.stdout.write(`${s}\n`);
const err = (s) => process.stderr.write(`${s}\n`);

function ask(q) {
  if (!process.stdin.isTTY) return Promise.resolve(false);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((ok) => rl.question(q, (a) => { rl.close(); ok(/^y(es)?$/i.test(a.trim())); }));
}

async function legacy(argv) {
  const m = await import('./accessibility.js');
  const kept = [];
  m.hooks.onReport = async (check, report, outDir, o = {}) => {
    runsMod = await import('./runs.js');
    const { defaultDeps, saveLatest } = await import('./mcp-tools.js');
    const root = process.cwd();
    // (Kept like every other check's result, so explain, fix and dismiss find it.)
    if (check === 'accessibility') saveLatest(root, 'accessibility', { target: report.target ?? null, reportDir: outDir, report });
    else saveLatest(root, 'agent-readiness', { target: report.app ?? null, result: report });
    const run = await defaultDeps({ root, where: 'laptop' }).record(check, check === 'accessibility' ? { report } : { result: report });
    if (!o.json && !o.quiet) kept.push(run);
  };
  await m.main(argv);
  if (!kept.length) return;
  listFindings(kept.flatMap((r) => r.findings), { more: 'the report has them all' });
  settled(kept);
}

/** Does somebody sit in front of this and read along? Not a program, a server, a hook, a run in the background. */
export const inFront = (opts, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) => !opts.quiet && !opts.json && !opts.sarif && !opts.hookRun && !env.CI && !env.WRKR_JOB_DIR && !!stdout.isTTY && !!stderr.isTTY;

function depsFor(opts) {
  return import('./mcp-tools.js').then(({ defaultDeps }) => {
    const runs = [];
    const d = defaultDeps({ root: process.cwd(), where: 'laptop', aiFlag: opts.ai ?? null });
    const record = d.record;
    d.record = async (...a) => { const r = await record(...a); runs.push(r); return r; };
    d.log = opts.quiet || opts.json ? () => {} : err;
    // Only somebody who sits in front of it gets a first part; everything else waits for the whole, one result.
    d.early = inFront(opts);
    return { deps: d, runs };
  });
}

async function tool(deps, name, args) {
  const { makeTools } = await import('./mcp-tools.js');
  const t = makeTools(deps).find((x) => x.name === name);
  return t.run(Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined)));
}

const textOf = (r) => r.content[0]?.text ?? '';
const dataOf = (r) => { try { return r.content[1] ? JSON.parse(r.content[1].text) : null; } catch { return null; } };

// ---- wrkr (no command): what is here, and the next command ----
async function status(opts) {
  const { detect } = await import('./start.js');
  const f = detect(process.cwd());
  let changed = null; let base = opts.base ?? null;
  if (f.git) {
    if (!base) base = baseRef(f.git.root);
    const list = changedFiles(f.git.root, base);
    if (list) changed = list.length;
  }
  const { aiFor } = await import('./ai/index.js');
  let ai;
  try { ai = await aiFor({ flag: opts.ai }); } catch (e) { ai = { label: `not allowed: ${e.message}` }; }
  const repo = f.git?.remote ? f.git.remote.replace(/^.*[:/]([^/]+\/[^/]+?)(\.git)?$/, '$1') : f.git ? 'a git repository without a remote' : null;
  const rows = await readinessRows(f, ai, opts);
  if (opts.json) { out(JSON.stringify({ repo, base, changed, ai: { source: ai.source, agent: ai.agent, label: ai.label }, config: f.config, ready: rows }, null, 1)); return; }
  out(`the wrkr ${VERSION}`);
  out(repo ? `Repo: ${repo}${changed != null ? `, ${changed} file${changed === 1 ? '' : 's'} changed${base ? ` vs ${base.replace(/^origin\//, '')}` : ''}` : ''}.` : 'Here: not a git repository (code review and test & verify compare changes, so they need one).');
  const unseen = f.git ? newFiles(f.git.root) : '';
  if (unseen) out(unseen);
  out(`AI: ${ai.label ?? 'none'}.`);
  const next = !f.git ? 'git init, then wrkr init' : changed ? 'wrkr check' : !existsSync(join(f.git.root, '.wrkr.yml')) ? 'wrkr init' : 'wrkr check';
  out(`Run: ${next}   or, in your browser: wrkr ui (choose what to check, watch it run, fix; on this computer only)`);
  // (Background runs here: the one going now, or the last one that stopped before its end.)
  try {
    const { listJobs } = await import('./jobs.js');
    const js = listJobs(process.cwd());
    const live = js.filter((j) => j.state === 'running');
    const cut = js.find((j) => j.state === 'stopped' || j.state === 'interrupted');
    if (live.length) out(`Running in the background: ${live.map((j) => j.label).join('; ')} (wrkr status)`);
    else if (cut && cut === js[0]) out(`Stopped before its end: ${cut.label} (wrkr resume goes on from there)`);
  } catch { /* no runs */ }
  out('Ready:');
  for (const l of readinessLines(rows)) out(l);
  out('Use it from your coding agent: `wrkr mcp install claude` (or cursor, vscode, codex)');
  if (ai.source === 'none') out('No AI here: `wrkr ai signin claude` (or codex, gemini, opencode, copilot) signs in to your coding agent; or set ANTHROPIC_API_KEY.');
}

// One row per check: what is ready, or what it needs.
async function readinessRows(f, ai, opts) {
  const { findBinary, notFoundMessage } = await import('#security/lib/binary.mjs');
  const { aiForCode } = await import('./mcp-tools.js');
  let eff = {};
  try { eff = loadConfig(process.cwd()).effective; } catch { /* doctor says so */ }
  let browser;
  try { const { resolveBrowser } = await import('../engine/browser.js'); browser = resolveBrowser({ install: 'reuse-only' }).ok; } catch { browser = false; }
  const urlSet = !!(opts.url || process.env.WRKR_PREVIEW_URL || (eff.accessibility?.urls ?? []).length || eff.accessibility?.app || eff.agent_readiness?.url);
  return readiness({ ai: aiForCode(ai), security: findBinary() ? { ok: true } : { ok: false, why: notFoundMessage() }, urlSet, startSet: !!(opts.start || process.env.WRKR_VERIFY_START), browser });
}

// ---- checks ----
const NAMES = { review: 'Code review', security: 'Security', accessibility: 'Accessibility', agent_readiness: 'Agent readiness', 'agent-readiness': 'Agent readiness', verify: 'Test & verify' };

async function skippedRun(check, note, status = 'skipped') {
  const { makeRun, saveRun } = await import('./runs.js');
  const root = process.cwd();
  return saveRun(root, makeRun({ root, check, raw: null, status, note }));
}

const isLocal = (u) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(u);

// Looking at a project starts nothing it brings: that waits for whoever asks for verify, says how the app runs or where, or said yes to the project (wrkr trust).
let starts = false;
const YOURS = 'it runs the project\'s code: say yes to this project once (wrkr trust), or ask for it (wrkr verify, --start "npm run dev")';
// The project's own app, started once for the checks of this run that look at pages and were given no address.
let own = null;
async function ownUrl(files, log, base = null) {
  if (!starts) return { why: `no page to look at: your app was not started, for ${YOURS}` };
  return own ??= (async () => {
    const { ownApp, startApp, startVersions, showsPage } = await import('./verify/apps.js'), { gitRoot } = await import('./start.js');
    const app = ownApp(process.cwd(), files ?? []);
    if (!app) return { why: null };
    if (app.barred) return { why: `${app.barred}. Give --url, where a copy without real data runs` };
    try {
      const undo = [], stop = () => { for (const f of undo.splice(0).reverse()) { try { f(); } catch { /* gone */ } } };
      process.on('exit', stop);
      // for a change, the version before it too: what was there already is not the change's
      const v = base ? await startVersions({ root: gitRoot(process.cwd()), mergeBase: base, start: app.start, dir: app.dir, log, keep: (f) => undo.push(f) })
        : await startApp({ cmd: app.start, cwd: app.dir, log }).then((x) => { undo.push(x.stop); return { head: x.url, base: null }; });
      return await showsPage(v.head) ? { url: v.head, baseUrl: v.base, versions: v.base ? v : null, stop } : (stop(), { why: `${app.said} was tried, and it serves no page at /` });
    } catch (e) { return { why: `${app.said} was tried, and ${e.message.split('\n')[0].slice(0, 200)}` }; }
  })();
}

let servedHere = false; // the accessibility check served a folder of the project
async function runCheck(check, opts, deps, runs, { alone = false } = {}) {
  const eff = loadConfig(process.cwd()).effective;
  const before = runs.length;
  let r;
  const sc = opts.scopeOf ?? null; // the run's scope (cli/scope.js); null: as asked, nothing decided
  const whole = sc && sc.mode !== 'change';
  const files = sc?.mode === 'selected' ? sc.only.filter((p) => !p.startsWith('/') || existsSync(join(process.cwd(), p))) : undefined;
  if (sc?.mode === 'selected' && !files.length && (check === 'review' || check === 'security')) return skippedRun(check, `--only names no files or folders (${sc.only.join(', ')})`);
  const base = sc?.mode === 'change' ? sc.base ?? opts.base : opts.base;
  if (check === 'review') {
    if (!(await import('./start.js')).gitRoot(process.cwd())) return skippedRun(check, 'code review needs a git repository: run git init and commit first', 'error');
    r = await tool(deps, 'review_change', { base: whole ? undefined : base, pr: whole ? undefined : opts.pr, whole: whole || undefined, files, path: opts.path, ai: opts.ai, show: opts.show });
  } else if (check === 'security') r = await tool(deps, 'scan_security', { base: whole ? undefined : base, pr: whole ? undefined : opts.pr, files, path: opts.path, start: opts.start, diff: opts.diff && !whole ? readFileSync(resolve(opts.diff), 'utf8') : undefined });
  else if (check === 'accessibility') {
    const preview = opts.url ?? process.env.WRKR_PREVIEW_URL;
    const abs = (eff.accessibility.urls ?? []).filter((u) => /^https?:/i.test(u) && !(process.env.CI && preview && isLocal(u)));
    let url = opts.url ?? abs[0] ?? (preview && eff.accessibility.urls?.[0] ? new URL(eff.accessibility.urls[0], preview).href : preview || undefined);
    // The change: the screens the changed files serve or are imported by (cli/verify/routes.js).
    let routes, before;
    if (sc?.mode === 'change' && sc.files) {
      const t = (await import('./verify/routes.js')).touchedRoutes(process.cwd(), sc.files);
      const visit = t.routes.map((x) => x.route).filter((x) => !/\[/.test(x));
      const patterns = t.routes.map((x) => x.route).filter((x) => /\[/.test(x));
      if (visit.length) { routes = visit; if (!opts.json && !opts.sarif) err(`  screens this change touches: ${visit.join(', ')}${patterns.length ? ` (and ${patterns.join(', ')}: need an id, so not opened)` : ''}`); }
      else if (!t.unmapped.length && !patterns.length) return skippedRun(check, 'this change touches no screens (no page or component changed); --scope whole checks the whole app', 'skipped');
      else if (!opts.json && !opts.sarif) err(`  could not tell which screens ${t.unmapped.length ? t.unmapped.slice(0, 3).join(', ') : 'this change'} affects${t.unmapped.length > 3 ? ' and others' : ''}: checking the app's pages instead`);
    }
    if (sc?.mode === 'selected') { const rs = sc.only.filter((p) => p.startsWith('/') && !existsSync(join(process.cwd(), p))); if (rs.length) routes = rs; else return skippedRun(check, `--only names no routes (/path) to check`, 'skipped'); }
    if (!url && !eff.accessibility.app) {
      const app = await ownUrl(sc?.files?.map((f) => f.path), opts.json || opts.sarif ? () => {} : err, sc?.mode === 'change' ? (await import('./verify/git.js')).changes(process.cwd(), base).mergeBase : null);
      if (!app.url) return skippedRun(check, app.why ?? 'no URL to check: set accessibility.urls in .wrkr.yml, or pass --url');
      const path = eff.accessibility.urls?.[0];
      url = path ? new URL(path, app.url).href : app.url;
      before = app.baseUrl;
    }
    r = await tool(deps, 'check_accessibility', { url, base_url: before, app: url ? undefined : eff.accessibility.app, pages: eff.accessibility.pages, routes });
    servedHere ||= !url;
    const kept = dataOf(r)?.not_given;
    if (kept) err(`wrkr: ${kept}`);
  } else if (check === 'agent_readiness') {
    const cfgUrl = eff.agent_readiness.url && /^https?:/i.test(eff.agent_readiness.url) && !(process.env.CI && process.env.WRKR_PREVIEW_URL && isLocal(eff.agent_readiness.url)) ? eff.agent_readiness.url : undefined;
    const url = opts.url ?? cfgUrl ?? (process.env.WRKR_PREVIEW_URL || undefined);
    if (!url) return skippedRun(check, 'no URL: set agent_readiness.url in .wrkr.yml, or pass --url');
    r = await tool(deps, 'check_agent_readiness', { url });
  } else if (check === 'verify') {
    if (!starts) return skippedRun(check, YOURS);
    // The whole project: every flow test verify saved (.wrkr/verify/*.json, one per flow a change
    // once broke), run again against the app: a regression suite the project grew by itself.
    if (whole) {
      if (sc.mode === 'selected') return skippedRun(check, 'verify proves a change or reruns its saved flow tests; it does not take a selection', 'skipped');
      const { readdirSync } = await import('node:fs');
      const { reproDir } = await import('./verify/repro.js');
      const dir = reproDir(process.cwd());
      const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
      if (!files.length) return skippedRun(check, `no saved flow tests yet to rerun (${sc.why}); verify saves one for each flow a change breaks`, 'skipped');
      let url = opts.url ?? process.env.WRKR_PREVIEW_URL;
      if (!url) {
        const app = await ownUrl([], opts.json || opts.sarif ? () => {} : err), some = `${files.length} saved flow test${files.length === 1 ? '' : 's'} to rerun`;
        if (!app.url) return skippedRun(check, app.why ? `${some}: ${app.why}` : `${some}: give --url, where your app runs`, 'skipped');
        url = app.url;
      }
      const { rerun } = await import('./verify/index.js');
      const env = process.env;
      const login = env.WRKR_VERIFY_USER && env.WRKR_VERIFY_PASSWORD ? { path: env.WRKR_VERIFY_LOGIN_PATH || '/login', user: env.WRKR_VERIFY_USER, password: env.WRKR_VERIFY_PASSWORD } : null;
      const findings = [];
      let passed = 0;
      for (const f of files) {
        const file = join(dir, f);
        jobs.emit({ event: 'working', label: f.replace(/\.json$/, '') });
        let r;
        try { r = await rerun({ file, url, login }); } catch (e) { r = { ok: false, name: f, outcome: `could not run: ${e.message.split('\n')[0]}` }; }
        if (r.ok) { passed++; continue; }
        findings.push({ id: `flow-${f.replace(/\.json$/, '')}`, file: relative(process.cwd(), file).replace(/\\/g, '/'), severity: 'high', title: `Still broken: ${r.name}`, message: `It ${r.outcome}.${r.expected ? ` Before the change that broke it, it ${r.expected}.` : ''}${r.note ? ` ${r.note}` : ''}`, how_checked: 'run in a browser', repro: relative(process.cwd(), file).replace(/\\/g, '/') });
      }
      return deps.record(check, { findings, target: { url } }, null, { note: `${files.length} saved flow test${files.length === 1 ? '' : 's'} rerun: ${passed} pass${findings.length ? `, ${findings.length} still broken` : ''}`, status: findings.length ? undefined : 'pass' });
    }
    // cli/verify: the app run for base and head. It runs the code in this folder, so a pull request is checked out first.
    if (opts.pr && !process.env.CI) return skippedRun(check, `verify runs the code in this folder: check out pull request ${opts.pr} first (gh pr checkout ${opts.pr})`);
    const start = opts.start ?? (process.env.WRKR_VERIFY_START || undefined);
    const url = opts.url ?? (process.env.WRKR_PREVIEW_URL || undefined);
    // No app to start: a world can still run the service (cli/verify/world.js) when Docker answers,
    // and the code itself is checked either way (the changed functions called on base and head).
    r = await tool(deps, 'verify_change', { url, base_url: opts['base-url'] ?? (url && !opts.url ? process.env.WRKR_BASE_URL || undefined : undefined), start, base: opts.base, goal: opts.goal, ai: opts.ai });
  }
  if (r.exitCode === 2) { if (alone || check === 'review') { err(textOf(r)); process.exit(2); } }
  if (runs.length > before) return runs.at(-1);
  if (check === 'verify' && dataOf(r)?.skipped) return skippedRun(check, dataOf(r).skipped);
  if (r.isError) {
    const notThere = /not installed/.test(textOf(r));
    return skippedRun(check, textOf(r).split('\n')[0], notThere && !alone ? 'skipped' : 'error');
  }
  return skippedRun(check, textOf(r).split('\n')[0]);
}

// wrkr verify --repro .wrkr/verify/<flow>.json --url <app>: rerun a broken flow's test.
async function reproCommand(opts) {
  const url = opts.url ?? process.env.WRKR_PREVIEW_URL;
  if (!url) fail('--repro needs --url, where your app runs (e.g. http://localhost:3000)');
  const { rerun } = await import('./verify/index.js');
  const env = process.env;
  const login = env.WRKR_VERIFY_USER && env.WRKR_VERIFY_PASSWORD ? { path: env.WRKR_VERIFY_LOGIN_PATH || '/login', user: env.WRKR_VERIFY_USER, password: env.WRKR_VERIFY_PASSWORD } : null;
  let r;
  try { r = await rerun({ file: resolve(opts.repro), url, login }); } catch (e) { fail(e.message); }
  if (opts.json) out(JSON.stringify({ name: r.name, ok: r.ok, outcome: r.outcome, failedAt: r.failedAt ?? null, error: r.error ?? null }, null, 1));
  else out(r.ok ? `Passes: ${r.name} (${r.outcome}).` : `Still broken: ${r.name}: it ${r.outcome}.${r.expected ? `\nOn the base it ${r.expected}.` : ''}`);
  if (r.note) err(r.note);
  process.exit(r.ok ? 0 : 1);
}

// wrkr hook install|uninstall|status, and hook run <name> (what the installed hooks call).
async function hookCommand(rest, opts) {
  const h = await import('./hooks.js');
  const [sub, name] = rest;
  try {
    if (sub === 'install') {
      const only = opts['pre-commit'] ? ['pre-commit'] : opts['pre-push'] ? ['pre-push'] : h.HOOKS;
      const r = h.install(process.cwd(), { hooks: only });
      for (const x of r.hooks) out(`Installed ${x.hook}${x.kept ? ' (your own hook is kept and runs first)' : ''}: ${x.path}`);
      out('On commit: secrets in what is staged. On push: secrets in every pushed commit, then review + security of the pushed range.');
      out('Skip once: --no-verify. Turn off: wrkr hook uninstall.');
      return;
    }
    if (sub === 'uninstall') {
      const r = h.uninstall(process.cwd());
      out(r.hooks.length ? r.hooks.map((x) => `Removed ${x.hook}${x.restored ? ' (your own hook is back)' : ''}.`).join('\n') : 'No wrkr hooks installed here.');
      return;
    }
    if (sub === 'status' || !sub) {
      const r = h.status(process.cwd());
      for (const x of r.hooks) out(`${x.hook}: ${x.installed ? 'installed' : 'not installed'}${x.chained ? ' (runs your own hook first)' : ''}`);
      return;
    }
    if (sub === 'run') {
      const stdin = name === 'pre-push' && !process.stdin.isTTY ? await new Promise((ok) => { let b = ''; process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => { b += c; }); process.stdin.on('end', () => ok(b)); }) : '';
      const { spawnSync } = await import('node:child_process');
      const runChecks = async ({ base, checks }) => {
        err(`wrkr: ${checks.replace(/,/g, ' + ')} on what you are pushing${base ? ` (since ${base.slice(0, 8)})` : ''}...`);
        const r = spawnSync(process.execPath, [(await import('node:url')).fileURLToPath(import.meta.url), 'check', '--checks', checks, '--scope', 'change', ...(base ? ['--base', base] : [])], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, WRKR_HOOK_RUN: '1' } });
        return r.status ?? 2;
      };
      const r = await h.runHook(name, { stdin, runChecks });
      if (r.text) err(r.text);
      process.exit(r.code);
    }
    fail(`unknown: wrkr hook ${sub} (install, uninstall, status)`);
  } catch (e) { fail(e.message); }
}

// 1: blocking findings. 2: a check could not run, or was skipped where the settings ask for it (in CI, a review or
// security check that did not run is not a pass; so is any check named with --checks).
export function exitFor(rs, { ci = !!process.env.CI, named = [], failOn = {} } = {}) {
  if (rs.some((r) => r.summary.blocking)) return 1;
  if (rs.some((r) => r.summary.status === 'error')) return 2;
  const strict = (r) => (failOn[r.check] ?? 'high') !== 'never' && (named.includes(r.check) || (ci && (r.check === 'review' || r.check === 'security')));
  if (rs.some((r) => r.summary.status === 'skipped' && strict(r))) return 2;
  return 0;
}

// The id as a list prints it: the check, then enough of the rest to type (agent-readiness ids are
// words like "llms-txt", kept whole; hashes are cut to 8). `wrkr fix/explain` take it as is.
export const shortRef = (id) => { const i = id.indexOf(':'); if (i < 0) return id.slice(0, 12); const rest = id.slice(i + 1); return `${id.slice(0, i)}:${/^[0-9a-f]+$/i.test(rest) ? rest.slice(0, 8) : rest}`; };

function printRuns(rs, opts, ai) {
  // (said here once for every check that looks at the project's files)
  const unseen = !opts.pr && !opts.diff && (servedHere || rs.some((r) => ['review', 'security', 'verify'].includes(r.check))) ? newFiles(resolve(opts.path ?? '.')) : '';
  if (unseen && (opts.json || opts.sarif)) err(`wrkr: ${unseen}`);
  if (opts.json) { out(JSON.stringify({ schema: 'wrkr.check/v1', runs: rs, exit: exitFor(rs) }, null, 1)); return; }
  if (opts.sarif) { out(JSON.stringify(toSarif(rs), null, 1)); return; }
  const all = rs.flatMap((r) => r.findings.filter((f) => !f.dismissed && !f.merged_into).map((f) => ({ ...f, blocking: r.summary.blocking > 0 })));
  const order = ['critical', 'high', 'medium', 'low', 'info'];
  all.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const total = all.length;
  const high = all.filter((f) => f.severity === 'high' || f.severity === 'critical').length;
  const notRun = rs.filter((r) => r.summary.status === 'skipped' || r.summary.status === 'error');
  const ran = rs.filter((r) => !notRun.includes(r));
  const why = (r) => { const t = (r.summary.note ?? r.summary.headline ?? '').replace(/\s+/g, ' '); const m = /without a JSON report: (.*)$/.exec(t); return (m ? m[1] : t).slice(0, 170); };
  const head = total ? `${total} problem${total === 1 ? '' : 's'}${high ? `. ${high} high` : ''}.` : !ran.length ? 'Nothing was checked.' : `N${runsMod.noneFound({ learned: ran.reduce((n, r) => n + (r.summary.learned ?? 0), 0), unproven: notRun.length ? 'not everything ran' : ran.find((r) => r.summary.unproven)?.summary.unproven }).slice(1)}.`;
  out(head);
  const noAiReview = rs.some((r) => r.check === 'review' && r.ai?.source === 'none' && !notRun.includes(r));
  if (noAiReview) out('Not run: AI review (no AI): only what needs no AI was checked: secrets, eval, and calls and requests that this change breaks.');
  if (notRun.length) out(`${ran.length ? `Checked: ${ran.map((r) => NAMES[r.check] ?? r.check).join(', ')}. ` : ''}Not run: ${notRun.map((r) => `${NAMES[r.check] ?? r.check} (${why(r)})`).join('; ')}.`);
  if (unseen) out(unseen);
  for (const r of rs) {
    const { runLine } = runsMod;
    out(`  ${runLine(r)}`);
  }
  for (const [title, lines] of runsMod.gapsOf(rs)) { out(`${title}:`); for (const g of lines) out(`  - ${g}`); }
  for (const r of rs) if (r.details?.screens_not_checked) out(`  Screens not checked: ${r.details.screens_not_checked}.`);
  for (const r of rs) if (r.details?.others_not_checked) out(`  Only the changed files were checked, not everything that uses them: ${r.details.others_not_checked}.`);
  for (const r of rs) if (r.details?.sides_not_compared) out(`  Requests were not compared with the routes that answer them: ${r.details.sides_not_compared}.`);
  for (const r of rs) if (r.details?.ai_failed) out(`  ${runsMod.aiFailedLine(r.details.ai_failed)}`);
  for (const r of rs) { const u = runsMod.unusedLine(r.details?.unreachable); if (u) out(u); }
  listFindings(all, { next: false });
  const list = (title, lines) => { if (lines.length) { out(`${title}:`); for (const l of lines) out(`  - ${l}`); } };
  for (const r of rs) {
    const access = runsMod.accessLine(r.details);
    if (access) out(access);
    list(runsMod.QUESTIONS, runsMod.questionLines(r.details?.questions));
    list(runsMod.ADVICE, runsMod.adviceLines(r.details?.advice));
    const dropped = runsMod.droppedLine(r.details?.dropped); if (dropped) out(dropped);
  }
  const less = rs.flatMap((r) => r.less ?? []);
  if (less.length) { out('Less important (nothing breaks, but somebody will pay for it):'); for (const f of less) out(`  - ${f.title} (${f.file}:${f.line})`); }
  const small = rs.reduce((s, r) => s + (r.summary.less_important ?? 0), 0);
  if (small) out(runsMod.notListedLine(small));
  settled(rs);
  const usd = rs.reduce((s, r) => s + (r.cost?.usd ?? 0), 0);
  if (ai) out(`AI: ${ai.label}.${usd ? ` This run cost about $${usd.toFixed(2)}, paid by ${ai.source === 'agent' ? 'your plan' : 'your key'}.` : ''}`);
  if (ai?.source === 'none' && rs.some((r) => r.check === 'review')) out('To run the AI review: `wrkr ai signin claude` (or codex, gemini, opencode, copilot), or set ANTHROPIC_API_KEY.');
  if (all.length) out(NEXT);
}
/** What came first was only a part (engine/first.js): that this is all of it is the last thing said. */
function whole(rs) {
  const first = rs.filter((r) => r.details?.first_look), look = first.some((r) => r.check === 'review');
  if (!first.length) return;
  if (rs.some((r) => r.details?.others_not_checked)) return;   // it says why above
  out(`${complete(look ? 'the whole project has been looked at' : 'the check is through', first.reduce((n, r) => n + r.details.first_look.shown, 0))}${look ? ' From now on this takes seconds.' : ''}`);
}
/** What the team said about earlier findings, and what that did to these (cli/runs.js). */
function settled(rs) { for (const [title, lines] of runsMod.settledParts(runsMod.settledOf(rs))) { out(`${title}:`); for (const l of lines) out(`  - ${l}`); } }
const NEXT = 'Next: wrkr fix 1  (or wrkr explain 1, wrkr dismiss 1 "reason")';

/** The findings, numbered, worst first; the numbers are what fix, explain and dismiss take. */
function listFindings(findings, { next = true, more = '--json for all' } = {}) {
  const order = ['critical', 'high', 'medium', 'low', 'info'];
  const all = findings.filter((f) => !f.dismissed).sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  if (!all.length) return;
  runsMod.rememberList(process.cwd(), all.map((f) => f.id));
  all.slice(0, 15).forEach((f, i) => out(`${String(i + 1).padStart(3)}. [${f.severity}] ${NAMES[f.check] ?? f.check}: ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''}, ${f.how_checked})` : f.url ? ` (${f.url})` : ''}  id ${shortRef(f.id)}`));
  if (all.length > 15) out(`  ... and ${all.length - 15} more (${more})`);
  if (next) out(NEXT);
}
let runsMod;
let jobs = { emit() {}, finish() {} }; // cli/jobs.js once a check runs

function toSarif(rs) {
  const lvl = { critical: 'error', high: 'error', medium: 'warning', low: 'note', info: 'note' };
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{ tool: { driver: { name: 'the wrkr', version: VERSION, informationUri: 'https://thewrkr.com' } },
      results: rs.flatMap((r) => r.findings.filter((f) => !f.merged_into).map((f) => ({ ruleId: `${f.check}/${f.title}`.slice(0, 120), level: lvl[f.severity] ?? 'note', message: { text: `${f.title}${f.message ? `: ${f.message}` : ''}` }, partialFingerprints: { wrkr: f.id }, ...(f.file ? { locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, ...(f.line ? { region: { startLine: f.line } } : {}) } }] } : {}), ...(f.dismissed ? { suppressions: [{ kind: 'external', justification: [f.learned?.reason, f.learned?.because].filter(Boolean).join(' ') }] } : {}) }))) }],
  };
}

// wrkr status [id] | stop [id] | resume [id]: the background runs here (cli/jobs.js). No id: the latest.
async function jobCommand(cmd, rest, opts) {
  const j = await import('./jobs.js');
  const root = process.cwd();
  const all = j.listJobs(root);
  const pick = rest[0] ? all.find((x) => x.id === rest[0] || x.id.endsWith(rest[0])) : cmd === 'resume' ? all.find((x) => x.state !== 'running' && x.state !== 'done') ?? all[0] : cmd === 'stop' ? all.find((x) => x.state === 'running') : all[0];
  if (!pick) {
    if (cmd === 'status') { out(opts.json ? JSON.stringify({ jobs: [] }) : 'No background runs here. Start one: wrkr check --background, or wrkr ui.'); return; }
    fail(rest[0] ? `no background run ${rest[0]} here (wrkr status lists them)` : cmd === 'stop' ? 'nothing is running in the background here' : 'no background run here to resume');
  }
  try {
    if (cmd === 'stop') { const r = j.stopJob(root, pick.id); out(r.already ? `${pick.label}: already ${pick.state}.` : `Stopped ${pick.label}. What it learned is kept: wrkr resume ${pick.id} goes on from there.`); return; }
    if (cmd === 'resume') { const r = j.resumeJob(root, pick.id); out(`Resumed ${pick.label} (job ${r.id}): it goes on from what the last run saved. wrkr status shows where it is.`); return; }
  } catch (e) { fail(e.message); }
  if (opts.json) { const { events, ...x } = pick; out(JSON.stringify(rest[0] ? pick : { latest: x, jobs: all.map(({ events: _, ...y }) => y) }, null, 1)); return; }
  out(j.describeJob(pick));
  const others = all.filter((x) => x.id !== pick.id).slice(0, 4);
  if (!rest[0] && others.length) out(`\nEarlier: ${others.map((x) => `${x.id} (${x.state})`).join(', ')}`);
}

async function checkCommand(checks, opts, { named = true } = {}) {
  runsMod = await import('./runs.js');
  jobs = await import('./jobs.js');
  configProblems();
  if (deadWorkflow(process.cwd())) err(DEAD_WORKFLOW);
  const { deps, runs } = await depsFor(opts);
  let ai = null;
  if (checks.includes('review')) {
    const { aiForCode } = await import('./mcp-tools.js');
    try { ai = aiForCode(await deps.resolveAi()); } catch (e) { fail(e.message, e.exitCode ?? 2); }
  }
  // In CI on a pull request: the preview deployment (Vercel, Netlify, GitHub deployments …) for the
  // checks that need a running site, with no config (cli/preview.js).
  if (process.env.CI && !opts.url && !process.env.WRKR_PREVIEW_URL && checks.some((c) => ['accessibility', 'agent_readiness', 'verify'].includes(c))) {
    const { findPreviews } = await import('./preview.js');
    const p = await findPreviews().catch((e) => ({ head: null, base: null, notes: [`preview: ${e.message}`] }));
    for (const n of p.notes) err(n);
    if (p.head) process.env.WRKR_PREVIEW_URL = p.head;
    if (p.base && !process.env.WRKR_BASE_URL) process.env.WRKR_BASE_URL = p.base;
  }
  starts = (named && checks.includes('verify')) || [opts.start, opts.url, process.env.WRKR_VERIFY_START, process.env.WRKR_PREVIEW_URL].some(Boolean) || trusted(process.cwd());
  // One scope for every check (cli/scope.js), said in one line.
  if (!opts.diff && !opts.repro) {
    const { resolveScope, scopeLine } = await import('./scope.js');
    const { baseRef } = await import('./verify/git.js');
    try { opts.scopeOf = resolveScope({ root: process.cwd(), opts, config: loadConfig(process.cwd()).effective, caller: opts.hookRun ? 'hook' : 'person', baseRef }); }
    catch (e) { fail(e.message, e.exitCode ?? 2); }
    const s = opts.scopeOf;
    const missing = s.only.filter((p) => !p.startsWith('/') && !existsSync(join(process.cwd(), p)));
    if (missing.length) fail(`--only: no such file or folder here: ${missing.join(', ')} (a route of your app starts with /, like /cart)`, 2);
    const line = scopeLine(s, s.mode === 'change' && s.files ? `${s.files.length} file${s.files.length === 1 ? '' : 's'}` : '');
    if (!opts.json && !opts.sarif) err(line);
    jobs.emit({ event: 'scope', mode: s.mode, line, base: s.base, only: s.only });
  }
  const rs = [], later = [];
  deps.versions = async () => (await own)?.versions ?? null;
  deps.later = (f) => later.push(f);
  // Verify reads the change as a review does, and proves what it can: with both asked for, one reading serves both.
  const once = checks.includes('review') && checks.includes('verify') && opts.scopeOf?.mode === 'change' && !opts.pr && ai && ai.source !== 'none';
  for (const c of once ? [...checks.filter((x) => x !== 'review'), 'review'] : checks) {
    if (!opts.json && !opts.sarif) err(`${NAMES[c]}...`);
    jobs.emit({ event: 'check', check: c, name: NAMES[c] });
    const run = (once && c === 'review' && runs.findLast((r) => r.check === 'review')) || await runCheck(c, opts, deps, runs, { alone: checks.length === 1 });
    rs.push(run);
    const open = (run?.findings ?? []).filter((f) => !f.dismissed && !f.merged_into && f.state !== 'fixed');
    jobs.emit({ event: 'checked', check: c, status: ['skipped', 'error'].includes(run?.summary?.status) ? run.summary.status : 'done', findings: open.length, blocking: run?.summary?.blocking ?? 0, note: run?.summary?.note ?? (run && !open.length ? run.summary.headline : null), learned: run?.summary?.learned ?? 0, unproven: !!run?.summary?.unproven, gap: run?.details?.screens_not_checked ? `Screens not checked: ${run.details.screens_not_checked}` : null, runId: run?.id ?? null });
  }
  // One problem, one finding: flows broken by one line, and one line found by several checks (cli/root-cause.js).
  rs.sort((a, b) => checks.indexOf(a.check.replace('-', '_')) - checks.indexOf(b.check.replace('-', '_')));
  (await import('./root-cause.js')).mergeRootCauses(rs);
  printRuns(rs, opts, ai);
  for (const f of later) await f();
  if (!opts.json && !opts.sarif) whole(rs);
  (await own)?.stop?.();
  jobs.finish('done', { findings: rs.reduce((n, r) => n + (r?.findings?.length ?? 0), 0) });
  const effC = loadConfig(process.cwd()).effective;
  const exitOpts = { named: opts.checks ? checks.map((c) => c.replace(/_/g, '-')) : [], failOn: Object.fromEntries(['review', 'security', 'accessibility', 'agent-readiness', 'verify'].map((k) => [k, effC[k.replace('-', '_')]?.fail_on ?? 'high'])) };
  process.exitCode = exitFor(rs, exitOpts);
  if (opts.out) {
    writeProject(process.cwd(), join(opts.out, 'wrkr-check.json'), JSON.stringify({ schema: 'wrkr.check/v1', runs: rs, exit: exitFor(rs) }, null, 1));
    writeProject(process.cwd(), join(opts.out, 'wrkr.sarif'), JSON.stringify(toSarif(rs), null, 1));
  }
  if (opts.post) {
    const { postSurface } = await import('./pr-surface.js');
    try { await postSurface(rs, { pr: opts.pr, config: loadConfig(process.cwd()).effective }, { log: err }); }
    catch (e) { err(`wrkr: could not post to the pull request: ${e.message}`); }
  }
}

/** What is wrong in .wrkr.yml, one line each on stderr. */
function configProblems() {
  const c = loadConfig(process.cwd());
  for (const p of [...c.warnings, ...c.errors]) err(`.wrkr.yml${p.line ? `:${p.line}` : ''}: ${p.message}`);
}

async function enabledChecks() {
  const c = loadConfig(process.cwd());
  return ['review', 'security', 'accessibility', 'agent_readiness', 'verify'].filter((k) => c.effective[k]?.enabled !== false);
}

// ---- act on a finding ----
// A number is the one in the list just printed (the last `wrkr check`, `wrkr review`, ...);
// an id may be the shortened one those lists print. Both resolve to the full id here.
async function resolveId(id) {
  const { latestFindings, lastList, matchId } = await import('./runs.js');
  if (!/^\d+$/.test(id)) {
    const m = matchId(latestFindings(process.cwd()), id);
    if (m.ambiguous) fail(`${id} matches ${m.ambiguous} findings: give more of the id`);
    return m.id ?? id;
  }
  const shown = lastList(process.cwd());
  if (shown) {
    const pick = shown[Number(id) - 1];
    if (!pick) fail(`there is no finding number ${id} in the list just shown (${shown.length} there)`);
    return pick;
  }
  const order = ['critical', 'high', 'medium', 'low', 'info'];
  const all = latestFindings(process.cwd()).filter((f) => f.state === 'open');
  (await import('./root-cause.js')).mergeRootCauses([{ findings: all }]); // numbered as wrkr check lists them
  const open = all.filter((f) => !f.merged_into).sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));
  const f = open[Number(id) - 1];
  if (!f) fail(`there is no finding number ${id} in the latest runs (wrkr check lists them)`);
  return f.id;
}

/** What a fix needs, and each step it takes said to whoever watches the background run. */
async function depsForFix(opts) {
  const { deps } = await depsFor(opts), { log } = deps;
  return { ...deps, log: (s) => { log?.(s); jobs.emit({ event: 'working', label: String(s).trim() }); } };
}

async function findingCommand(cmd, rest, opts) {
  if (cmd === 'fix' && opts.deps && (!rest[0] || /\.json$/i.test(rest[0]))) return codeFixCommand({ report: rest[0] ?? null }, opts);
  if (!rest[0]) fail(`${cmd} needs a finding id (wrkr check lists them)`);
  // wrkr fix <repo-dir>: the accessibility fixer of a whole repository (proves every fix).
  if (cmd === 'fix' && existsSync(rest[0]) && statSync(rest[0]).isDirectory()) return legacy(['fix', ...process.argv.slice(3)]);
  // wrkr fix <report.json> [id]: every code review / security finding of that report.
  if (cmd === 'fix' && /\.json$/i.test(rest[0]) && existsSync(rest[0])) return codeFixCommand({ report: rest[0], id: rest[1] }, opts);
  const id = await resolveId(rest[0]);
  if (cmd === 'fix') {
    const { findFinding } = await import('./mcp-tools.js');
    const hit = findFinding(process.cwd(), id);
    if (hit && ['review', 'security', 'verify'].includes(hit.area)) return codeFixCommand({ id }, opts);
  }
  const deps = cmd === 'fix' ? await depsForFix(opts) : (await depsFor(opts)).deps;
  let r;
  if (cmd === 'fix') {
    r = await tool(deps, 'fix_finding', { id, apply: !!opts.apply, path: opts.path });
    const patch = dataOf(r)?.patch;
    if (!opts.apply) (await import('./fixes.js')).keepFix(process.cwd(), patch ? { id, label: 'proven', explanation: 'Gone on a rebuilt copy of the page, and nothing else got worse.', patch: readFileSync(patch, 'utf8') } : { id, label: 'suggestion', why: textOf(r).split('\n').findLast((l) => /^No proven fix|^The fix run/.test(l)) ?? 'wrkr could not write a fix it can prove' });
  }
  else if (cmd === 'explain') r = await tool(deps, 'explain_finding', { id });
  else {
    const reason = rest.slice(1).join(' ').trim();
    if (reason.length < 3) fail('dismiss needs a reason: wrkr dismiss <id> "not reachable from user input"');
    r = await tool(deps, 'dismiss_finding', { id, reason });
  }
  out(opts.json && dataOf(r) ? JSON.stringify(dataOf(r), null, 1) : textOf(r));
  if (r.isError) process.exitCode = 2;
}

// wrkr fix for code review and security findings: the same path as the MCP tool `fix`.
// Shows each fix and its diff, then applies it only on a yes (a terminal), or with --yes (CI:
// proven fixes only). Exit 0 when every finding got a proven fix, 1 otherwise, 2 could not run.
async function codeFixCommand({ id, report }, opts) {
  const deps = await depsForFix(opts);
  const { codeFixes, codeFixSummary, dependencyUpgrades, shipFixes } = await import('./mcp-tools.js');
  const code = await import('../fix/code.js');
  // --deps: the vulnerable dependencies, bumped to the nearest safe version (one fix per ecosystem).
  const r = opts.deps ? await dependencyUpgrades(deps, { report, path: opts.path }) : await codeFixes(deps, { id, report, path: opts.path, agent: opts.agent, ai: opts.ai });
  if (r.error) fail(r.error);
  if (r.none) { out(r.none); return; }
  // Kept for the local page (cli/fixes.js), where a yes puts one into the files.
  const { keepFix } = await import('./fixes.js');
  if (id) for (const fx of r.fixes) keepFix(process.cwd(), { ...fx, id });
  // Where a fix goes: the working tree (default), a fix pull request (--pr, --pr N), or a commit on
  // this branch, pushed (--commit: `@wrkr fix` on a pull request).
  const mode = opts.pr ? 'pr' : opts.commit ? 'commit' : 'tree';
  const where = mode === 'pr' ? `a fix pull request${opts.pr !== true ? ` into pull request ${opts.pr}'s branch` : ''}` : mode === 'commit' ? 'a commit on this branch (pushed)' : r.dir;
  const interactive = !!process.stdin.isTTY && !opts.json && !opts.yes;
  const chosen = [];
  for (const fx of r.fixes) {
    if (!opts.json) out(`\n${code.fixText(fx)}\n`);
    if (!fx.diff) continue;
    let yes = false;
    if (opts.yes) yes = true;
    else if (interactive) yes = await ask(`Apply this fix to ${where}? [y/N] `);
    if (!yes) { if (!opts.json) out(interactive ? 'Not applied.' : 'Not applied: answer yes in a terminal, or pass --yes.'); continue; }
    if (mode === 'pr' && !opts.deps) { chosen.push(fx); continue; }
    if (mode === 'pr') {
      // One pull request per ecosystem.
      const s = await shipFixes(deps, r.dir, [fx], { mode: 'pr', prNumber: opts.pr === true ? null : opts.pr, title: `fix(deps): ${fx.title}` });
      fx.delivered = s;
      if (!opts.json) out(s.error ? `Not opened: ${s.error}` : `Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base})`);
      continue;
    }
    const a = code.applyFix(r.dir, fx);
    fx.applied = a.ok;
    if (a.ok) chosen.push(fx);
    if (!opts.json) out(a.ok ? `Applied: ${a.files.join(', ')}` : `Not applied: ${a.why}`);
  }
  if (chosen.length && mode !== 'tree') {
    const s = await shipFixes(deps, r.dir, chosen, { mode, prNumber: opts.pr === true ? null : opts.pr });
    for (const fx of chosen) fx.delivered = s;
    if (!opts.json) {
      if (s.error) out(`Not delivered: ${s.error}`);
      else if (mode === 'pr') out(`Opened ${s.pr.url ?? `#${s.pr.number}`} (${s.branch} → ${s.base}) with ${chosen.length} fix(es).`);
      else out(`Committed ${s.commit.slice(0, 12)} on ${s.branch}${s.pushed ? ' and pushed' : ''}.`);
    }
    if (s.error) process.exitCode = 2;
  }
  if (opts.json) out(JSON.stringify({ ai: r.ai, cost: r.cost, fixes: r.fixes.map(({ changed, ...f }) => f) }, null, 1));
  else out(codeFixSummary(r));
  if (process.exitCode !== 2) process.exitCode = r.fixes.every((f) => f.label === code.LABEL.proven) ? 0 : 1;
}

// ---- Reports ----
/** `wrkr report [accessibility] [--format md|html|json] [--out file]`: the WCAG 2.2 conformance report (VPAT layout) from the latest accessibility run. */
async function reportCommand(rest, opts) {
  if (rest[0] && rest[0] !== 'accessibility') fail(`no report called "${rest[0]}". Try: wrkr report accessibility`);
  const { latestFindings, listRuns } = await import('./runs.js');
  const { buildAcr, acrMarkdown, acrHtml } = await import('./acr.js');
  const root = process.cwd();
  const runs = listRuns(root).filter((r) => r.check === 'accessibility' && r.summary?.status !== 'skipped').reverse();
  const findings = latestFindings(root).filter((f) => f.check === 'accessibility');
  const format = String(opts.format ?? (opts.json ? 'json' : 'md'));
  if (!['md', 'html', 'json'].includes(format)) fail('--format must be md, html or json');
  const acr = buildAcr({ product: String(opts.product ?? root.split(/[\\/]/).pop()), findings, runs });
  const text = format === 'json' ? JSON.stringify(acr, null, 1) : format === 'html' ? acrHtml(acr) : acrMarkdown(acr);
  if (typeof opts.out === 'string') { writeProject(process.cwd(), opts.out, text); out(`Wrote ${opts.out}: ${acr.summary['Does Not Support']} criteria not supported, ${acr.summary['Not Evaluated']} need a person, ${acr.summary.Supports} supported.`); return; }
  out(text);
  if (!runs.length) process.exitCode = 2;
}

// ---- AI ----
async function aiCommand(rest, opts) {
  const { aiReport } = await import('./ai/index.js');
  if (rest[0] === 'use') {
    const { writeSettings, settingsPath } = await import('./ai/settings.js');
    const { AGENT_IDS } = await import('./ai/detect.js');
    if (rest[1] !== 'auto' && !AGENT_IDS.includes(rest[1])) fail(`wrkr ai use <${AGENT_IDS.join('|')}|auto>`);
    writeSettings({ ai: rest[1] === 'auto' ? {} : { agent: rest[1] } });
    out(`${rest[1] === 'auto' ? 'Back to the first agent that is signed in.' : `From now on the wrkr uses ${rest[1]} when it is signed in.`} Saved for you in ${settingsPath()}, not in the repository.`);
    return;
  }
  if (rest[0] === 'signin' || rest[0] === 'sign-in') {
    const { detectAgents } = await import('./ai/detect.js');
    const { signIn } = await import('./ai/acp.js');
    const a = detectAgents().find((x) => x.id === rest[1]);
    if (!a) fail(`wrkr ai signin <${['claude', 'codex', 'gemini', 'opencode', 'copilot'].join('|')}>`);
    if (!a.installed) fail(`${a.label} is not installed: ${a.reason}`);
    const r = await signIn(a, { interactive: !!process.stdin.isTTY, onStep: err });
    out(r.message);
    if (!r.ok) process.exitCode = 2;
    return;
  }
  const r = await aiReport({ flag: opts.ai });
  if (opts.json) { out(JSON.stringify(r, null, 1)); return; }
  out('Coding agents on this computer');
  for (const a of r.agents) out(`  ${a.label.padEnd(44)} ${a.installed ? (a.signedIn === true ? 'installed, signed in' : a.signedIn === false ? 'installed, NOT signed in' : 'installed') : 'not installed'}${a.installed && a.signedIn !== true && a.id !== 'custom' ? `   sign in: wrkr ai signin ${a.id}` : ''}`);
  out(`Keys:      ${r.keys.length ? r.keys.join(', ') : 'none (ANTHROPIC_API_KEY, OPENAI_API_KEY)'}`);
  out(`Endpoint:  ${r.endpoint ?? 'none (WRKR_AI_URL)'}`);
  if (r.rules) out(`Allowed:   ${r.allowedText} (from ${r.rules.fileName})`);
  out(`Order:     ${r.order}`);
  out(r.choice.error ? `Used now:  none: ${r.choice.error}` : `Used now:  ${r.choice.label} (${r.choice.why})`);
}

// ---- config ----
async function configCommand(rest, opts) {
  const { findConfigFile, parseConfig, migrate } = await import('#config');
  const file = findConfigFile(process.cwd());
  if (!file) { out('No .wrkr.yml here: every setting is the default (`wrkr init` writes one).'); return; }
  let text;
  try { text = readProject(process.cwd(), file); } catch (e) { fail(e.message); }
  const rel = relative(process.cwd(), file);
  if (rest[0] === 'migrate') {
    const m = migrate(text, { file });
    if (!m.changed) { out(`${rel} is already version 1.`); return; }
    if (opts['dry-run']) { out(m.text); return; }
    ownPlace(process.cwd(), file);
    writeProject(process.cwd(), `${file}.bak`, text);
    writeProject(process.cwd(), file, m.text);
    out(`Rewrote ${rel} as version 1 (it was the ${m.dialect} format); the old file is ${rel}.bak.${m.unmapped.length ? ` Not carried over: ${m.unmapped.join(', ')}.` : ''}`);
    return;
  }
  if (rest[0] && rest[0] !== 'check') fail('wrkr config check|migrate');
  const r = parseConfig(text, { file });
  if (opts.json) { out(JSON.stringify(r, null, 1)); return; }
  for (const e of r.errors) out(`${rel}${e.line ? `:${e.line}` : ''}: error: ${e.message}`);
  for (const w of r.warnings) out(`${rel}${w.line ? `:${w.line}` : ''}: warning: ${w.message}`);
  out(r.errors.length ? `${rel}: ${r.errors.length} error(s); those settings are left at their defaults.` : `${rel}: ok (${r.dialect === 'v1' ? 'version 1' : `old ${r.dialect} format: wrkr config migrate`}).`);
  if (r.errors.length) process.exitCode = 2;
}

// ---- the yes to one project (engine/project.js) ----
async function trustCommand(rest) {
  if (rest[0] && rest[0] !== 'off') fail('wrkr trust, or wrkr trust off');
  const { settingsPath } = await import('./ai/settings.js');
  trust(process.cwd(), !rest[0]);
  out(rest[0] ? 'Taken back: nothing this project brings is started while wrkr only looks at it.' : `Yes to this project, and to every change you check out in it later. While wrkr looks at it, these may now run:
  its own linters (ESLint with its config, Ruff from its .venv)
  what it sets for a coding agent that wrkr cannot keep from reading it (Codex, Gemini CLI, opencode, Copilot CLI)
  a copy of it, on which \`wrkr security\` tries what the AI suspects
  its app, for the pages and the before and after that a plain \`wrkr check\` looks at
Kept for you alone in ${settingsPath()}. Take it back: wrkr trust off`);
}

// ---- doctor ----
async function doctor(opts) {
  const rows = [];
  const add = (what, ok, detail) => rows.push({ what, ok, detail });
  add('Node.js', Number(process.versions.node.split('.')[0]) >= 22, process.versions.node);
  const { findBinary, notFoundMessage } = await import('#security/lib/binary.mjs');
  const sec = findBinary();
  add('Security engine', !!sec, sec?.bin ?? notFoundMessage());
  try { const { resolveBrowser } = await import('../engine/browser.js'); const b = resolveBrowser({ install: 'reuse-only' }); add('Browser (accessibility, agent readiness, verify)', b.ok, b.ok ? b.label : 'none here yet: the first page check downloads one, once (about 320 MB)'); } catch (e) { add('Browser', false, e.message); }
  let c;
  try { c = loadConfig(process.cwd()); } catch (e) { c = { file: null, errors: [{ message: e.message }], warnings: [], failed: e.message }; }
  const at = c.ref ? ` (from ${c.ref.replace(/^refs\/remotes\/[^/]+\//, '')})` : '';
  add('.wrkr.yml', !c.errors.length, c.failed ?? (c.file ? `${c.dialect}${at}${c.errors.length ? `, ${c.errors.length} error(s)` : ''}${c.warnings.length ? `, ${c.warnings.length} warning(s)` : ''}` : `none (defaults)${at}`));
  const { aiReport } = await import('./ai/index.js');
  const r = await aiReport({ flag: opts.ai });
  add('AI allowed', !!r.rules, r.rules ? `${r.allowedText} (from ${r.rules.fileName})` : r.choice.error);
  add('AI', !r.choice.error && r.choice.source !== 'none', r.choice.error ?? r.choice.label);
  const { detect } = await import('./start.js');
  const ready = await readinessRows(detect(process.cwd()), r.choice, opts);
  if (opts.json) { out(JSON.stringify({ rows, ready }, null, 1)); return; }
  for (const x of rows) out(`${x.ok ? 'ok  ' : 'no  '} ${x.what}: ${x.detail}`);
  out('');
  out('Checks:');
  for (const l of readinessLines(ready)) out(l);
}

// ---- init ----
const AGENTS_BLOCK = `<!-- wrkr:start -->
## Checks (the wrkr)
Before you say a change is done, run \`wrkr check\` (or call the \`check_change\` MCP tool) and fix
what it finds; run it again until it finds nothing. It does not look at new files: \`git add\` those that belong
to the change, never one with secrets. The others may stay. \`wrkr explain <id>\` says why something is a problem;
\`wrkr dismiss <id> "<reason>"\` records a false alarm. Settings: .wrkr.yml.
<!-- wrkr:end -->
`;

async function initCommand(opts) {
  const { init } = await import('./start.js');
  const agents = join(process.cwd(), 'AGENTS.md'), there = !!opts.agents && existsSync(agents);
  const at = there ? projectFile(process.cwd(), agents) : agents; // it may be a link to the project's CLAUDE.md
  if (!at) fail('AGENTS.md leads to a file that does not belong to this project');
  if (opts.agents) ownPlace(process.cwd(), at); // asked before init writes the first file: all or nothing
  const r = init(process.cwd(), { force: !!opts.force });
  const rel = (f) => relative(process.cwd(), f).replace(/\\/g, '/') || f;
  for (const f of r.written) out(`wrote ${rel(f)}`);
  for (const f of r.skipped) out(`kept ${rel(f)} (already there${f.endsWith('.yml') ? '; --force rewrites it' : ''})`);
  if (deadWorkflow(process.cwd())) out(DEAD_WORKFLOW);
  if (opts.agents) {
    const has = there ? readFileSync(at, 'utf8') : '';
    if (has.includes('<!-- wrkr:start -->')) out('kept AGENTS.md (already has the wrkr block)');
    else { writeProject(process.cwd(), at, `${has && !has.endsWith('\n') ? '\n' : ''}${has ? '\n' : ''}${AGENTS_BLOCK}`, appendFileSync); out(`${has ? 'added the wrkr block to' : 'wrote'} AGENTS.md`); }
  }
  if (existsSync(join(process.cwd(), '.git')) || (await import('./start.js')).gitRoot(process.cwd())) {
    const { beginLook, minutes } = await import('../engine/graph/whole.mjs'), look = beginLook((await import('./start.js')).gitRoot(process.cwd()));
    if (look) out(`your code is being read in the background: ${look.files.toLocaleString('en')} files, ${minutes(look.seconds)}, once. You can go on.`);
  }
  out('next: commit them, then: wrkr check');
}

export async function run(argv = process.argv.slice(2)) {
  // The page checks take the URL as an argument: `--url X` becomes X; `--ai` (with its value) is a
  // wrkr option the page engines do not know.
  const pageArgs = (a) => {
    const outArgs = [];
    for (let i = 0; i < a.length; i++) {
      if (a[i] === '--url' || a[i] === '--ai') { if (a[i] === '--url' && a[i + 1]) outArgs.push(a[i + 1]); i++; continue; }
      if (a[i].startsWith('--url=')) { outArgs.push(a[i].slice(6)); continue; }
      if (a[i].startsWith('--ai=')) continue;
      outArgs.push(a[i]);
    }
    return outArgs;
  };
  // In the background (cli/jobs.js): whatever runs says how it ended.
  if (process.env.WRKR_JOB_DIR) jobs = await import('./jobs.js');
  let cmd = argv[0];
  if (ALIASES[cmd]) cmd = ALIASES[cmd];
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { out(HELP); return; }
  if (cmd === '--version' || cmd === '-v') { out(VERSION); return; }
  // On a pull request in CI the rules come from the base branch, whatever is run (cli/ci-base.js).
  const { pinConfigToBase } = await import('./ci-base.js');
  try {
    const pinned = pinConfigToBase();
    if (pinned?.changed) err(`This pull request changes .wrkr.yml or .wrkr/learnings.json; the copy on ${pinned.branch} applies until it is merged.`);
  } catch (e) { fail(e.message, 2); }
  // Accessibility and agent readiness keep all their options: hosted by cli/accessibility.js.
  if ((cmd === 'accessibility' || cmd === 'agent-readiness') && argv.includes('--background')) {
    const { startJob } = await import('./jobs.js');
    const j = startJob(process.cwd(), argv);
    out(`Started in the background (job ${j.id}). It keeps going if you close this terminal.`);
    out('Where it is: wrkr status   In your browser: wrkr ui   Stop: wrkr stop (what it learned is kept)');
    return;
  }
  if (cmd === 'accessibility') {
    if (argv.length === 1 || argv.includes('--help') || argv.includes('-h')) return legacy(['--help']);
    const pageArgv = argv.slice(1).filter((a) => a !== '--agents');
    return legacy([argv.includes('--agents') ? 'agent' : 'scan', ...pageArgs(pageArgv)]);
  }
  if (cmd === 'agent-readiness') return legacy(['agent', ...pageArgs(argv.slice(1))]);
  if (LEGACY.includes(cmd)) return legacy(argv);
  let opts;
  try { opts = parseArgs(argv); } catch (e) { fail(e.message); }
  if (process.env.WRKR_HOOK_RUN) opts.hookRun = true;   // started by our own hook (hookCommand), whose terminal it inherits
  const rest = opts._.slice(1);
  if (opts.help && cmd) { out(HELP); return; }
  if (!opts.json && !opts.sarif && !opts.quiet && !opts.hookRun && cmd !== 'init' && existsSync(join(process.cwd(), '.wrkr', 'graph', 'looking.json'))) {
    const { fell, looking, told } = await import('../engine/graph/whole.mjs'), now = looking(process.cwd()), no = !now && fell(process.cwd());
    if (now) err(`The first look at this project goes on in the background: ${told(now)}.`);
    if (no) err(`The first look at this project ended: ${no.why}. ${no.again === null ? 'The next check tries it again' : 'It is tried again when more memory is free'}.`);
  }
  // --background: the same command, run without the terminal (cli/jobs.js).
  if (opts.background && ['check', 'review', 'security', 'verify'].includes(cmd)) {
    const { startJob } = await import('./jobs.js');
    const j = startJob(process.cwd(), argv);
    out(`Started in the background (job ${j.id}). It keeps going if you close this terminal.`);
    out('Where it is: wrkr status   In your browser: wrkr ui   Stop: wrkr stop (what it learned is kept)');
    return;
  }
  switch (cmd) {
    case undefined: return status(opts);
    case 'ui': return (await import('./ui.js')).uiCommand(opts);
    case 'status': case 'stop': case 'resume': return jobCommand(cmd, rest, opts);
    case 'init': return initCommand(opts);
    case 'check': {
      // (--agents beside --a11y is the page check for AI agents; alone it belongs to init.)
      const picked = [...new Set([...Object.keys(PICK).filter((k) => opts[k]).map((k) => PICK[k]), ...(opts.agents ? ['agent_readiness'] : [])])];
      if (picked.length && !opts.checks) opts.checks = picked.join(',');
      if (!opts.checks) return checkCommand(await enabledChecks(), opts, { named: false });
      const ALIAS = { a11y: 'accessibility', agents: 'agent_readiness', 'agent-readiness': 'agent_readiness' };
      const list = String(opts.checks).split(/[,\s]+/).filter(Boolean).map((c) => ALIAS[c] ?? c);
      const bad = list.filter((c) => !['review', 'security', 'accessibility', 'agent_readiness', 'verify'].includes(c));
      if (bad.length) fail(`unknown check: ${bad.join(', ')} (review, security, accessibility, agent-readiness, verify)`);
      return checkCommand(list, opts);
    }
    case 'review': case 'security': return checkCommand([cmd], opts);
    case 'verify':
      if (opts.pr && !process.env.CI) fail(`verify runs the code in this folder: check out pull request ${opts.pr} first (gh pr checkout ${opts.pr}), then run wrkr verify`);
      return opts.repro ? reproCommand(opts) : checkCommand(['verify'], opts);
    case 'fix': case 'explain': case 'dismiss': return findingCommand(cmd, rest, opts);
    case 'learnings': {
      const { aboutText, readLearnings, deleteLearning, learningsText } = await import('./learnings.js');
      if (['delete', 'remove', 'forget'].includes(rest[0])) {
        const gone = deleteLearning(process.cwd(), rest[1]);
        if (!gone) fail(`there is no learning ${rest[1] ?? ''} (wrkr learnings lists them)`);
        out(`Deleted: ${aboutText(gone)} is raised again. Commit .wrkr/learnings.json to share it.`);
        return;
      }
      const all = readLearnings(process.cwd());
      out(opts.json ? JSON.stringify({ learnings: all }, null, 1) : learningsText(all));
      return;
    }
    case 'address-rate': {
      const { addressRecords, weekly, addressMarkdown } = await import('./address-rate.js');
      const repo = process.env.GITHUB_REPOSITORY, token = process.env.GITHUB_TOKEN || process.env.WRKR_GIT_TOKEN;
      if (!repo || !token) fail('address-rate reads merged pull requests from GitHub: set GITHUB_REPOSITORY (owner/name) and GITHUB_TOKEN (pull-requests: read).');
      const weeks = Math.min(52, Math.max(1, Number(opts.weeks) || 8));
      const { records } = await addressRecords({ token, repo, api: process.env.GITHUB_API_URL || undefined, weeks, log: (m) => process.stderr.write(m + '\n') });
      const result = weekly(records, weeks);
      if (opts.out) writeProject(process.cwd(), `${opts.out}/wrkr-address-rate.json`, JSON.stringify({ ...result, records }, null, 1));
      out(opts.json ? JSON.stringify(result, null, 1) : addressMarkdown(result));
      return;
    }
    case 'ai': return aiCommand(rest, opts);
    case 'signin': return aiCommand(['signin', ...rest], opts);
    case 'report': return reportCommand(rest, opts);
    case 'mcp': {
      if (rest[0] === 'install') {
        const { installMcp, CLIENTS } = await import('./mcp-install.js');
        const which = rest[1] ? [rest[1]] : [];
        if (!which.length) { out(`wrkr mcp install <${CLIENTS.join('|')}>   writes the wrkr into that client's MCP settings (project files; codex: ~/.codex/config.toml)`); return; }
        const r = installMcp(which[0]);
        if (r.error) fail(r.error);
        out(r.kept ? `kept ${r.file} (the wrkr is already there)` : `wrote ${r.file}: restart ${which[0] === 'vscode' ? 'VS Code' : which[0]} to load the wrkr`);
        if (r.note) out(r.note);
        return;
      }
      return (await import('./mcp.js')).mcpCommand();
    }
    case 'config': return configCommand(rest, opts);
    case 'trust': return trustCommand(rest);
    case 'doctor': return doctor(opts);
    case 'hook': return hookCommand(rest, opts);
    default: fail(`unknown command "${cmd}" (wrkr --help lists them)`);
  }
}

import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) {
  run().catch((e) => { if (e.sentence) fail(e.message); throw e; }); // sentence: written for the person, needs no stack trace
}
