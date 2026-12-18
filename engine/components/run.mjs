#!/usr/bin/env node
// Component coverage of an app (engine/COMPONENTS.md).
//
//   node engine/components/run.mjs <app url> --routes '#/,#/reviews' --out DIR
//        [--storage localStorage:username=demo] [--src DIR] [--no-interactions]
//        [--viewport 375x812] [--minutes 10] [--deadline 85]
//
// Per route: a base render (owners marked, structural groups, full check),
// a taint render (field -> component, use), small-number probes (values
// shown only visually), one checked render per risk with the risky value on
// every applicable field not tried on an earlier route, then the route's
// controls (flows reveal) attributed to components. Writes DIR/components.json
// after every route, and a PNG per render for checking by hand.
import '../env.js'; // .env, then .env.local
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { check } from '../check.js';
import { collect, installPathRecorder } from '../../cli/collect.js';
import { pageInstances, locatorOf } from '../../cli/findings.js';
import { reveal, REVEAL } from '../flows/reveal.js';
import { observe } from '../flows/observe.js';
import { SourceIndex } from '../../fix/source.js';
import { WORLD_SCRIPT } from './world.js';
import { SourceResolver, markOwners, structuralComponents, OWNER_FN, RECORD_OWNERS, OWNERS_OF_FINDINGS } from './attribute.js';
import { SITE_FN, nameSites, locateIn } from './site.js';
import { RouteGuard, RouteAbort } from './guard.js';
import { taintPlan, hitsIn, usesOf } from './taint.js';
import { RISKS, ENDPOINT_RISKS, FIELD_RISKS, RISK_CHECKS, applicable, riskConfig } from './risks.js';
import { sourceInventory } from './inventory-source.js';

const argv = process.argv.slice(2);
const opt = (name, d = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : d; };
const app = argv.find((a) => /^https?:/.test(a));
if (!app) { console.error('usage: run.mjs <app url> --routes a,b --out DIR [--storage area:key=value,...] [--src DIR]'); process.exit(2); }
const routes = (opt('routes') ?? '/').split(',');
const outDir = resolve(opt('out', 'out/components'));
const [vw, vh] = (opt('viewport') ?? '1280x800').split('x').map(Number);
const viewport = { width: vw, height: vh };
const storage = {};
for (const s of (opt('storage') ?? '').split(',').filter(Boolean)) { const [area, kv] = s.split(':'); const [k, ...v] = kv.split('='); (storage[area] ??= {})[k] = v.join('='); }
const interactions = !argv.includes('--no-interactions');
// Test hook (engine/components/crash.test.mjs): WRKR_TEST_CRASH="<route>|<step>" crashes the renderer
// of the page opened at that step of that route.
const TEST_CRASH = process.env.WRKR_TEST_CRASH?.split('|') ?? null;
// Interactions use reveal's own budget (REVEAL, owned by engine/flows) with a time ceiling per
// page state (--minutes, default 10); what is not acted on is listed.
const INTERACT = { ...REVEAL, minutes: Number(opt('minutes', 10)) };
// A whole-run deadline (--deadline, minutes): no route starts after it; those left are listed as not run.
const DEADLINE = opt('deadline') ? Date.now() + Number(opt('deadline')) * 60000 : Infinity;
// States revealed on any route: a menu in the shared layout is opened once, not on every route.
const seenStates = new Set();
// Layout regions acted on, likewise: a shared header's controls are acted on from the first route only (reveal.js covered).
const coveredRegions = new Map();
// Small-number fields probed per route.
const SMALL_PROBES = 4;
// Rounds of an endpoint risk on one route.
const ENDPOINT_ROUNDS = 3;
const DATA_BUDGET_MS = 20000;
// The route's root: the largest app component inside the main landmark other than
// main's own (the layout), by area. A render without it lost the route (an
// error page or a redirect); an empty list keeps it. keys: app components in main.
const share = (baseKeys, now) => (baseKeys?.length ? baseKeys.filter((k) => now.includes(k)).length / baseKeys.length : 1);
const mainKeys = (page) => page.evaluate(() => {
  const S = window.__wrkrCmp, main = document.querySelector('main,[role=main]') ?? document.body, out = new Set();
  const keyOf = (el) => S.keys[Number(el.getAttribute('data-wrkr-cmp'))];
  // (Main may hold a sidebar menu too, with no landmark of its own: the route's
  // content is the component other than main's own that covers the most of it.)
  const layout = main.hasAttribute('data-wrkr-cmp') ? keyOf(main) : null;
  const area = new Map();
  for (const el of main.querySelectorAll('[data-wrkr-cmp]')) {
    const k = keyOf(el);
    if (!k?.includes('#')) continue;
    out.add(k);
    const r = el.getBoundingClientRect();
    if (k !== layout) area.set(k, Math.max(area.get(k) ?? 0, r.width * r.height));
  }
  const root = [...area].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { keys: [...out], root };
});
const lost = (base, now) => (base?.root ? !now.keys.includes(base.root) : share(base?.keys, now.keys) < 0.5);
mkdirSync(outDir, { recursive: true });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

