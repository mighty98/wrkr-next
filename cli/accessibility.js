#!/usr/bin/env node
// The accessibility and agent-readiness commands. `wrkr` (cli/wrkr.js) hosts them:
//   wrkr scan <url...> [options]         check a running site (wrkr accessibility <url> is the same)
//   wrkr scan --repo <git-url|path>      build the repo in the sandbox, then check it
//   wrkr scan --repo <x> --explore       ... and check every state the state engine reaches
//   wrkr ledger verify [--store dir]     verify the hash-chained run ledger
//   wrkr render <report-dir>             rebuild report.html from report.json and evidence/
//   wrkr fix <repo-dir> [options]        generate fixes, prove them on a rebuilt copy, write patches
//   wrkr install-browser                 install the Chromium build the bundled Playwright uses
import '../engine/env.js'; // .env, then .env.local
import { resolve, basename, join, dirname } from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, appendFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { renderHtml } from '../report/html.js';
import { scan, CLI_VERSION } from './scan.js';
import { Store } from './store.js';
import { ensureWrkrIgnore } from './trust.js';

// Where a run writes unless --out says otherwise: under .wrkr/, which git ignores (.wrkr/.gitignore).
const REPORT_DIR = join('.wrkr', 'accessibility');
const FIX_DIR = join('.wrkr', 'fix');

// Default time ceiling on one page state's reveal (--reveal-minutes): react-admin's orders
// page took over an hour uncapped on a laptop (engine/flows/RESULTS-reach.md).
const REVEAL_MINUTES = 10;

