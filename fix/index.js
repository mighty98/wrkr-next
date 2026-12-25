// wrkr fix: detect -> fix -> prove -> hand back.
//   1. measure the repository as it is (copy, build, serve, scan)
//   2. ask the pages where each finding is written (fix/places.js)
//   3. plan fixes from the findings (fix/plan.js, fix/fixers.js)
//   4. apply every automatic fix to a fresh copy, measure again, compare
//      (fix/prove.js); if anything regressed, measure each patch unit alone
//   5. measure the delivered set exactly as delivered
//   6. write fixes.patch (proven only), suggestions.patch (never applied),
//      fixes.json and FIXES.md (the pull-request body)
import '../engine/env.js'; // .env, then .env.local
import { mkdirSync, cpSync, existsSync, writeFileSync, rmSync, copyFileSync, readFileSync, readdirSync } from 'node:fs';
import { basename, extname, join, resolve, dirname, relative } from 'node:path';
import { explored } from '../cli/states.js';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { launchOptions, engineBrowser } from '../engine/browser.js';
import { applyEdits, makeContext, overlaps, plan } from './plan.js';
import { OUTPUT_MARK, STYLE_EXT } from './source.js';
import { copyRepo, filesOf, removeCopy, sourceHash } from './copy.js';
import { buildCommand, kept, projectChecks, run, suiteCommand, testsRead, told } from './suite.js';
import { buildCopy, measure, probeFindings, evaluate, unsteadyIn, coloursNow, mainNow, serve, serveDir, openKey } from './prove.js';
import { placesOf } from './places.js';
import { inPage, MISSING, placeOf as standsAt } from '../cli/find.js';
import { changedBy } from './agent/validate.js';
import { stillLost } from './keys.js';
import { looksLost, switchedOn, takenBy } from './looks.js';
import { inStandard } from '../cli/findings.js';
import { ran } from '../cli/store.js';
import { newByKeyboard, toPress, pressed as pressAll } from './press.js';
import { afterFirst, beforeRun } from './time.js';
import { Agent } from './agent/index.js';
import { MODELS } from './agent/prompts.js';
import { Ledger } from './agent/ledger.js';
import { FixMemory } from './agent/memory.js';
import { providerFrom } from './agent/providers.js';
import { PNG } from 'pngjs';
import { colorsIn, onlyColours, parseColor, toHex } from './color.js';
import { familyOf, isLarge } from './fixers.js';
import { usd } from './agent/pricing.js';
import { testSuites, runSuites, runTests, leaveOut, partsWorse, testsSaid, testsText, snapshotOnly, snapshotCommand, snapshotEdits, touchedAttributes, shoot, visualDiff, visualRegressed } from './agent/gates.js';

// Explored states a fix is re-measured in, per route (see the proof's scope in runFix).
const TARGET_STATES = 2;
// Pages a regressed set is isolated on (a sample of those that regressed).
const ISOLATE_PAGES = 6;
// How often the set to deliver is measured again after something in it had to go.
const ROUNDS = 4;
/** Repairs that change how something looks. */
const STYLED = new Set(['contrast', 'target', 'focus']);
class PastDeadline extends Error {}
const OUT = '.wrkr/fix';
// The copies of a run and what was measured on them (each copy's link to node_modules goes first: copy.js).
const clearWork = (work) => { if (existsSync(work)) for (const n of readdirSync(work)) removeCopy(join(work, n)); rmSync(work, { recursive: true, force: true }); };

/**
 * One run. However it ends, its copies go: their node_modules are links into the project's own, and what is left behind would be
 * deleted by somebody one day. (Killed outright, nothing can: the next run takes them away before it begins.)
 */
export async function runFix(opts) {
  if (opts.keepWork) return fixRun(opts);
  const work = join(resolve(opts.out ?? OUT), 'work'), clear = () => { try { clearWork(work); } catch (e) { (opts.log ?? (() => {}))(`  ${work} could not be taken away: ${e.message.split('\n')[0]}`); } };
  const quit = () => process.exit(130), signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  process.on('exit', clear); for (const s of signals) process.on(s, quit);
  try { return await fixRun(opts); } catch (e) {
    const patch = join(dirname(work), 'fixes.patch');
    if (existsSync(patch) && readFileSync(patch, 'utf8').trim()) e.message += `\nThe changes proven until then are not lost: ${patch}`;
    throw e;
  } finally { process.off('exit', clear); for (const s of signals) process.off(s, quit); clear(); }
}

