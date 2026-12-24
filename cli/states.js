// State provider: the hook where state exploration (engine/state/) plugs in.
//
// A provider returns, for one page URL, the states to check. Each state opens
// its own page in the given browser context and leaves it in that state:
//   { id, label, how, open: async (context) => ({ page, response }) }
// `id` must be stable across runs (it is part of the page key the delta
// store uses to decide what was re-checked); `how` says how the state was
// reached and is shown in the report as evidence.
//
// Providers that can be rebuilt in a worker thread (for checking states in
// parallel) carry `spec`: { module, name, args }, where module[name](...args)
// returns the same provider.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { openInWorld, structureOf, waitForIdle, plantedFor } from '../engine/state/render.js';
import { worldOfState } from '../engine/state/explore.js';
import { serverExplored } from './server-states.js';

// Budgets for loading a page (run time, not tuning): navigation to a parsed
// document, then the load event (third-party scripts on store pages can hold it
// for a minute; we proceed with what rendered), then waiting for the network to
// go quiet (pages that poll never do; we proceed).
const NAV_BUDGET_MS = 60000;
const LOAD_BUDGET_MS = 20000;
const QUIET_BUDGET_MS = 5000;

export async function loadPage(context, url) {
  const page = await context.newPage();
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_BUDGET_MS });
  await page.waitForLoadState('load', { timeout: LOAD_BUDGET_MS }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: QUIET_BUDGET_MS }).catch(() => {});
  return { page, response };
}

export const asLoaded = {
  name: 'as-loaded',
  async states(url) {
    return [{ id: 'initial', label: 'As loaded', how: `navigated to ${url}`, open: (context) => loadPage(context, url) }];
  },
};

// ---- Explored states (engine/state/explore.js) ----

const sha = (s) => createHash('sha256').update(s).digest('hex');
const valueAt = (body, path) => {
  let node = body;
  for (const k of path ? path.replace(/\[(\d+)\]/g, '.$1').split('.') : []) node = node?.[k];
  return node;
};
const quote = (v) => (typeof v === 'string' ? `"${v.length > 40 ? `${v.slice(0, 40)}…` : v}"` : JSON.stringify(v));

// What a kept state is, in words, from the variant the explorer applied.
// class: signed out | signed in | error | loading | empty | many items |
// long text | edge value (null, absent object, other alternative values) |
// page error (the page threw, whatever data it was given: its findings are
// findings of an error state, not of the page as people normally see it).
export function describeState(report, s) {
  const d = describeData(report, s);
  if (!s.threw?.length) return d;
  return { cls: 'page error', variant: d.variant, how: `${d.how}; the page threw: ${s.threw[0].slice(0, 160)}` };
}

// Where the data came from: the engine's synthesized answers, and requests
// something in the browser answered first (an in-browser mock such as MSW).
const dataSource = (report) => {
  const inBrowser = report.data?.answeredInBrowser?.length ?? 0;
  const synthesized = report.data?.synthesized?.length ?? null;
  const sw = report.data?.serviceWorkers?.[0];
  if (!inBrowser) return 'every data request answered 200 with data synthesized from what the app reads';
  if (!synthesized) return `data from the app's own in-browser mock (service worker ${sw ?? 'unknown'}), not synthesized`;
  return `${synthesized} data endpoints answered with synthesized data; ${inBrowser} answered by the app's own in-browser mock (service worker ${sw ?? 'unknown'})`;
};

function describeData(report, s) {
  const who = s.auth ? 'signed in' : 'signed out';
  const login = s.auth ? `stored login (${(s.world.storage ?? []).map((k) => k.replace(':', ' ')).join(', ')}) holds a value` : 'nothing stored (no login)';
  if (!s.variant) return { cls: who, variant: 'base', how: `${dataSource(report)}; ${login}` };
  const storage = s.endpoint.startsWith('storage:');
  const what = storage ? `the stored login (${s.endpoint.slice('storage:'.length).replace(':', ' ')})` : s.endpoint;
  // (A stored-login variant already says what is stored.)
  const tail = storage ? '' : `; ${login}`;
  if (s.data === 'pending') return { cls: 'loading', variant: s.variant, how: `${what} never answered (request held open: the loading state)${tail}` };
  const m = s.variant.match(/^error (\d+)$/);
  if (m) return { cls: 'error', variant: s.variant, how: `${what} answered ${m[1]}${tail}` };
  const body = report.bodies[s.data.body];
  const [, path, change] = s.variant.match(/^(\S*) (.*)$/) ?? [null, '', s.variant];
  const field = path === 'root' ? 'the whole body' : path;
  const holds = storage ? `${what} holds` : `${what} answered 200 with`;
  const v = valueAt(body, path === 'root' ? '' : path);
  if (change === 'empty') return { cls: Array.isArray(v) ? 'empty' : 'edge value', variant: s.variant, how: `${holds} ${field} = ${Array.isArray(v) ? '[] (an empty list)' : '"" (empty text)'}${tail}` };
  if (/^x\d+$/.test(change)) return { cls: 'many items', variant: s.variant, how: `${holds} ${field} as a list of ${change.slice(1)} items${tail}` };
  if (change === 'long') return { cls: 'long text', variant: s.variant, how: `${holds} ${field} = its synthesized text repeated 30 times (${String(v).length} characters)${tail}` };
  if (change === 'null') return { cls: 'edge value', variant: s.variant, how: `${holds} ${field} = null${tail}` };
  if (change === 'long ago' || change === 'future') return { cls: 'edge value', variant: s.variant, how: `${holds} ${field} = ${quote(v)} (a date ${change === 'future' ? 'in the future' : 'long ago'})${tail}` };
  return { cls: 'edge value', variant: s.variant, how: `${holds} ${field} = ${quote(v)}${tail}` };
}