const HELP = `the wrkr ${CLI_VERSION}: accessibility and agent readiness

Checks a running site for WCAG 2.2 failures, with evidence, or every state of a web app (signed in too,
mock data only), and fixes what it can. Everything runs on this computer. The other checks: wrkr --help

Usage
  wrkr accessibility <url...> [options]    (wrkr scan is the same)
  wrkr scan --repo <git-url|path> [options]
  wrkr scan --repo <git-url|path> --explore [--routes N] [options]
  wrkr scan --app-url <url> --explore [--routes N] [options]
  wrkr map <app-url> [--routes file] [--out dir] [--session file] [--only r1,r2] [--relearn]
                      every route rendered signed in with the data its code asks for, then scored
  wrkr agent <url...> | --statemap <states.json> | --explored <states.json> [options]
                      can AI agents find, read and operate the app? (wrkr agent --help)
  wrkr ledger verify [--store dir]
  wrkr render <report-dir>
  wrkr fix <repo-dir> [--build CMD] [--serve DIR] [--paths /,/about] [--apply]
  wrkr install-browser   optional: installs the Chromium build the bundled Playwright uses (otherwise
                          the wrkr reuses a cached build or your Chrome/Edge, or installs it on first use)

Pull requests
  wrkr pr [DIR] --pr N [--fail-on fail|review|none] [--new-only] [--fixes DIR] [--host H]
                         put a scan report (default .wrkr/accessibility) on a pull request, with your own git
                         token (GITHUB_TOKEN, GITLAB_TOKEN, ... or WRKR_GIT_TOKEN): one summary comment,
                         updated in place, and a "wrkr accessibility" pass/fail status. GitHub, GitLab,
                         Bitbucket Cloud/Data Center, Azure DevOps, Gitea, Forgejo

Options
  --pages N           check up to N pages: the given URLs, then same-origin pages they link to
                      (default: the number of URLs given)
  --by-template       with --pages, crawl by template: URLs grouped by pattern (/products/:id)
                      and page structure, one page of each template first, then up to
                      --per-template N (default 3) varied pages of each; the rest are reported
                      as "same template as" a checked page
  --out DIR           where reports go (default .wrkr/accessibility, which git ignores)
  --format LIST       comma-separated: html,json,sarif (default all three)
  --viewport WxH      viewport in CSS px (default 1280x800)
  --fail-on LEVEL     exit 1 when findings of this kind exist: fail | review | none (default fail)
  --new-only          with --fail-on, count only new and regressed findings (needs a previous run)
  --standard S        conformance target: wcag22-a | wcag22-aa | wcag22-aaa | wcag21-aa (default
                      .wrkr.yml accessibility.standard, else wcag22-aa). Findings of a higher
                      level are reported, labelled, and never counted by --fail-on
  --allow-partial     exit by findings even if some pages could not be checked (default: exit 2)
  --store DIR         memory for delta runs and the run ledger (default <repo>/.wrkr for a
                      local repo, else ./.wrkr)
  --repo X            git URL or local path of a UI repo: built offline in the gVisor sandbox
                      (builder/), served on 127.0.0.1, then scanned
  --port N            port for the served repo (default 4100)
  --dir SUBDIR        with --repo, the app is the project in this subdirectory
  --boundary          with --repo, a server app (Next App Router, Astro, MPAs): run its own server
                      mocked at its boundary (builder/server-app.mjs): secrets the wrkr sets, a
                      session minted with them, a throwaway database seeded by the app's own
                      seed; --explore then visits every route signed in and out, with the
                      database seeded, empty and down
  --name NAME         sandbox name for the repo (default: the repo's directory name); the
                      builder reuses its clone, install and recipe cache under this name
  --explore           explore the app's states first (engine/state: routes x signed in/out x
                      response variants, with synthesized data), then check every kept state;
                      findings are deduplicated across states and list the states they occur in
  --app-url URL       the served app to explore (instead of building --repo)
  --routes N          with --explore, explore up to N routes (default 12)
                      An exploration in the same --out is replayed, not learned again: only
                      routes whose covered code changed, whose replay differs, or that are
                      new are explored
  --relearn           with --explore, learn every route again (ignore an earlier exploration)
  --explored FILE     with --explore, check the states of an earlier exploration (its
                      states.json) instead of exploring again
  --concurrency N     with --explore, states checked in parallel, each in its own worker and
                      browser (default: the number of CPU cores)
  --interactions      also check every state a user opens by interacting (dialogs, menus, tabs,
                      disclosures, hover cards, form validation errors, form result pages): each
                      control is clicked or hovered, each form submitted empty, then inside
                      what opened, up to 3 steps deep; one state per new accessibility
                      structure. On by default with --explore (--no-interactions turns it off).
                      Writes interactions.json; the report lists controls found, acted on and
                      revealing a state, and why the others were not reached
  --submit-forms      also submit forms filled with valid values to the server and check the
                      page that follows. Without it, a URL scan submits forms empty only, and an
                      explored state submits valid values only as data requests (which its
                      synthesized world answers); a form post that would load a page from the
                      server is never sent
  --max-revealed N    revealed states checked per run (default: no limit)
  --reveal-minutes N  time ceiling on revealing one page state's interactions, in minutes
                      (default 10; 0: none); controls it leaves are listed as "time ceiling"
  --check-seconds N   time a check has on one page (default 120); what it did not get to then is in the
                      report. On a slow machine, or for a page with very many controls, give it more
  --best-practice     also report axe rules that cite no WCAG criterion (landmarks, heading
                      order, ...), as review; left out by default
  --flows             also run personas and flows (engine/flows): discover tasks, run them as
                      baseline, keyboard-only and 400%-zoom personas (plus Orca, with --sr),
                      compare with the baseline, submit forms empty and with invalid values,
                      and measure content that disappears on a timer. With --explore, flows
                      run on each route's base states (signed out and in). Writes flows.json
                      and flows.md next to the reports
  --sr                with --flows, add the screen-reader persona (Orca in its container;
                      plain URLs only: explored states need synthesized data Orca's browser
                      can't get)
  --quiet             no progress output

Fix (wrkr fix <repo-dir>)
  Builds and serves a copy of the working tree, scans it, generates fixes, applies the automatic
  ones to a fresh copy, rebuilds and re-scans it. A fix is kept only if its finding is gone and no
  page got a new or extra finding. Names, picture texts, roles and the language stay suggestions: a
  check cannot see that they are right. Writes to --out (default .wrkr/fix): fixes.patch (proven
  fixes only, \`git apply\` it), suggestions.patch (never applied), fixes.json, FIXES.md, evidence/.
  --build CMD         build command (default: npm run build when package.json has one; "" for none)
  --serve DIR         directory to serve after building (default: dist, build, out, … or the repo)
  --paths LIST        comma-separated page paths to start from (default /); --pages N crawls on
  --explored FILE     an exploration of the app (states.json from engine/state/explore.js): its kept
                      states (signed in, variants) are checked too, and a fix found there is proven by
                      opening the same state, in its world, on the rebuilt copy
  --apply             also apply the proven fixes to the working tree
  --max-isolation N   when the full set regresses, measure at most N patch units alone (default 15)
  --max-minutes N     start no measurement of a change and no press after N minutes (default: no limit;
                      how long it may take at worst is said at the start); what was not done is said
  --keep-work         keep the built copies under <out>/work
  --test CMD          the repository's test command, a gate for every delivered fix (default: npm test
                      when package.json has a real test script; "" for none)
  --agent             also let the fix agent write fixes for what the rule-based fixers leave (--agent
                      claude: your coding agent, no key; else your ANTHROPIC_API_KEY, with
                      OPENAI_API_KEY as backup). Every model fix goes through the same proof, plus the
                      repo's tests and a screenshot diff of every page. See fix/agent/README.md
  --max-cost USD      with --agent: stop before a model call that could pass this spend (provider cost)
  --batch             with --agent: use the Message Batches API (half price, slower; for CI)
  --memory FILE       with --agent: fix memory file (default <repo>/.wrkr/fix-memory.json); --no-memory

Exit codes: 0 ok, 1 findings at or above --fail-on, 2 usage or scan error.`;

