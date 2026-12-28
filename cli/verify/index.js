// Test & verify on this computer: run the app before and after the change, drive the screens the
// change touches the way a person would, and report each flow that broke, with a test that
// reproduces it.
//
//   1. the change      git: the base (--base, else the default branch), the changed files, the diff
//   2. the apps        head: --url, or --start in this folder; base: --base-url, or --start in a git
//                      worktree of the base (its dependencies linked when unchanged); free ports
//   3. sign-in         a configured sign-in form is filled on each side (cookies kept per side)
//   4. the screens     changed files → routes (file-based routing, importers), the app's own links,
//                      and the AI plan (which also writes flows as steps)
//   5. the walk        both versions side by side, every action done on both (reach.js), and the AI's flows;
//                      what works or shows on base and not on head, or fails only on head, is a difference
//   6. the verdict     the AI judges each difference (broken / intended / unsure) with the diff;
//                      with no AI, errors on head are broken and other differences need a look
//   7. the report      findings (check verify) with a repro test each (.wrkr/verify)
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { onlyFirst, tellFinding } from '../../engine/first.js';
import { shared } from './data.js';
import { changes, checkoutBase, takeIn } from './git.js';
import { answersWith, misplaced, startVersions, reachable, ownApp } from './apps.js';
import { behindRequests, pagesServed } from './requests.js';
import { touchedRoutes, matches } from './routes.js';
import { side, load as openPage, signIn, runSteps, SWEPT } from './drive.js';
import { plan as aiPlan, apart as aiApart, judge as aiJudge, spentBy } from './ai.js';
import { writeRepro } from './repro.js';
import { newProblems } from './own-address.js';
import { Seen, WHY } from './seen.js';
import { openParts, unreadOf } from './parts.js';
import { entries } from './open.js';
import { blame, inWords, slip } from './fault.js';
import { Outside, portsOf, allowing } from './outside.js';
import { linesThatRun } from '../../engine/graph/runs.mjs';
import { languageOf } from '../../engine/graph/load.mjs';
import { answerText, answers, openLines, settled } from './answers.js';
import { Files, Ran, changedLines, fate } from './ran.js';
import { WORKTREE } from '../../engine/graph/project.mjs';
import { Aim } from './aim.js';
import { Questions } from './questions.js';
import { Empty } from './trial.js';
import { explore as walkPages } from './reach.js';
import { Watch, before, busy, leaving, reaching, sign } from './watch.js';
import { pagesUsing } from './pages.js';
import { pool, settle as settleWalk, actionSteps, gather, severityOf, toldWords } from './walk.js';
import { detectSurfaces, surfacesSummary } from './surfaces.js';
import { verifyCliSurfaces } from './drivers/run-cli.js';
import { verifyLibrarySurfaces } from './drivers/run-library.js';
import { verifyGuiSurfaces } from './drivers/run-gui.js';
import { verifyCalls } from './drivers/run-calls.js';
import { prove, proveRequests, provePages } from './prove.js';

const short = (s, n = 160) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const idOf = (...parts) => createHash('sha1').update(parts.join('\u0000')).digest('hex').slice(0, 12);
const hasProblems = (p) => !!(p?.thrown?.length || p?.failed?.length);

// Words one side showed and the other did not (what a flow ended at), for the judge and the report.
function textDiff(a = '', b = '') {
  const wa = a.split(/\s+/), wb = b.split(/\s+/);
  const sa = new Set(wa), sb = new Set(wb);
  return { onlyBase: [...new Set(wa.filter((w) => w && !sb.has(w)))].slice(0, 20), onlyHead: [...new Set(wb.filter((w) => w && !sa.has(w)))].slice(0, 20) };
}

function outcome(r) {
  if (!r) return 'not run';
  const parts = [r.ok ? 'worked' : r.failedAt === undefined && !r.error ? 'did not end as it did on the base' : `failed${r.failedAt !== undefined ? ` at step ${r.failedAt + 1} (${r.step?.do} ${short(r.step?.text ?? r.step?.label ?? r.step?.path ?? '', 60)})` : ''}${r.error ? `: ${short(r.error, 140)}` : ''}`];
  if (r.after?.path) parts.push(`ended at ${r.after.path}`);
  if (r.shown?.length) parts.push(`showed "${r.shown.slice(0, 3).map((s) => short(s, 60)).join('", "')}"`);
  if (r.problems?.thrown?.length) parts.push(`threw: ${short(r.problems.thrown.slice(0, 2).join('; '), 200)}`);
  if (r.problems?.failed?.length) parts.push(`requests failed: ${short(r.problems.failed.slice(0, 3).join('; '), 200)}`);
  return parts.join('; ');
}

const stepsText = (steps) => steps.map((s) => [s.do, s.path ?? s.text ?? s.label ?? s.key ?? '', s.value !== undefined ? `= ${s.value}` : ''].filter(Boolean).join(' ')).join(' → ');

/** What a difference of the walk is called while no AI has judged it: broken when an error shows or something does nothing any more. */
const verdictOf = (d) => (d.kind === 'errors' || d.dead ? 'Broken' : 'Changed, needs a look');

/**
 * opts: { root, base?, url?, baseUrl?, start?, goal?, login?: { path, user, password }, provider?, aiLabel?,
 *         log?, maxRoutes?, maxMinutes?, launch?: () => Promise<Browser>, install?: (cmd, dir) => any }
 * Returns the raw result: { target, findings, flows, screens, notes, ai, cost, compared }.
 * It always comes to an end: when nothing comes of it any more, with what was reached until then (watch.js).
 */
export async function verifyLocal(opts) {
  const cut = before();
  if (cut?.check === 'verify') return unfinished(cut.why, cut, opts.log);
  // (What gives numbers gives those of programs that could not be ended: engine/processes.js.)
  const cleanups = [], left = [], stopAll = async () => { for (const c of cleanups.splice(0).reverse()) { try { const l = await c(); if (Array.isArray(l)) left.push(...l.filter(Number.isInteger)); } catch { /* best effort */ } } };
  const told = (r) => { if (left.length) (r.notes ??= []).push(`What the app was started with could not be ended: process ${left.join(', ')} still runs here. End it yourself, or it keeps its port.`); return r; };
  const watch = opts.watch ?? new Watch(), so = { cleanups, stopAll, reached: () => ({}) }, log = (l) => { so.last = l; sign(); opts.log?.(l); }, now = () => ({ ...so.reached(), last: so.last });
  reaching(now); leaving(stopAll);
  // (whoever shows the result can have it before the cleaning up)
  const r = await watch.over(async () => { try { return await once({ ...opts, log }, watch, so); } finally { if (opts.later) opts.later(stopAll); else await stopAll(); } }).catch((e) => { if (!slip(e)) throw e; if (process.env.WRKR_DEBUG) log(e.stack); return { ended: inWords(e) }; });
  if (!r.ended) return told(r.value);
  await watch.over(stopAll);   // nothing in there will come back to clean up
  return told(unfinished(r.ended, now(), opts.log));
}

/** The result of a verify that was ended (watch.js): what had been found by then, and that it is not all. Never quiet. */
function unfinished(why, { last, walk, findings = [], open = [], notes = [], target = {}, changed = [] }, log = () => {}) {
  const said = `the check itself came to a stop: ${why}. That is a fault of the wrkr and not of your change`;
  log(`verify: ${said}`);
  const far = walk ? `The walk through the app had done ${walk.steps} step${walk.steps === 1 ? '' : 's'}${walk.apart.length ? '' : ' and had seen no difference by then'}.` : null;
  return { target, mode: 'code', flows: [], screens: [], changed, compared: false, findings, open: [...open, ...entries(walk?.apart ?? [], WHY.waiting.text)], not_compared: said, screens_not_checked: said, notes: [...notes, ...(far ? [far] : []), ...(last ? [`The last it said was: ${short(last.trim(), 200)}`] : [])] };
}