async function fixRun(opts) {
  const { repo: repoIn, out: outIn = OUT, paths: pathsIn = ['/'], pages = 10, viewport = { width: 1280, height: 800 }, maxIsolation = 15, apply = false, log = () => {} } = opts;
  const repo = resolve(repoIn);
  const out = resolve(outIn);
  // The conformance target: a finding above it never rejects a fix (as it never blocks a check).
  let standard = opts.standard;
  if (standard === undefined) try { standard = (await import('#config')).loadConfig(repo).effective.accessibility?.standard; } catch { /* no config: the default */ }
  standard ??= 'wcag22-aa';
  const work = join(out, 'work');
  clearWork(work);
  mkdirSync(work, { recursive: true });
  for (const f of ['fixes.patch', 'suggestions.patch', 'fixes.json', 'FIXES.md']) rmSync(join(out, f), { force: true }); // (those of an earlier run would pass for this one's)
  writeFileSync(join(out, OUTPUT_MARK), 'wrkr fix output: not source (wrkr skips this directory when reading the repository)\n');
  afterEvidence.clear();
  // An exploration of the app (engine/state/explore.js states.json): its kept states are measured and proven too.
  const states = typeof opts.states === 'string' ? JSON.parse(readFileSync(opts.states, 'utf8')) : opts.states ?? null;
  const build = opts.build === undefined ? buildCommand(repo) : opts.build || null;
  const t0 = Date.now(), bound = { rounds: ROUNDS, isolation: maxIsolation, agent: !!opts.agent };
  for (const line of beforeRun({ ...bound, pages, minutes: opts.deadline ? Math.round((opts.deadline - t0) / 60_000) : null })) log(line);
  const runs = [];
  // (`only`: the pages to measure after a fix, when not the whole proof scope: isolation.)
  let longest = 0; // seconds, the longest measurement after a fix so far
  const fits = (n) => !opts.deadline || Date.now() + n * longest * 1000 < opts.deadline;
  const m = async (label, edits, only = null) => {
    if (label !== 'before' && opts.deadline && Date.now() > opts.deadline) throw new PastDeadline();
    const t1 = Date.now();
    const dir = join(work, label);
    copyRepo(repo, dir);
    if (label === 'before') writeFileSync(join(work, 'before.source'), sourceHash(repo));
    if (edits) applyEdits(edits, dir, { join });
    const storeDir = join(work, `${label}-store`);
    if (label !== 'before') cpSync(join(work, 'before-store'), storeDir, { recursive: true });
    const paths = label === 'before' ? pathsIn : only ?? proofPaths;
    log(`measure ${label}${edits ? ` (${new Set(edits.map((e) => e.id)).size} edits)` : ''}${only ? ` on ${only.length} page(s)` : ''}`);
    let r;
    try { r = await measure(dir, { build, serveSubdir: opts.serve, paths, pages: label === 'before' ? pages : paths.length, exact: label !== 'before', outDir: join(out, 'reports', label), storeDir, viewport, log, during: opts.during, states, checkOptions: opts.checkOptions }); } finally {
      if (only && !opts.keepWork) { removeCopy(dir); rmSync(storeDir, { recursive: true, force: true }); } // (one try: nobody reads its copy again)
    }
    runs.push({ label, pages: r.pages.length, clean: r.pages.filter((p) => p.status === 'ok' && !p.checkErrors.length).length, findings: r.findings.length, seconds: Math.round((Date.now() - t1) / 1000) });
    if (label !== 'before' && !only) longest = Math.max(longest, (Date.now() - t1) / 1000);
    return r;
  };
  // A patched copy that no longer builds is a measurement too: nothing on it
  // checked cleanly, so every fix in it regressed (and is isolated, then
  // rejected), instead of the whole run failing.
  const mPatched = async (label, edits, only) => {
    try { return await m(label, edits, only); } catch (e) {
      if (!/^build failed/.test(e.message)) throw e;
      log(`  ${label}: build failed with the edits applied: ${e.message.split('\n').filter(Boolean).slice(-2).join(' / ').slice(0, 300)}`);
      runs.push({ label, pages: 0, clean: 0, findings: 0, buildFailed: true });
      return { pages: [], findings: [], buildFailed: e.message.slice(0, 600) };
    }
  };

  // 1. Baseline, plus the facts fixers need from the live app.
  let basePaths, proofPaths;
  let probes = {};
  // opts.reuseBefore: an earlier fix run's output (its reports/before and
  // work/before kept) whose measurement of the unmodified copy is taken
  // instead of measuring again, only when the copy's files are the same
  // (sourceHash) and so is the list of explored states; otherwise measured
  // fresh. Either way the summary says which (summary.baseline).
  const baseline = { reused: false };
  let before = null;
  if (opts.reuseBefore) {
    const prior = resolve(opts.reuseBefore);
    const why = (() => {
      if (!existsSync(join(prior, 'reports', 'before', 'report.json')) || !existsSync(join(prior, 'work', 'before.source'))) return 'no measurement kept there';
      if (readFileSync(join(prior, 'work', 'before.source'), 'utf8') !== sourceHash(repo)) return 'the repository changed since';
      const was = JSON.parse(readFileSync(join(prior, 'reports', 'before', 'report.json'), 'utf8'));
      const ids = (xs) => [...new Set(xs)].sort().join(',');
      const then = ids(was.pages.map((p) => p.state?.id).filter((id) => id && id !== 'initial'));
      const now = states ? ids(explored(states).all.map((s) => s.id)) : '';
      if (then !== now) return `the explored states differ (${then.split(',').filter(Boolean).length} then, ${now.split(',').filter(Boolean).length} now)`;
      return null;
    })();
    if (why) {
      log(`baseline: not reused from ${prior}: ${why}; measuring`);
      Object.assign(baseline, { from: prior, notReused: why });
    } else {
      // The copy as measured then: this repository's files, its build output from then, its delta store.
      const wb = join(work, 'before');
      copyRepo(repo, wb);
      copyFileSync(join(prior, 'work', 'before.source'), join(work, 'before.source'));
      const built = serveDir(join(prior, 'work', 'before'), opts.serve);
      if (built !== join(prior, 'work', 'before')) cpSync(built, join(wb, relative(join(prior, 'work', 'before'), built)), { recursive: true });
      cpSync(join(prior, 'work', 'before-store'), join(work, 'before-store'), { recursive: true });
      rmSync(join(out, 'reports', 'before'), { recursive: true, force: true });
      cpSync(join(prior, 'reports', 'before'), join(out, 'reports', 'before'), { recursive: true });
      before = JSON.parse(readFileSync(join(out, 'reports', 'before', 'report.json'), 'utf8'));
      runs.push({ label: 'before', pages: before.pages.length, clean: before.pages.filter((p) => p.status === 'ok' && !p.checkErrors.length).length, findings: before.findings.length, reused: prior });
      Object.assign(baseline, { reused: true, from: prior, date: before.run?.date ?? null, sourceHash: sourceHash(repo) });
      log(`baseline: reused from ${prior} (${before.run?.date ?? 'date unknown'}): same files, same ${before.pages.filter((p) => p.state?.id !== 'initial').length} explored states`);
    }
  }
  before ??= await m('before', null);
  basePaths = before.pages.filter((p) => p.status === 'ok').map((p) => p.key);
  if (!basePaths.length) throw new Error('no page of the baseline could be checked, so nothing can be proven');
  log(`baseline: ${before.findings.length} findings on ${basePaths.length} pages`);
  const toPages = new Set(before.findings.filter((f) => opts.press !== false && toPress(f)).flatMap((f) => f.occurrences.find((o) => o.path && !o.page.includes(' @'))?.page ?? []));
  log(afterFirst({ ...bound, first: runs[0].seconds ?? before.run?.seconds ?? 0, press: toPages.size }));
  {
    const server = await serve(serveDir(join(work, 'before'), opts.serve));
    try {
      probes = await probeFindings(before, before.findings, { serverUrl: server.url, states });
    } finally { server.close(); }
  }

  // 2. Where each finding is written: asked of the pages, in a copy with marks (places.js).
  const { sheets, index: { left } } = makeContext(repo);
  const where = await placesOf(before, repo, join(work, 'marked'), { sheets, build, serveSubdir: opts.serve, states, whole: (f) => familyOf(f.rule) === 'structure', log });
  if (!opts.keepWork) removeCopy(join(work, 'marked'));
  const more = before.findings.filter((f) => f.occurrences.filter((o) => o.page.includes(' @')).length > 2).length;
  if (more) log(`  ${more} finding(s) are in more than two explored states: where they are written was asked in two of them, and on every page as loaded`);
  if (where.failed) log(`  ${where.failed}: no finding can be led back to its source`);
  if (left.length) log(`  not read: ${left.map((x) => `${x.at} (${x.why})`).join(', ')}`);
  // What the controls without a name do: pressed in the copy as it is, never in the project or on a server that is somebody's.
  let did = { of: new Map(), pages: new Map(), asked: [], reach: new Map() };
  if (opts.press !== false && before.findings.some(toPress)) {
    const server = await serve(serveDir(join(work, 'before'), opts.serve)), browser = await chromium.launch(launchOptions());
    try { did = await pressAll(before, { browser, url: server.url, open: (key) => openKey(browser, server.url, key, { viewport: before.run.viewport }), end: opts.deadline, log }); } catch (e) { log(`  the controls could not be pressed: ${e.message.split('\n')[0]}`); } finally { await browser.close(); server.close(); }
  }
  if (did.pages.size) mkdirSync(join(out, 'pressed'), { recursive: true });
  for (const [fp, { pictures }] of did.of) for (const [i, p] of (pictures ?? []).entries()) if (p) writeFileSync(join(out, 'pressed', `${fp}-${i ? 'after' : 'before'}.jpg`), p);
  if (did.pages.size) writeFileSync(join(out, 'pressed.json'), JSON.stringify({ pages: [...did.pages.values()], controls: [...did.of].map(([fingerprint, { page, effect, why, places }]) => ({ fingerprint, page, effect, why, places })) }, null, 1));
  // 3. Plan: the rule-based fixers first, then the agent for what they left.
  const { fixes: detFixes, ctx } = plan(before, repo, { probes, places: where.of, pages: where.pages, pressed: did.of, reach: did.reach });
  let fixes = detFixes;
  let agent = null;
  const late = !!opts.deadline && Date.now() > opts.deadline;
  if (opts.agent && late) log('the model was not asked: the time of the whole run was over, and nothing it writes could be measured');
  if (opts.agent && !late) {
    const a = opts.agent;
    const provider = a.provider ?? providerFrom(a);
    agent = new Agent({
      provider, ledger: new Ledger({ cap: a.cap ?? null, paidBy: a.paidBy, file: a.ledgerFile ?? join(out, 'ledger.json') }),
      memory: a.memory === false ? null : new FixMemory(a.memoryFile ?? join(repo, '.wrkr', 'fix-memory.json')),
      models: { ...MODELS, ...a.models }, batch: !!a.batch, estimateOnly: !!a.estimateOnly, log,
    });
    const server = await serve(serveDir(join(work, 'before'), opts.serve));
    try { fixes = await agent.propose({ report: before, ctx, fixes: detFixes, serverUrl: server.url, reportDir: join(out, 'reports', 'before'), states, pages: did.pages }); } finally { server.close(); }
    // Estimate only: the grouped tasks and their context packs, priced; no model call, no proof.
    if (a.estimateOnly) {
      if (!opts.keepWork) clearWork(work);
      return { schema: 'wrkr-fix-estimate/1', repo, pages: basePaths, findings: before.findings.length, rulesAuto: detFixes.filter((f) => f.mode === 'auto').length, tasks: agent.tasks.map((t) => ({ id: t.id, source: t.source ?? 'agent', findings: t.findings.length, instances: t.instances, packTokens: t.pack ? Math.round(t.pack.text.length / 3.6) : 0, images: t.pack?.images.length ?? 0 })), skipped: agent.skipped, estimate: agent.estimate ?? { cost: 0, tasks: 0 } };
    }
  }
  let auto = fixes.filter((f) => f.mode === 'auto');
  // The proof's scope: every page as loaded and, with explored states, each
  // route's base states (signed out, signed in), then states added greedily
  // (the one holding most fixes not yet measured TARGET_STATES times) until
  // every fix is measured in up to TARGET_STATES of the states its finding is
  // in; not every variant (vue3: ~300 states, 25 min a scan, a footer finding
  // in nearly all of them). A fix is gone only if gone from all of those, and
  // nothing may regress on any of them. Unchanged without states.
  const baseState = new Set(before.pages.filter((p) => / · base$/.test(p.state?.label ?? '')).map((p) => p.key));
  const targeted = new Set();
  {
    const isOk = new Set(basePaths);
    const need = fixes.filter((x) => x.mode === 'auto').map((f) => ({ in: new Set(f.pages.filter((p) => p.includes(' @') && isOk.has(p))), left: 0 }))
      .filter((n) => n.in.size).map((n) => ({ ...n, left: Math.min(TARGET_STATES, n.in.size) }));
    const take = (k) => { targeted.add(k); for (const n of need) if (n.left && n.in.has(k)) n.left--; };
    for (const k of basePaths) if (baseState.has(k)) take(k);
    while (need.some((n) => n.left)) {
      const gain = new Map();
      for (const n of need) if (n.left) for (const k of n.in) if (!targeted.has(k)) gain.set(k, (gain.get(k) ?? 0) + 1);
      if (!gain.size) break;
      take([...gain].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]);
    }
  }
  proofPaths = basePaths.filter((k) => !k.includes(' @') || targeted.has(k) || baseState.has(k));
  if (states) log(`proof scope: ${proofPaths.length} of ${basePaths.length} pages (as loaded ${proofPaths.filter((k) => !k.includes(' @')).length}, base states ${proofPaths.filter((k) => baseState.has(k)).length}, other states holding a fix target ${proofPaths.filter((k) => targeted.has(k) && !baseState.has(k)).length})`);
  log(`plan: ${auto.length} automatic fixes (${auto.filter((f) => f.source === 'agent').length} by the model, ${auto.filter((f) => f.source === 'memory').length} from fix memory) in ${unitsOf(auto).length} patch units, ${fixes.filter((f) => f.mode === 'suggest').length} suggestions, ${fixes.filter((f) => f.mode === 'none').length} not covered`);

  // Gates beyond the re-scan: the repo's tests (when they pass unmodified),
  // and, for model and memory fixes, screenshots of every page.
  const own = suiteCommand(repo);
  const testCmd = opts.test === undefined ? own && (own.kind === 'npm' ? 'npm test' : [own.cmd, ...own.args].join(' ')) : opts.test || null;
  const tests = { command: testCmd, before: [], runs: [], held: [] }; // (held: the parts of `before` that can say something about a fix)
  const snapCmd = testCmd && opts.test === undefined ? snapshotCommand(repo, testCmd) : null;
  // A test script with end-to-end specs runs as its parts, all of them: for the unchanged copy and for every set to deliver.
  const suites = opts.test === undefined && testCmd ? testSuites(repo) : null;
  if (suites?.left.length) log(`  not run: ${suites.left.join(', ')}, part of npm test; no test runner was recognised in it`);
  if (suites?.left.length) tests.left = suites.left;
  // (Each run's whole output is kept in <out>/tests/<label>.log.)
  const whole = (r) => ({ parts: [r], seconds: r.seconds });
  const testRun = (dir, label, specs = suites?.e2e.specs) => (suites ? runSuites(dir, suites, specs, { log: join(out, 'tests', `${label}.log`) }) : whole(runTests(dir, testCmd, { log: join(out, 'tests', `${label}.log`) })));
  const ranOn = (label, t, worse, more = {}) => tests.runs.push({ label, seconds: t.seconds, worse, parts: t.parts.map(kept), ...more });
  const tail = (t) => t.parts.filter((p) => p.state !== 'passed').map((p) => p.tail).join('\n').split('\n').slice(-3).join(' / ').slice(0, 300);
  if (testCmd) {
    log(`tests: ${suites ? `${[...suites.unit, suites.e2e.script].join(', ')} (${suites.e2e.specs.length} specs)` : testCmd} on the unmodified copy`);
    let t = testRun(join(work, 'before'), 'before');
    // (Something ran and could not be read, a server that did not start in time: once more before it is left out.)
    if (t.parts.some((p) => p.state === 'unreadable' || (p.state === 'no test' && p.code !== 0))) {
      log(`  ${t.parts.filter((p) => !testsRead(p)).map((p) => `${p.cmd} ${told(p)}`).join('; ')}; running the unmodified copy once more`);
      t = testRun(join(work, 'before'), 'before-again');
    }
    tests.before = t.parts.map(kept);
    tests.held = leaveOut(suites, t);
    for (const p of t.parts) log(`  ${p.cmd}: ${told(p)} in ${p.seconds}s${tests.held.includes(p) ? '' : '; it says nothing about a fix and is left out'}`);
  }
  // The typecheck, when the project has one and it is green as it is (the build is part of every measurement).
  const typecheck = projectChecks(join(work, 'before')).find((c) => c.name === 'typecheck' && run(c.cmd, c.args, { cwd: join(work, 'before') }).code === 0) ?? null;
  if (typecheck) log('typecheck: green on the unmodified copy; it must stay so');
  const visual = { runs: [], enabled: opts.visual ?? true }, noLooks = new Map(), alone = new Map(); // (noLooks: page -> why what looks say about a state was not compared there; alone: what each repair by itself changes outside its elements)
  let beforeShots = null;
  const also = new Map(); // (fingerprint -> what was seen of everything else that takes its colour)
  const placesOn = (units) => {
    const m = {};
    for (const u of units) for (const fx of u.fixes) {
      const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
      for (const o of f.occurrences) (m[o.page] ??= []).push({ place: standsAt(f, o), but: changedBy(fx.edits) });
    }
    return m;
  };
  // Every capture is kept in <out>/visual/ (and the same without the fixed elements), for re-scoring by hand.
  const shootBuild = async (label, units, again = '') => {
    const server = await serve(serveDir(join(work, label), opts.serve));
    let shots;
    try { shots = await shoot(server.url, proofPaths, before.run.viewport, placesOn(units), { states, built: label !== 'before' }); } finally { server.close(); }
    for (const [page, s] of Object.entries(shots)) if (s.missing) log(`  ${label}: ${s.missing} of the elements with a repair were not found again on ${page}: what looks different there counts as a change`);
    const dir = join(out, 'visual');
    mkdirSync(dir, { recursive: true });
    for (const [page, s] of Object.entries(shots)) {
      const slug = page.replace(/[^\w]+/g, '_').replace(/^_|_$/g, '') || 'root';
      writeFileSync(join(dir, `${label}${again}-${slug}.png`), PNG.sync.write(s.png));
      if (s.without) writeFileSync(join(dir, `${label}${again}-${slug}-without.png`), PNG.sync.write(s.without));
    }
    return shots;
  };
  // Repairs that let the keyboard get to a control: what happens when somebody uses it there (one for each place in the source).
  const placeOf = (fx) => (fx.edits ?? []).map((e) => `${e.rel}:${e.start}`).join(), noKeys = new Map(); // (noKeys: where it could not be seen, and why)
  const keyboard = async (label, fixes) => {
    const one = [...new Map(fixes.filter((fx) => fx.edits?.some((e) => !STYLE_EXT.has(extname(e.rel).toLowerCase()))).map((fx) => [placeOf(fx), fx])).values()], not = (id, why) => noKeys.set(placeOf(one.find((fx) => fx.fingerprint === id)), why);
    const wanted = one.flatMap((fx) => { const o = before.findings.find((f) => f.fingerprint === fx.fingerprint)?.occurrences.find((x) => x.path && !x.page.includes(' @')); return o ? [{ id: fx.fingerprint, page: o.page, place: standsAt(before.findings.find((f) => f.fingerprint === fx.fingerprint), o), but: changedBy(fx.edits) }] : []; });
    const lost = fixes.flatMap((fx) => { const l = did.reach.get(fx.fingerprint)?.spots ?? []; return l.length ? [{ id: fx.fingerprint, spots: l, but: changedBy(fx.edits) }] : []; });
    if ((!wanted.length && !lost.length) || opts.press === false) return new Map();
    for (const w of wanted) noKeys.delete(placeOf(one.find((fx) => fx.fingerprint === w.id)));
    const a = await serve(serveDir(join(work, 'before'), opts.serve)), b = await serve(serveDir(join(work, label), opts.serve)), browser = await chromium.launch(launchOptions());
    try { const { wrong, unseen } = await newByKeyboard(wanted, { browser, before: a.url, after: b.url, open: (url, key) => openKey(browser, url, key, { viewport: before.run.viewport }), end: opts.deadline, log }); for (const [id, why] of unseen) not(id, why); for (const [id, why] of lost.length ? await stillLost(lost, { browser, url: b.url, end: opts.deadline }) : []) wrong.set(id, why); return wrong; } catch (e) { const why = e.message.split('\n')[0]; for (const w of wanted) not(w.id, why); log(`  what the keyboard does there could not be seen: ${why}`); return new Map(); } finally { await browser.close(); a.close(); b.close(); }
  };
  const gate = async (label, units) => {
    const drop = new Map(), pieces = units.filter((u) => u.fixes.length).flatMap(partsOf); // (what is dropped is one repair, not all that share an edit with it)
    const redTypes = (dir) => { const r = run(typecheck.cmd, typecheck.args, { cwd: dir }); return r.code === 0 ? null : `the typecheck fails with it applied: ${r.out.trim().split('\n').slice(0, 3).join(' / ').slice(0, 300)}`; };
    const setRed = typecheck && redTypes(join(work, label));
    if (setRed) {
      log(`  ${label}: the typecheck fails; checking each unit alone`);
      for (const [i, u] of pieces.entries()) {
        const dir = join(work, `${label}-types-${i + 1}`);
        copyRepo(repo, dir);
        applyEdits(u.edits, dir, { join });
        const why = redTypes(dir);
        if (why) drop.set(u, why);
        if (!opts.keepWork) removeCopy(dir);
      }
      if (!drop.size) for (const u of pieces) drop.set(u, `${setRed} (with the whole set, though no fix fails it alone)`);
      return drop; // (what is left is measured again, and comes back here)
    }
    if (tests.held.length) {
      const broke = (r) => partsWorse(tests.held, r);
      const t = testRun(join(work, label), label);
      ranOn(label, t, broke(t));
      // Only snapshots failed (a style fix renames generated classes, e.g. styled-components'
      // hashes): rewrite them with the set applied, keep the rewrite when it touches nothing but
      // class names and declarations and the tests then pass, and deliver it with the fixes.
      let snapped = false;
      if (broke(t).length && snapCmd && snapshotOnly(t.parts[0])) {
        const dir = join(work, `${label}-snapshots`);
        copyRepo(repo, dir);
        applyEdits(units.flatMap((u) => u.edits), dir, { join });
        runTests(dir, snapCmd, { log: join(out, 'tests', `${label}-snapshots-update.log`) });
        const allEdits = units.flatMap((u) => u.edits);
        const se = snapshotEdits(repo, dir, touchedAttributes(allEdits.filter((e) => !e.snapshot), (file) => readFileSync(file, 'utf8')));
        const again = se && whole(runTests(dir, testCmd, { log: join(out, 'tests', `${label}-snapshots.log`) }));
        if (again) ranOn(`${label}-snapshots`, again, broke(again), { snapshots: se.map((e) => e.rel) });
        if (!opts.keepWork) removeCopy(dir);
        if (again && !broke(again).length) {
          log(`  ${label}: only snapshots failed (class names); ${se.length} snapshot file(s) rewritten, tests pass`);
          units.push({ fixes: [], edits: se, snapshots: true });
          snapped = true;
        }
      }
      if (broke(t).length && !snapped) {
        log(`  ${label}: the repository's tests fail; testing each unit alone`);
        // (The spec files the failures are in, as the run names them; when it names none, all.)
        const red = suites?.e2e.specs.filter((x) => t.parts.some((p) => p.failing.some((n) => n.includes(basename(x))))) ?? [];
        for (const [i, u] of pieces.entries()) {
          const dir = join(work, `${label}-test-${i + 1}`);
          copyRepo(repo, dir);
          applyEdits(u.edits, dir, { join });
          const r = testRun(dir, `${label}-test-${i + 1}`, red.length ? red : undefined);
          ranOn(`${label}-test-${i + 1}`, r, broke(r));
          if (broke(r).length && !(snapCmd && snapshotOnly(r.parts[0]))) drop.set(u, `the repository's tests fail with it applied (${broke(r).slice(0, 3).join('; ')}): ${tail(r)}`);
          if (!opts.keepWork) removeCopy(dir);
        }
        if (!drop.size) {
          // No unit fails alone: run the set once more before blaming it (a flaky run, e.g. an unhandled error that stops the suite early).
          const again = testRun(join(work, label), `${label}-again`);
          ranOn(`${label}-again`, again, broke(again));
          if (broke(again).length) for (const u of pieces) drop.set(u, `the repository's tests fail with the delivered set applied (twice), though no fix fails them alone: ${tail(again)}`);
          else log(`  ${label}: the set passes the tests on a second run (the first was flaky)`);
        }
      }
    }
    // The colour that was promised is the one the text has now? And can it be read when somebody points at it, tabs to it or
    // presses it: the rule may hold there too, or another one that nobody looked at.
    const promised = pieces.filter((u) => !drop.has(u)).flatMap((u) => u.fixes.flatMap((fx) => { const e = fx.edits.find((x) => x.contrast), colour = e ? parseColor(e.text) : fx.promise, f = before.findings.find((x) => x.fingerprint === fx.fingerprint); return colour ? [{ u, f, colour, needs: isLarge(f.evidence.styles ?? {}) ? 3 : 4.5 }] : []; }));
    if (promised.length) {
      const server = await serve(serveDir(join(work, label), opts.serve));
      mkdirSync(join(out, 'visual', 'touched'), { recursive: true });
      try { for (const [fp, why] of await coloursNow(promised, { keep: join(out, 'visual', 'touched'), serverUrl: server.url, viewport: before.run.viewport, states, pages: proofPaths })) drop.set(promised.find((x) => x.f.fingerprint === fp).u, why); } finally { server.close(); }
    }
    // What a look says about a state is still said? (Switched off, under the pointer, chosen: the repaired elements, and every control of their pages, for a colour with a name is taken elsewhere too.)
    const styled = pieces.filter((u) => !drop.has(u) && u.fixes.some((fx) => STYLED.has(fx.family)));
    if (styled.length) {
      const wanted = styled.flatMap((u) => u.fixes.flatMap((fx) => { const f = before.findings.find((x) => x.fingerprint === fx.fingerprint), o = f.occurrences.find((x) => x.path && proofPaths.includes(x.page)), m = ctx.locate(f); return o ? [{ id: fx.fingerprint, page: o.page, place: standsAt(f, o), but: changedBy(fx.edits), switched: m.status === 'mapped' ? switchedOn(m.text.slice(m.tag.start, m.tag.end), f.evidence.excerpt) : [] }] : []; }));
      const a = await serve(serveDir(join(work, 'before'), opts.serve)), b = await serve(serveDir(join(work, label), opts.serve)), browser = await chromium.launch(launchOptions());
      try {
        const { lost, unseen } = await looksLost(wanted, { before: a.url, after: b.url, pages: [...new Set(wanted.map((w) => w.page))], open: (url, key) => openKey(browser, url, key, { viewport: before.run.viewport, states }), end: opts.deadline });
        for (const [k, why] of unseen) { noLooks.set(k, why); log(`  what looks tell about a state on ${k} was not compared: ${why}`); }
        const said = new Map();
        for (const x of lost) {
          // (Of a control nobody repaired: whichever edit writes the colour it has now, else every one that changes a look.)
          const wrote = styled.filter((u) => u.edits.some((e) => colorsIn(e.text).some((c) => x.colours.includes(toHex(c.color))))), by = x.id ? styled.filter((u) => u.fixes.some((fx) => fx.fingerprint === x.id)) : wrote.length ? wrote : styled;
          log(`  ${label}: "${x.name}" on ${x.page}: ${x.why}`);
          for (const u of by) said.set(u, new Set([...said.get(u) ?? [], `${x.id ? 'On this element' : `On "${x.name}" (${x.page})`}, ${x.why}`]));
        }
        for (const [u, l] of said) drop.set(u, { then: `But a look that tells a state is gone with it. ${[...l].slice(0, 3).join('. ')}${l.size > 3 ? `. And ${l.size - 3} more like these` : ''}.` });
      } catch (e) { const why = e.message.split('\n')[0]; for (const w of wanted) noLooks.set(w.page, why); log(`  what looks tell about a state could not be compared: ${why}`); } finally { await browser.close(); a.close(); b.close(); }
    }
    // The main part that was written holds what a reader who did not see it picked?
    const mains = pieces.filter((u) => !drop.has(u)).flatMap((u) => u.fixes.filter((fx) => fx.main).map((fx) => ({ u, main: fx.main })));
    if (mains.length) {
      const server = await serve(serveDir(join(work, label), opts.serve));
      try { for (const { u, main } of mains) { const no = !drop.has(u) && await mainNow(main, { serverUrl: server.url, viewport: before.run.viewport, states }); if (no) drop.set(u, { then: no }); } } finally { server.close(); }
    }
    for (const [fp, why] of await keyboard(label, pieces.filter((u) => !drop.has(u)).flatMap((u) => u.fixes))) drop.set(pieces.find((u) => u.fixes.some((fx) => fx.fingerprint === fp)), why);
    const vu = pieces.filter((u) => !drop.has(u));
    if (visual.enabled && vu.length) {
      if (!beforeShots) {
        // What differs between two builds of the unchanged project changes by itself: this page's own noise, pixel by pixel.
        if (!existsSync(join(work, 'before-again'))) { copyRepo(repo, join(work, 'before-again')); buildCopy(join(work, 'before-again'), { build, serveSubdir: opts.serve, log }); }
        beforeShots = [await shootBuild('before', units), await shootBuild('before-again', units)];
        visual.cut = Object.entries(beforeShots[0]).filter(([, s]) => s.cut).map(([k]) => k);
        visual.unsteady = Object.entries(visualDiff(beforeShots[0], beforeShots[1], null)).filter(([, d]) => d.unstable || d.heightChanged).map(([k]) => k);
      }
      // (What seems to have changed is looked at once more, on both sides, before a fix is held to it.)
      const compare = async (name, us) => {
        const shots = await shootBuild(name, us), d = visualDiff(beforeShots[0], shots, beforeShots[1]);
        if (!visualRegressed(d).some((x) => x.outside)) return () => d;
        const twice = { a: await shootBuild('before', units, '-twice'), b: await shootBuild(name, us, '-twice') };
        return (known = null) => visualDiff(beforeShots[0], shots, beforeShots[1], twice, known);
      };
      const d = (await compare(label, units))();
      const bad = visualRegressed(d);
      visual.runs.push({ label, diff: d, regressed: bad.map((b) => b.page) });
      if (bad.length) {
        log(`  ${label}: pixels changed outside the fixed elements on ${bad.map((b) => b.page).join(', ')}; checking each unit alone`);
        for (const [i, u] of vu.entries()) {
          const vl = `${label}-visual-${i + 1}`, id = u.edits.map((e) => `${e.rel}:${e.start}:${e.text}`).sort().join('\n');
          // (By itself it changes the same each time it is tried by itself.)
          if (alone.has(id)) { if (alone.get(id)) drop.set(u, alone.get(id)); continue; }
          copyRepo(repo, join(work, vl));
          applyEdits(u.edits, join(work, vl), { join });
          try { buildCopy(join(work, vl), { build, serveSubdir: opts.serve, log }); } catch (e) { drop.set(u, e.message.slice(0, 300)); continue; }
          const look = await compare(vl, [u]);
          let du = look(), bu = visualRegressed(du), taken = null, unread = [];
          // An edit that gives a name another colour changes everything that takes the name, and that was said before it was made. What
          // the browser gives another colour is looked up: a pixel there is no surprise, if what stands there can be read.
          const texts = (root) => [...new Set(u.edits.map((e) => e.rel))].map((rel) => readFileSync(join(root, rel), 'utf8'));
          if (bu.some((b) => b.outside)) {
            const [was, is] = [texts(join(work, 'before')), texts(join(work, vl))], styles = ctx.sheets.map((s) => s.text).join('\n');
            if (was.every((t, k) => onlyColours(t, is[k], `${styles}\n${is.join('\n')}`))) {
              const a = await serve(serveDir(join(work, 'before'), opts.serve)), b = await serve(serveDir(join(work, vl), opts.serve)), browser = await chromium.launch(launchOptions());
              try { taken = await takenBy({ before: a.url, after: b.url, pages: bu.filter((x) => x.outside).map((x) => x.page), open: (url, key) => openKey(browser, url, key, { viewport: before.run.viewport, states, contextOptions: { reducedMotion: 'reduce' } }) }); } finally { await browser.close(); a.close(); b.close(); }
              for (const [page, x] of taken) { log(`  ${vl}: ${x.why ? `what takes the colour on ${page} could not be told: ${x.why}` : `${x.taken} elements of ${page} take the colour, ${x.texts} texts among them${x.unread.length ? `; ${x.unread.join('; ')}` : ', and all of them can be read'}`}`); if (x.unread?.length) unread.push(...x.unread.map((t) => `${page}: ${t}`)); }
              du = look(new Map([...taken].flatMap(([page, x]) => (x.why || x.unread.length ? [] : [[page, x.boxes]]))));
              bu = visualRegressed(du);
            }
          }
          if (!opts.keepWork) removeCopy(join(work, vl));
          visual.runs.push({ label: vl, diff: du, regressed: bu.map((b) => b.page) });
          alone.set(id, null);
          if (!bu.length && taken) for (const fx of u.fixes) { const l = [...taken]; also.set(fx.fingerprint, `the ${l.reduce((n, [, x]) => n + x.texts, 0)} texts that take the colour or stand on it (on ${l.map(([p]) => p).join(', ')}) can all be read, measured at rest`); }
          // Whether that is worse, a person sees at once: a suggestion, not a failure.
          if (bu.length) alone.set(id, { ...(unread.length && { unread: unread.slice(0, 3).join('; ') }), look: bu.map((b) => `${b.page} (${b.error ?? (b.heightChanged ? 'the page has another height' : `${b.outside} pixel${b.outside === 1 ? '' : 's'}, the first at ${b.at[0].x}, ${b.at[0].y}: ${b.at[0].was}, now ${b.at[0].is}`)})`).join(', '), run: vl }), drop.set(u, alone.get(id));
        }
      }
    }
    return drop;
  };

  // 4-5. Prove a set of automatic fixes: all together; if anything
  // regressed, each patch unit alone; then the delivered set as delivered,
  // through the gates.
  let isolationRuns = 0;
  // A regression is what the fixes bring and nothing else does. So before one is held against a fix, its pages are measured
  // once more, unchanged and with the same edits: what one of the two pairs does not see twice comes and goes by itself,
  // and is counted neither way from then on.
  const unsteady = new Set();
  let again = 0;
  const caused = async (edits, r, fixes) => {
    const judge = () => evaluate(before, r, fixes, { standard, unsteady });
    const e = judge();
    if (!e.regressions.length || r.buildFailed || !fits(1)) return e;
    const pages = [...new Set(e.regressions.map((x) => x.page))].slice(0, ISOLATE_PAGES), n = ++again;
    log(`  ${e.regressions.length} regression(s): measured once more, unchanged and with the edits, on ${pages.length} page(s)`);
    for (const [first, second] of [[before, await m(`before-again${n > 1 ? `-${n}` : ''}`, null, pages)], [r, await mPatched(`again-${n}`, edits, pages)]]) for (const k of unsteadyIn(first, second, e.regressions)) unsteady.add(k);
    const left = judge();
    if (left.regressions.length < e.regressions.length) log(`  ${e.regressions.length - left.regressions.length} of them come and go by themselves`);
    return left;
  };

  // Isolation of a set that regressed (ev), measured on a sample of the pages
  // that regressed or stopped checking cleanly (ISOLATE_PAGES: each regressed
  // rule's first page, as loaded and base states first): each unit the
  // regressions point at alone first (a fix in the same landmark as a
  // regressed element: the footer's contrast fix for the footer's links), then
  // the others together, halved until each unit that regresses alone is
  // found. If none does, the regression needs two units together: the units in
  // that order are added until the sample regresses (found by halving), and
  // the one that completes it is rejected. Returns the units left for the
  // delivered-set measurement, which covers the whole proof scope again.
  const isolate = async (units, ev, prefix, status) => {
    const rank = (p) => (!p.includes(' @') ? 0 : / · base$/.test(before.pages.find((x) => x.key === p)?.state?.label ?? '') ? 1 : 2);
    const bad = [...new Set([...ev.regressions.map((r) => r.page), ...ev.lost])].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const sample = [];
    const add = (p) => { if (p && !sample.includes(p) && sample.length < ISOLATE_PAGES) sample.push(p); };
    for (const rule of new Set(ev.regressions.map((r) => r.rule))) add(bad.find((p) => ev.regressions.some((r) => r.rule === rule && r.page === p)));
    ev.lost.forEach(add);
    bad.forEach(add);
    const landmark = (loc) => String(loc ?? '').split(' > ')[0];
    const hit = new Set(ev.regressions.flatMap((r) => r.findings.map((g) => landmark(g.locator))));
    const suspects = units.filter((u) => u.fixes.some((fx) => hit.has(landmark(fx.locator))));
    const ordered = [...suspects, ...units.filter((u) => !suspects.includes(u))];
    log(`  ${ev.regressions.length} regression(s)${ev.lost.length ? `, ${ev.lost.length} page(s) no longer checked cleanly` : ''} on ${bad.length} page(s): isolating on ${sample.length} of them, ${suspects.length} suspect unit(s) first`);
    const culprits = new Map(), undecided = new Set(), split = new Map();
    const regresses = async (group, label) => {
      const r = await mPatched(label, group.flatMap((u) => u.edits), sample);
      isolationRuns++;
      const fixes = group.flatMap((u) => u.fixes), e = group.length === 1 ? await caused(group[0].edits, r, fixes) : evaluate(before, r, fixes, { standard, unsteady });
      return { r, e, bad: !!(e.regressions.length || e.lost.length) };
    };
    const search = async (group, label) => {
      if (isolationRuns >= maxIsolation) { group.forEach((u) => undecided.add(u)); return; }
      const m = await regresses(group, label);
      if (!m.bad) return;
      // (Repairs that share an edit, a new colour name say, stand in one unit, and one of them may be the culprit: each with all it needs.)
      const parts = group.length === 1 ? partsOf(group[0]) : [];
      if (parts.length > 1) { split.set(group[0], parts); const half = Math.ceil(parts.length / 2); await search(parts.slice(0, half), `${label}a`); await search(parts.slice(half), `${label}b`); return; }
      if (group.length === 1) { culprits.set(group[0], { ...m, why: m.r.buildFailed ? `the build failed with it applied: ${m.r.buildFailed.split('\n').filter(Boolean).slice(-3).join(' / ')}` : 'regressed when applied alone' }); return; }
      const half = Math.ceil(group.length / 2);
      await search(group.slice(0, half), `${label}a`);
      await search(group.slice(half), `${label}b`);
    };
    for (const [i, u] of suspects.entries()) await search([u], `${prefix}suspect-${i + 1}`);
    const rest = units.filter((u) => !suspects.includes(u));
    if (rest.length) await search(rest, `${prefix}rest`);
    if (!culprits.size && !undecided.size && suspects.length && ordered.length > 1) {
      // (lo: a prefix known clean, hi: one known to regress: the whole set, from ev.)
      let lo = 1, hi = ordered.length, last = null;
      while (hi - lo > 1 && isolationRuns < maxIsolation) {
        const mid = Math.floor((lo + hi) / 2);
        const m = await regresses(ordered.slice(0, mid), `${prefix}together-${mid}`);
        if (m.bad) { hi = mid; last = m; } else lo = mid;
      }
      if (hi - lo > 1) ordered.slice(lo).forEach((u) => undecided.add(u));
      else {
        const with_ = ordered.slice(0, hi - 1);
        culprits.set(ordered[hi - 1], { e: last?.e ?? ev, r: last?.r ?? {}, why: `regressed together with ${with_.length} other fix unit(s) (${with_.flatMap((u) => u.fixes.map((fx) => fx.locator)).slice(0, 3).join('; ')}), not alone` });
      }
    }
    for (const [u, { e, why }] of culprits) for (const fx of u.fixes) status.set(fx.fingerprint, { status: 'rejected', why, regressions: e.regressions, lost: e.lost });
    for (const u of undecided) for (const fx of u.fixes) status.set(fx.fingerprint, { status: 'not-proven', why: `the set regressed and isolation stopped after ${maxIsolation} measurements` });
    const left = (list) => list.filter((u) => !culprits.has(u) && !undecided.has(u));
    return left(units).flatMap((u) => (split.has(u) ? unitsOf(left(split.get(u)).flatMap((p) => p.fixes)) : [u]));
  };

  const proveSet = async (set, prefix) => {
    const status = new Map(); // fingerprint -> { status, why }
    const units = unitsOf(set);
    let accepted = [];
    if (!units.length) return { status, accepted };
    const all = await mPatched(`${prefix}after-all`, units.flatMap((u) => u.edits));
    const ev = await caused(units.flatMap((u) => u.edits), all, set);
    if (!ev.regressions.length && !ev.lost.length) {
      accepted = units.filter((u) => u.fixes.some((fx) => ev.gone.has(fx.fingerprint)));
    } else accepted = await isolate(units, ev, prefix, status);
    // The delivered set, measured as delivered. Units that do not hold up
    // (still measured, or failing a gate) are dropped and the rest measured again.
    for (let round = 1; accepted.length && round <= ROUNDS; round++) {
      const label = `${prefix}confirm-${round}`;
      const r = await mPatched(label, accepted.flatMap((u) => u.edits));
      const e = await caused(accepted.flatMap((u) => u.edits), r, accepted.flatMap((u) => u.fixes));
      if (e.regressions.length || e.lost.length) {
        // Units that passed isolation on its sample but regress as delivered:
        // isolated again on what regressed now (a last round claims nothing).
        if (round < ROUNDS && !r.buildFailed && isolationRuns < maxIsolation) { accepted = await isolate(accepted, e, `${prefix}c${round}-`, status); continue; }
        for (const u of accepted) for (const fx of u.fixes) status.set(fx.fingerprint, { status: 'not-proven', why: r.buildFailed ? 'units built alone but the build failed with all of them applied' : 'units passed alone but regressed together', regressions: e.regressions });
        accepted = [];
        break;
      }
      // Only edits that serve a fix measured gone are delivered: a unit whose
      // other fixes are still measured loses their own edits (slot 77: the
      // tagline's ".banner p", which lost to ".home-page .banner p", came along
      // because its token definition served another fix), and is measured again.
      let trimmed = false;
      const ok = [];
      for (const u of accepted) {
        if (u.snapshots) continue; // rewritten again by the gate for the set that holds
        const kept = u.fixes.filter((fx) => e.gone.has(fx.fingerprint));
        if (!kept.length) { trimmed = true; continue; }
        if (kept.length === u.fixes.length) { ok.push(u); continue; }
        const ids = new Set(kept.flatMap((fx) => fx.edits.map((x) => x.id)));
        const edits = u.edits.filter((x) => ids.has(x.id));
        for (const fx of u.fixes) if (!kept.includes(fx)) status.set(fx.fingerprint, { status: 'not-proven', why: 'applied, but the finding was still measured; its own edits are left out of the patch' });
        ok.push(edits.length === u.edits.length ? { ...u, fixes: kept } : { fixes: kept, edits });
        trimmed ||= edits.length !== u.edits.length;
      }
      if (trimmed) { accepted = ok; continue; }
      accepted = ok;
      const dropped = await gate(label, accepted);
      if (dropped.size) {
        for (const [u, why] of dropped) for (const fx of u.fixes) status.set(fx.fingerprint, why.then && e.gone.has(fx.fingerprint) ? { status: 'finding-gone', advice: `The finding is gone as the page stands. ${why.then}${fx.review && fx.advice ? ` ${fx.advice}` : ''}` } : why.look && e.gone.has(fx.fingerprint)
          ? { status: 'finding-gone', advice: `The finding is gone, and something else looks different too: ${why.look}.${why.unread ? ` ${why.unread}.` : ''} Compare the pictures of ${why.run} and before in visual/ first.` }
          : { status: 'rejected', why: why.look ? `something else looks different: ${why.look}${why.unread ? `. ${why.unread}` : ''}` : why.then ?? why });
        const out = new Set([...dropped.keys()].flatMap((u) => u.fixes));
        accepted = unitsOf(accepted.flatMap((u) => u.fixes.filter((fx) => !out.has(fx))));
        continue;
      }
      for (const u of accepted) for (const fx of u.fixes) status.set(fx.fingerprint, e.gone.has(fx.fingerprint) ? { status: 'proven', run: label, after: r } : { status: 'not-proven', why: 'its edit is in the patch for another finding, but this finding was still measured after it' });
      break;
    }
    if (accepted.length && !accepted.some((u) => u.fixes.some((fx) => status.get(fx.fingerprint)?.status === 'proven'))) {
      // (The rounds were over: what was left had not been measured as it is.)
      for (const u of accepted) for (const fx of u.fixes) if (!status.has(fx.fingerprint)) status.set(fx.fingerprint, { status: 'not-proven', why: `stopped after ${ROUNDS} rounds: in each something of the set had to go, and what is left was not measured by itself. Run it again` });
      accepted = [];
    }
    for (const fx of set) if (!status.has(fx.fingerprint)) status.set(fx.fingerprint, { status: 'not-proven', why: 'applied, but the finding was still measured (or its page was not re-checked cleanly)' });
    return { status, accepted };
  };

  // Cheapest first: with model fixes in the set, the rule-based and memory
  // units are proven on their own first, so a run stopped at its deadline
  // still ends with them; then the model's, together with those that held
  // (kept only if those still hold). opts.deadline (ms since the epoch): no
  // measurement starts after it, and a round that would not end by it is not
  // started (the longest measurement so far as the unit); what that leaves
  // is not proven, and says why.
  const proveOrStop = async (set, prefix) => {
    try { return await proveSet(set, prefix); } catch (e) {
      if (!(e instanceof PastDeadline)) throw e;
      log(`  ${prefix || 'set'}: stopped at the deadline`);
      return null;
    }
  };
  const cheap = auto.filter((f) => f.source !== 'agent'), byModel = auto.filter((f) => f.source === 'agent');
  let status = new Map(), accepted = [];
  // The whole set in one round when the deadline leaves room for it (two
  // measurements of the scope, isolation on samples, the gates), estimated
  // from the baseline's time per page; isolation rejects the units that
  // regress, so the cheap fixes stand on their own there too. Otherwise the
  // cheap ones first (slot 74: that took the slot's two measurements, and the
  // model's 78 fixes were never measured).
  const perPage = (before.run?.seconds ?? 0) / Math.max(1, new Set(before.pages.map((p) => p.key)).size) || 8;
  const scanEst = new Set(proofPaths).size * perPage;
  longest ||= scanEst;
  const roundEst = 3 * scanEst + 4 * ISOLATE_PAGES * perPage + tests.held.reduce((n, p) => n + p.seconds, 0);
  const together = !opts.deadline || Date.now() + roundEst * 1000 < opts.deadline;
  if (cheap.length && byModel.length && !together) {
    log(`proving the ${cheap.length} rule-based and memory fixes first, then the model's ${byModel.length}`);
    const r1 = await proveOrStop(cheap, 'cheap-');
    if (r1) ({ status, accepted } = r1);
    const held = new Set([...status].filter(([, s]) => s?.status === 'proven').map(([fp]) => fp));
    const set2 = auto.filter((f) => held.has(f.fingerprint) || f.source === 'agent');
    const r2 = fits(3) ? await proveOrStop(set2, '') : null;
    const heldAgain = r2 ? [...held].filter((fp) => r2.status.get(fp)?.status === 'proven').length : 0;
    if (r2 && heldAgain === held.size) {
      for (const fx of set2) status.set(fx.fingerprint, r2.status.get(fx.fingerprint));
      accepted = r2.accepted;
    } else {
      const why = !r2 ? 'deferred: not measured before the deadline (the rule-based and memory fixes went first)' : `the model's fixes, with the others, no longer proved ${held.size - heldAgain} fix(es) that had held: the first round's set is delivered`;
      for (const fx of byModel) status.set(fx.fingerprint, { status: 'not-proven', why, ...(r2?.status.get(fx.fingerprint)?.regressions && { regressions: r2.status.get(fx.fingerprint).regressions }) });
    }
  } else {
    if (opts.deadline) log(`proving all ${auto.length} fixes in one round (estimated ${Math.round(roundEst / 60)} min, ${Math.round((opts.deadline - Date.now()) / 60000)} min to the deadline)`);
    const r = await proveOrStop(auto, '');
    if (r) ({ status, accepted } = r);
  }
  for (const fx of auto) if (!status.has(fx.fingerprint)) status.set(fx.fingerprint, { status: 'not-proven', why: 'not measured before the deadline' });

  // 6. One retry for model fixes that failed their proof: escalated, with
  // what the measurement saw; the retried fixes are proven with the ones
  // that held (the delivered set is measured again as a whole).
  // (One retry per task in a run, agent.retry; none that could not end by the deadline.)
  if (agent && !fits(4)) log('retry: skipped, it could not end before the deadline');
  if (agent && fits(4)) {
    const failures = new Map();
    for (const fx of auto) {
      if (fx.source !== 'agent' || status.get(fx.fingerprint)?.status === 'proven' || /deadline/.test(status.get(fx.fingerprint)?.why ?? '')) continue;
      const st = status.get(fx.fingerprint);
      failures.set(fx.task, `${st.why ?? st.advice}${st.regressions?.length ? `: ${st.regressions.map((x) => `${x.rule} +${x.excess} on ${x.page}${x.findings?.length ? ` (${x.findings.map((g) => g.locator).slice(0, 2).join('; ')})` : ''}`).join('; ')}` : ''}`);
    }
    // (Which of its places are left: an edit that reached some of them is told so.)
    for (const [id, l] of Map.groupBy(auto.filter((fx) => failures.has(fx.task)), (fx) => fx.task)) {
      const left = l.filter((fx) => /still measured/.test(status.get(fx.fingerprint)?.why ?? ''));
      if (left.length && left.length < l.length) failures.set(id, `${failures.get(id)}. It is gone at ${l.length - left.length} of the ${l.length} places this line is the cause of, and still there at: ${left.map((fx) => fx.locator).join('; ')}`);
    }
    // (One whose finding was gone is worth reading as it was: it comes back when the second edit is no better.)
    const first = auto.filter((fx) => failures.has(fx.task) && status.get(fx.fingerprint)?.status === 'finding-gone').map((fx) => ({ fx, st: status.get(fx.fingerprint) }));
    for (const t of agent.tasks) if (failures.has(t.id)) { t.status = 'failed'; t.why = `proof: ${failures.get(t.id)}`; }
    const server = failures.size ? await serve(serveDir(join(work, 'before'), opts.serve)) : null;
    let retried = [];
    try { if (server) retried = await agent.retry(failures, server.url); } finally { server?.close(); }
    fixes = agent.merge(detFixes);
    auto = fixes.filter((f) => f.mode === 'auto');
    if (retried.length) {
      const held = new Set([...status].filter(([, s]) => s?.status === 'proven').map(([fp]) => fp));
      const ids = new Set(retried.map((t) => t.id));
      const set2 = auto.filter((f) => held.has(f.fingerprint) || ids.has(f.task));
      log(`retry: proving ${retried.length} retried task(s) with the ${held.size} fixes that held`);
      const r2 = await proveOrStop(set2, 'retry-');
      const heldAgain = r2 ? [...held].filter((fp) => r2.status.get(fp)?.status === 'proven').length : -1;
      if (heldAgain < held.size) {
        // The retried fixes cost fixes that had held (or ran into the deadline): keep the first round's delivered set.
        log(r2 ? `retry: the retried fixes did not hold with the others (${heldAgain}/${held.size} re-proven); keeping the first round` : 'retry: stopped at the deadline; keeping the first round');
        for (const t of retried) for (const f of t.findings) status.set(f.fingerprint, { status: 'not-proven', why: r2 ? 'retried, but the set with it no longer proved the fixes that had held' : 'retried, but not measured before the deadline' });
      } else {
        for (const fx of set2) status.set(fx.fingerprint, r2.status.get(fx.fingerprint));
        accepted = r2.accepted;
      }
      for (const t of retried) if (!t.findings.some((f) => status.get(f.fingerprint)?.status === 'proven')) { t.status = 'failed'; t.why = `retry: ${status.get(t.findings[0].fingerprint)?.why}`; }
    }
    const back = new Map(first.filter(({ fx }) => !auto.some((f) => f.fingerprint === fx.fingerprint) || !['proven', 'finding-gone'].includes(status.get(fx.fingerprint)?.status)).map((x) => [x.fx.fingerprint, x]));
    if (back.size) {
      // (Numbered anew: the numbers of the first round were given again.)
      const kept = new Set(fixes.filter((f) => !back.has(f.fingerprint)).flatMap((f) => f.edits ?? []));
      let top = Math.max(0, ...[...kept].map((e) => e.id ?? 0));
      for (const e of new Set([...back.values()].flatMap(({ fx }) => fx.edits))) if (!kept.has(e)) e.id = ++top;
      fixes = fixes.map((f) => back.get(f.fingerprint)?.fx ?? f);
      auto = fixes.filter((f) => f.mode === 'auto');
      for (const { fx, st } of back.values()) { status.set(fx.fingerprint, st); const t = agent.tasks.find((x) => x.id === fx.task); Object.assign(t, { status: 'review', why: `the first edit was kept: ${t.why}` }); }
      accepted = accepted.filter((u) => !u.fixes.some((fx) => back.has(fx.fingerprint)));
    }
    // Fixes of tasks that failed and were not retried are out of the merged list: keep their round-1 verdict.
    for (const fx of auto) if (!status.has(fx.fingerprint)) status.set(fx.fingerprint, { status: 'not-proven', why: 'not measured' });
  }
  if (agent) agent.learn(new Set([...status].filter(([, s]) => s?.status === 'proven').map(([fp]) => fp)));

  // 5. Deliver. A fix whose check cannot tell right words from wrong ones (fixers.js `measured`)
  // is a suggestion: its finding is gone, which proves only that something is written there.
  // So is one that changes a file of a submodule: this repository cannot take it, whoever keeps that one has to.
  const ours = new Set(filesOf(repo).files), elsewhere = (fx) => { const e = fx.edits.find((x) => !ours.has(x.rel)); return e && `${e.rel}:${readFileSync(join(repo, e.rel), 'utf8').slice(0, e.start).split('\n').length}`; };
  for (const fx of auto) if ((fx.review || elsewhere(fx)) && status.get(fx.fingerprint)?.status === 'proven') status.set(fx.fingerprint, { ...status.get(fx.fingerprint), status: elsewhere(fx) ? 'in-submodule' : 'finding-gone',
    ...(elsewhere(fx) && { elsewhere: elsewhere(fx), advice: `Repaired in the submodule and measured: the finding is gone.${fx.review ? ` ${fx.advice ?? 'Whether it is right, nobody judged.'}` : ''}` }) });
  let delivered = accepted.filter((u) => !u.fixes.some((fx) => fx.review || elsewhere(fx)));
  // (The set was measured with those suggestions in it: measured again as it is delivered, without.)
  if (delivered.length && delivered.length < accepted.length) {
    let r = null;
    try { r = await mPatched('delivered', delivered.flatMap((u) => u.edits)); } catch (e) { if (!(e instanceof PastDeadline)) throw e; }
    const e = r && await caused(delivered.flatMap((u) => u.edits), r, delivered.flatMap((u) => u.fixes));
    const holds = e && !e.regressions.length && !e.lost.length;
    for (const u of delivered) for (const fx of u.fixes) {
      if (status.get(fx.fingerprint)?.status !== 'proven') continue;
      if (holds && e.gone.has(fx.fingerprint)) status.set(fx.fingerprint, { status: 'proven', run: 'delivered', after: r });
      else status.set(fx.fingerprint, { status: 'not-proven', why: !r ? 'measured only together with suggestions that are not delivered; not measured without them before the deadline' : 'held only together with suggestions that are not delivered', ...(e?.regressions.length && { regressions: e.regressions }) });
    }
    delivered = delivered.filter((u) => u.fixes.some((fx) => status.get(fx.fingerprint)?.status === 'proven'));
  }
  const proven = auto.filter((fx) => status.get(fx.fingerprint)?.status === 'proven');
  const provenEdits = dedupe(delivered.flatMap((u) => u.edits));
  const patch = diffOf(repo, provenEdits, join(work, 'diff-proven'));
  const reviewEdits = auto.filter((fx) => ['finding-gone', 'in-submodule'].includes(status.get(fx.fingerprint)?.status)).flatMap((fx) => fx.edits);
  const suggestEdits = [...reviewEdits, ...fixes.filter((f) => f.mode === 'suggest' && f.edits?.length).flatMap((f) => f.edits.map((e) => ({ ...e, fixes: [f.fingerprint] })))];
  // (Two suggestions for one spot: the first is in the file, both are in FIXES.md.)
  const spots = [];
  for (const e of dedupe(suggestEdits)) if (!overlapsAny(e, provenEdits) && !spots.some((x) => overlaps(x, e))) spots.push(e);
  const suggestions = diffOf(repo, spots, join(work, 'diff-suggest'));
  writeFileSync(join(out, 'fixes.patch'), patch);
  writeFileSync(join(out, 'suggestions.patch'), suggestions);
  // A repair nobody applies is tried as well where it lets the keyboard get to a control: what it breaks is said with it.
  const tries = fixes.filter((f) => f.mode === 'suggest' && f.edits?.length && f.edits.every((e) => spots.some((x) => x.rel === e.rel && x.start === e.start && x.text === e.text)));
  if (tries.length && opts.press !== false) {
    const dir = join(work, 'suggested'), of = [];
    try {
      copyRepo(repo, dir);
      applyEdits(dedupe(tries.flatMap((f) => f.edits)), dir, { join });
      buildCopy(dir, { build, serveSubdir: opts.serve, log });
      for (const [fp, why] of await keyboard('suggested', tries)) { const at = placeOf(tries.find((f) => f.fingerprint === fp)); of.push([at, why]); }
    } catch (e) { log(`  the suggestions could not be tried: ${e.message.split('\n')[0]}`); }
    for (const [at, why] of of) for (const f of tries) if (placeOf(f) === at) f.advice = `Not as it is: ${why}. ${f.advice}`;
    if (!opts.keepWork) removeCopy(dir);
  }

  // Before/after evidence for proven fixes.
  const evidenceDir = join(out, 'evidence');
  mkdirSync(evidenceDir, { recursive: true });
  if (proven.length) await afterShots(join(work, status.get(proven[0].fingerprint).run), opts.serve, before, proven, evidenceDir, states);
  for (const fx of proven) {
    const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
    const shot = f.evidence.screenshot && join(out, 'reports', 'before', f.evidence.screenshot);
    if (shot && existsSync(shot)) copyFileSync(shot, join(evidenceDir, `${fx.fingerprint}-before.jpg`));
  }

  // What stands behind a proven fix: what was measured, and where it is about words or taste, that another AI judged it.
  const seen = 'the same checks no longer find it on a rebuilt copy, and nothing new came up', stands = testCmd ? testsSaid(tests) : own ? 'the project\'s tests were left out' : testsSaid(null);
  // (What a reader found is only as good as what was seen: each press was the first on its page. A colour the rules chose is one that can be read.)
  const once = (fx) => (toPress(fx) ? `; each control was pressed only on a page just opened${did.asked.length ? `, and what the page only read there came from ${did.asked.join(', ')}` : ''}` : fx.family === 'contrast' ? '; whether it is the right colour, nobody judged' : '');
  const backing = (fx) => `${seen}${fx.judged ? `; that it is right is not measured: ${fx.judged}${fx.family === 'contrast' ? '' : once(fx)}` : fx.kept ? `; ${fx.kept}` : fx.family === 'contrast' ? once(fx) : ''}${noKeys.has(placeOf(fx)) ? `; the keyboard may get to it now, and what Enter does there could not be looked at (${noKeys.get(placeOf(fx))})` : ''}${STYLED.has(fx.family) && [...noLooks.keys()].some((k) => fx.pages.includes(k) || k.startsWith(`${fx.fingerprint} `)) ? '; whether its look still tells its states apart could not be compared' : ''}${also.has(fx.fingerprint) ? `; ${also.get(fx.fingerprint)}` : ''}; ${stands}`;
  // (What became of an answer of the AI that is not in the patch: what it was, and what refused it.)
  const answers = new Map((agent?.tasks ?? []).filter((t) => t.tried).flatMap((t) => t.findings.map((f) => [f.fingerprint, t.tried])));
  const records = fixes.map((fx) => {
    const st = fx.mode === 'auto' ? status.get(fx.fingerprint) : null;
    const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
    return {
      fingerprint: fx.fingerprint, rule: fx.rule, kind: f.kind, sc: f.sc, family: fx.family, locator: fx.locator, pages: fx.pages,
      by: fx.mode === 'auto' ? fx.source ?? 'rules' : null, ...(st?.elsewhere && { elsewhere: st.elsewhere }),
      status: fx.mode === 'auto' ? st.status : fx.noFault ? 'no-fault' : fx.mode === 'suggest' ? 'suggested' : 'not-covered',
      // (Why nothing was done: above what the project aims for, a question nobody has answered, or a fault no repair is built for.)
      ...(fx.mode === 'none' && !fx.noFault && { uncovered: !inStandard(f.level, standard) ? 'above' : f.kind === 'review' ? 'asked' : 'unbuilt' }),
      ...(st && !['proven', 'finding-gone', 'in-submodule'].includes(st.status) ? { why: st.why, ...(st.regressions?.length ? { regressions: st.regressions } : {}) } : {}),
      ...(fx.agent ? { agent: fx.agent } : {}), ...(fx.task ? { task: fx.task } : {}), ...(answers.has(fx.fingerprint) && { tried: answers.get(fx.fingerprint) }),
      at: fx.at ?? null,
      mapping: fx.mapping ? { status: fx.mapping.status, ...(fx.mapping.status !== 'mapped' ? { reason: fx.mapping.reason, candidates: fx.mapping.candidates } : {}) } : fx.at ? { status: 'mapped' } : null,
      change: fx.change ?? fx.suggestedChange ?? null, basis: fx.basis ?? null, advice: st?.status === 'proven' ? null : st?.advice ?? fx.advice ?? null, // (what somebody still has to do: nothing)
      ...(st?.status === 'proven' && { backing: backing(fx) }),
      edits: (fx.edits ?? []).map((e) => e.id ?? null).filter(Boolean),
      evidence: st?.status === 'proven' ? {
        before: { page: f.evidence.page, excerpt: f.evidence.excerpt, details: f.occurrences[0]?.details ?? [], screenshot: existsSync(join(evidenceDir, `${fx.fingerprint}-before.jpg`)) ? `evidence/${fx.fingerprint}-before.jpg` : null },
        after: { measured: `not found by the same checks on ${fx.pages.filter((p) => st.after.pages.some((q) => q.key === p && ran(q, fx.rule))).join(', ')}${((n) => (n ? `; ${n} more of its pages and states were not measured after the fix` : ''))(fx.pages.filter((p) => !st.after.pages.some((q) => q.key === p && q.status === 'ok' && !q.checkErrors.length)).length)}`, ...(afterEvidence.get(fx.fingerprint) ?? {}) },
      } : undefined,
    };
  });
  // Findings no fix was made for that were not seen again: another fix ended them too (a heading level
  // repaired for heading-order also ends heading-level-skipped), or they come and go. Counted apart, never as proven.
  if (proven.length) {
    const ev = evaluate(before, status.get(proven[0].fingerprint).after, fixes.filter((f) => f.mode !== 'auto'), { standard, unsteady });
    for (const r of records) if (ev.gone.has(r.fingerprint) && (r.status === 'suggested' || r.status === 'not-covered')) r.notSeenAgain = true;
  }
  const count = (s) => records.filter((r) => r.status === s).length;
  // One repair is one change in the source, however many findings go away with it: the same edits, or the same advice for the same line.
  const same = new Map();
  for (const [i, fx] of fixes.entries()) {
    const r = records[i], key = fx.edits?.length ? dedupe(fx.edits).map((e) => `${e.rel}:${e.start}:${e.end}:${e.text}`).sort().join('\n') : [r.rule, r.at ? `${r.at.rel}:${r.at.line}` : r.locator, r.change].join('\n');
    if (!same.has(key)) same.set(key, same.size + 1);
    r.repair = same.get(key);
  }
  const repairs = (s) => new Set(records.filter((r) => r.status === s).map((r) => r.repair)).size;
  const statusOf = (fp) => records.find((r) => r.fingerprint === fp)?.status;
  const provenBy = (by) => records.filter((r) => r.status === 'proven' && r.by === by).length;
  const summary = {
    findings: records.length,
    repairs: { proven: repairs('proven'), findingGone: repairs('finding-gone'), notProven: repairs('not-proven'), rejected: repairs('rejected'), suggested: repairs('suggested'), inSubmodule: repairs('in-submodule') }, sourceFiles: new Set(provenEdits.map((e) => e.rel)).size,
    auto: auto.length, proven: count('proven'), findingGone: count('finding-gone'), notProven: count('not-proven'), rejected: count('rejected'), suggested: count('suggested'), noFault: count('no-fault'), inSubmodule: count('in-submodule'), notCovered: count('not-covered'), notCoveredBy: Object.fromEntries(['asked', 'unbuilt', 'above'].map((k) => [k, records.filter((r) => r.uncovered === k).length])),
    provenBy: { rules: provenBy('rules'), agent: provenBy('agent'), memory: provenBy('memory') },
    // Findings on a page as loaded vs only in explored states, and what became
    // of their automatic fixes: proven, not proven (still measured, regressed,
    // or failing a gate), unreadable (their pages were not checked cleanly
    // after, so the fix was not measured either way) or deferred (not
    // measured: the run's deadline came first).
    byScope: Object.fromEntries(['initial', 'explored'].map((sc) => {
      const rs = records.filter((r) => (r.pages.some((p) => !p.includes(' @')) ? 'initial' : 'explored') === sc);
      const a = rs.filter((r) => r.by);
      const proven = a.filter((r) => r.status === 'proven');
      const gone = a.filter((r) => r.status === 'finding-gone' || r.status === 'in-submodule');
      const deferred = a.filter((r) => !proven.includes(r) && !gone.includes(r) && /deadline/.test(r.why ?? ''));
      const unreadable = a.filter((r) => !proven.includes(r) && !gone.includes(r) && !deferred.includes(r) && /checked cleanly|not measured/.test(r.why ?? ''));
      return [sc, { findings: rs.length, auto: a.length, proven: proven.length, ...(gone.length && { findingGone: gone.length }), notProven: a.length - proven.length - gone.length - unreadable.length - deferred.length, unreadable: unreadable.length, deferred: deferred.length }];
    })),
    notSeenAgain: records.filter((r) => r.notSeenAgain).length,
    mapped: records.filter((r) => r.mapping?.status === 'mapped').length,
    ambiguous: records.filter((r) => r.mapping?.status === 'ambiguous').length,
    ...(left.length && { notReadSources: left }), ...(where.failed && { placesFailed: where.failed }), ...(where.unread.length && { notRead: where.unread }),
    regressionsDelivered: 0,
    // (Pages checked completely before and in the last measurement of what is delivered.)
    pagesTwice: proven.length ? (() => { const whole = (r) => new Set(r.pages.filter((p) => ran(p)).map((p) => p.key)), a = whole(before); return [...whole(status.get(proven[0].fingerprint).after)].filter((k) => a.has(k)).length; })() : 0,
    baseline, measurements: runs, isolationRuns,
    // (Which browser our scans launched, and how it was had: engine/browser.js.)
    browser: engineBrowser(),
    ...(did.pages.size && { pressed: { pages: did.pages.size, controls: did.of.size, asked: did.asked } }),
    backing: `${seen}${((n) => (n ? `; that they are right is not measured for ${n} of them: a second AI judged those` : ''))(proven.filter((fx) => fx.judged).length)}; ${stands}`,
    tests: testCmd ? { command: testCmd, ...(tests.left && { left: tests.left }), before: tests.before, held: tests.held.map((p) => p.cmd), runs: tests.runs, ...(suites?.e2eBrowser?.ok && { e2eBrowser: (({ launch, ok, ...rec }) => rec)(suites.e2eBrowser) }) } : null,
    ...(visual.unsteady?.length && { unsteady: visual.unsteady }), ...(visual.cut?.length && { cut: visual.cut }), ...(unsteady.size && { unsteadyFindings: [...new Set([...unsteady].map((k) => { const p = k.split('\u0000'); return `${p[0]} on ${p.at(-1)}`; }))] }),
    visual: visual.enabled && beforeShots ? visual.runs.map((v) => ({ label: v.label, regressed: v.regressed, pages: Object.fromEntries(Object.entries(v.diff).map(([k, d]) => [k, d.unstable ? 'unstable' : d.error ?? `${d.outside} pixels outside${d.at ? ` (${JSON.stringify(d.at)})` : ''}${d.heightChanged ? ', height changed' : ''}`])) })) : null,
    seconds: Math.round((Date.now() - t0) / 1000),
  };
  if (agent) {
    summary.agent = agent.summary(statusOf);
    const n = summary.provenBy.agent + summary.provenBy.memory;
    const s = summary.agent.ledger;
    summary.agent.perFixed = { findings: n, cost: n ? s.cost / n : null };
  }
  const result = { schema: 'wrkr-fix/1', repo, patchRoot: patchRoot(repo), build, pages: basePaths, ...(states && { proofPages: proofPaths }), ...(typeof opts.states === 'string' && { states: resolve(opts.states) }), summary, fixes: records };
  writeFileSync(join(out, 'fixes.json'), JSON.stringify(result, null, 1));
  const [text, fell] = inWords(result, before, out);
  writeFileSync(join(out, 'FIXES.md'), text);
  if (fell) { result.unwritten = fell; log(`  FIXES.md could not be written in full: ${fell}. The changes are in ${out}: fixes.patch (proven), suggestions.patch, fixes.json`); }
  if (apply && provenEdits.length) applyEdits(provenEdits, repo, { join });
  if (!opts.keepWork) clearWork(work);
  return result;
}