// A world explored on one host, for the app served on another: the app's own
// API is keyed by host ("GET localhost:5173/api/me", render.js endpointOf), so
// those keys move with it; another host's API, stored logins and decoded
// payloads keep theirs.
export function rebaseWorld(world, from, to) {
  if (from === to) return world;
  const move = (k) => (typeof k === 'string' ? k.replace(/^(\S+ )([^/\s#]+)/, (m, verb, host) => (host === from ? verb + to : m)) : k);
  const o = world.override;
  return {
    ...world,
    bodies: Object.fromEntries(Object.entries(world.bodies).map(([k, v]) => [move(k), v])),
    override: o && { ...o, ...(o.endpoint && { endpoint: move(o.endpoint) }), ...(o.key && { key: move(o.key) }) },
  };
}

// Stable id: route + the world's content (bodies by content hash).
export const stateId = (s) => `s${sha(JSON.stringify([s.route, s.world.storage, s.world.override, Object.entries(s.world.bodies).sort()])).slice(0, 12)}`;

// Settling a replay. Idle is not enough: it counts the page's requests, and
// react-admin's demo is idle on "Loading..." while its mock service worker
// starts (RESULTS-reach.md). The page is the state once it shows the structure
// the explorer recorded, or one an earlier open of the state settled to (an
// app that makes up its data each session: react-admin's orders are new rows
// every time, and its structure with them). Failing both, the page that stays
// the same for STABLE_MS (or is still changing after SETTLE_MS) and shows most
// of the words the explorer saw, with no loading indicator the explored state
// did not have (aria-busy, a progress bar, the word "loading"), is the state:
// most words alone could be another screen in the same chrome. Anything else is
// a replay mismatch, which is not checked. `rule` says which rule matched.
const SETTLE_MS = 10000;
const STABLE_MS = 3000;
const SETTLE_POLL_MS = 250;
const RESEMBLES = 0.6;

// Loading indicators a page shows: aria-busy, a progress bar, "loading" in its text.
const LOADING = () => {
  const shown = (e) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
  const out = [];
  if ([...document.querySelectorAll('[aria-busy="true"]')].some(shown)) out.push('aria-busy');
  if ([...document.querySelectorAll('[role="progressbar"], progress')].some(shown)) out.push('progress bar');
  if (/\bloading\b/i.test(document.body?.innerText ?? '')) out.push('"loading"');
  return out;
};

const wordsOf = (text) => new Set((text ?? '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);

export async function settle(page, s, settled) {
  const t0 = Date.now();
  let last = null, since = t0;
  for (;;) {
    const { signature } = await structureOf(page, s.route);
    if (signature === s.signature) return { sameStructure: true, rule: 'explored', settled: 'explored structure', settleMs: Date.now() - t0 };
    if (settled.has(signature)) return { sameStructure: false, rule: 'earlier open', settled: 'structure of an earlier open', settleMs: Date.now() - t0 };
    if (signature !== last) { last = signature; since = Date.now(); }
    if (Date.now() - since >= STABLE_MS || Date.now() - t0 >= SETTLE_MS) break;
    await page.waitForTimeout(SETTLE_POLL_MS);
  }
  const saved = wordsOf(s.text);
  const shown = wordsOf(await page.evaluate(() => document.body?.innerText ?? '').catch(() => ''));
  const share = saved.size ? [...saved].filter((w) => shown.has(w)).length / saved.size : shown.size ? 0 : 1;
  const stable = Date.now() - since >= STABLE_MS;
  // (The explored state may be a loading state itself: its own indicators don't count.)
  const loading = s.world?.override?.pending ? [] : (await page.evaluate(LOADING).catch(() => [])).filter((x) => !(x === '"loading"' && saved.has('loading')));
  // (A page that never stops changing, a carousel, is judged by its words alone.)
  if (share >= RESEMBLES && !loading.length) {
    settled.add(last);
    return { sameStructure: false, rule: 'words', settled: `another structure, ${Math.round(share * 100)}% of the explored words`, settleMs: Date.now() - t0 };
  }
  return {
    sameStructure: false, mismatch: true, rule: 'mismatch', settleMs: Date.now() - t0,
    why: `${stable ? 'settled' : `still changing after ${SETTLE_MS / 1000} s`} on another structure showing ${Math.round(share * 100)}% of the explored words${loading.length ? ` and a loading indicator (${loading.join(', ')})` : ''}: ${[...shown].slice(0, 8).join(' ') || '(no text)'}`,
  };
}

// One state per kept state of an exploration (states.json, or its path).
// open() applies the state's world to the context (engine/state/render.js
// applyWorld: the same code the explorer rendered it with), opens the route
// and waits for idle the way the explorer does. It also says whether the
// page reached the same accessibility structure the explorer recorded.
// `app`: the same app served elsewhere (fix/: a rebuilt copy on a port of its
// own). Its states open there, in their worlds moved with it (rebaseWorld);
// their ids stay those of the exploration.
export function explored(reportOrPath, { app = null } = {}) {
  const report = typeof reportOrPath === 'string' ? JSON.parse(readFileSync(reportOrPath, 'utf8')) : reportOrPath;
  // A server app explored from its repository (engine/state/server-explore.mjs).
  if (report.kind === 'server') return serverExplored(typeof reportOrPath === 'string' ? reportOrPath : report);
  const origin = new URL(app ?? report.app).origin;
  const fromHost = new URL(report.app).host, toHost = new URL(origin).host;
  const urlOf = (route) => new URL(origin + route).href;
  // A client route on a host with no SPA fallback (Angular's demo on GitHub
  // Pages) answers a cold load with the host's 404 page; the explorer reached it
  // by booting at the app's entry and navigating in-page (render.js clientNav,
  // not saved in states.json). So does the replay, when the cold load failed and
  // is not the explored structure. Returns { idle } after the in-page
  // navigation, or undefined when the cold load stands.
  const boot = new URL(report.app).pathname;
  const clientRoute = async (page, response, s, world) => {
    if (!(response?.status() >= 400) || s.route === boot || s.route.includes('#') || world.serverData) return undefined;
    if ((await structureOf(page, s.route)).signature === s.signature) return undefined;
    await page.goto(origin + boot, { waitUntil: 'load' });
    await waitForIdle(page, world);
    await page.evaluate((href) => { history.pushState({}, '', href); window.dispatchEvent(new PopStateEvent('popstate', { state: {} })); }, origin + s.route).catch(() => {});
    return { idle: await waitForIdle(page, world) };
  };
  // What an action can leave for the next open: the origin's local storage,
  // IndexedDB, Cache Storage, file systems and cookies (the world's own cookies
  // are set again). Service workers are kept (reopen above).
  const clearOrigin = async (page, context, world) => {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'cookies,file_systems,indexeddb,local_storage,shader_cache,websql,cache_storage' });
    await cdp.detach().catch(() => {});
    await context.clearCookies();
    const { cookies } = plantedFor(world, origin);
    if (cookies.length) await context.addCookies(cookies);
  };
  // Structures each state's opens settled to in this run (settle below).
  const settled = {};
  const all = report.states.map((s) => {
    const d = describeState(report, s);
    const world = rebaseWorld(worldOfState(report, s), fromHost, toHost);
    return {
      id: stateId(s),
      explored: s.id,
      route: s.route,
      url: urlOf(s.route),
      cls: d.cls,
      label: `${s.route} · ${s.auth ? 'signed in' : 'signed out'} · ${d.variant === 'base' ? 'base' : `${s.endpoint.replace(/^\w+ [^/]+/, '')} ${d.variant}`}`,
      how: d.how,
      async open(context) {
        const { page, response, idle: coldIdle } = await openInWorld(context, origin, s.route, world);
        page.on('dialog', (x) => x.dismiss().catch(() => {}));
        const nav = await clientRoute(page, response, s, world);
        return { page, response, replay: { idle: nav?.idle ?? coldIdle, ...(nav && { via: `booted at ${boot}, then navigated in-page` }), ...(await settle(page, s, settled[s.id] ??= new Set())) } };
      },
      // Opened again in a context open() already gave this state's world (its
      // pages closed): what an action stored is cleared first, as the session
      // renderer clears it between states (engine/state/live.js), and a new
      // page has a new document, memory and session storage. The service
      // worker stays: it is the app's code, not data (react-admin's mock),
      // and starting it is most of a cold open there. WRKR_REOPEN=warm.
      // (Not for server data worlds: they boot, then navigate, in open().)
      reopen: world.serverData ? undefined : async (context) => {
        const page = await context.newPage();
        await clearOrigin(page, context, world);
        const response = await page.goto(urlOf(s.route), { waitUntil: 'load', timeout: 30000 }).catch(() => null);
        const idle = await waitForIdle(page, world);
        page.on('dialog', (x) => x.dismiss().catch(() => {}));
        const nav = await clientRoute(page, response, s, world);
        return { page, response, replay: { idle: nav?.idle ?? idle, warm: true, ...(nav && { via: `booted at ${boot}, then navigated in-page` }), ...(await settle(page, s, settled[s.id] ??= new Set())) } };
      },
    };
  });
  return {
    name: 'explored',
    spec: typeof reportOrPath === 'string' ? { module: import.meta.url, name: 'explored', args: [reportOrPath, { app }] } : null,
    report,
    // Page URLs in the order the explorer reached their routes.
    urls: () => [...new Set(all.map((s) => s.url))],
    all,
    async states(url) { return all.filter((s) => s.url === new URL(url).href); },
  };
}