const MAP_HELP = `wrkr map: every route of a running app, rendered signed in with the data its own code asks
for (mock data only, never a real sign-in), then scored: which routes render cleanly, which only
broken, which not at all

Usage
  wrkr map <app-url> [options]

Options
  --routes FILE       the routes to map (a JSON list of paths, /users/:id style); default: read
                      from the app's shipped bundles and written to <out>/routes.json
  --out DIR           where states.json, the screenshots and routes.json go (default .wrkr/map)
  --only R1,R2        map only these routes
  --session FILE      a session to use (cookies, localStorage values) instead of finding one
  --relearn           ignore what earlier runs learned about this app (.statemap-cache/)

WRKR_AGENT=1 keeps each state's agent facts, for wrkr agent --statemap <out>/states.json.
Exit codes: 0 ok, 2 usage error, any other non-zero code: the run or its scoring failed.`;

function parse(argv) {
  const opts = { _: [] };
  const flags = new Set(['new-only', 'quiet', 'help', 'version', 'explore', 'relearn', 'flows', 'sr', 'allow-partial', 'apply', 'keep-work', 'interactions', 'no-interactions', 'submit-forms', 'boundary', 'best-practice', 'by-template', 'agent', 'batch', 'no-memory', 'json', 'no-site', 'allow-live', 'verbose', 'no-registry', 'ard']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') opts.help = true;
    else if (a === '-v') opts.version = true;
    else if (a.startsWith('--')) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      if (flags.has(k)) {
        opts[k] = k === 'agent' && inline ? inline : true; // --agent=claude names one
        // --agent claude (a coding agent's name, not a path) names one too
        if (k === 'agent' && !inline && /^(claude|codex|gemini|copilot|opencode)$/.test(argv[i + 1] ?? '')) opts.agent = argv[++i];
      }
      else {
        const v = inline ?? argv[++i];
        if (v === undefined) throw new Error(`--${k} needs a value`);
        opts[k] = v;
      }
    } else opts._.push(a);
  }
  return opts;
}

/** --check-seconds, for the scan and for the fixer. */
function checkTime(opts) {
  if (opts['check-seconds'] === undefined) return {};
  const seconds = Number(opts['check-seconds']);
  if (!(seconds > 0)) usage('--check-seconds must be a number above 0');
  return { seconds };
}

function usage(msg) {
  console.error(`wrkr: ${msg}\n\nRun "wrkr --help" for usage.`);
  process.exit(2);
}

// Hooks for cli/wrkr.js (the one CLI hosts these commands): onReport(check, report, outDir).
export const hooks = {};