let browser = await chromium.launch();
// Each step of a route has a budget; a crashed page or a step past its budget ends the route (guard.js).
const MIN = 60000;
const STEP = { base: 6 * MIN, render: 4 * MIN, open: 2 * MIN };
const guard = new RouteGuard();
const resolver = new SourceResolver({ log });
const base = { storage };

async function open(url, config, { observer = false } = {}) {
  const context = await browser.newContext({ viewport, bypassCSP: true });
  await context.addInitScript(WORLD_SCRIPT, config);
  if (observer) await observe(context);
  const page = await context.newPage();
  guard.watch(page, context);
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForLoadState('load', { timeout: 20000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  // Data answered in the page (a service worker) does not hold network idle:
  // wait until data answers stop arriving and no progress bar shows (budget DATA_BUDGET_MS).
  await page.waitForFunction(() => {
    const W = window.__wrkrWorld, n = Object.values(W?.rec ?? {}).length + Object.keys(W?.applied ?? {}).length;
    const busy = [...document.querySelectorAll('[role=progressbar],[aria-busy=true]')].some((e) => e.getBoundingClientRect().width > 0);
    const t = performance.now();
    if (n !== W.__n) { W.__n = n; W.__at = t; }
    return n > 0 && !busy && t - W.__at > 1000;
  }, null, { timeout: DATA_BUDGET_MS, polling: 200 }).catch(() => {});
  await page.waitForTimeout(500);
  if (TEST_CRASH && url.endsWith(TEST_CRASH[0]) && guard.state === TEST_CRASH[1]) page.goto('chrome://crash').catch(() => {});
  return { page, context, close: () => context.close().catch(() => {}) };
}

const counts = (page) => page.evaluate(() => {
  const S = window.__wrkrCmp, c = {};
  for (const el of document.querySelectorAll('[data-wrkr-cmp]')) { const k = S.keys[Number(el.getAttribute('data-wrkr-cmp'))]; c[k] = (c[k] ?? 0) + 1; }
  return c;
});
const world = (page) => page.evaluate(() => window.__wrkrWorld ?? { rec: {}, applied: {} });

// Findings of a checked page, each with its owner component.
async function checked(page, reopenConfig, url, stateId, only = null) {
  await installPathRecorder(page);
  await page.evaluate(RECORD_OWNERS, [OWNER_FN, SITE_FN]);
  await check(page, only ? { only } : {});
  const raw = await collect(page, { reopen: async () => { const o = await open(url, reopenConfig); return { page: o.page, close: o.close }; } });
  if (!raw) return { findings: [], errors: ['page navigated away during the check'] };
  // Owners recorded when each finding was made; else (a finding made on an
  // element that was not connected) the element as it is now.
  const recorded = await page.evaluate(OWNERS_OF_FINDINGS);
  await markOwners(page, resolver);
  const now = await page.evaluate(([OWNER, SITE, n]) => {
    const owner = eval(OWNER), site = eval(SITE);
    return Array.from({ length: n }, (_, e) => { const el = document.querySelector(`[data-wrkr-e="${e}"]`); return el ? { ...owner(el), site: site(el) } : null; });
  }, [OWNER_FN, SITE_FN, raw.elements.length]);
  const owners = raw.elements.map((_, e) => recorded[e] ?? now[e]);
  const sites = await nameSites(page, resolver, owners.map((o) => o?.site ?? null));
  const rec = { key: `${url} @${stateId}`, url, state: { id: stateId } };
  const inst = pageInstances(raw, rec);
  // (An instance is its rule and element: the element by locator and markup.)
  const byE = new Map(raw.findings.map((f) => [`${f.rule}|${locatorOf(raw.elements[f.e])}|${raw.elements[f.e].excerpt}`, f.e]));
  return {
    findings: inst.map((f) => {
      const e = byE.get(`${f.rule}|${f.locator}|${f.evidence.excerpt}`);
      const o = owners[e] ?? { cmp: 'unattributed (element gone)', inst: 0, item: null };
      return { siteSegments: sites[e]?.owner === o.cmp ? sites[e].segments : null, fingerprint: f.fingerprint, group: f.group, rule: f.rule, kind: f.kind, sc: f.sc, locator: f.locator, tag: f.tag, evidence: { excerpt: f.evidence.excerpt }, cmp: o.cmp, inst: o.inst, item: o.item };
    }),
    errors: raw.checkErrors,
  };
}

// The accessible text of each instance of the components given (value shown only visually).
const instanceTexts = (page, keys) => page.evaluate(([keys]) => {
  const S = window.__wrkrCmp, out = {};
  for (const el of document.querySelectorAll('[data-wrkr-cmp]')) {
    const k = S.keys[Number(el.getAttribute('data-wrkr-cmp'))];
    if (!keys.includes(k)) continue;
    const parentSame = el.parentElement?.getAttribute('data-wrkr-inst') === el.getAttribute('data-wrkr-inst') && el.parentElement?.getAttribute('data-wrkr-cmp') === el.getAttribute('data-wrkr-cmp');
    if (parentSame) continue;
    const text = [el.innerText ?? '', ...[el, ...el.querySelectorAll('*')].flatMap((e) => ['aria-label', 'title', 'alt'].map((a) => e.getAttribute(a) ?? ''))].join(' ').replace(/\s+/g, ' ').trim();
    (out[k] ??= []).push(text);
  }
  return out;
}, [keys]);

const slug = (route) => route.replace(/^#?\/?/, '').replace(/[^\w-]+/g, '_') || 'root';
const result = { schema: 'wrkr-components/1', app, date: new Date().toISOString(), viewport, budget: INTERACT, routes: [] };
const triedPairs = new Set();
const save = () => writeFileSync(join(outDir, 'components.json'), JSON.stringify(result, null, 1));

for (const route of routes) {
  if (Date.now() > DEADLINE) { result.notRun = routes.slice(routes.indexOf(route)); log(`deadline: not run ${result.notRun.join(', ')}`); break; }
  const url = new URL(route, app).href;
  const name = slug(route);
  const t0 = Date.now();
  const R = { route, url, renders: [] };
  result.routes.push(R);
  log(`route ${route}`);
  guard.begin();
  try {
    await guard.run(async () => {
      // 1. Base: owners, structural groups, full check.
      guard.at('base', STEP.base);
      let o = await open(url, base);
      const owners = await markOwners(o.page, resolver);
      const groups = await structuralComponents(o.page);
      R.react = owners.react;
      R.instances = owners.instances;
      R.cmpKeys = owners.keys;
      R.files = owners.files;
      R.structural = groups;
      R.elements = await counts(o.page);
      R.mainKeys = await mainKeys(o.page);
      await o.page.screenshot({ path: join(outDir, `${name}-base.png`) });
      const baseCheck = await checked(o.page, base, url, 'base');
      R.rec = (await world(o.page)).rec;
      R.renders.push({ risk: 'base', findings: baseCheck.findings, errors: baseCheck.errors });
      await o.close();
      log(`  base: ${Object.keys(R.instances).length} owners, ${groups.length} structural groups, ${baseCheck.findings.length} findings`);

      // 2. Taint: field -> component, use.
      guard.at('taint', STEP.render);
      const plan = taintPlan(R.rec);
      o = await open(url, { ...base, taint: plan.taint });
      await markOwners(o.page, resolver);
      await structuralComponents(o.page);
      let hits = await hitsIn(o.page);
      // (A page still rendering shows no marker yet: one more look after it settles.)
      if (!hits.length) { await o.page.waitForTimeout(3000); hits = await hitsIn(o.page); }
      await o.page.screenshot({ path: join(outDir, `${name}-taint.png`) });
      const applied = (await world(o.page)).applied;
      log(`  taint: ${plan.fields.length} fields, applied ${JSON.stringify(applied)}, ${hits.length} markers found`);
      await o.close();
      R.taint = { fields: plan.fields.length, skipped: plan.skipped, applied, hits: hits.length };
      const uses = usesOf(hits, plan);

      // 3. Small numbers: a field whose value changes a component's structure.
      // Rendered with 0, the maximum, then 0 again: a component counts when the two
      // renders with 0 agree and the maximum differs (random data and loading timing differ too).
      // Only a component with the same instances in all three, whose own markup
      // changed, shows the value (a value that changes which records are listed is not shown by it).
      const probe = async (s, value) => {
        const x = await open(url, { ...base, set: { [s.endpoint]: { [s.path]: { value } } } });
        const own = await markOwners(x.page, resolver);
        const c = await counts(x.page);
        await x.close();
        return { c, i: own.instances };
      };
      for (const s of plan.small.slice(0, SMALL_PROBES)) {
        guard.at(`small number ${s.endpoint} ${s.path}`, 3 * STEP.render);
        // (A maximum of 0 or 1 seen is no test of "shows the number": 3 is tried.)
        const max = s.max >= 2 ? s.max : 3;
        const a = await probe(s, 0), b = await probe(s, max), a2 = await probe(s, 0);
        for (const k of Object.keys(b.c)) {
          if (!k.startsWith('src') && !k.includes('#')) continue;
          if (k.startsWith('lib:') || k.startsWith('unattributed') || k === 'page') continue;
          if (a.c[k] !== a2.c[k] || (a.c[k] ?? 0) === b.c[k]) continue;
          if (!a.i[k] || a.i[k] !== b.i[k] || a.i[k] !== a2.i[k]) continue;
          uses.push({ endpoint: s.endpoint, path: s.path, cmp: k, use: 'visual', repeated: false, n: b.c[k] - (a.c[k] ?? 0), max });
        }
      }
      R.small = plan.small;
      R.uses = uses;

      // 4. Risks: one checked render each, on the pairs not tried before.
      guard.at('control', STEP.render);
      const doneEndpoints = new Set();
      const pairs = applicable(uses.map((u) => ({ ...u, max: u.max })), R.rec);
      R.pairs = pairs.map(({ value, ...p }) => p);
      // Control: the risk renders' checks on unchanged data, so a finding that comes
      // and goes between renders is not taken for one a risky value caused.
      o = await open(url, base);
      await markOwners(o.page, resolver);
      const control = await checked(o.page, base, url, 'control', RISK_CHECKS);
      await o.close();
      R.renders.push({ risk: 'control', findings: control.findings, errors: control.errors });
      // (An endpoint answered empty or with an error can keep the page from asking
      // the others: those are tried in another round, up to ENDPOINT_ROUNDS.)
      const rounds = [...FIELD_RISKS.map((r) => [r, 0]), ...ENDPOINT_RISKS.flatMap((r) => Array.from({ length: ENDPOINT_ROUNDS }, (_, i) => [r, i]))];
      for (const [risk, round] of rounds) {
        const todo = pairs.filter((p) => p.risk === risk && !triedPairs.has(`${p.cmp}|${p.risk}|${p.field}`) && !doneEndpoints.has(`${risk}|${p.endpoint}`));
        if (!todo.length) continue;
        guard.at(`risk ${risk}${round ? ` round ${round + 1}` : ''}`, STEP.render);
        const config = { ...base, ...riskConfig(risk, todo) };
        o = await open(url, config);
        await markOwners(o.page, resolver);
        const c = await counts(o.page), inMain = await mainKeys(o.page);
        await o.page.screenshot({ path: join(outDir, `${name}-${risk}${round ? `-${round + 1}` : ''}.png`) });
        const w = await world(o.page);
        const extra = [];
        if (risk === 'visual-only') {
          const texts = await instanceTexts(o.page, [...new Set(todo.map((p) => p.cmp))]);
          for (const p of todo) {
            const ts = texts[p.cmp] ?? [];
            const missing = ts.filter((t) => !t.includes(String(p.value))).length;
            if (ts.length && missing) extra.push({ rule: 'wrkr-component/value-shown-only-visually', kind: 'fail', sc: ['1.1.1', '1.3.1'], cmp: p.cmp, field: p.field, detail: `${missing} of ${ts.length} instances show ${p.field.split(' ').pop()} = ${p.value} only as graphics: their accessible text does not contain "${p.value}"`, sample: ts[0]?.slice(0, 120) });
          }
        }
        const res = await checked(o.page, config, url, risk, RISK_CHECKS);
        await o.close();
        const tried = todo.filter((p) => (w.applied[p.endpoint] ?? 0) > 0);
        for (const p of tried) triedPairs.add(`${p.cmp}|${p.risk}|${p.field}`);
        if (RISKS[risk].endpoint) for (const p of tried) doneEndpoints.add(`${risk}|${p.endpoint}`);
        R.renders.push({
          risk, round, pairs: todo.length, tried: tried.map((p) => `${p.cmp}|${p.field}`), applied: w.applied,
          // A component that did not render with the value (hidden, or replaced by an error).
          gone: [...new Set(tried.map((p) => p.cmp))].filter((k) => !c[k]),
          findings: [...res.findings, ...extra], errors: res.errors,
        });
        log(`  ${risk}: ${tried.length}/${todo.length} pairs took effect, ${res.findings.length + extra.length} findings`);
        // A page that lost most of its components (an error page in place of the
        // route) with several answers changed: which answer alone does it.
        const endpoints = Object.keys(config.answer ?? {});
        if (endpoints.length > 1 && lost(R.mainKeys, inMain)) {
          R.narrowed ??= [];
          for (const ep of endpoints) {
            guard.at(`${risk} on ${ep} alone`, STEP.open);
            const one = { ...base, answer: { [ep]: config.answer[ep] } };
            const x = await open(url, one);
            await markOwners(x.page, resolver);
            const now = await mainKeys(x.page);
            const crash = lost(R.mainKeys, now);
            if (crash) await x.page.screenshot({ path: join(outDir, `${name}-${risk}-only-${ep.replace(/\W+/g, '_')}.png`) });
            await x.close();
            R.narrowed.push({ risk, round, endpoint: ep, crash, root: R.mainKeys.root, componentsLeft: Number(share(R.mainKeys.keys, now.keys).toFixed(2)) });
            log(`    ${risk} on ${ep} alone: ${crash ? `route lost (${R.mainKeys.root ?? 'most components'} gone)` : 'route kept'}`);
          }
          save();
        }
      }

      // 5. Interactions, attributed to the component of the control.
      if (interactions) {
        guard.at('interactions', (INTERACT.minutes + 5) * MIN);
        const r = await reveal(async () => { const x = await open(url, base, { observer: true }); x.page.once('close', () => x.close()); return { page: x.page }; }, { seen: seenStates, covered: coveredRegions, submit: 'world', budget: INTERACT, log: () => {} });
        guard.at('attributing controls', STEP.render);
        o = await open(url, base);
        await markOwners(o.page, resolver);
        await structuralComponents(o.page);
        const at = await o.page.evaluate(([OWNER, paths]) => { const owner = eval(OWNER); return paths.map((p) => { let el = null; try { el = document.querySelector(p); } catch {} return el ? owner(el) : null; }); }, [OWNER_FN, r.controls.map((c) => c.path)]);
        await o.close();
        // A control inside revealed content belongs to the component of the control that revealed it.
        // A control's kind: its component, action, and the repeated item group it
        // is in (24 poster links are one kind of control) or else its text.
        // Controls on a page a control navigated to belong to that page's route, not here.
        R.controls = r.controls.map((c, i) => ({ text: c.text, action: c.action, depth: c.depth, via: c.via, result: c.result, reason: c.reason ?? null, cmp: at[i]?.cmp ?? null, item: at[i]?.item ?? null, otherPage: /› (result )?page( ›|$)/.test(c.via) }));
        for (const c of R.controls) {
          if (!c.cmp && c.depth > 1) { const p = R.controls.find((x) => x.depth === 1 && c.via.includes(`"${x.text}`)); c.cmp = p?.cmp ?? 'unattributed'; c.item = p?.item ?? null; }
          c.cmp ??= 'unattributed';
          c.kind = `${c.cmp}|${c.action}|${c.depth}|${c.item ? `item ${c.item.split(':')[0]}` : c.text}`;
        }
        R.reach = r.reach;
        log(`  interactions: ${r.reach.found} found, ${r.reach.acted} acted on, ${r.reach.revealing} revealed`);
      }
    });
  } catch (e) {
    // (A crashed page or an overrun: the route is recorded with the step it was in.)
    if (e instanceof RouteAbort) R.aborted = { kind: e.kind, state: e.state };
    R.error = String(e.stack ?? e).split('\n').slice(0, 3).join(' | ');
    log(`  error: ${R.error}`);
  }
  await guard.closeAll();
  if (!browser.isConnected()) { log('  browser gone: relaunched'); browser = await chromium.launch(); }
  R.seconds = (Date.now() - t0) / 1000;
  save();
}

// Static inventory: every component in the app's source, reached or not.
const files = resolver.appSources();
result.sourceInventory = sourceInventory(files);
// Where fix/source.js maps each finding (a checkout given with --src, else the source map's sources).
let srcRoot = opt('src');
if (!srcRoot && files.size) {
  srcRoot = join(outDir, 'src-from-map');
  for (const [f, text] of files) { const p = join(srcRoot, f); mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text); }
}
if (srcRoot && existsSync(srcRoot)) {
  const index = new SourceIndex(srcRoot);
  for (const R of result.routes) for (const r of R.renders ?? []) for (const f of r.findings) {
    if (!f.evidence) continue;
    const l = index.locate(f);
    f.source = l.status === 'mapped' ? { status: 'mapped', rel: l.rel, line: l.line } : { status: l.status, candidates: (l.candidates ?? []).slice(0, 3).map((c) => `${c.rel}:${c.line}`) };
  }
  result.srcRoot = srcRoot;
}
// Where in its owner component each finding's element was written (site.js).
const declared = Object.assign({}, ...result.routes.map((R) => R.files ?? {}));
for (const R of result.routes) for (const r of R.renders ?? []) for (const f of r.findings) {
  f.site = f.siteSegments ? locateIn(f.siteSegments, declared, (file) => files.get(file)) : null;
}
save();
await browser.close();
log(`wrote ${join(outDir, 'components.json')}`);