async function once(opts, watch, so) {
  const { cleanups, stopAll } = so, running = {};
  // The old version is copied once for everything that needs it. (One without its packages will not do where they are asked for.)
  let copy = opts.versions?.copy ?? null;
  const checkout = (r, sha, dir, o = {}) => {
    if (!copy || (o.install && !copy.linked && copy.installed !== 0)) { copy = busy(() => checkoutBase(r, sha, dir, o)); cleanups.push(copy.remove); }
    return { ...copy, remove() {} };
  };
  const { root, goal = null, login = null, provider = null, log = () => {}, maxRoutes = 5, load = openPage, explore = walkPages, settle = settleWalk } = opts;   // (load, explore, settle: another one than ours, where there is no browser)
  const t0 = Date.now();
  const change = changes(root, opts.base);
  log(`verify: ${change.files.length} changed file${change.files.length === 1 ? '' : 's'} against ${change.base} (${change.mergeBase.slice(0, 8)})`);
  const notes = [], left = [];   // left: what was not looked at, or not decided (open.js); a note only explains
  so.reached = () => ({ target: { base: change.base, merge_base: change.mergeBase }, notes, open: left, changed: change.files.map((f) => f.path) });
  // Somebody reads the change while it is run (opts.read, the review's reading). What it suspects comes with a test:
  // code is run at once, a request or a page waits until the walk is done with the two apps.
  let apps; const walked = new Promise((ok) => { apps = ok; });
  const proveAll = async (list) => {
    list = await prove({ root, mergeBase: change.mergeBase, suspicions: list, checkout, log });
    if (!list.some((s) => /^(page|request)$/.test(s.test?.kind) && s.test.holds && !s.proof)) return list;
    const at = await walked;
    if (!at) return list;
    // as they were before anybody used them; a request may save or delete, so only to copies started here
    await Promise.all([at.base, at.head].map((s) => s?.app && s.again()));
    if (at.ours) list = await proveRequests({ base: at.base?.origin ?? null, head: at.head.origin, suspicions: list, may: (x) => versions?.gate?.ask(x), log });
    return provePages({ base: at.base, head: at.head, suspicions: list, log });
  };
  const reading = change.files.length && opts.read ? opts.read(proveAll).catch((e) => { notes.push(`The change was not read by the AI (${short(e.message, 200)}).`); return null; }) : null;
  // What a test of a suspicion showed to be broken by this change.
  const shown = async () => ((await watch.wait(reading))?.findings ?? []).filter((f) => f.kind === 'breaks' && /^(broken|new)$/.test(f.proof?.verdict)).map((f) => ({
    id: idOf('read', f.file, f.fingerprint ?? f.title), rule: 'verify/proven', severity: f.severity, title: f.title, file: f.file, line: f.line,
    message: `${f.why}${f.test?.must ? `\n\nThe test: ${f.test.must} ${f.proof.verdict === 'broken' ? 'It was so before the change and is not now.' : 'It is not so; before the change there was nothing to ask.'}` : ''}`,
    how_checked: f.proof.verdict === 'broken' ? 'a test for it ran on base and head: it passed before the change and fails now' : 'a test for it ran on the change and fails', evidence: { test: f.test, base: f.proof.base, head: f.proof.head },
  }));
  // The result, once the reading is done too: its last tests need the apps still running.
  const done = async (r) => {
    r = { ...r, open: [...(r.open ?? []), ...left] };
    apps(null);
    const told = await shown();
    // (The tests of the reading may have been what the app turned to its database for.)
    if (!r.screens_not_checked) try { await versions?.gate?.ask({ sure: true }); } catch (e) { if (!e.stopped) throw e; r.open.push(...entries(['the tests of what the reading suspects'], `not finished: ${e.message}`)); log(`verify: ${e.message}`); }
    if (told.length) log(`verify: ${told.length} suspicion${told.length === 1 ? '' : 's'} of the reading shown to be broken`);
    return told.length ? { ...r, compared: true, skipped: undefined, findings: [...told, ...r.findings] } : r;
  };
  // Multi-surface (MULTI-SURFACE-DESIGN): name every entry point this repo exposes, so breadth is
  // honest: a monorepo's CLI/GUI/library surfaces are visible even while web/api are driven here.
  let surfaces = [];
  try { surfaces = detectSurfaces(root); } catch { /* detection never blocks verify */ }
  if (surfaces.length > 1) notes.push(surfacesSummary(surfaces, ['web', 'api', 'cli', 'library', 'gui']));
  if (!change.files.length) return { target: { base: change.base }, findings: [], flows: [], screens: [], notes: [`nothing changed against ${change.base}`], compared: false, skipped: `nothing changed against ${change.base}` };
  // Phase 2: drive each CLI surface the change touches on base and head. Diff-guided: a web/api-only
  // repo has no touched CLI surface, so this is a no-op and the paths below are untouched. Additive.
  let cli = { findings: [], notes: [] };
  try { cli = await watch.wait(verifyCliSurfaces({ root, change, surfaces, log })); } catch (e) { cli.open = entries(['the command line'], `not run: ${blame(e)}`); }
  notes.push(...cli.notes);
  // Phase 2c: run each touched library's own test suite on base and head (bruno-js-style
  // behavioural regressions). Diff-guided and additive, like the CLI pass above.
  let lib = { findings: [], notes: [] };
  try { lib = await watch.wait(verifyLibrarySurfaces({ root, change, surfaces, log })); } catch (e) { lib.open = entries(['the tests of the library'], `not run: ${blame(e)}`); }
  notes.push(...lib.notes);
  // Phase 2b: drive each touched desktop-GUI surface (Electron now, any framework with a
  // launcher) on base and head. Diff-guided and additive, like the CLI and library passes.
  let gui = { findings: [], notes: [] };
  try { gui = await watch.wait(verifyGuiSurfaces({ root, change, surfaces, log })); } catch (e) { gui.open = entries(['the windows of the app'], `not run: ${blame(e)}`); }
  notes.push(...gui.notes);
  // Phase 2d: call the changed functions on base and head with the inputs the repo itself uses
  // (and, with an AI, the probes it writes), comparing what comes back. No app needed.
  let calls = { findings: [], notes: [] };
  if (opts.calls !== false) {
    try { calls = await watch.wait(verifyCalls({ root, change, log, provider, goal, checkout })); } catch (e) { if (process.env.WRKR_DEBUG) log(e.stack); calls.open = entries(['the changed functions'], `not called: ${blame(e)}`); }
    notes.push(...calls.notes);
  }
  const surfaceFindings = [...cli.findings, ...lib.findings, ...gui.findings, ...calls.findings];
  for (const x of [calls, cli, lib, gui]) left.push(...x.open ?? []);
  { const last = so.reached; so.reached = () => ({ ...last(), findings: surfaceFindings, walk: so.walk?.() }); }
  const surfaceRan = surfaceFindings.length > 0 || [...cli.notes, ...lib.notes, ...gui.notes, ...calls.notes].length > 0;
  // ---- a world when Docker answers (world.js); otherwise the screen diff below, saying why ----
  if (opts.world !== false) {
    const { worldAvailability, verifyInWorld } = await import('./world.js');
    const availability = opts.worldAvailability ?? worldAvailability(root);
    if (availability.ok) {
      const w = await watch.wait(verifyInWorld({ root, change, goal, provider, availability, log, authored: opts.worldAuthored ?? (process.env.WRKR_VERIFY_WORLD_PLAN ? JSON.parse(readFileSync(process.env.WRKR_VERIFY_WORLD_PLAN, 'utf8')) : null),
        ...(opts.worldRun ? { run: opts.worldRun } : {}), ...(opts.worldRunner ? { runner: opts.worldRunner } : {}) }));
      // fold in CLI + library + GUI surface findings (the world drives the http service; these are separate surfaces)
      const extraNotes = [...cli.notes, ...lib.notes, ...gui.notes, ...calls.notes];
      return done({ ...w, findings: [...surfaceFindings, ...(w.findings || [])], notes: [...(w.notes || []), ...extraNotes] });
    }
    if (opts.url || opts.start || !surfaceRan) notes.push(`Ran the screen diff, not a world: ${availability.why}.`);
  }
  let old = null, now = null; // the folders of the two versions, when they were made here
  let versions = null;
  const copied = (v) => { versions = v; if (v.data?.left.length) left.push(...entries(v.data.left.map((x) => `${x.path} (${Math.round(x.size / 1e6)} MB)`), 'too big to be copied, so neither version had it')); };
  // Servers here that both versions may change although they share them: only the settings of the project say that.
  let mayWrite = opts.mayWrite;
  if (!mayWrite) try { mayWrite = (await import('#config')).loadConfig(root, { ref: process.env.WRKR_CONFIG_REF || null }).effective.verify.may_write; } catch { mayWrite = []; }
  const startBoth = async (o) => {
    const v = await startVersions({ root, mergeBase: change.mergeBase, install: opts.install, checkout, allow: portsOf(mayWrite), log, keep: (stop) => cleanups.push(stop), ...o });
    old = v.old; now = v.now; copied(v); if (v.apps.head) running.head = v.apps.head; if (v.apps.base) running.base = v.apps.base;
    return { head: v.head, base: v.base };
  };
  // Nobody said how to run the app: the project does. One that cannot be started, or shows no page, takes nothing away
  // from what was checked without it.
  let own = null, unseen = null, bare = null, front = '/', pages = []; // unseen: why its screens were not checked; bare: it came up, and has none; front: where it begins, and pages: what else it was seen to have, where that is not /
  const minutes = opts.maxMinutes ?? watch.minutes;
  /** Where an app begins that may have no page at /: at one its own code names. Gives what there is at /, in either version. */
  const begins = async (v, theirs = false) => {
    const ask = async (path, signal) => Promise.all([v.base, v.head].filter(Boolean).map((u) => answersWith(new URL(path, u).href, signal))), at = await ask('/');
    if (at.some((x) => x === 'page' || x === 'away')) return ['page'];   // (sent on from /, the browser goes along)
    const t = Date.now(), got = await watch.wait(pagesServed({ root, base: change.mergeBase, files: change.files, ask, theirs, over: () => Date.now() - t > minutes * 60_000 }));
    if (got.pages.length) { left.push(...got.open); [front] = pages = got.pages; log(`  no page at /; it has one at ${pages.slice(0, 3).join(', ')}${pages.length > 3 ? ` and ${pages.length - 3} more` : ''}`); return ['page']; }
    left.push(...got.open); return Object.assign(at, { asked: got.asked, sure: !got.open.length });
  };
  if (opts.versions && !opts.url && !opts.start) {
    // started already by another check of this run, which only opened pages, the same ones on both
    own = { head: opts.versions.head, base: opts.versions.base, browser: await (opts.launch ?? defaultLaunch)(process.env.WRKR_DEBUG ? log : null) };
    Object.assign(running, opts.versions.apps); old = opts.versions.old; now = opts.versions.now; copied(opts.versions);
    const { browser } = own; cleanups.push(() => browser.close().catch(() => {}));
  } else if (!opts.url && !opts.start) {
    const app = ownApp(root, change.files.map((f) => f.path), surfaces);
    if (app) {
      const { said } = app;
      if (app.barred) unseen = `${app.barred}. Give --start to run it anyway, or point it at a database here`;
      else try {
        log(`verify: the project starts with ${said}`);
        own = await startBoth(app);
        const at = await begins(own);
        if (!at.includes('page') && at.includes(null)) throw new Error('it did not say what is at /');
        if (!at.includes('page')) {
          bare = `${said} came up in both versions, and neither has a page at / or at any of the ${at.asked} other addresses its code names: ${at.sure ? 'there are no screens' : 'no screens were found'} to check`; log(`verify: ${bare}`);
          await stopAll(); own = versions = null; for (const k of Object.keys(running)) delete running[k];
        } else {
          own.browser = await (opts.launch ?? defaultLaunch)(process.env.WRKR_DEBUG ? log : null);
          const { browser } = own; cleanups.push(() => browser.close().catch(() => {}));
          if (app.others.length) left.push(...entries(app.others, `not started, only ${said} was; to check it, say how: --start`));
        }
      } catch (e) {
        await stopAll(); own = null; for (const k of Object.keys(running)) delete running[k];
        unseen = e.stopped ? e.message : `${said} was tried, and ${short(e.message, 200).replace(/\.$/, '')}. Say how to run the app with --start`;
      }
    }
  }
  // No app to start: the checks that need none (CLI, library, calls) are the whole verify. An app that did not come up may
  // have screens; one that has none is used by its requests, and those of the change have to be asked.
  if (bare) left.push(...await watch.wait(behindRequests(root, change.mergeBase, change.files)));
  if (!opts.url && !opts.start && !own && !surfaceRan) {
    const why = bare ? `${bare}, and nothing in the change the wrkr can call without a request` : unseen ? `nothing in the change can be called without the app, and its screens were not checked: ${unseen}` : 'no app to run (give --start "npm run dev" or --url), and nothing in the change the wrkr can call without one';
    return done({ target: { base: change.base }, findings: [], flows: [], screens: [], notes: [...notes, why], compared: false, skipped: why });
  }
  if (!opts.url && !opts.start && !own) {
    const secs = Math.round((Date.now() - t0) / 1000);
    log(`verify: ${bare ? 'no screens' : 'no app to run'}; ${surfaceFindings.length} problem${surfaceFindings.length === 1 ? '' : 's'} from the code itself (${secs} s)`);
    return done({
      target: { base: change.base, merge_base: change.mergeBase }, mode: 'code', compared: true, screens: [], flows: [],
      ...(calls.notRun && !surfaceFindings.length ? { exercised: { state: 'not run', files: change.files.map((f) => f.path) } } : {}),
      findings: surfaceFindings, ...(unseen ? { not_compared: `the screens were not checked: ${unseen}` } : {}), screens_not_checked: unseen, notes: [...notes, ...(unseen ? [] : [bare ? `${bare}.` : 'No app was started (give --start or --url to check its screens too).'])], seconds: secs,
      changed: change.files.map((f) => f.path), cost: { usd: Number(spentBy(provider).toFixed(5)) },
    });
  }
  // An app that got through to what it should not (gate.js) was stopped: nothing its screens showed is held against the change.
  // What had been seen by then is said to be that, and no finding.
  const ledger = new Seen();   // every difference that is seen, and how it ended
  const stopped = (why) => { unseen = why; log(`verify: ${why}`); ledger.stopped(); return { open: ledger.list('open'), target: { base: change.base, merge_base: change.mergeBase }, mode: 'code', compared: surfaceRan, screens: [], flows: [], findings: surfaceFindings, not_compared: `the screens were not checked: ${why}`, screens_not_checked: why, notes, seconds: Math.round((Date.now() - t0) / 1000), changed: change.files.map((f) => f.path), cost: { usd: Number(spentBy(provider).toFixed(5)) } }; };
  const flows = [];
  const differences = [];
  // (A difference belongs to the flow just recorded.)
  const addDiff = (d) => { differences.push(d); flows.at(-1).id = d.id; };
  try {
    // ---- the apps ----
    let headUrl = own?.head ?? opts.url ?? null, baseUrl = own?.base ?? opts.baseUrl ?? null;
    if (headUrl && !(await reachable(headUrl))) throw new Error(`nothing answers at ${headUrl}: start your app, or give --start "npm run dev" and the wrkr starts it`);
    if (!headUrl && !opts.start) throw new Error('no app to verify: give --start "npm run dev" (the wrkr runs base and head) or --url http://localhost:3000');
    if (opts.start && !(headUrl && baseUrl)) {
      ({ head: headUrl, base: baseUrl } = await startBoth({ start: opts.start, headUrl, baseUrl })); await begins({ head: headUrl, base: baseUrl }, !!(opts.url || opts.baseUrl));
    } else if (headUrl && !own) {
      if (baseUrl && !(await reachable(baseUrl))) throw new Error(`nothing answers at ${baseUrl} (the base)`);
      await begins({ head: headUrl, base: baseUrl }, true);
    }
    if (!baseUrl) notes.push('Only the change was run (no base to compare with): give --start and the wrkr runs the base too, or --base-url.');

    // ---- the browser, signed in where a sign-in is configured ----
    const browser = own?.browser ?? await (opts.launch ?? defaultLaunch)(process.env.WRKR_DEBUG ? log : null);
    if (!own) cleanups.push(() => browser.close().catch(() => {}));
    const states = {}, ways = {};
    let signInBroke = null;
    if (login) {
      for (const [name, url] of [['base', baseUrl], ['head', headUrl]].filter(([, u]) => u)) {
        try { ways[name] = async () => { await versions?.gate?.ask({ who: `sign in ${name}`, next: 'when somebody was signed in' }); return signIn(browser, { url, ...login }); }; states[name] = await ways[name](); log(`  signed in on ${name}`); }
        catch (e) {
          // Signed in on the base and not on the head: the change broke signing in.
          if (name === 'head' && states.base) { signInBroke = e.message; log('  could not sign in on head (it worked on base)'); } else throw new Error(`could not sign in on ${name} at ${login.path}: ${e.message}`);
        }
      }
    }
    const lines = changedLines(root, change.mergeBase, change.files), ranOn = { head: new Ran(lines, 'head', Files.at(root, WORKTREE)), base: new Ran(lines, 'base', Files.at(root, change.mergeBase)) };
    const outside = new Outside({ mayWrite }), turns = outside.may.size > 0;
    const lineText = (p, set) => { try { return readFileSync(join(root, p), 'utf8').split('\n').filter((_, i) => set.has(i + 1)).join('\n'); } catch { return ''; } };
    // the ways back from the change, in the old version, where there is one: that is what the page is walked by
    const aim = await Aim.at(root, baseUrl ? change.mergeBase : 'HEAD', new Map([...lines].map(([p, l]) => [p, baseUrl ? l.base : l.head])), { now: [...lines].map(([p, l]) => lineText(p, l.head)).join('\n'), fresh: new Map([...lines].map(([p, l]) => [p, l.head])), log })
      .catch((e) => { notes.push(`The code around the change could not be read (${short(e.message, 160)}): everything on the page was tried in its order.`); return null; });
    let H = side(browser, { name: 'head', url: headUrl, storageState: states.head, signIn: states.head ? ways.head : null, turns, ours: !opts.url, ran: ranOn.head, outside, aim, ears: aim?.next, app: running.head });
    let B = baseUrl ? side(browser, { name: 'base', url: baseUrl, storageState: states.base, signIn: states.base ? ways.base : null, turns, ours: !opts.baseUrl, ran: ranOn.base, outside, aim, app: running.base }) : null;
    // A server on this machine is an app's own when that app runs it (outside.js). To ask who listens takes seconds on
    // Windows: whoever needs the answer waits for it, nothing else does.
    const pids = [[H, running.head], [B, running.base]].filter(([s, a]) => s && a?.child?.pid);
    if (pids.length) outside.ready = shared(...pids.map(([, a]) => a.child.pid)).then((l) => l.runs.forEach((p, i) => outside.runs.set(pids[i][0].origin, p))).catch(() => {});
    const np = (b, h) => newProblems(b, h, { b: B?.origin, h: H.origin }); // each side's own address blanked: they run on different ports

    // ---- the screens ----
    const touched = touchedRoutes(root, change.files);
    // (Side by side: a page whose server never answers something is waited for as long as it takes, and once is enough.)
    const first = turns || !B ? null : load(H, front);
    first?.catch(() => {});   // (told where it is waited for; when the other one ends everything before that, nobody does)
    let home = await load(B ?? H, front);
    // The copies share the packages of the project. A server that refuses one, for lying outside the folder it serves,
    // gets it inside.
    const inside = async (s, dir, first) => {
      for (let x = first; dir && s?.app; x = await load(s, front)) {
        const taken = takeIn(dir, x.problems.failed);
        if (!taken.length) return x;
        log(`  ${s.name}: ${taken.join(', ')} put into the copy (its server refuses what lies outside)`);
        await s.again();
      }
      return first;
    };
    home = await inside(B ?? H, B ? old : now, home);
    const other = B ? await inside(H, now, await (first ?? load(H, front))) : home;
    // Does the app come up at all? Where it does not, in either version, nothing it shows says anything of the change.
    const blank = (x) => !!x.error || (x.status ?? 200) >= 500 || (!(x.outline?.textLength || x.outline?.sameOrigin?.length) && hasProblems(x.problems));   // (one that only draws has no words, and no trouble either)
    let down = blank(home) && blank(other) ? home : null;
    if (down && versions?.giveMade) { await versions.giveMade(); versions.giveMade = null; home = await load(B ?? H, front); down = blank(home) && blank(B ? await load(H, front) : home) ? home : null; }
    if (versions?.data?.given) left.push(...entries(versions.data.made, 'code a tool made, which git ignores and the app does not come up without: both versions ran with what is there now, so a change in what it is made from was not seen'));
    if (home.error || !home.outline) home = await load(B ?? H, front);   // a dev server may reload its first page once
    const known = home.outline?.sameOrigin ?? [];
    const concrete = [];
    for (const t of touched.routes) {
      if (!t.route.includes('[')) concrete.push({ path: t.route, from: t.from, reason: `${t.from} changed${t.via ? ` (used by ${t.via})` : ''}` });
      else { const hit = known.find((k) => matches(t.route, k.split('?')[0])); if (hit) concrete.push({ path: hit, from: t.from, reason: `${t.from} changed (${t.route})` }); }
    }
    // (Asked now that both have served a page, and so talk to whatever they keep their data in.)
    // What they reached for and did not get (gate.js) counts too; a report to somebody's web address does not.
    const reached = () => (versions?.gate?.tried ?? []).filter((x) => !/^[A-Z]+$/.test(x.by) || x.to.startsWith('localhost:')).map((x) => x.to);
    const common = async () => (running.head?.child?.pid && running.base?.child?.pid ? shared(running.head.child.pid, running.base.child.pid).then((l) => [...new Set([...l, ...reached()])].filter((x) => !outside.allows(x))) : []);
    const closed = (list) => { const shut = (versions?.gate?.tried ?? []).filter((x) => !/^[A-Z]+$/.test(x.by) && list.includes(x.to)); return shut.length ? ` The way to ${[...new Set(shut.map((x) => `${x.to}${x.by === 'connection' ? '' : ` (${x.by})`}`))].join(', ')} was closed for both, since a connection does not say whether it only reads: what needs it did not work in either.` : ''; };
    const both = B ? common().catch(() => []) : null;
    // A guessed address counts when the app serves it. Then: which pages use the changed code? The guess first, then
    // the start page, then what they link to, until one is found.
    const opened = new Map([[front, home]]), look = async (paths) => { await pool(paths.filter((p) => !opened.has(p)), 4, async (p) => { opened.set(p, await load(B ?? H, p)); }); return [...new Set(paths)].filter((p) => opened.get(p)?.change?.files.length); };
    await look(concrete.map((c) => c.path));
    for (let i = concrete.length - 1; i >= 0; i--) if (opened.get(concrete[i].path)?.error || (opened.get(concrete[i].path)?.status ?? 200) >= 400) { log(`  ${concrete[i].path} is not a page of this app`); concrete.splice(i, 1); }
    // One time for all of it, the search and the walks: what is left of the minutes, in ms.
    let used = 0;
    const time = () => minutes * 60_000 - used, search = async (more) => { const t = Date.now(), had = used, over = () => { used = had + Date.now() - t; return time() <= 0; }; const r = await pagesUsing({ opened, open: look, over, ...more }); over(); return r; };
    const { using } = await search({ first: [...new Set([...concrete.map((c) => c.path), front, ...pages])],
      told: (n) => log(`  no page seen so far has the changed code at work; following the app's links (${n} so far)`) });
    for (const p of using) if (!concrete.some((c) => c.path === p)) concrete.push({ path: p, reason: 'it runs the changed code' });
    // An app that answers every address with its start page serves a wrong guess too: when the file is seen at work
    // elsewhere in the browser and not there, that is not its page.
    for (let i = concrete.length - 1; i >= 0; i--) { const c = concrete[i]; if (using.length && c.from && !using.includes(c.path) && (ranOn.base.seen.has(c.from) || ranOn.head.seen.has(c.from))) { log(`  ${c.path} does not use ${c.from}`); concrete.splice(i, 1); } }
    if (using.length) { const at = (p) => { const i = using.indexOf(p); return i < 0 ? using.length : i; }; concrete.sort((x, y) => at(x.path) - at(y.path)); log(`  the changed code is used on ${using.join(' ')}`); }
    else log('  no page seen so far uses the changed code');
    // ---- one place for both? What one version writes there the other reads, and it may be somebody's data ----
    let places = [];
    // Then nothing that changes data is sent any more, not to the two apps either: what they try to send is compared.
    const onlyRead = (list) => {
      places = [...new Set([...places, ...list])];
      outside.why = `Both versions use ${places.join(', ')}. `;
      const as = (s, ran) => side(browser, { name: s.name, url: s.url, storageState: s.storageState, ours: false, ran, outside, aim, ears: s.ears, app: s.app, signIn: s.signIn, turns });
      H = as(H, ranOn.head); B = as(B, ranOn.base);
      log(`  both versions use ${list.join(', ')}: nothing that changes data is sent`);
      notes.push(`Both versions of the app use ${places.join(', ')}, which is one place for both: what one writes, the other reads. So nothing that changes data was sent to them, and what the two tried to send was compared.${closed(places)} To check what happens after that too, give each version its own (another address in the environment).${list.some((x) => /^localhost:/.test(x)) ? ` ${allowing(list.filter((x) => /^localhost:/.test(x)).map((x) => `tcp://${x}`))}` : ''}`);
    };
    if (B) { const list = [...await both, ...(versions?.data?.outside ?? []).map((n) => `the folder in ${n}`)]; if (list.length) onlyRead(list); }

    // ---- the AI plan ----
    let planned = { routes: [], flows: [] };
    if (provider && (opts.plan || !B)) { // (with the walk, the AI judges the differences; it plans flows only when asked)
      log(`  AI plan (${opts.aiLabel ?? provider.name})`);
      // (It is shown eight pages: those that can use the change, and then what the start page links to.)
      const screens = [], shows = new Map([...concrete.map((c) => [c.path, c.reason]), [front, 'the start page']]);
      for (const k of known) if (!shows.has(k)) shows.set(k, 'linked from the start page');
      if (shows.size > 8) notes.push(`The AI made its plan from 8 of the ${shows.size} pages known here: those that can use the change first, then as the start page links to them.`);
      for (const [path, reason] of [...shows].slice(0, 8)) screens.push({ path, reason, outline: (opened.get(path) ?? await load(B ?? H, path)).outline });
      try { planned = await aiPlan(provider, { change, goal, screens, signedIn: !!login, before: !!B }); log(`  AI: ${planned.routes.length} screen${planned.routes.length === 1 ? '' : 's'}, ${planned.flows.length} flow${planned.flows.length === 1 ? '' : 's'}`); } catch (e) { notes.push(`The AI plan failed (${short(e.message, 200)}); the engine's flows ran without it.`); }
    }
    const routes = [];
    for (const r of [...concrete.map((c) => c.path), ...planned.routes.map((r) => r.path)]) if (!routes.includes(r)) routes.push(r);
    if (!routes.length) routes.push(front);
    // So many at once: first where the changed code is at work, then where it is read in, each in the order they were found.
    // The others have their turn as long as there is time.
    const chosen = routes.splice(0, maxRoutes);
    log(`  screens: ${chosen.join(' ')}`);

    for (const route of down ? chosen : []) if (down && route !== front && !(blank(await load(B ?? H, route)) && blank(await load(H, route)))) down = null;

    // ---- each screen: does it still load cleanly? ----
    // (A page that goes down once may go down by itself: what opening it shows is told when it shows it again.)
    const loads = async (list) => { for (const route of list) {
      const opened = async (had) => { const h = await load(H, route);
      const b = B ? await load(B, route) : null;
      const broke = (x) => !!x && (!!x.error || (x.status ?? 200) >= 500 || hasProblems(x.problems) || (x.outline?.textLength ?? 1) === 0);
      const all = b ? np(b.problems, h.problems) : h.problems, fresh = had?.b ? np(had.b.problems, all) : all;
      const headBad = !!h.error || (h.status ?? 200) >= 500 || hasProblems(fresh) || ((h.outline?.textLength ?? 1) === 0 && (b?.outline?.textLength ?? 0) > 0);
      return { h, b, broke, fresh, bad: headBad && !(b && broke(b) && (!hasProblems(fresh) || h.error)), flow: { base: b && (broke(b) ? 'had problems' : 'loaded'), head: headBad ? 'had problems' : 'loaded' } }; };
      const first = await opened(), again = first.bad ? await opened(first) : first, { h, b, broke, fresh } = again;
      const showed = ({ h, fresh }) => (h.error ? `did not load: ${h.error}` : `status ${h.status}; ${[...fresh.thrown.map((t) => `threw ${t}`), ...fresh.failed].slice(0, 4).map((t) => short(t, 300)).join('; ') || 'blank page'}`);
      flows.push({ kind: 'screen', name: `open ${route}`, route, ...again.flow });
      if (first.bad && !again.bad) ledger.between([{ now: [showed(first)] }], { at: `open ${route}`, after: `opening ${route}`, route });
      if (again.bad) {
        addDiff({ id: idOf('screen', route), kind: 'screen', name: `open ${route}`, route, steps: [{ do: 'goto', path: route }, { do: 'expect_no_errors' }],
          base: b ? (broke(b) ? `loaded with problems: ${short(JSON.stringify(b.problems), 200)}` : `loaded (status ${b.status}, ${b.outline?.textLength ?? 0} characters of text)`) : 'not run',
          head: showed(again),
          hard: true });
      }
    } };
    if (!down) await loads(chosen);

    if (signInBroke) {
      flows.push({ kind: 'screen', name: 'sign in', route: login.path, base: 'worked', head: 'failed' });
      addDiff({ id: idOf('signin', login.path), kind: 'screen', name: `sign in at ${login.path}`, route: login.path, steps: [{ do: 'goto', path: login.path }, { do: 'fill', label: 'email', value: login.user }, { do: 'fill', label: 'password', value: login.password }, { do: 'press', key: 'Enter' }, { do: 'expect_no_errors' }],
        base: 'signed in', head: `could not sign in: ${short(signInBroke, 160)}`, hard: true });
    }

    // ---- the walk: both versions side by side, every action done on both, what they show compared at once ----
    // When a page used every changed file, a state that ran none of it cannot differ because of the change.
    const plain = (p) => /\.(md|mdx|txt|rst)$/i.test(p) || /(^|\/)(tests?|__tests__|spec|e2e)\/|\.(test|spec)\.[jt]sx?$/.test(p);
    const known2 = () => change.files.every((f) => plain(f.path) || ranOn.base.seen.has(f.path) || ranOn.head.seen.has(f.path));
    const walks = [];   // what each walk did, and how long it took
    { const last = so.reached; so.reached = () => ({ ...last(), open: [...ledger.list('open'), ...left] }); }
    const shown = new Set(), heard = new Set();   // what was told while the walk went on: as a finding, and to whom only follows (opts.hear)
    let lame = null;   // what is wrong with the old version from the start, and not with the new one
    // What the graph says of the way to each changed line, in each version, and what asks its pages for what stands there.
    const asks = [];
    if (aim) try { for (const [which, ran, text] of [...(B ? [['base', ranOn.base, aim.text]] : []), ['head', ranOn.head, aim.next.text]]) asks.push({ of: asks.length, ran, reach: await aim.reaches(which), questions: (ran.questions = new Questions((p) => text.get(p))) });
      if (B) asks[1].before = (path) => aim.text.get(path) ?? null;
      if (B) asks[0].changed = { questions: asks[1].questions, empty: new Empty(browser), ask: provider ? (places) => aiApart(provider, { change, places }) : null, at: ({ path, line }) => { const text = aim.next.text.get(path); return text === undefined ? null : asks[0].reach.changed(path, line, text); } }; } catch (e) { asks.length = 0; log(`  the ways to the change could not be read: ${short(e.message, 160)}`); }
    const walk = async (sides, from, where, minutes) => {
      const had = new Set(ledger.all());
      const goals = asks.map(({ ran, ...g }, i) => ({ ...g, further: i === asks.length - 1, places: [...ran.lines].flatMap(([path, l]) => [...l].sort((a, b) => a - b).map((line) => ({ path, line }))).filter((p) => !ran.ran.has(`${p.path}:${p.line}`) || !walks.length) }));
      // A difference is shown as soon as it is certain. Without an AI it stays; with one that has the last word it is only
      // what was seen, and says so.
      const confirm = async (r, more) => {
        const [d] = await settle({ sides, raw: [r], ...more, ledger, where, log: process.env.WRKR_DEBUG ? log : () => {} });
        if (!d || versions?.gate?.stopped) return null;
        if (!provider) d.early = true;
        const at = d.cause?.[0];
        // Somebody at the terminal sees it now; it stands in the whole result as well (engine/first.js).
        // (Signed out and signed in it may be met twice: one cause is told once, and what else it shows at the end.)
        const cause = at ? `${at.file}:${at.line}` : d.id;
        const what = `What changed: ${short(d.head, 300)}. (${Math.round((Date.now() - t0) / 1000)} s)`;
        if (!heard.has(cause)) {
          heard.add(cause);
          opts.hear?.(`${provider ? 'Seen, will be judged at the end' : verdictOf(d)}: ${short(d.name, 160)}. ${what}`);
          if (provider && opts.early) { log(`Seen, will be judged at the end: ${short(d.name, 160)}`); log(`  ${what}`); }
        }
        if (opts.early && !provider && !shown.has(cause)) {
          shown.add(cause);
          tellFinding(log, { file: at?.file, line: at?.line, title: `${verdictOf(d)}: ${short(d.name, 160)}`, detail: what });
          if (shown.size === 1) log(onlyFirst('the check is through'));
        }
        return d;
      };
      // (Ended from outside, it gives what it came to, and that is looked at like any other walk.)
      let until;
      const go = async (minutes) => { let reached = /** @type {any} */ (null); const r = await watch.over(() => explore(sides, from, { log, ledger, where, minutes, confirm, goals, reached: (f, look) => { reached = f; so.walk = look; } }), minutes).catch((e) => { if (!slip(e) || !reached) throw e; if (process.env.WRKR_DEBUG) log(e.stack); return { ended: inWords(e) }; }); if (!r.ended) return r.value; if (!reached) throw new Error(r.ended); log(`  the walk was ended: ${r.ended}`); return reached(r.ended); };
      until = Date.now() + minutes * 60_000;
      let w = await go(minutes);
      // (An app may first turn to its database when something is saved. Then it is walked once more, with nothing sent, in the time that is left; what was not certain by then is not made certain in what both write to.)
      const late = sides.every((s) => s.ours && s.app) ? (await common()).filter((x) => !places.includes(x)) : [];
      if (late.length) { onlyRead(late); sides = sides.map((s) => side(browser, { name: s.name, url: s.url, storageState: s.storageState, ours: false, ran: s.ran, outside, aim: s.aim, ears: s.ears, app: s.app })); const before = w.raw.filter((r) => r.sure), rest = until - Date.now(); if (rest > 0) { w = await go(rest / 60_000); w.raw.unshift(...before); } else { w.raw = before; left.push(...entries([`what ${from.join(', ')} shows${where}`], `both versions turned out to use one place, ${late.join(', ')}, and the time was over before it was walked once more with nothing sent there; with more time (--max-minutes) it is`)); } }
      for (const { questions: { count }, ran } of asks) if (count.asked) log(`  asked the ${ran === ranOn.head ? 'new' : 'old'} version for ${count.asked} values of its code; the browser broke off ${count.broken} where they stand, and ${count.never} at rest as well`);
      for (const { questions: { tries: { changed, around } } } of asks) if (changed.size + around.size) log(`  whether it ever failed is asked of ${changed.size} \`try\` the change is in, and not of ${around.size} that only stand around it`);
      notes.push(...w.notes); left.push(...w.open ?? []);
      if (w.lame) { lame = w.lame; log(`  the old version did not come up properly: ${w.lame.slice(0, 3).join('; ')}`); }
      const again = Date.now(), diffs = await settle({ sides, raw: w.raw, always: w.always, known: w.known, ledger, kept: w.kept, where, log, left: () => until - Date.now() });
      if (diffs.same) notes.push(`Neither version was started a second time (${diffs.same}): something it sets anew at each start, as a time or a number, would look like a difference here.`);
      if (diffs.fault) left.push(...entries([`what ${from.join(', ')} shows${where}`], `what was found there was not shown again on versions started anew: ${diffs.fault}`));
      if (diffs.late) left.push(...entries([`what ${from.join(', ')} shows${where}`], 'both versions were started once more, and it was still another thing when the time was over; with more time (--max-minutes) it is looked at until it stands'));
      const after = Date.now() - again;   // (what the walk itself showed again is in its seconds)
      if (w.record) walks.push({ from, where: where.trim(), ...w.record, showing_again: Number(((after + (w.record.asking_again ?? 0)) / 1000).toFixed(1)) });
      used += (w.record?.seconds ?? 0) * 1000 + after;
      const open = ledger.all().filter((x) => !had.has(x) && x.how === 'open').length;
      flows.push({ kind: 'walk', name: `walk ${from.join(' ')}${where}`, route: from[0], base: `${w.states} states`, head: [diffs.length && `${diffs.length} different`, open && `${open} seen and not settled`].filter(Boolean).join(', ') || 'same' });
      for (const d of diffs) addDiff({ id: idOf('walk', d.route, d.id), kind: 'state', name: d.states > 1 ? `${d.name} (and ${d.states - 1} other state${d.states > 2 ? 's' : ''})` : d.name, route: d.route, steps: actionSteps(d.route, d.actions, d), base: d.base, head: d.head, words: d.diff ? toldWords(d.diff) : null, hard: d.kind === 'errors' || !!d.dead, dead: !!d.dead, way: d.actions, where, core: d.core, walkKind: d.kind, cause: d.cause, lines: d.lines, seen: d.seen, early: !!d.early, entries: d.entries, like: d.like });
    };
    if (!down) await walk(B ? [B, H] : [H], [...chosen], '', minutes);
    // Other pages it can show on, unless the walk came by them itself; and while changed code of the browser has not run
    // anywhere, the search goes on: along every link, until it runs or the time is over.
    const code = [...lines].filter(([p, l]) => !plain(p) && l.head.size), runs = new Map(await Promise.all(code.map(async ([p]) => { try { return [p, await linesThatRun(p, readFileSync(join(root, p), 'utf8'))]; } catch { return [p, null]; } })));
    const been = () => new Set([...chosen, ...walks.flatMap((w) => w.pages ?? [])]), others = () => routes.filter((p) => !been().has(p));
    // (Of the languages a browser runs, the files with a changed line that can run and none that did.)
    const idleFiles = () => code.filter(([p, l]) => languageOf(p) === 'ecma' && [...l.head].some((n) => runs.get(p)?.has(n)) && ![ranOn.base, ranOn.head].some((x) => [...x.ran].some((k) => k.startsWith(`${p}:`)))).map(([p]) => p);
    while (!down && !lame && time() > 0 && !versions?.gate?.stopped) {
      if (!others().length && idleFiles().length) { const had = new Set(opened.keys()); await search({ first: [], pause: false, done: () => !idleFiles().length }); routes.push(...[...opened.keys()].filter((p) => !had.has(p) && opened.get(p).change?.work > 0)); }
      const next = others().slice(0, maxRoutes);
      if (!next.length) break;
      log(`  screens: ${next.join(' ')}`);
      chosen.push(...next);
      await loads(next);
      await walk(B ? [B, H] : [H], next, '', time() / 60_000);
    }
    if (!down && !lame) {
      const idle = idleFiles(), links = idle.length ? [...new Set([...opened.values()].flatMap((x) => x.outline?.sameOrigin ?? []))].filter((p) => !opened.has(p) && !been().has(p)) : [];
      left.push(...entries(others(), 'a page the change can show on, not looked at because the time was over; with more time (--max-minutes) it is'),
        ...entries(links, `a link not opened before the time was over, while changed code did not run in the browser (${idle.slice(0, 3).join(', ')}); with more time (--max-minutes) it is`));
    }
    // Signed out too, when the app has a sign-in: the sign-in page, the sign-up link and what a visitor sees are states
    // only a signed-out walk reaches. (What a visitor sees cannot differ when none of it uses the change.)
    if (login && B && !down) {
      const anon = [B, H].map((s) => side(browser, { name: s.name, url: s.url, ours: s.ours, ran: s.ran, aim: s.aim, ears: s.ears, outside, app: s.app, turns }));
      if (!known2() || (await load(anon[0], chosen[0])).change?.files.length) await walk(anon, [chosen[0]], ' (signed out)', minutes / 3);
      else notes.push(`What a visitor sees who is not signed in was not walked: ${chosen[0]} loads none of the changed files then.`);
    }

    // ---- the AI's flows: what the change should do, on both ----
    for (const f of planned.flows) {
      const b = B ? await runSteps(B, f.steps) : null;
      let h = await runSteps(H, f.steps);
      if (!h.ok) h = await runSteps(H, f.steps);
      const route = f.steps.find((s) => s.do === 'goto')?.path ?? '/';
      flows.push({ kind: 'ai', name: f.name, route, base: b ? (b.ok ? 'worked' : 'failed') : 'not run', head: h.ok ? 'worked' : 'failed' });
      // Worked on both: fine. Failed on base and works on head: new behaviour, judged (was it meant?).
      if (h.ok && (!b || b.ok)) continue;
      addDiff({ id: idOf('ai', f.name, JSON.stringify(f.steps)), kind: 'ai', name: f.name, route, steps: f.steps, file: f.file, why: f.why, base: b ? outcome(b) : 'not run', head: outcome(h), words: b ? textDiff(b.after?.text, h.after?.text) : null, hard: !!b?.ok && hasProblems(np(b.problems, h.problems)), baseWorked: !!b?.ok });
    }

    // What was seen says something of a version only if it was that version that answered.
    { const not = differences.length ? await misplaced(running) : []; if (not.length) throw new Error(`the two versions answered in each other's place (${not.join(' and ')}), so what was compared says nothing`); }
    // The walk is over: what the reading suspects can be tried on the two apps now.
    apps({ base: B, head: H, ours: !!running.head && (!B || !!running.base) && !places.length });

    // To open a page is the first step of the walk there. What that told is not told once more by the look at whether it loads.
    { const told = new Set(differences.filter((d) => d.way && !d.way.length).map((d) => d.route)), rest = differences.filter((d) => d.kind !== 'screen' || !told.has(d.route)); differences.splice(0, Infinity, ...rest); }

    // ---- the verdict ----
    let verdicts = {};
    // What is another each time in both versions was held against nothing. It is no alarm by itself: whether what the new
    // one shows there is wrong only somebody can say who knows what it means.
    const moving = provider ? ledger.all().filter((x) => x.how === 'open' && x.why === 'varies').map((x) => ({ id: idOf('varies', x.after, [...x.was].join()), kind: 'state', name: x.after, route: x.route, steps: actionSteps(x.route, x.acts), base: `showed something else each time: ${[...x.was].map((t) => short(t, 160)).join(' | ')}`, head: `the page shows something else each time in both versions; now ${[...x.now].map((t) => `"${short(t, 160)}"`).join(', ')}, before ${[...x.was].map((t) => `"${short(t, 160)}"`).join(', ')}`, words: null, hard: true, walkKind: 'state', lines: [...x.lines], entries: [x] })) : [];
    if (provider && differences.length + moving.length) {
      log(`  AI judges ${differences.length + moving.length} difference${differences.length + moving.length === 1 ? '' : 's'}`);
      try {
        verdicts = await aiJudge(provider, { change, goal, differences: [...differences, ...moving].map((d) => ({ ...d, stepsText: stepsText(d.steps), head: `${d.head}${d.words?.onlyHead?.length ? `; words only on head: ${d.words.onlyHead.join(' ')}` : ''}`, base: `${d.base}${d.words?.onlyBase?.length ? `; words only on base: ${d.words.onlyBase.join(' ')}` : ''}` })) });
      } catch (e) { notes.push(`The AI judgment failed (${short(e.message, 200)}); differences are reported for a person to look at.`); }
    }

    differences.push(...moving.filter((d) => verdicts[d.id]?.verdict === 'broken'));
    for (const d of differences) {
      const v = verdicts[d.id], verdict = v?.verdict ?? (d.hard ? 'broken' : 'unsure');
      Object.assign(d, { verdict, severity: d.kind === 'state' ? severityOf(verdict, { core: d.core, kind: d.walkKind }) : verdict === 'intended' ? null : verdict === 'broken' ? 'high' : 'medium' });
      for (const f of flows) if (f.id === d.id) f.verdict = verdict;
      for (const x of d.entries ?? []) ledger.end(x, d.severity ? 'told' : 'meant', d.severity ? null : v?.why ?? null);
    }
    // ---- one cause is told once, with everything different that it shows ----
    // (Judged first: what was meant does not stand for something through the same line that was not.)
    const wrong = differences.filter((d) => d.severity), told = gather(wrong);
    if (told.length < wrong.length) log(`  ${wrong.length} differences have ${told.length} cause${told.length === 1 ? '' : 's'}`);

    const like = (d, n) => `${[...d.like].slice(0, n).map(([what, after]) => `${short(after, 160)}: ${short(what, 240)}`).join(' | ')}${d.like.size > n ? ` | and ${d.like.size - n} more, in the evidence` : ''}`;
    const beside = (d, title, which) => { const l = d.also.filter(which); return l.length ? `\n${title}:\n${l.slice(0, 10).map((x) => `- ${short(x.name, 160)}: ${short(x.head, 240)}`).join('\n')}${l.length > 10 ? `\n- and ${l.length - 10} more, in the evidence` : ''}` : null; };
    const findings = [];
    for (const d of told) {
      const v = verdicts[d.id], { verdict, severity: rank } = d;
      // (Nothing of the change ran in the browser there: then a page's own file is no guess either, only what no page read in.)
      const onPage = (p) => ranOn.base.seen.has(p) || ranOn.head.seen.has(p), unread = d.kind === 'state' ? change.files.filter((f) => !onPage(f.path) && !plain(f.path)) : null;
      const touchedFile = unread ? null : touched.routes.find((t) => t.route === d.route)?.from;
      // where the walk saw which changed lines ran as the two versions parted, that is the place, and no other file is named
      const [at, ...also] = d.cause ?? [];
      const file = v?.file ?? at?.file ?? d.file ?? touchedFile ?? ((unread ?? change.files).find((f) => !/^\.|\.(ya?ml|json|md|txt|lock)$/i.test(f.path)) ?? (unread ? null : change.files[0]))?.path;
      const repro = writeRepro(root, { id: d.id, signedIn: !!login, name: d.name, route: d.route, steps: d.steps, expected: d.base, why: v?.why ?? d.why ?? null });
      const broke = rank === 'high';
      findings.push({
        id: d.id, rule: d.kind === 'screen' ? 'verify/screen-broken' : broke ? 'verify/broken-flow' : 'verify/changed-flow',
        severity: rank,
        title: verdict === 'broken' ? `Broken: ${d.name}` : `Changed, needs a look: ${d.name}`,
        // A walked state's head text already compares both sides ("the base showed ...; the head shows ..."):
        // say it once. A flow's base and head are each an outcome ("worked", "failed at step 3 ...").
        message: [v?.why, d.kind === 'state' ? `What changed: ${d.head}.${also.length ? ` ${d.lines?.length ? 'Other changed code that ran there' : 'Other changed code that ran before it'}: ${also.map((x) => `${x.file}:${x.line}`).join(', ')}.` : ''}` : B ? `Before the change it ${d.base}. With the change it ${d.head}.` : `With the change it ${d.head}.`, `Rerun: ${repro.command}`, beside(d, 'Also different after it', (x) => x.follows), beside(d, 'The same line also makes this different', (x) => !x.follows), d.like?.size ? `\nThe same place was different after other steps as well: ${like(d, 3)}` : null].filter(Boolean).join(' '),
        ...(file ? { file } : {}), ...(Number.isInteger(v?.line) && v.line > 0 ? { line: v.line } : !v?.file && at ? { line: at.line } : {}),
        how_checked: `${B ? 'ran on base and head in a browser' : 'ran on the change in a browser'}${v ? `; judged ${verdict} by the AI` : d.hard ? '; what worked before does nothing now, or the page failed' : ''}`,
        url: d.route, repro, evidence: { steps: d.steps, base: d.base, head: d.head, ...(d.words ? { words: d.words } : {}), ...(d.seen ? { first_seen: [d, ...d.also].map((x) => x.seen).filter(Boolean).sort((a, b) => a.action - b.action)[0] } : {}), ...(d.also.length ? { also: d.also.map((x) => ({ name: x.name, route: x.route, steps: x.steps, head: x.head })) } : {}), ...(d.like?.size ? { like: [...d.like].map(([head, name]) => ({ name, head })) } : {}) },
      });
    }
    if (down) notes.unshift(`The app did not come up here, in ${B ? 'either version' : 'the change'}: its start page ${down.error ? `did not load (${short(down.error, 160)})` : (down.status ?? 200) >= 500 ? `answered ${down.status}` : 'shows nothing'}${hasProblems(down.problems) ? ` (${short([...down.problems.thrown, ...down.problems.failed, ...down.problems.console][0], 200)})` : ''}. What it showed says nothing about the change.`);
    if (lame) notes.unshift(`The two versions were not compared: the old one did not come up properly here (${lame.slice(0, 3).map((x) => short(x, 160)).join('; ')}). That is how its copy was set up, or something this change repairs; nothing is said about what the change breaks.`);
    // ---- did the change run at all? Nothing found means little when it did not ----
    const exercised = fate(ranOn.base, ranOn.head);
    if (exercised.state === 'not run') notes.unshift(`Your change was never run by this check: the app loaded ${exercised.files.slice(0, 3).join(', ')}, but nothing it tried reached the changed lines. This does not say the change works.`);
    else if (exercised.state === 'unseen') notes.unshift(`Your change was not seen running in the browser (${change.files.slice(0, 3).map((f) => f.path).join(', ')}): it runs on the server, or on a page this check did not reach.`);
    // ---- what was seen and is no finding ----
    const open = ledger.list('open').sort((a, b) => !!b.lines.length - !!a.lines.length), meant = differences.filter((d) => !d.severity).map((d) => ({ name: d.name, route: d.route, head: d.head, lines: d.lines ?? [], why: verdicts[d.id]?.why ?? null })), told5 = (l, say) => `${l.slice(0, 5).map(say).join(' | ')}${l.length > 5 ? ` | and ${l.length - 5} more, in the result` : ''}`;
    if (meant.length) notes.push(`${meant.length === 1 ? 'A difference' : `${meant.length} differences`} the AI holds for what the change was made for: ${told5(meant, (d) => `${short(d.name, 120)}: ${short(d.head, 240)}${d.why ? ` (${short(d.why, 160)})` : ''}`)}.`);
    // ---- every changed line has its answer ----
    const became = B && !lame && !down ? answers({ lines: new Map(code.map(([p, l]) => [p, l.head])), instead: new Map(code.map(([p, l]) => [p, l.instead])), runs, ran: ranOn.head, walks, differences, open }) : [];
    if (became.length) notes.push(`The changed lines, one by one:\n${became.slice(0, 8).map((x) => `- ${answerText(x)}`).join('\n')}${became.length > 8 ? `\n- and ${became.length - 8} more, in the result` : ''}`);
    // (What does not run has no such answer: how it looks and what it says was only seen in passing.)
    const rest = code.map(([p]) => p).filter((p) => runs.get(p) === null);
    const unread = unreadOf(walks.flatMap((w) => w.unread.flatMap((x) => x.at.map((at) => ({ ...x, at })))));
    await versions?.gate?.ask({ sure: true });
    // A page on which nobody could do anything says nothing, unless all it has is what it opens with, and the change ran there.
    const none = walks[0]?.nothing_done, idle = none && !findings.length && (none.blocked || exercised.state !== 'ran') ? none.why : null;
    const stood = walks.some((w) => w.states_compared), blind = opts.url && [home, other].some((x) => x.status === 404) ? `there is no page at ${opts.url} (404)` : lame ? 'the old version did not come up properly, so the two were not compared' : down ? 'the app did not come up here' : idle ? `nothing could be done on the page: ${idle}` : !B ? 'there was no old version to compare it with: only errors count then'
      : walks.some((w) => w.stopped === 'cut') ? 'the walk through the app came to a stop by a fault of the wrkr, and not all of it was checked'
      : !stood ? `nothing the two versions showed could be compared${walks.some((w) => w.parted?.length) ? `: ${[...new Set(walks.flatMap((w) => w.parted ?? []))].join('; ')}` : ''}` : null;
    // Where no changed line had run, the change made nothing of what was there. That is known where it can be seen: all it
    // changes is code, and the browser had it (what a server runs, how things look and what they are made of is not seen).
    const watched = change.files.every((f) => plain(f.path) || (runs.get(f.path) && (ranOn.base.seen.has(f.path) || ranOn.head.seen.has(f.path))));
    const reach = (x) => { const { idle: untouched, ...y } = x; return untouched && watched ? { ...y, led: false } : y; };
    const held = outside.note(), kept = outside.open(places);
    if (held) { notes.push(held); log(`verify: ${held}`); }
    // (First what was seen, and what became of the changed lines.)
    left.splice(0, Infinity, ...left.map(reach)); left.unshift(...open.map(reach), ...openLines(became), ...entries(B && !lame && !down ? rest : [], 'no code that can run: what the pages showed with it was compared, how they look was not'), ...kept, ...openParts(unread));
    // Could anything of that have made a difference? Where old and new were worked out to give the same, it stands apart.
    const alike = B && !lame && !down && asks.length ? settled({ files: change.files.filter((f) => !plain(f.path)).map((f) => ({ path: f.path, now: f.status === 'D' ? null : f.path, was: f.status === 'A' ? null : f.path })), walks, open: [...open.map(reach), ...left.filter((x) => x.between)], same: (now, places, was) => { const text = aim.next.text.get(now); return text !== undefined && asks[0].reach.same(was, text, places, now); } }) : null;
    if (alike) for (const [i, x] of left.entries()) if (x.led !== false) left[i] = { ...x, settled: true };
    const secs = Math.round((Date.now() - t0) / 1000), twice = Math.round(walks.reduce((n, w) => n + w.showing_again, 0));
    log(`verify: ${flows.length} flows on ${chosen.length} screen${chosen.length === 1 ? '' : 's'}, ${findings.length} problem${findings.length === 1 ? '' : 's'} (${secs} s${twice ? `, ${twice} of them to show again what was seen` : ''})${kept[0] ? `. Open: ${kept[0].why}` : ''}`);
    return await done({
      target: { base: change.base, merge_base: change.mergeBase, url: headUrl, base_url: baseUrl },
      mode: 'screens', ...(shown.size ? { first_look: { shown: shown.size } } : {}), ...(blind ? { not_compared: blind } : {}), ...(alike ? { settled: alike } : {}), compared: !blind, exercised, lines: became, meant, screens: chosen, walks, flows, findings: [...surfaceFindings, ...findings], notes, seconds: secs,
      changed: change.files.map((f) => f.path), cost: { usd: Number(spentBy(provider).toFixed(5)) },
    });
  } catch (e) {
    if (!e.stopped && !versions?.gate?.stopped) throw e;
    return await done(stopped(versions?.gate?.stopped ? versions.gate.why() : e.message));
  } finally {
    apps(null);
    await watch.wait(reading);
  }
}