export async function main(argv = process.argv.slice(2)) {
  // "wrkr a11y scan ..." is "wrkr scan ...": accessibility is the feature these commands belong to.
  if (argv[0] === 'a11y') argv = argv.slice(1);
  // (map takes its own options, passed to the state map as they are.)
  if (argv[0] === 'map' && argv.slice(1).some((a) => a === '--help' || a === '-h')) { console.log(MAP_HELP); return; }
  if (argv[0] === 'map') { await needBrowser(); return (await import('./map.js')).mapCommand(argv.slice(1), usage); }
  let opts;
  try { opts = parse(argv); } catch (e) { usage(e.message); }
  if (!opts.help && ['scan', 'agent', 'fix'].includes(opts._[0]) && !opts.out) ensureWrkrIgnore(process.cwd());
  if (opts.version) { console.log(CLI_VERSION); return; }
  const [cmd, ...rest] = opts._;
  if (!cmd || (opts.help && cmd !== 'agent')) { console.log(HELP); return; }
  if (cmd === 'pr') {
    const failOn = opts['fail-on'] ?? 'fail';
    if (!['fail', 'review', 'none'].includes(failOn)) usage('--fail-on must be fail, review or none');
    const { postToPr } = await import('./pr-post.js');
    process.exitCode = await postToPr({ dir: rest[0], failOn, newOnly: !!opts['new-only'], fixes: opts.fixes, host: opts.host, pr: opts.pr });
    return;
  }

  if (cmd === 'ledger') {
    if (rest[0] !== 'verify') usage('unknown ledger command (try: wrkr ledger verify)');
    const v = new Store(resolve(opts.store ?? '.wrkr')).verify();
    console.log(v.ok ? `ledger intact: ${v.entries} runs, head ${v.head.slice(0, 16)}` : `ledger BROKEN:\n  ${v.problems.join('\n  ')}`);
    process.exit(v.ok ? 0 : 1);
  }
  if (cmd === 'render') {
    const dir = resolve(rest[0] ?? REPORT_DIR);
    const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    const shots = {};
    for (const f of report.findings) if (f.evidence.screenshot) shots[f.fingerprint] = readFileSync(join(dir, f.evidence.screenshot)).toString('base64');
    writeFileSync(join(dir, 'report.html'), renderHtml(report, shots));
    console.log(`wrote ${join(dir, 'report.html')}`);
    return;
  }
  if (cmd === 'install-browser') return installBrowser();
  if (cmd === 'agent') {
    const { agentCommand, AGENT_HELP } = await import('./agent.js');
    if (opts.help) { console.log(AGENT_HELP); return; }
    // (A statemap carries its states' facts: no browser needed for it alone.)
    if (!opts.statemap || rest.length || opts.explored || opts.explore) await needBrowser();
    return agentCommand(rest, opts, { usage, onReport: hooks.onReport });
  }
  if (cmd !== 'scan' && cmd !== 'fix') usage(`unknown command "${cmd}"`);
  await needBrowser();
  if (cmd === 'fix') return fixCommand(rest, opts);

  const log = opts.quiet ? () => {} : (s) => console.error(s);
  // What a person sees while it runs (cli/progress.js): where it is, what it found so far, about how
  // long is left. Learning a whole app takes long, so the engine's own log goes to a file
  // (<out>/run.log) unless --verbose; in a background run (wrkr ui, --background) the same
  // progress goes to the run's events, for the page and `wrkr status`.
  const { makeProgress, progressMode, exploreProgress } = await import('./progress.js');
  const jobDir = process.env.WRKR_JOB_DIR;
  const prog = makeProgress({
    mode: jobDir ? 'json' : progressMode({ quiet: !!opts.quiet }),
    stream: jobDir ? { isTTY: false, write: (t) => { try { appendFileSync(join(jobDir, 'events.jsonl'), t); } catch { /* best effort */ } } } : process.stderr,
    logFile: join(resolve(opts.out ?? REPORT_DIR), 'run.log'),
    verbose: !!opts.verbose,
  });
  const engineLog = opts.verbose || prog.mode === 'off' ? log : (s) => prog.detail(s);
  if (jobDir) { const { emit } = await import('./jobs.js'); emit({ event: 'check', check: 'accessibility', name: opts.explore ? 'Accessibility (every screen and state)' : 'Accessibility' }); }
  const formats = (opts.format ?? 'html,json,sarif').split(',').map((s) => s.trim());
  for (const f of formats) if (!['html', 'json', 'sarif'].includes(f)) usage(`unknown format "${f}"`);
  const failOn = opts['fail-on'] ?? 'fail';
  if (!['fail', 'review', 'none'].includes(failOn)) usage('--fail-on must be fail, review or none');
  const { STANDARDS, inStandard } = await import('./findings.js');
  let standard = opts.standard;
  if (standard === undefined) try { standard = (await import('#config')).loadConfig(process.cwd()).effective.accessibility?.standard; } catch { /* no config: the default */ }
  standard ??= 'wcag22-aa';
  if (!STANDARDS.includes(standard)) usage(`--standard must be one of ${STANDARDS.join(', ')}`);
  const m = (opts.viewport ?? '1280x800').match(/^(\d+)x(\d+)$/);
  if (!m) usage('--viewport must look like 1280x800');
  const viewport = { width: Number(m[1]), height: Number(m[2]) };
  const pages = opts.pages === undefined ? undefined : Number(opts.pages);
  if (pages !== undefined && (!Number.isInteger(pages) || pages < 1)) usage('--pages must be a positive integer');

  let urls = rest;
  let url = rest[0];
  let target;
  let store = opts.store;
  let boundary = null;
  if (opts.repo) {
    const local = existsSync(opts.repo) && statSync(opts.repo).isDirectory();
    const name = opts.name ?? basename(opts.repo.replace(/[/\\]+$/, '')).replace(/\.git$/, '').replace(/[^\w.-]/g, '-');
    // The builder clones inside its sandbox host (WSL on Windows): a local
    // checkout is cloned by path, so what is scanned is its committed HEAD.
    const src = local ? toSandboxPath(resolve(opts.repo)) : opts.repo;
    store ??= local ? join(resolve(opts.repo), '.wrkr') : '.wrkr';
    log(`build ${opts.repo} in the sandbox`);
    const { build } = await import('../builder/build.js');
    let built;
    try { built = build(src, name, { port: Number(opts.port ?? 4100), dir: opts.dir ?? null, boundary: !!opts.boundary }); } catch (e) { console.error(`wrkr: build failed: ${e.message}`); process.exit(2); }
    url = built.url;
    urls = [url];
    boundary = built.boundary ?? null;
    target = opts.repo;
    log(`served at ${url}`);
  }
  if (opts['app-url']) { url = opts['app-url']; urls = [url]; }
  // (An earlier exploration names its app.)
  if (!url && !opts.explored) usage('scan needs a URL, --repo or --app-url');
  for (const u of urls) { try { new URL(u); } catch { usage(`not a URL: ${u}`); } }

  const outDir = resolve(opts.out ?? REPORT_DIR);
  let provider, concurrency = 1;
  if (opts.explore || opts.explored) {
    const routes = Number(opts.routes ?? 12);
    if (!Number.isInteger(routes) || routes < 1) usage('--routes must be a positive integer');
    concurrency = Number(opts.concurrency ?? availableParallelism());
    if (!Number.isInteger(concurrency) || concurrency < 1) usage('--concurrency must be a positive integer');
    let statesFile = opts.explored && resolve(opts.explored);
    if (!statesFile) {
      const exploreDir = join(outDir, 'explore');
      if (boundary) {
        // A server app run from its repository: its own server draws every
        // screen; the wrkr mints the session and switches the database.
        const [{ exploreServer }, { sh }, { mintSession, setDataMode }] = await Promise.all([import('../engine/state/server-explore.mjs'), import('../builder/build.js'), import('../builder/server-app.mjs')]);
        const session = boundary.session ? mintSession(sh, boundary.container, boundary.session) : null;
        log(`explore ${url} from the repository: ${boundary.routes.length} routes, signed ${session ? 'out and in' : 'out'}`);
        const r = await exploreServer(url, { routes: boundary.routes.length ? boundary.routes : ['/'], session, setMode: boundary.db ? async (m) => setDataMode(sh, boundary.container, m) : null, outDir: exploreDir, maxRoutes: routes, log, boundary });
        log(`explored: ${r.states.length} states on ${r.routes.length} routes in ${r.seconds.toFixed(0)} s`);
      } else {
        const { explore } = await import('../engine/state/explore.js');
        log(`explore ${url} (up to ${routes} routes)`);
        prog.note(`Learning ${url}: up to ${routes} routes, signed out and in. The first time takes long; later runs redo only what changed. Stop any time: what it learned is kept.${prog.logFile ? ` Full log: ${prog.logFile}` : ''}`);
        const r = await explore(url, { maxRoutes: routes, outDir: exploreDir, log: engineLog, relearn: !!opts.relearn, onProgress: exploreProgress(prog) });
        if (r.incremental) log(`incremental: ${r.incremental.reusedStates} of ${r.incremental.priorStates} saved states replayed unchanged in ${r.incremental.replaySeconds} s; ${r.incremental.relearned.length} routes learned again`);
        log(`explored: ${r.states.length} states on ${r.routes.length} routes in ${r.seconds.toFixed(0)} s`);
      }
      statesFile = join(exploreDir, 'states.json');
    }
    const { explored } = await import('./states.js');
    provider = explored(statesFile);
    // One database for the whole server: its states are checked one at a time.
    if (provider.name === 'server') concurrency = 1;
    // The explored app (its origin) is what is checked.
    url = provider.report.app;
    urls = provider.urls();
    target ??= url;
    log(`check ${provider.all.length} states on ${urls.length} routes, ${concurrency} at a time`);
  }
  // Interaction states: on with --explore unless turned off; asked for on a URL scan.
  const interactions = opts['no-interactions'] ? false : !!(opts.interactions || provider);
  let checked = provider;
  if (interactions) {
    const maxRevealed = opts['max-revealed'] === undefined ? Infinity : Number(opts['max-revealed']);
    if (maxRevealed !== Infinity && (!Number.isInteger(maxRevealed) || maxRevealed < 0)) usage('--max-revealed must be a non-negative integer');
    const revealMinutes = opts['reveal-minutes'] === undefined ? REVEAL_MINUTES : Number(opts['reveal-minutes']);
    if (!Number.isFinite(revealMinutes) || revealMinutes < 0) usage('--reveal-minutes must be a non-negative number');
    const { withInteractions } = await import('./interactions.js');
    const { REVEAL } = await import('../engine/flows/reveal.js');
    const { asLoaded } = await import('./states.js');
    mkdirSync(outDir, { recursive: true });
    const file = join(outDir, 'interactions.json');
    if (existsSync(file)) unlinkSync(file);
    checked = withInteractions(provider ?? asLoaded, { file, viewport, runStates: maxRevealed, budget: { ...REVEAL, ...(revealMinutes ? { minutes: revealMinutes } : {}) }, submit: opts['submit-forms'] ? 'all' : provider ? 'world' : 'empty', log });
  }
  let result;
  try {
    const checking = provider ? provider.all.length : null;
    if (checking) prog.phase('checking', { total: checking, unit: 'states' });
    const scanLog = (s) => { const m = /^check (?:\[(\d+)\/(\d+)\] )?(.*)$/.exec(s); if (m) { if (m[2]) prog.total(Number(m[2])); prog.step(m[3]); if (prog.mode === 'off' || opts.verbose) log(s); else prog.detail(s); } else if (/: error: /.test(s)) prog.note(s.trim()); else engineLog(s); };
    const found = { fail: new Set(), review: new Set() };
    const onFound = ({ fresh }) => {
      for (const f of fresh) found[f.kind === 'fail' ? 'fail' : 'review'].add(`${f.rule}|${f.where}`);
      prog.count({ failures: found.fail.size, 'to review': found.review.size });
      for (const f of fresh.filter((x) => x.kind === 'fail')) { if (jobDir) prog.found?.(f); }
    };
    result = await scan({ onFound, url, urls, target: target ?? (urls.length > 1 ? `${new URL(url).origin} (${urls.length} pages)` : url), pages: provider ? urls.length : pages, byTemplate: !!opts['by-template'] && !provider, perTemplate: Number(opts['per-template'] ?? 3), viewport, outDir, formats, storeDir: resolve(store ?? '.wrkr'), log: scanLog, checkOptions: { bestPractice: !!opts['best-practice'], ...checkTime(opts) }, ...(checked ? { provider: checked, concurrency } : {}) });
  } catch (e) {
    console.error(`wrkr: scan failed: ${e.stack ?? e}`);
    process.exit(2);
  }
  const { report, written } = result;
  const s = report.summary;
  prog.done(`Checked ${report.pages.filter((p) => p.status === 'ok').length} ${provider ? 'states' : 'pages'}: ${s.fail} failures, ${s.review} to review.`);
  if (jobDir) { const { emit } = await import('./jobs.js'); emit({ event: 'checked', check: 'accessibility', status: 'done', findings: report.findings.length, blocking: report.findings.filter((f) => f.kind === 'fail' && inStandard(f.level, standard)).length, report: join(outDir, 'report.html') }); }
  const d = s.delta;
  console.log(`wrkr ${CLI_VERSION}: ${report.pages.filter((p) => p.status === 'ok').length}/${report.pages.length} ${provider ? 'states' : 'pages'}, ${s.fail} failures, ${s.review} to review (${s.components} components)`);
  if (d.previousRuns) console.log(`delta vs previous run: ${d.new} new, ${d.regressed} regressed, ${d.persisting} persisting, ${d.notSeen} not seen again, ${d.unverified} not re-checked`);
  for (const p of report.pages) if (p.status !== 'ok') console.log(`  ${p.key}: ${p.status} ${p.error ?? ''}`);
  if (report.interactions) {
    const x = report.interactions;
    const only = report.findings.filter((f) => f.occurrences.every((o) => o.via)).length;
    console.log(`interactions: ${x.found} controls found on ${x.starts} page states, ${x.acted} acted on, ${x.revealing} revealed a new state (${x.states} checked); ${x.found - x.acted} not reached; ${only} findings only in revealed states`);
  }
  try { await hooks.onReport?.('accessibility', report, outDir, opts); } catch (e) { console.error(`wrkr: could not record the run: ${e.message}`); }
  console.log(`reports: ${written.map((w) => join(outDir, w)).join(', ')}`);
  console.log(`ledger: run ${report.ledger.seq}, ${report.ledger.hash.slice(0, 16)} (${report.ledger.verified.ok ? 'chain intact' : 'CHAIN BROKEN'})`);

  // A run that couldn't check a page must never look like a pass: nothing
  // checked, or some pages unchecked, is an error (exit 2), not "no findings".
  const unchecked = report.pages.filter((p) => p.status !== 'ok');
  if (unchecked.length === report.pages.length) {
    const browserMissing = unchecked.some((p) => /Executable doesn't exist|browserType\.launch|playwright install/i.test(p.error ?? ''));
    console.error(`wrkr: no ${provider ? 'state' : 'page'} could be checked, so this run proves nothing.${browserMissing ? ' Chromium is not installed: run `wrkr install-browser`.' : ''}`);
    process.exit(2);
  }
  if (unchecked.length && !opts['allow-partial']) {
    console.error(`wrkr: ${unchecked.length} of ${report.pages.length} ${provider ? 'states' : 'pages'} could not be checked (listed above). Exit 2. Pass --allow-partial to accept a partial run.`);
    process.exitCode = 2;
    return;
  }

  let flowFindings = [];
  if (opts.flows) {
    const { runFlowsCli } = await import('./flows.js');
    try {
      flowFindings = await runFlowsCli({ urls: provider ? null : report.pages.filter((p) => p.status === 'ok').map((p) => p.url), statesFile: provider ? provider.spec?.args?.[0] ?? null : null, report: provider?.report ?? null, outDir, sr: !!opts.sr, log });
    } catch (e) {
      console.error(`wrkr: flows failed: ${e.stack ?? e}`);
      process.exit(2);
    }
  }
  if (failOn === 'none') return;
  const counted = [...report.findings.filter((f) => (!opts['new-only'] || f.delta === 'new' || f.delta === 'regressed')), ...flowFindings]
    .filter((f) => (failOn === 'review' || f.kind === 'fail') && inStandard(f.level, standard));
  if (counted.length) {
    // (The same words as in the line above, and why the two numbers differ.)
    const what = failOn === 'review' ? 'failures and findings to review' : 'failures', all = [...report.findings, ...flowFindings].filter((f) => failOn === 'review' || f.kind === 'fail'), more = all.filter((f) => !inStandard(f.level, standard)).length, old = all.length - more - counted.length;
    const left = [more && `${more} ask for more than ${standard}`, old && `${old} were there before`].filter(Boolean);
    console.log(`exit 1: ${counted.length}${left.length ? ` of ${all.length}` : ''} ${what} count (--fail-on ${failOn})${left.length ? `; ${left.join(', ')}` : ''}`);
    process.exitCode = 1;
  }
}

// The Chromium build that the bundled Playwright expects. `npx playwright
// install` could fetch a newer Playwright whose Chromium revision this one
// can't launch, so installing goes through the bundled Playwright's own CLI.
function playwrightCli() {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve('playwright/package.json')), 'cli.js');
}