const afterEvidence = new Map();

// Patch units: automatic fixes that share an edit stand or fall together.
function unitsOf(auto) {
  const units = [];
  for (const fx of auto) {
    const ids = new Set(fx.edits.map((e) => e.id));
    const hit = units.filter((u) => u.edits.some((e) => ids.has(e.id)));
    const u = { fixes: [fx, ...hit.flatMap((h) => h.fixes)], edits: dedupe([...fx.edits, ...hit.flatMap((h) => h.edits)]) };
    for (const h of hit) units.splice(units.indexOf(h), 1);
    units.push(u);
  }
  return units;
}

// The repairs of a unit apart: those with the same edits, each with all the edits it needs, shared ones too.
function partsOf(u) {
  return [...Map.groupBy(u.fixes, (fx) => fx.edits.map((e) => e.id).sort().join()).values()].map((fixes) => ({ fixes, edits: dedupe(fixes.flatMap((fx) => fx.edits)) }));
}

const dedupe = (edits) => [...new Map(edits.map((e) => [`${e.rel}:${e.start}:${e.end}:${e.text}`, e])).values()];
const overlapsAny = (e, list) => list.some((x) => x.rel === e.rel && e.start <= x.end && x.start <= e.end);

// A unified diff (git format, apply with `git apply`) of edits against the repository.
function diffOf(repo, edits, dir) {
  if (!edits.length) return '';
  rmSync(dir, { recursive: true, force: true });
  const rels = [...new Set(edits.map((e) => e.rel))];
  for (const side of ['a', 'b']) for (const rel of rels) { mkdirSync(dirname(join(dir, side, rel)), { recursive: true }); copyFileSync(join(repo, rel), join(dir, side, rel)); }
  applyEdits(edits, join(dir, 'b'), { join });
  let diff;
  try {
    diff = execFileSync('git', ['-c', 'core.longpaths=true', 'diff', '--no-index', '--no-prefix', '--no-color', 'a', 'b'], { cwd: dir, encoding: 'utf8' });
  } catch (e) {
    if (e.status !== 1) throw e;
    diff = e.stdout; // differences found
  }
  // Git on Windows reports unreadable (over-long) paths but still exits 0 with no diff.
  if (!diff.trim()) throw new Error(`no diff for ${edits.length} edits in ${dir}`);
  // Paths relative to the git repository's top level, where `git apply`
  // must run (from a subdirectory it silently skips paths outside it).
  const prefix = patchRoot(repo);
  return prefix ? diff.replace(/^(diff --git a\/|--- a\/|\+\+\+ b\/)(\S+)( b\/)?/gm, (m, head, path, mid) => `${head}${prefix}${path}${mid ?? ''}`).replace(/^(diff --git a\/\S+ b\/)/gm, (m) => m.replace(/ b\//, ` b/${prefix}`)) : diff;
}

// The repository's path below its git top level ('' when it is the top level or not in git).
export function patchRoot(repo) {
  try { return execFileSync('git', ['rev-parse', '--show-prefix'], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

// After a fix: the same element in the delivered build, its markup and a screenshot with the element outlined. (The attributes the
// fix changed are not what it is found by; where another element stands in its place now, there is no picture, and that is said.)
async function afterShots(dir, serveSubdir, before, proven, evidenceDir, states) {
  const server = await serve(serveDir(dir, serveSubdir));
  const browser = await chromium.launch(launchOptions());
  let opened = null;
  try {
    for (const fx of proven) {
      const f = before.findings.find((x) => x.fingerprint === fx.fingerprint);
      if (f.tag === 'html') { afterEvidence.set(fx.fingerprint, {}); continue; }
      try {
        await opened?.close();
        opened = await openKey(browser, server.url, f.evidence.page, { viewport: before.run.viewport, states });
        const { page } = opened;
        const found = await inPage(page, (here, { place, but }) => {
          const el = here(place, { built: true, but });
          if (!el) return null;
          const markup = el.outerHTML.replace(/\s(data-wrkr[\w-]*)(="[^"]*")?/g, '').replace(/\s+/g, ' ').trim().slice(0, 400);
          el.scrollIntoView({ block: 'center' });
          const cs = getComputedStyle(el);
          const color = cs.color;
          el.style.outline = '3px solid #0a7d32';
          const r = el.getBoundingClientRect();
          return { excerpt: markup, color, rect: { x: r.left, y: r.top, width: r.width, height: r.height }, minSize: `${Math.round(r.width)}×${Math.round(r.height)} px` };
        }, { place: standsAt(f, f.occurrences.find((o) => o.page === f.evidence.page)), but: changedBy(fx.edits) });
        if (!found) { afterEvidence.set(fx.fingerprint, { note: `no picture after: ${MISSING}` }); continue; }
        const pad = 48, vp = before.run.viewport;
        const clip = { x: Math.max(0, found.rect.x - pad), y: Math.max(0, found.rect.y - pad) };
        clip.width = Math.min(vp.width - clip.x, found.rect.width + 2 * pad);
        clip.height = Math.min(vp.height - clip.y, found.rect.height + 2 * pad);
        if (clip.width > 2 && clip.height > 2) await page.screenshot({ path: join(evidenceDir, `${fx.fingerprint}-after.jpg`), clip, type: 'jpeg', quality: 70 });
        afterEvidence.set(fx.fingerprint, { excerpt: found.excerpt, size: found.minSize, color: found.color, screenshot: existsSync(join(evidenceDir, `${fx.fingerprint}-after.jpg`)) ? `evidence/${fx.fingerprint}-after.jpg` : null });
      } catch (e) {
        afterEvidence.set(fx.fingerprint, { note: `no after screenshot: ${e.message.split('\n')[0]}` });
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
}

// The pull-request body / local review summary.
// FIXES.md lists one entry per source line and rule (the same finding in many
// explored states, or on many pages, is one fix), with a count; quoted
// context (a heading, a name) is cut at SHORT characters.
const SHORT = 60;
const short = (t) => String(t ?? '').replace(/"([^"]*)"/g, (m, q) => `"${q.length > SHORT ? `${q.slice(0, SHORT - 1)}…` : q}"`);
const pagesText = (ps) => {
  const u = [...new Set(ps)];
  const loaded = u.filter((p) => !p.includes(' @')), states = u.length - loaded.length;
  return [loaded.length ? `${loaded.slice(0, 5).join(', ')}${loaded.length > 5 ? ` and ${loaded.length - 5} more page(s)` : ''}` : '', states ? `${states} explored state(s)` : ''].filter(Boolean).join(' and ');
};
const grouped = (list) => {
  const m = new Map();
  for (const f of list) {
    const k = `${f.rule}\0${f.at ? `${f.at.rel}:${f.at.line}` : f.locator}\0${f.status}\0${f.change ?? ''}`;
    m.set(k, [...(m.get(k) ?? []), f]);
  }
  return [...m.values()];
};
/** Repairs first, findings second: "2 changes, 62 findings gone". */
export const changes = (n, findings, what = 'gone') => `${n} change${n === 1 ? '' : 's'}, ${findings} finding${findings === 1 ? '' : 's'} ${what}`;
const countOf = (g) => (g.length > 1 ? ` (${g.length} findings)` : '');

/** The report, or, when our own code falls over it, where the changes are: they are written by then. [text, why it fell | null]. */
export function inWords(r, before, out) {
  try { return [markdown(r, before), null]; } catch (e) {
    const why = String(e?.message ?? e).split('\n')[0];
    return [`# wrkr fixes\n\nThis report could not be written in full, which is a fault of the wrkr and not of your project: ${why}.\n\nNothing is lost. In ${out}: the proven changes are in fixes.patch, those to read first in suggestions.patch, and what stands behind each in fixes.json.\n`, why];
  }
}

export function markdown(r, before) {
  const s = r.summary;
  const L = [];
  L.push('# wrkr fixes', '');
  L.push(`**${changes(s.repairs.proven, s.proven)}**${s.proven ? `, in ${s.sourceFiles} file${s.sourceFiles === 1 ? '' : 's'} (fixes.patch). One change often takes the same finding away on many elements, pages and states, so the findings are not a count of fixes.` : '.'}`, '');
  L.push(`${s.proven} of ${s.findings} findings resolved and **re-measured**: the same checks ran on the patched build and the finding was gone, with no new or extra failure at the level the project aims for on the ${s.pagesTwice} page(s) and state(s) checked completely before and after, and no new question there except on an element a fix changed (${s.measurements.length} measurements${s.isolationRuns ? `, ${s.isolationRuns} of them isolating single fixes` : ''}). ${s.suggested} more are suggestions for a person. This is a set of measured fixes, not a statement of conformance.`, '');
  L.push('| | changes | findings |', '|---|---|---|');
  L.push(`| proven fixes (in this patch) | ${s.repairs.proven} | ${s.proven} |`, `| applied but not proven (left out) | ${s.repairs.notProven + s.repairs.rejected} | ${s.notProven + s.rejected} |`, `| to read before use (finding gone, in suggestions.patch) | ${s.repairs.findingGone} | ${s.findingGone} |`, `| suggestions (not applied) | ${s.repairs.suggested} | ${s.suggested} |`, ...(s.inSubmodule ? [`| repaired in a submodule, not part of this pull request | ${s.repairs.inSubmodule} | ${s.inSubmodule} |`] : []), ...(s.noFault ? [`| looked at, and no fault | | ${s.noFault} |`] : []), ...[['asked', 'questions of the checks nobody has answered (for a person)'], ['unbuilt', 'faults the wrkr has no repair for yet'], ['above', 'above the standard the project aims for, left alone']].filter(([k]) => s.notCoveredBy?.[k]).map(([k, what]) => `| ${what} | | ${s.notCoveredBy[k]} |`), '');
  if (s.notCovered) L.push(`Not dealt with, by check: ${[...Map.groupBy(r.fixes.filter((f) => f.uncovered), (f) => f.rule)].sort((a, b) => b[1].length - a[1].length).map(([rule, l]) => `${rule} ${l.length}`).join(', ')}.`, '');
  if (s.baseline?.reused) L.push(`The measurement before any fix is reused from an earlier run (${s.baseline.from}, measured ${s.baseline.date ?? 'at an unknown time'}): the repository's files and the explored states were checked to be the same. The measurements after the fixes are this run's.`, '');
  else if (s.baseline?.notReused) L.push(`The earlier measurement before any fix (${s.baseline.from}) was not reused: ${s.baseline.notReused}. Measured again in this run.`, '');
  if (s.byScope?.explored.findings) L.push('| findings | count | automatic | proven | not proven | unreadable |', '|---|---|---|---|---|---|', ...['initial', 'explored'].map((k) => { const b = s.byScope[k]; return `| ${k === 'initial' ? 'on a page as loaded' : 'only in explored states'} | ${b.findings} | ${b.auto} | ${b.proven} | ${b.notProven} | ${b.unreadable} |`; }), '');
  const proven = r.fixes.filter((f) => f.status === 'proven');
  if (proven.length) {
    L.push('## Proven fixes', '');
    for (const g of grouped(proven)) {
      const f = g[0];
      L.push(`### ${f.rule} · ${short(f.locator)}${countOf(g)}`, '');
      L.push(`- ${g.length > 1 ? `findings ${g.slice(0, 3).map((x) => `\`${x.fingerprint}\``).join(', ')}${g.length > 3 ? ', …' : ''}` : `finding \`${f.fingerprint}\``} on ${pagesText(g.flatMap((x) => x.pages))} (${f.sc.length ? `WCAG ${f.sc.join(', ')}` : 'best practice'})`);
      if (f.at) L.push(`- source: \`${f.at.rel}:${f.at.line}\``);
      L.push(`- change: \`${f.change}\``, `- ${f.by === 'rules' ? 'why this value' : f.by === 'memory' ? 'from fix memory' : 'written by the model'}: ${f.basis}`);
      L.push(`- what stands behind it: ${f.backing}`);
      L.push(`- before: \`${f.evidence.before.excerpt.slice(0, 200)}\`${f.evidence.before.screenshot ? ` (screenshot ${f.evidence.before.screenshot})` : ''}`);
      L.push(`- after: ${f.evidence.after.measured}${f.evidence.after.excerpt ? `; now \`${f.evidence.after.excerpt.slice(0, 200)}\`` : ''}${f.evidence.after.screenshot ? ` (screenshot ${f.evidence.after.screenshot})` : ''}`, '');
    }
  }
  const tried = (f) => (f.tried ?? []).map((t) => ` An answer of the AI was used and taken back: \`${t.edit.replace(/\s+/g, ' ').trim().slice(0, 200)}\`. ${t.why.charAt(0).toUpperCase()}${t.why.slice(1)}.`).join('');
  const sug = r.fixes.filter((f) => f.status === 'suggested');
  if (sug.length) {
    L.push('## Suggestions (need a person; not applied)', '');
    for (const f of grouped(sug).map((g) => ({ ...g[0], n: countOf(g), on: pagesText(g.flatMap((x) => x.pages)) }))) L.push(`- **${f.rule}** · ${short(f.locator)}${f.n} on ${f.on}${f.at ? ` · \`${f.at.rel}:${f.at.line}\`` : ''}: ${f.advice}${f.change ? ` Proposed: \`${f.change}\` (in suggestions.patch).` : ''}${tried(f)}${f.agent ? ` Fix agent: ${f.agent.status}${f.agent.why ? ` (${f.agent.why})` : ''}.` : ''}`);
    L.push('');
  }
  const none = r.fixes.filter((f) => f.status === 'no-fault');
  if (none.length) {
    L.push('## Looked at, and no fault', '', 'The checks asked about these. What was seen answers it: nothing has to change.', '');
    for (const f of grouped(none).map((g) => ({ ...g[0], n: countOf(g), on: pagesText(g.flatMap((x) => x.pages)) }))) L.push(`- **${f.rule}** · ${short(f.locator)}${f.n} on ${f.on}${f.at ? ` · \`${f.at.rel}:${f.at.line}\`` : ''}: ${f.advice}`);
    L.push('');
  }
  const other = r.fixes.filter((f) => f.status === 'in-submodule');
  if (other.length) {
    L.push('## Repaired in a submodule, not part of this pull request', '', 'These files belong to a repository inside this one. The repair was measured like the others, and has to be made there, at the place given. It is in suggestions.patch.', '');
    for (const g of grouped(other)) L.push(`- \`${g[0].elsewhere}\`: \`${g[0].change}\` (**${g[0].rule}** · ${short(g[0].locator)}${countOf(g)}). ${g[0].advice}`);
    L.push('');
  }
  const review = r.fixes.filter((f) => f.status === 'finding-gone');
  if (review.length) {
    L.push('## To read before use (in suggestions.patch)', '', 'With these the finding is gone. That shows that something is written there, not that it is right, or something else changed with it.', '');
    for (const f of grouped(review).map((g) => ({ ...g[0], n: countOf(g) }))) L.push(`- **${f.rule}** · ${short(f.locator)}${f.n}${f.at ? ` · \`${f.at.rel}:${f.at.line}\`` : ''}: \`${f.change}\`. ${f.advice}${tried(f)}`);
    L.push('');
  }
  const left = r.fixes.filter((f) => f.status === 'not-proven' || f.status === 'rejected');
  if (left.length) {
    L.push('## Generated but not proven (left out of the patch)', '');
    for (const f of grouped(left).map((g) => ({ ...g[0], n: countOf(g), on: pagesText(g.flatMap((x) => x.pages)) }))) L.push(`- **${f.rule}** · ${short(f.locator)}${f.n} on ${f.on}${f.at ? ` · \`${f.at.rel}:${f.at.line}\`` : ''}: \`${String(f.change).slice(0, 160)}\` - ${short(f.why)}${f.regressions?.length ? ` (${f.regressions.slice(0, 3).map((x) => `${x.rule} +${x.excess} on ${x.page}`).join('; ')}${f.regressions.length > 3 ? `; ${f.regressions.length - 3} more` : ''})` : ''}${tried(f)}`);
    L.push('');
  }
  if (s.placesFailed) L.push(`Where the findings are written is not known for any of them: ${s.placesFailed}.`, '');
  if (s.notReadSources) L.push(`Not read: ${s.notReadSources.map((x) => `\`${x.at}\` (${x.why})`).join(', ')}.`, '');
  if (s.tests?.left) L.push(`**Part of the project's \`npm test\` was not run:** ${s.tests.left.map((x) => `\`${x}\``).join(', ')}. No test runner was recognised in it. Run it yourself before merging.`, '');
  if (s.agent?.failed) L.push(`**The part of the wrkr that asks the AI broke off**: ${s.agent.failed}. What needs no AI is in this report; for the rest, run it again, and tell us when it does the same.`, '');
  if (s.pressed) L.push(`To see what they do, controls were pressed in a copy of the app, each from a page just opened: what a second press does was not seen. What changes data elsewhere was held back. Requests that only read were really sent${s.pressed.asked.length ? `, to ${s.pressed.asked.join(', ')}` : ''}; what a worker of the page says into a socket would not be held back.`, '');
  if (s.unsteadyFindings) L.push(`Found in one measurement of the same source and not in the next, so held neither for nor against a fix: ${s.unsteadyFindings.slice(0, 5).join('; ')}${s.unsteadyFindings.length > 5 ? ` and ${s.unsteadyFindings.length - 5} more` : ''}.`, '');
  if (s.visual) L.push(`Pictures of every page checked were compared with two builds of the unchanged project: what differs, by one pixel or more, and is not painted by a fixed element itself, is not delivered as proven.${s.unsteady?.length ? ` Not judged, because these change by themselves: ${pagesText(s.unsteady)}.` : ''}${s.cut?.length ? ` Compared only down to 4000 pixels: ${pagesText(s.cut)}.` : ''}`, '');
  if (s.tests) {
    L.push(...testsText(s.tests), '');
    if (s.browser) L.push(`Scans ran on ${s.browser.label}.`, '');
  }
  else L.push('Repository tests: none found (no `test` script), not run.', '');
  if (s.agent) {
    const a = s.agent, g = a.ledger;
    L.push('## Fix agent', '');
    L.push(`${a.tasks.length} tasks (one per source line and rule); ${a.memory?.hits ?? 0} fixed from fix memory at no model cost. Proven: ${s.provenBy.agent} findings by the model, ${s.provenBy.memory} from memory, ${s.provenBy.rules} by the rule-based fixers.`, '');
    L.push('| | |', '|---|---|');
    L.push(`| model calls | ${g.calls}${g.fellBack ? ` (${g.fellBack} on the backup provider)` : ''}${g.simulated ? ' (simulated: mock provider)' : ''} |`);
    L.push(`| tokens | ${g.tokens.input} input, ${g.tokens.cacheWrite} cache write, ${g.tokens.cacheRead} cache read, ${g.tokens.output} output |`);
    L.push(`| estimate before the run | ${usd(a.estimate?.cost)} |`, `| cost (paid by ${g.paidBy}) | ${usd(g.cost)} |`);
    L.push(`| cost per fixed finding | ${usd(a.perFixed.cost)} |`, '');
    for (const [m, b] of Object.entries(g.byModel)) L.push(`- ${m}: ${b.calls} calls, ${usd(b.cost)}`);
    L.push('');
  }
  L.push(`Measured on ${pagesText(r.pages)}. Pages, states and checks not run here are not covered by this proof.`);
  return `${L.join('\n')}\n`;
}