/** say: is told how one of its pages went down, as the browser itself says it. */
async function defaultLaunch(say = null) {
  const { chromium } = await import('playwright');
  const { launchOptions } = await import('../../engine/browser.js');
  // PROBE: all the browser says goes into a file, and its last lines are read when a page is gone.
  const fs = await import('node:fs'), os = await import('node:os'), { join: at } = await import('node:path'), dir = fs.mkdtempSync(at(os.tmpdir(), 'wrkr-words-')), words = at(dir, 'words.txt'), opts = launchOptions({ headless: true, args: [...SWEPT, '--enable-logging=stderr', '--v=0'], handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  let read = 0; fs.writeFileSync(words, '');
  if (process.platform === 'linux') { const sh = at(dir, 'browser.sh'); fs.writeFileSync(sh, `#!/bin/sh\nexec "${opts.executablePath ?? chromium.executablePath()}" "$@" 2>>"${words}"\n`, { mode: 0o755 }); opts.executablePath = sh; delete opts.channel; }
  const browser = await chromium.launch(opts);
  if (say) {
    globalThis.__wrkrCrash = (t) => say(`    CRASH ${t}`);
    const cdp = await browser.newBrowserCDPSession();
    cdp.on('Target.targetCrashed', ({ status, errorCode }) => { say(`    the browser: a page is gone, ${status}, code ${errorCode}; ${Math.round(freemem() / 1e6)} MB are free`); setTimeout(() => { const all = fs.readFileSync(words, 'utf8'), l = all.slice(read).split('\n').filter((x) => x.trim() && !/CONSOLE|dbus|gcm|vaInitialize/.test(x)); read = all.length; for (const x of l.slice(-60)) say(`    LAST WORDS ${x.slice(0, 400)}`); }, 500); });
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    // The red side: three pages brought down on purpose, each in a way of its own, to see what is heard of it.
    if (!globalThis.__wrkrRed) {
      globalThis.__wrkrRed = true;
      const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
      for (const [name, f] of [
        ['chrome://crash', (p) => p.goto('chrome://crash')],
        ['chrome://kill', (p) => p.goto('chrome://kill')],
        ['a heap that is full', (p) => p.evaluate(() => { const l = []; for (;;) l.push(Array.from({ length: 100000 }, (_, i) => ({ i }))); })],
      ]) { say(`    RED ${name}`); const c = await browser.newContext(), p = await c.newPage(); await Promise.race([f(p).catch((e) => say(`    RED said ${String(e.message).split('\n')[0].slice(0, 160)}`)), wait(40_000)]); await wait(1500); await Promise.race([c.close().catch(() => {}), wait(3000)]); }
      say('    RED over');
    }
  }
  return browser;
}

/** Rerun a repro test against an app: { ok, ...runSteps result }. */
export async function rerun({ file, url, login = null, launch = defaultLaunch }) {
  const { readRepro } = await import('./repro.js');
  const r = readRepro(file);
  const browser = await launch();
  try {
    const storageState = login ? await signIn(browser, { url, ...login }) : null;
    // an app on this machine is treated as when the wrkr found this: nothing is sent to servers elsewhere
    const outside = new Outside(), s = side(browser, { name: 'app', url, storageState, outside });
    const res = await runSteps(s, r.steps, { start: r.route ?? '/' });
    const note = r.signedIn && !login ? 'This flow ran signed in: set WRKR_VERIFY_LOGIN_PATH, WRKR_VERIFY_USER and WRKR_VERIFY_PASSWORD and run it again.' : null;
    return { name: r.name, expected: r.expected, ...res, outcome: outcome(res), note };
  } finally { await browser.close().catch(() => {}); }
}