function installBrowser() {
  console.error('wrkr: installing Chromium for Playwright (one time: about 320 MB to download, about 720 MB on disk on Windows)');
  const r = spawnSync(process.execPath, [playwrightCli(), 'install', 'chromium'], { stdio: 'inherit' });
  process.exit(r.status ?? 2);
}

async function needBrowser() {
  // The browser our runs launch, engine/browser.js: the exact build, a compatible cached one,
  // the system Chrome or Edge, or installed once. Only when none can be had is the user asked.
  const { resolveBrowser } = await import('../engine/browser.js');
  const got = resolveBrowser();
  if (got.ok) return;
  console.error(`wrkr: no browser to check pages in (${got.reason}). Install one once with:\n\n  wrkr install-browser\n\n(one time: about 320 MB to download, about 720 MB on disk, in the Playwright browser cache)`);
  process.exit(2);
}

async function fixCommand(rest, opts) {
  const repo = rest[0] ?? opts.repo;
  if (!repo || !existsSync(repo) || !statSync(repo).isDirectory()) usage('fix needs a repository directory (the working tree is used, uncommitted changes included)');
  const log = opts.quiet ? () => {} : (s) => console.error(s);
  const m = (opts.viewport ?? '1280x800').match(/^(\d+)x(\d+)$/);
  if (!m) usage('--viewport must look like 1280x800');
  const pages = Number(opts.pages ?? 10);
  if (!Number.isInteger(pages) || pages < 1) usage('--pages must be a positive integer');
  const minutes = opts['max-minutes'] === undefined ? null : Number(opts['max-minutes']);
  if (minutes !== null && !(minutes > 0)) usage('--max-minutes must be a number above 0');
  const { runFix } = await import('../fix/index.js');
  // --agent <name>: the fix agent runs on that coding agent over ACP (your plan pays, no key).
  let acp = null;
  if (typeof opts.agent === 'string') {
    const { AcpProvider } = await import('../fix/agent/acp-provider.js');
    acp = new AcpProvider(opts.agent, { cwd: resolve(repo) });
    log(`fix agent: ${opts.agent} on this computer (your plan pays; no API key)`);
  }
  let r;
  try {
    r = await runFix({ repo, out: opts.out ?? FIX_DIR, build: opts.build, serve: opts.serve, paths: (opts.paths ?? '/').split(',').map((p) => p.trim()).filter(Boolean), pages, viewport: { width: Number(m[1]), height: Number(m[2]) }, apply: !!opts.apply, maxIsolation: Number(opts['max-isolation'] ?? 15), keepWork: !!opts['keep-work'], ...(minutes && { deadline: Date.now() + minutes * 60_000 }), test: opts.test, checkOptions: checkTime(opts), states: opts.explored ? resolve(opts.explored) : undefined, log,
      agent: opts.agent ? { ...(acp ? { provider: acp, paidBy: 'your plan' } : {}), cap: opts['max-cost'] != null ? Number(opts['max-cost']) : null, batch: !!opts.batch, memory: opts['no-memory'] ? false : undefined, memoryFile: opts.memory ? resolve(opts.memory) : undefined } : null });
  } catch (e) {
    acp?.close();
    console.error(`wrkr: fix failed: ${e.stack ?? e}`);
    process.exit(2);
  }
  acp?.close();
  const s = r.summary;
  const out = resolve(opts.out ?? FIX_DIR);
  console.log(`wrkr fix: ${s.findings} findings on ${r.pages.length} pages: ${s.repairs.proven} change${s.repairs.proven === 1 ? '' : 's'} proven (${s.proven} findings gone), ${s.repairs.notProven + s.repairs.rejected} not proven (${s.notProven + s.rejected} findings), ${s.repairs.suggested + s.repairs.findingGone} to read (${s.suggested + s.findingGone} findings)${s.inSubmodule ? `, ${s.repairs.inSubmodule} repaired in a submodule and not part of this pull request (${s.inSubmodule} findings)` : ''}${s.noFault ? `, ${s.noFault} findings looked at that are no fault` : ''}, ${s.notCovered} findings without a fixer`);
  if (r.unwritten) console.error(`wrkr: FIXES.md could not be written in full (${r.unwritten}). The changes are not lost: they are in the files below`);
  if (s.proven) console.log(`what stands behind them: ${s.backing}`);
  if (s.agent) console.log(`fix agent: ${s.provenBy.agent} proven by the model, ${s.provenBy.memory} from fix memory, ${s.provenBy.rules} by rules; ${s.agent.ledger.calls} model calls, cost $${s.agent.ledger.cost.toFixed(4)} (paid by ${s.agent.ledger.paidBy})${s.agent.ledger.simulated ? ' (simulated)' : ''}`);
  console.log(`source located for ${s.mapped} findings, ambiguous for ${s.ambiguous} (${s.measurements.length} measurements, ${s.seconds} s)`);
  if (s.proven && !opts.apply) console.log(`review, then apply from the repository's top level: git apply ${join(out, 'fixes.patch')}`);
  console.log(`${opts.apply && s.proven ? 'applied to the working tree; also ' : ''}written: ${['fixes.patch', 'suggestions.patch', 'fixes.json', 'FIXES.md'].map((f) => join(out, f)).join(', ')}`);
}

// A host path as the sandbox host sees it (WSL mounts Windows drives at /mnt).
function toSandboxPath(p) {
  if (process.platform !== 'win32') return p;
  return p.replace(/^([A-Za-z]):\\/, (_, d) => `/mnt/${d.toLowerCase()}/`).replace(/\\/g, '/');
}


// Run as a program (node cli/accessibility.js ...): the accessibility commands as they always were.
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href) main();
