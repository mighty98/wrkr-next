// Live sessions (the default; WRKR_RENDERER=cold: off): one running page per route and
// login, its world swapped in place between states, instead of a new
// browser context and a cold load for every render.
//
// A session boots once, at a page away from its route (the app's start page
// for a client-only route or a server-data world, else a path no route
// matches, which still boots the app). A state is then:
//   1. set the world: the context's request handler reads the session's
//      world at each request (render.js applyWorld live), so swapping it is
//      an assignment; the probe's records are cleared;
//   2. navigate client-side away and back, with the app's own router, so the
//      route mounts again and asks for its data;
//   3. the engine holds every data answer. LOADING is measured while they are
//      held; they are then released one at a time, and each change of the
//      accessibility structure on the way is a PARTIAL state; SETTLED is the
//      last answer applied and the page's work drained.
// Timers and frames run on Playwright's clock, paused from the start, and are
// run forward (clock.runFor) instead of waited for; requests, script loads
// and channel messages are counted (probe.js, the page's request events), so
// drained is one observation of nothing pending: never a quiet spell by the
// wall clock.
//
// What a cold load of the same world would hold that a swap can't:
//   - data the app loaded while it booted (a store filled once): the bodies
//     of every endpoint the boot asked for, the stored login, cookies and
//     encoded payloads are the session's boot key; a world with another boot
//     key boots the session again (a new context, the app's files from
//     memory);
//   - data a route keeps between visits (a query cache that doesn't fetch
//     again): a body the page was given before that differs in this world,
//     and that this state didn't ask for again, is stale; the state is then
//     loaded cold (logged with its reason);
//   - anything else: the first swaps of each route and login are checked
//     against a cold load (text, structure, errors, page throws); one that
//     differs sends that route and login to cold loads for the rest of the
//     run (logged with its reason).
// Coverage is read per state on one page (Profiler.takePreciseCoverage resets
// the counts it reports): a state's code is the boot's plus its own.
import { createHash, randomUUID } from 'node:crypto';
import { applyWorld, structureOf, postWorld, plantedFor, plantedPath, CONTEXT } from './render.js';
import { clientNavigate, bootFor } from './serverdata.js';

// The default renderer; WRKR_RENDERER=cold renders every state in a fresh context.
export const LIVE = (process.env.WRKR_RENDERER ?? 'session') !== 'cold';
// WRKR_RENDERER=hybrid: sessions, except worlds whose server data is mocked
// (SvelteKit, Next Pages, Nuxt: serverdata.js), rendered cold. (A session
// answers a layout's server data once, as it starts: a swap doesn't learn
// what the page reads of it, and signed in SvelteKit's /profile went to
// /profile/@undefined. Cold, every render answers it.)
export const COLD_SERVER_DATA = process.env.WRKR_RENDERER === 'hybrid';
// Swaps of each route and login checked against a cold load.
const VERIFY = Number(process.env.WRKR_SESSION_VERIFY ?? 3);
// Every swap of a structure no swap had before is checked too (WRKR_SESSION_VERIFY_NEW=0: not).
const VERIFY_NEW = process.env.WRKR_SESSION_VERIFY_NEW !== '0' && VERIFY > 0;
const NEW_CHECKS = 20, NEW_SAMPLE = 5;
// Booted again in place (WRKR_SESSION_IN_PLACE=0: in a new context each time).
const IN_PLACE = process.env.WRKR_SESSION_IN_PLACE !== '0';
// Sessions kept open at once (each is a page: about 100-150 MB).
const MAX_SESSIONS = Number(process.env.WRKR_SESSIONS ?? 4);
const LOAD_TIMEOUT_MS = 30000;
// A session's question to its page, answered in this long or the page is stuck (Session.#ev).
const EVAL_MS = 10000;
// A held answer released, settled in this long or left (Session.state).
const RELEASE_MS = 5000;
// A picture of a session's page, at most this long (Session.shot).
const SHOT_MS = 5000;
// Run-time ceilings of one drain: clock time run forward, and real time for
// requests and scripts the page is still receiving.
const CLOCK_CEILING_MS = 10000;
const REAL_CEILING_MS = 10000;
const CLOCK_STEP_MS = 1000;
const IO_PAUSE_MS = 4;
const IO_STALL_MS = 20, STALL_STEP_MS = 100;
// Route announcers: SvelteKit, Next (app and pages), Nuxt, Gatsby.
const ANNOUNCERS = '#svelte-announcer, next-route-announcer, #__next-route-announcer__, .nuxt-route-announcer, #gatsby-announcer';
// Where a session waits between states: no route of any app.
const AWAY = '__wrkr-away';

const sha = (s) => createHash('sha1').update(s).digest('hex');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// Records the probe keeps per page, cleared between states.
const CLEAR_PROBE = () => {
  const S = window.__wrkrState;
  if (!S) return;
  for (const k of ['missing', 'touched', 'unknownReads', 'copied', 'storage', 'encoded']) S[k].clear();
  S.printedUnknowns?.clear();
  S.errors.length = 0;
  S.thrown.length = 0;
  S.storageLayers = {};
};
// The same records, read out (the boot's, merged into every state).
const READ_PROBE = () => {
  const S = window.__wrkrState;
  const dump = (m) => [...m].map(([entry, callers]) => [entry, [...callers]]);
  return S ? {
    missing: dump(S.missing), touched: dump(S.touched), unknownReads: dump(S.unknownReads), copied: dump(S.copied), printedUnknowns: [...(S.printedUnknowns ?? [])],
    storage: [...S.storage], storageLayers: structuredClone(S.storageLayers), errors: [...S.errors], thrown: [...S.thrown], thrownAt: [...(S.thrownAt ?? [])],
    encoded: [...S.encoded], sentinels: Object.fromEntries(S.sentinels ?? []), requested: [...(S.requested ?? [])], cloned: { ...(S.cloned ?? {}) },
  } : null;
};
// A service worker of the page's is installing, waiting, or active and not
// yet controlling the page.
const SW_SETTLING = async () => {
  if (!navigator.serviceWorker) return false;
  const regs = await navigator.serviceWorker.getRegistrations();
  return regs.some((r) => r.installing || r.waiting || (r.active && !navigator.serviceWorker.controller && r.active.state !== 'redundant'));
};
const EMPTY_BASE = { missing: [], touched: [], unknownReads: [], copied: [], storage: [], storageLayers: {}, errors: [], thrown: [], encoded: [], sentinels: {}, requested: [] };

// Navigate with the app's own router: SvelteKit, Next and Nuxt through
// theirs (serverdata.js), any other through the History API, which every
// history router (React Router, Vue Router, Angular) follows on popstate.
const channelOf = (page) => page.evaluate(() => (Object.keys(window).some((k) => k.startsWith('__sveltekit')) || document.querySelector('[data-sveltekit-hydrate], script[data-sveltekit-fetched]') ? 'sveltekit'
  : window.next?.router ? 'next-pages' : document.querySelector('#__nuxt')?.__vue_app__ ? 'nuxt' : null)).catch(() => null);
// SvelteKit keeps its layouts' data across a client navigation (the signed-
// in user, loaded once): a cold load has them fresh. Navigated with all its
// loads run again, through its own forms helper: applyAction of a redirect
// result is goto(location, { invalidateAll: true }), found among the app's
// client modules (already loaded: importing them runs nothing).
async function frameworkNavigate(page, channel, href) {
  if (channel === 'sveltekit' && (await page.evaluate(async (href) => {
    if (window.__wrkrRedirect === undefined) {
      window.__wrkrRedirect = null;
      for (const u of performance.getEntriesByType('resource').map((e) => e.name).filter((u) => /\/_app\/immutable\/.*\.js$/.test(u))) {
        let mod;
        try { mod = await import(u); } catch { continue; }
        const f = Object.values(mod).find((v) => typeof v === 'function' && /type===?"redirect"/.test(String(v)) && /invalidateAll:!0/.test(String(v)));
        if (f) { window.__wrkrRedirect = f; break; }
      }
    }
    if (!window.__wrkrRedirect) return false;
    // (Not awaited: its loads may wait on the paused clock; drained after.)
    window.__wrkrRedirect({ type: 'redirect', location: href }).catch(() => {});
    return true;
  }, href).catch(() => false))) return;
  return clientNavigate(page, channel, href);
}
async function navigateTo(page, href) {
  const channel = await channelOf(page);
  if (channel) return frameworkNavigate(page, channel, href);
  // (A hash router follows hashchange, which pushState doesn't fire: told
  // too. Vue Router keeps its own position in history.state and doesn't
  // follow a popstate it didn't push: pushed through it.)
  return page.evaluate((h) => {
    const vue = [...document.querySelectorAll('[data-v-app]')].map((e) => e.__vue_app__?.config?.globalProperties?.$router).find(Boolean);
    if (vue) {
      const u = new URL(h), base = vue.options.history.base ?? '';
      const path = base.includes('#') ? u.hash.slice(1) || '/' : (u.pathname.startsWith(base) ? u.pathname.slice(base.length) || '/' : u.pathname) + u.search + u.hash;
      // (Not awaited: its guards may wait on the paused clock; drained after.)
      vue.push(path).catch(() => {});
      return;
    }
    const from = location.href;
    history.pushState({}, '', h);
    window.dispatchEvent(new PopStateEvent('popstate', { state: {} }));
    if (new URL(from).hash !== location.hash) window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL: from, newURL: location.href }));
  }, href).catch(() => {});
}

class Session {
  constructor(owner, route) {
    this.owner = owner;
    this.r = owner.r;
    this.route = route;
    this.bootKey = null;
    this.busy = false;
    this.used = 0;
    this.states = 0;
  }

  get origin() { return this.r.origin; }

  // Where the session waits between states: the start page a server-data
  // world is reached from anyway, else a path no route matches (in the hash
  // for a hash router).
  awayFor(world) {
    if (world.serverData) return world.serverData.boot === this.route ? world.serverData.boot.replace(/[^/]*$/, '') + AWAY : world.serverData.boot;
    if (this.r.boot.includes('#/') || this.route.includes('#/')) return `${this.r.boot.split('#')[0]}#/${AWAY}`;
    return `/${AWAY}`;
  }
  // Where it boots, the first of these that runs the app's code (learned
  // once per run): the waiting page itself (a host that serves the app on
  // any path); the start page with a hash no route matches (the document
  // the app boots from, wherever its routes are); the route, where a cold
  // render loads it (its first world's code and reads then count in every
  // state of the session).
  bootUrlsFor(world) {
    if (world.serverData) return [this.away];
    return [...new Set([this.away, `${this.r.boot.split('#')[0]}#/${AWAY}`, this.r.clientNav.has(this.route) ? this.r.boot : this.route])];
  }

  async close() {
    const c = this.context;
    this.context = null;
    if (c) await c.close().catch(() => {});
  }

  // A fresh context booted in `world`, waiting away from the route.
  async boot(world, tries = 0) {
    // In place when it booted here before: the same page loads its start
    // again (a new document, the same context and compiled code).
    if (IN_PLACE && !tries && this.context && this.page && !this.page.isClosed() && this.bootUrl) return this.#again(world);
    const timing = this.owner.stats.timing;
    let tm = Date.now();
    const lap = (k) => { const now = Date.now(); timing[k] = (timing[k] ?? 0) + now - tm; tm = now; this.lastLap = `${k} at ${new Date(now).toISOString().slice(11, 19)}`; };
    await this.close();
    this.planted = null;
    lap('boot.close');
    this.owner.stats.boots++;
    const t0 = Date.now();
    const context = this.context = await (await this.r._browser()).newContext(CONTEXT);
    // (The clock before the probe: the probe counts the clock's timers.)
    await context.clock.install();
    // (On the paused clock, Date.now and performance.now don't move, and a
    // loop that runs until some time has passed (a scheduler's time slice, a
    // busy wait) never ends: the page stops answering. Each read moves them
    // on 0.05 ms, the same in every run; timers don't fire, as the clock's
    // own time stays.)
    await context.addInitScript(() => {
      let reads = 0;
      const pnow = performance.now.bind(performance), dnow = Date.now;
      performance.now = () => pnow() + ++reads * 0.05;
      Date.now = () => dnow() + Math.floor(++reads * 0.05);
    });
    // (Idle callbacks are pending work on this fake clock: probe.js.)
    await context.addInitScript(() => { window.__wrkrCountIdle = true; });
    // Requests never answered (a loading variant): pending in the page for
    // good, unless the app gives up on them.
    const never = this.never = new Set();
    this.live = { world, tags: null, hold: null, never: (q, endpoint) => { never.add(q); this.asked.add(endpoint); this.served.set(endpoint, this.owner.bodyHash(this.live.world, endpoint)); } };
    this.held = [];
    this.holding = false;
    this.asked = new Set();
    this.served = new Map();
    // Every data answer passes here: what the page was given is noted (the
    // stale-data check), and while holding, the engine sends it later.
    // (Only an endpoint's first ask of a state is held: a page that asks
    // again on every answer (a retry, a poll) refilled the held answers for
    // good, and the state never settled: a Mealie run sat on /login for its
    // whole budget. No loading state waits on a second answer.)
    this.live.hold = (endpoint, answer) => {
      const again = this.asked.has(endpoint);
      this.asked.add(endpoint);
      this.served.set(endpoint, this.owner.bodyHash(this.live.world, endpoint));
      if (!this.holding || again) return answer().catch(() => {});
      this.held.push(answer);
      return undefined;
    };
    this.applied = await applyWorld(context, this.origin, world, { asset: (r) => this.r._asset(r), live: this.live });
    lap('boot.context');
    const page = this.page = await context.newPage();
    await page.clock.pauseAt(Date.now() + 1000);
    // A full navigation the app starts itself (location.href = ...) would
    // replace the document: answered "No Content", its target one of the
    // state's links (as render.js does).
    this.departed = [];
    let loaded = false;
    await page.route('**/*', (r) => {
      const q = r.request();
      if (q.isNavigationRequest() && q.frame() === page.mainFrame()) {
        if (!loaded || this.navigating) { loaded = true; this.navigating = false; return this.planted ? this.#plant(r) : r.fallback(); }
        this.departed.push(q.url());
        return r.fulfill({ status: 204, body: '' });
      }
      return r.fallback();
    });
    this.documents = new Set();
    this.inflight = { scripts: 0 };
    const scriptDone = (q) => { if (q.resourceType() === 'script') this.inflight.scripts = Math.max(0, this.inflight.scripts - 1); };
    page.on('request', (q) => { if (q.resourceType() === 'document') this.documents.add(q.url()); if (q.resourceType() === 'script') this.inflight.scripts++; });
    page.on('requestfinished', scriptDone);
    page.on('requestfailed', (q) => { scriptDone(q); never.delete(q); });
    // Coverage per state: precise counts, reset by every take.
    const cdp = this.cdp = await context.newCDPSession(page);
    this.scripts = new Map();
    cdp.on('Debugger.scriptParsed', (e) => { if (e.url) this.scripts.set(e.scriptId, { url: e.url, source: null }); });
    await cdp.send('Debugger.enable');
    // (Enabled for the scripts it parses, not to stop in them: a debugger
    // statement in the app, or a pause on an exception, would hold the page
    // for good, every evaluate in it waiting: a Mealie render hung after its
    // partial state's structure until the render ceiling.)
    await cdp.send('Debugger.setSkipAllPauses', { skip: true }).catch(() => {});
    cdp.on('Debugger.paused', () => cdp.send('Debugger.resume').catch(() => {}));
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    this.away = this.awayFor(world);
    const urls = this.bootUrlsFor(world);
    const known = this.owner.bootsAt.get(urls.join(' '));
    const bootUrl = urls[known ?? tries];
    lap('boot.page');
    let ok = await page.goto(this.origin + bootUrl, { waitUntil: 'load', timeout: LOAD_TIMEOUT_MS }).then(() => true, () => false);
    lap('boot.goto');
    ok = (await this.drain(false)) && ok;
    lap('boot.drain');
    this.bootCoverage = await this.take();
    lap('boot.take');
    // (Sessions booting at once each try, until one has seen where it boots.)
    if (known === undefined && tries < urls.length - 1) {
      if (!this.bootCoverage.some((s) => !this.documents.has(s.url) && s.functions.some((f) => f.ranges[0]?.count > 0))) {
        this.owner.stats.boots--;
        return this.boot(world, tries + 1);
      }
      if (!this.owner.bootsAt.has(urls.join(' '))) this.owner.log(`    live: sessions of ${this.route} boot at ${bootUrl}`);
      this.owner.bootsAt.set(urls.join(' '), tries);
    }
    return this.#booted(world, bootUrl, ok, t0);
  }

  // Booted again in place, in `world`: the origin's storage, cookies,
  // IndexedDB, caches and service workers cleared, the world's planted
  // values written into the document before the app's scripts. (Booted
  // afresh where they didn't reach the page: a policy against inline
  // scripts.)
  async #again(world) {
    const timing = this.owner.stats.timing;
    let tm = Date.now();
    const lap = (k) => { const now = Date.now(); timing[k] = (timing[k] ?? 0) + now - tm; tm = now; this.lastLap = `${k} at ${new Date(now).toISOString().slice(11, 19)}`; };
    const { page } = this;
    this.owner.stats.boots++;
    this.owner.stats.inPlace++;
    const t0 = Date.now();
    this.live.world = world;
    this.held.length = 0;
    this.never.clear();
    this.asked = new Set();
    this.served = new Map();
    this.holding = false;
    this.departed.length = 0;
    const planted = plantedFor(world, this.origin);
    await this.cdp.send('Storage.clearDataForOrigin', { origin: this.origin, storageTypes: 'all' }).catch(() => {});
    await this.context.clearCookies().catch(() => {});
    if (planted.cookies.length) await this.context.addCookies(planted.cookies).catch(() => {});
    this.applied.reset();
    this.planted = planted.globals;
    this.navigating = true;
    lap('again.reset');
    // (Reloaded at the boot address: a goto that only changes the hash
    // wouldn't load the document again.)
    await page.evaluate((u) => history.replaceState(null, '', u), this.origin + this.bootUrl).catch(() => {});
    let ok = await page.reload({ waitUntil: 'load', timeout: LOAD_TIMEOUT_MS }).then(() => true, () => false);
    lap('again.goto');
    ok = (await this.drain(false)) && ok;
    lap('again.drain');
    this.bootCoverage = await this.take();
    lap('again.take');
    const want = JSON.stringify(Object.keys(planted.globals).map((k) => planted.globals[k] ?? null));
    const got = await page.evaluate((keys) => JSON.stringify(keys.map((k) => window[k] ?? null)), Object.keys(planted.globals)).catch(() => null);
    if (got !== want) {
      this.owner.stats.boots--;
      this.owner.stats.inPlace--;
      this.owner.stats.inPlaceRefused++;
      await this.close();
      this.page = null;
      return this.boot(world);
    }
    return this.#booted(world, this.bootUrl, ok, t0);
  }

  // The document of a boot in place, with the world's planted values set
  // first thing in its head.
  async #plant(r) {
    const res = await r.fetch({ maxRedirects: 0 }).catch(() => null);
    if (!res || !/html/.test(res.headers()['content-type'] ?? '')) return res ? r.fulfill({ response: res }) : r.fallback();
    const tag = `<script>Object.assign(window, ${JSON.stringify(this.planted).replace(/</g, '\\u003c')})</script>`;
    const html = await res.text();
    return r.fulfill({ response: res, body: /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (h) => h + tag) : tag + html });
  }

  // What every boot records once the app is up.
  async #booted(world, bootUrl, ok, t0) {
    const { page } = this;
    this.bootUrl = bootUrl;
    this.bootReads = (await page.evaluate(READ_PROBE).catch(() => null)) ?? EMPTY_BASE;
    this.bootSeen = new Set(this.applied.seen);
    this.bootNumbers = structuredClone(Object.fromEntries(Object.entries(this.applied.numbers).map(([k, v]) => [k, [...v]])));
    this.bootNodes = new Set(this.applied.nodes);
    // (What the page requested and the engine answered, over the session:
    // a request the app made late in its boot lands in no state's records.)
    this.routedEver = new Set(this.applied.routed);
    // Endpoints the boot asked for: their data may be held by the app for
    // the session, so they are part of its boot key, less those the route
    // asks for again when it mounts (known after its first state).
    this.bootWorld = world;
    this.bootEndpoints = [...this.applied.seen].sort();
    this.keyEndpoints = this.bootEndpoints;
    this.bootKey = this.owner.bootKeyOf(world, this.keyEndpoints);
    // (Booted at a waiting page, the session waits there: the start page
    // with a hash no route matches, for an app that routes in its hash.)
    if (bootUrl.endsWith(AWAY)) this.away = bootUrl;
    // (These routers load a path none of their routes match from the
    // server, a document navigation: they wait on a page of the app's
    // instead, the start page, else the home page; a server-data world
    // too, once booted at its page that doesn't exist.)
    this.channel = await channelOf(page);
    if (!this.away.includes('#') && this.channel) {
      const start = this.r.boot.split('#')[0];
      this.away = this.route !== start ? start : this.route !== '/' ? '/' : world.serverData?.boot ?? bootFor(this.route, start);
    }
    this.onRoute = bootUrl !== this.away;
    this.owner.stats.bootMs += Date.now() - t0;
    return ok;
  }

  // A picture of the page as it is, from the compositor (CDP), not
  // page.screenshot(): that waits for an animation frame, which the
  // session's paused clock may never give (a Mealie render hung after its
  // partial state's structure until the render ceiling). Null past SHOT_MS.
  async shot() {
    const shot = this.cdp.send('Page.captureScreenshot', { format: 'png' }).then((r) => Buffer.from(r.data, 'base64'));
    return Promise.race([shot, new Promise((r) => setTimeout(() => r(null), SHOT_MS))]).catch(() => null);
  }

  // Precise coverage since the last take, as render.js measures it.
  async take() {
    const { result } = await this.cdp.send('Profiler.takePreciseCoverage').catch((e) => { if (process.env.WRKR_DEBUG) console.log(`    live: coverage not taken (${e.message.slice(0, 120)})`); return { result: [] }; });
    const out = [];
    for (const s of result) {
      const script = this.scripts.get(s.scriptId);
      if (!script || !s.url.startsWith(this.origin)) continue;
      if (!this.r.indexCode && !s.functions.some((f) => f.ranges.some((r) => r.count > 0))) continue;
      // (A file's source is the same in every session of the run, its
      // files served from one cache; a document's inline scripts aren't.)
      script.source ??= this.documents.has(s.url) ? null : this.owner.sources.get(s.url) ?? null;
      if (script.source === null) {
        script.source = (await this.cdp.send('Debugger.getScriptSource', { scriptId: s.scriptId }).catch(() => ({ scriptSource: '' }))).scriptSource;
        if (!this.documents.has(s.url) && script.source) this.owner.sources.set(s.url, script.source);
      }
      out.push({ url: s.url, source: script.source, functions: s.functions });
    }
    return out;
  }

  // A question to the page, answered in EVAL_MS or not at all: a page whose
  // main thread is stuck (a loop that waits on the time) answers nothing, and
  // the session would wait for good. Unanswered, the page is closed and the
  // session marked stuck: its render fails and is rendered again.
  // The clock run forward `ms`, in EVAL_MS or the page is stuck: running it
  // runs the page's timers in the page, and timers that set each other for
  // good never let it return (a Mealie render hung "after release", in the
  // drain that follows, until the render ceiling: twice in one gate run).
  async #run(ms) {
    this.lastLap = `clock at ${new Date().toISOString().slice(11, 19)}`;
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => {
      this.stuck = true;
      this.page?.close().catch(() => {});
      reject(new Error('page stopped answering (its clock)'));
    }, EVAL_MS); });
    await Promise.race([this.page.clock.runFor(ms).catch(() => {}), late]).finally(() => clearTimeout(timer));
  }

  #ev(fn, arg) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => {
      this.stuck = true;
      this.page?.close().catch(() => {});
      reject(new Error('page stopped answering'));
    }, EVAL_MS); });
    return Promise.race([this.page.evaluate(fn, arg), late]).finally(() => clearTimeout(timer));
  }

  // Run the page's work out: timers and frames on the clock, requests,
  // script loads and channel messages as the browser delivers them. With
  // `holding`, answers the engine holds (and never sends) don't count.
  // False if the ceilings were reached first.
  async drain(holding) {
    const page = this.page;
    let clock = 0;
    let last = '', since = Date.now();
    const end = Date.now() + REAL_CEILING_MS;
    while (Date.now() < end) {
      const p = await this.#ev(() => window.__wrkrState?.pending ?? null).catch(() => null);
      if (!p) return !page.isClosed() && (await this.#ev(() => document.readyState === 'complete').catch(() => false));
      const outstanding = (holding ? this.held.length : 0) + this.never.size;
      const io = p.requests > outstanding || this.inflight.scripts > 0;
      // (Idle also means no service worker of the page's is still on its
      // way to controlling it: the app waits on that, a promise no counter
      // sees.)
      if (!io && p.timers === 0 && p.frames === 0 && p.messages === 0) {
        if (!(await this.#ev(SW_SETTLING).catch(() => false))) return true;
        await pause(IO_PAUSE_MS);
        continue;
      }
      const now = `${p.requests} ${p.timers} ${p.frames} ${p.messages} ${this.inflight.scripts}`;
      if (now !== last) (last = now), (since = Date.now());
      if (!io && clock < CLOCK_CEILING_MS) {
        // (Work only on the clock: run it forward.)
        await this.#run(CLOCK_STEP_MS);
        clock += CLOCK_STEP_MS;
        this.owner.stats.clockMs += CLOCK_STEP_MS;
      } else if (!io) return false;
      else if ((p.timers || p.frames) && clock < CLOCK_CEILING_MS && Date.now() - since >= IO_STALL_MS) {
        // (A request that waits on the page's own timers, as a mock service
        // worker's delay() answered by the page: time goes on, as in a cold load.)
        await this.#run(STALL_STEP_MS);
        clock += STALL_STEP_MS;
        this.owner.stats.clockMs += STALL_STEP_MS;
        since = Date.now();
      } else await pause(IO_PAUSE_MS);
    }
    if (process.env.WRKR_DEBUG) console.log(`    live: not drained at ${page.url()}`);
    return false;
  }

  // One state of `world` on this page: { settled, phases }.
  async state(world, { phases, screenshot }) {
    const { page, live } = this;
    // (Where the time goes, ms per step summed over states: stats.timing.)
    const timing = this.owner.stats.timing;
    let tm = Date.now();
    const lap = (k) => { const now = Date.now(); timing[k] = (timing[k] ?? 0) + now - tm; tm = now; this.lastLap = `${k} at ${new Date(now).toISOString().slice(11, 19)}`; };
    const route = this.route;
    live.world = world;
    this.holding = false;
    this.asked = new Set();
    this.departed.length = 0;
    // (A server-rendered app with the server probe answers its own requests
    // from the world too: told this state's world.)
    let server = null;
    if (this.applied.server) {
      live.tags = { 'x-wrkr-world': await postWorld(this.applied.server, world), 'x-wrkr-render': randomUUID() };
      server = { ...this.applied.server, render: live.tags['x-wrkr-render'] };
    }
    // Away first (answered at once), so the route mounts again.
    if (this.onRoute) {
      lap('world');
      await navigateTo(page, this.origin + this.away);
      lap('away.navigate');
      await this.drain(false);
      lap('away.drain');
    }
    await this.take();
    await this.#ev(CLEAR_PROBE).catch(() => {});
    this.applied.reset();
    lap('reset');
    const awayText = phases ? await this.#ev(() => document.body?.innerText ?? '').catch(() => '') : null;
    this.holding = phases;
    if (world.serverData) await frameworkNavigate(page, world.serverData.channel, this.origin + route);
    else await navigateTo(page, this.origin + route);
    lap('navigate');
    this.onRoute = true;
    const deltas = [];
    const out = { phases: [] };
    const measure = async (phase, complete, shot) => {
      lap(phase === 'settled' ? 'drain' : 'drain.phase');
      deltas.push(...(await this.take()));
      lap('coverage.take');
      // (A framework's route announcer speaks the new title after a client
      // navigation, which a cold load never has: out of the page while it
      // is measured, back after. A server-data world's cold load navigates
      // client-side too, and has it.)
      if (!world.serverData) await this.#ev((sel) => { window.__wrkrAnnouncers = [...document.querySelectorAll(sel)].map((e) => [e, e.parentNode, e.nextSibling]); for (const [e] of window.__wrkrAnnouncers) e.remove(); }, ANNOUNCERS).catch(() => {});
      const m = await this.r._measure(page, {
        route, world, complete, coverage: [...this.bootCoverage, ...deltas], documents: this.documents,
        seen: new Set([...this.bootSeen, ...this.applied.seen]), routed: new Set([...this.routedEver, ...this.applied.routed]),
        numbers: mergeNumbers(this.bootNumbers, this.applied.numbers), nodes: new Set([...this.bootNodes, ...this.applied.nodes]),
        server, departed: [...this.departed], screenshot: shot, base: this.bootReads, timing,
        shoot: () => this.shot(), onLap: (k) => { this.lastLap = `m.${k} (${phase}) at ${new Date().toISOString().slice(11, 19)}`; },
      });
      tm = Date.now();
      await this.#ev(() => { for (const [e, parent, next] of window.__wrkrAnnouncers ?? []) parent?.insertBefore(e, next?.parentNode === parent ? next : null); }).catch(() => {});
      m.phase = phase;
      // (A loading or partial state is pictured when it is new: it can't be
      // opened again later to take one.)
      if (phase !== 'settled' && !m.screenshot && !this.owner.pictured.has(m.signature)) {
        this.owner.pictured.add(m.signature);
        m.screenshot = await this.shot();
      }
      lap('phase.screenshot');
      const n = `n.${phase.replace(/-\d+$/, '')}`;
      timing[n] = (timing[n] ?? 0) + 1;
      return m;
    };
    let complete = true;
    if (phases) {
      complete = (await this.drain(true)) && complete;
      // (A page still showing the waiting page's text hasn't rendered the
      // route yet: what's there is left from before, not a loading state a
      // cold load would show. Not measured.)
      const leftOver = async () => (await this.#ev(() => document.body?.innerText ?? '').catch(() => '')) === awayText;
      if (this.held.length && !(await leftOver())) {
        out.phases.push(await measure('loading', complete, false));
        this.owner.stats.loading++;
      }
      if (this.held.length) {
        let last = out.phases[0]?.signature;
        // One answer at a time, in the order asked: a change of structure
        // on the way is a partial state.
        while (this.held.length) {
          const answer = this.held.shift();
          // (Released, answered in RELEASE_MS or left: a held answer to a
          // request the page has already dropped never settles, and the
          // state waited for good: Mealie's swaps hung after a partial
          // state's structure, the page still answering.)
          this.lastLap = `release at ${new Date().toISOString().slice(11, 19)}`;
          await Promise.race([answer().catch(() => {}), new Promise((r) => setTimeout(r, RELEASE_MS))]);
          complete = (await this.drain(true)) && complete;
          if (!this.held.length) break;
          lap('drain.phase');
          const { signature } = await structureOf(page, route);
          lap('partial.structure');
          if (signature !== last && !(await leftOver())) {
            const m = await measure(`partial-${out.phases.length}`, complete, false);
            out.phases.push(m);
            this.owner.stats.partial++;
            last = m.signature;
          }
        }
      }
    }
    this.holding = false;
    complete = (await this.drain(false)) && complete;
    out.settled = await measure('settled', complete, screenshot);
    out.asked = this.asked;
    for (const u of this.applied.routed) this.routedEver.add(u);
    if (!this.states++) {
      this.keyEndpoints = this.bootEndpoints.filter((e) => !this.asked.has(e));
      this.bootKey = this.owner.bootKeyOf(this.bootWorld, this.keyEndpoints);
    }
    return out;
  }
}

const mergeNumbers = (a, b) => {
  const out = Object.fromEntries(Object.entries(a).map(([k, v]) => [k, new Set(v)]));
  for (const [k, v] of Object.entries(b)) for (const n of v) (out[k] ??= new Set()).add(n);
  return out;
};

export class LiveSessions {
  constructor(renderer) {
    this.r = renderer;
    this.pool = [];
    this.waiters = [];
    // Per route and login: swaps checked against a cold load, and those
    // sent to cold loads for good (with the reason).
    this.checked = new Map();
    this.signatures = new Set();
    this.novelChecked = new Map();
    this.coldKeys = new Map();
    this.pictured = new Set();
    this.bootsAt = new Map();
    this.sources = new Map();
    this.stats = { states: 0, swaps: 0, boots: 0, bootMs: 0, clockMs: 0, loading: 0, partial: 0, verified: 0, verifyFailed: 0, unsampled: 0, serverData: 0, inPlace: 0, inPlaceRefused: 0, noisy: [], fallbacks: [], ms: 0, timing: {} };
  }

  log(s) { this.r.log(s); }

  bodyHash(world, endpoint) {
    const o = world.override;
    // (An override answers with its own key's body: an error status with one
    // body is not the same answer as with another.)
    const mine = o?.endpoint === endpoint ? o : null;
    return sha(JSON.stringify([world.bodies[endpoint] ?? null, mine, mine?.key ? world.bodies[mine.key] ?? null : null])).slice(0, 16);
  }
  // What a session's boot depends on: the stored login, session cookies,
  // encoded payloads, server data, and the bodies of what the boot asked for.
  bootKeyOf(world, bootEndpoints) {
    const storage = Object.keys(world.bodies).filter((k) => k.startsWith('storage:') || k.startsWith('decoded:')).sort();
    return sha(JSON.stringify([world.storage ?? null, world.serverData ?? null, storage.map((k) => [k, world.bodies[k]]), bootEndpoints.map((e) => [e, this.bodyHash(world, e)])]));
  }
  // Route and login: what a cold-load check speaks for.
  loginKey(route, world) { return sha(JSON.stringify([route, world.storage ?? null, world.serverData ?? null])); }

  async close() { await Promise.all(this.pool.map((s) => s.close())); this.pool = []; }

  // A session for this route and world: one already booted in this boot
  // key, else an idle one of the route (booted again), else a new one (an
  // idle session of another route is closed for it past MAX_SESSIONS).
  async #acquire(route, world) {
    for (;;) {
      const idle = this.pool.filter((s) => !s.busy && s.route === route);
      const same = idle.find((s) => s.bootKey && s.bootKey === this.bootKeyOf(world, s.keyEndpoints));
      const s = same ?? idle[0] ?? (this.pool.length < MAX_SESSIONS ? this.#add(route) : this.#evict(route));
      if (s) { s.busy = true; return { s, fresh: !same }; }
      await new Promise((r) => this.waiters.push(r));
    }
  }
  #add(route) { const s = new Session(this, route); this.pool.push(s); return s; }
  #evict(route) {
    const idle = this.pool.filter((s) => !s.busy).sort((a, b) => a.used - b.used)[0];
    if (!idle) return null;
    this.pool.splice(this.pool.indexOf(idle), 1);
    idle.close();
    return this.#add(route);
  }
  #release(s) {
    s.busy = false;
    s.used = Date.now();
    this.waiters.splice(0).forEach((w) => w());
  }

  #fallback(route, world, why) {
    this.stats.fallbacks.push({ route, why });
    this.log(`    live: cold load of ${route} (${why})`);
  }

  // One render, measured as render.js measures it; loading and partial
  // states ride along as m.phases (not while a search runs: a search
  // compares settled pages only).
  // (A cold load that checks a swap is the renderer's own work, not a world
  // the search asked for: counted apart, in stats.checks, so a budget in
  // renders (a start page's 15) is spent on worlds, not on checking them.)
  #check(route, world, screenshot) {
    this.r.stats.checks = (this.r.stats.checks ?? 0) + 1;
    return this.r._cold(route, world, screenshot);
  }
  async render(route, world, screenshot) {
    const t0 = Date.now();
    this.stats.states++;
    const lk = this.loginKey(route, world);
    try {
      if (this.coldKeys.has(lk)) return await this.r._cold(route, world, screenshot);
      // A server-data world (SvelteKit, Next, Nuxt) is loaded cold: its cold
      // load reaches the route from the engine's boot page, and the app asks
      // for its layouts' data under that page's address; a swap reached
      // from another page asks under other names, and the fields the engine
      // learns for them aren't the same. (On realworld.svelte.dev, swaps of
      // signed-in worlds differed from cold loads and were loaded cold anyway.)
      if (world.serverData) {
        if (!this.stats.serverData++) this.log('    live: server-data worlds are loaded cold');
        return await this.r._cold(route, world, screenshot);
      }
      const phases = !this.r.searching;
      const { s, fresh } = await this.#acquire(route, world);
      let got;
      try {
        if (fresh || !s.context || s.page?.isClosed()) {
          if (!(await s.boot(world))) {
            // (An app that doesn't boot away from its routes: cold loads for this route.)
            const why = 'the app did not boot at the session\'s waiting page';
            this.coldKeys.set(lk, why);
            this.#fallback(route, world, why);
            await s.close();
            return await this.r._cold(route, world, screenshot);
          }
        } else this.stats.swaps++;
        got = await s.state(world, { phases, screenshot });
        if (s.stuck) throw new Error(`page stopped answering (session after ${s.lastLap ?? 'nothing'})`);
        // (A page that started a document navigation of its own, answered
        // "No Content", waits on it for good: booted again next time.)
        if (s.departed.length) await s.close();
      } catch (e) {
        await s.close();
        // (A session page that stopped answering, on its clock or after a
        // step, is the session's failing, not the world's: this route and
        // login are loaded cold from now on. React-admin's signed-in
        // dashboard runs a zero-delay timer chain the paused clock never
        // gets past, and failed every signed-in render (board 11-18, 0/19
        // signed in); loaded cold, it draws signed in in 5 s.)
        if (!s.stuck && !/page stopped answering/.test(String(e?.message))) throw e;
        const why = `the session's page stopped answering (${String(e.message).slice(0, 80)})`;
        this.coldKeys.set(lk, why);
        this.#fallback(route, world, why);
        return await this.r._cold(route, world, screenshot);
      } finally { this.#release(s); }
      const m = got.settled;
      m.phases = got.phases;
      this.r.stats.renders++;
      this.r.stats.ms += Date.now() - t0;
      m.live = { session: s.states, boots: this.stats.boots };
      // Stale: a body the page was given earlier that this world changes,
      // and that this state didn't ask for again.
      const stale = [...s.served.keys()].filter((e) => !got.asked.has(e) && !s.keyEndpoints.includes(e) && s.served.get(e) !== this.bodyHash(world, e));
      if (stale.length) {
        if (process.env.WRKR_DEBUG) this.log(`      stale: asked ${[...got.asked].join(", ")}; at ${got.settled.at}`);
        await s.close();
        this.#fallback(route, world, `the page kept data it did not ask for again: ${stale.slice(0, 3).join(', ')}`);
        return await this.r._cold(route, world, screenshot);
      }
      // Checked against a cold load: the first swaps of each route and
      // login, and every swap whose structure no swap had before (what an
      // exploration keeps: a swap that only goes wrong in some worlds is
      // caught where it would be reported).
      const n = this.checked.get(lk) ?? 0;
      // (After NEW_CHECKS of a route and login all passed, one in
      // NEW_SAMPLE, chosen by the structure's hash: the same in every run.
      // Every one where the framework keeps data it loaded at boot.)
      const k = this.novelChecked.get(lk) ?? 0;
      const sampled = k < NEW_CHECKS || world.serverData || s.channel === 'sveltekit' || parseInt(m.signature.slice(0, 8), 16) % NEW_SAMPLE === 0;
      const novel = VERIFY_NEW && !this.signatures.has(m.signature) && sampled;
      if (VERIFY_NEW && !this.signatures.has(m.signature) && !sampled) { this.stats.unsampled++; this.signatures.add(m.signature); }
      if (novel) this.novelChecked.set(lk, k + 1);
      if (n < VERIFY || novel) {
        this.checked.set(lk, n + 1);
        const tv = Date.now();
        const cold = await this.#check(route, world, false);
        this.stats.timing.verify = (this.stats.timing.verify ?? 0) + Date.now() - tv;
        let diff = differs(m, cold);
        // (WRKR_LIVE_READS: the reads and markers a search types fields by, compared too.)
        if (!diff && process.env.WRKR_LIVE_READS) for (const k of ['sinks', 'missing', 'touched', 'unknown', 'copied', 'numbers']) if (JSON.stringify(m[k]) !== JSON.stringify(cold[k])) { diff = `reads (${k})`; break; }
        this.stats.verified++;
        // (Sent elsewhere cold while the swap stands on its route: reached by
        // navigating in the page, below, whatever the noise rule would say.
        // Decided before it: Vikunja's signed-in cold loads end at / or, now
        // and then, at /login (its boot's two user fetches race), and the
        // noise rule, comparing two such loads, kept the swap in one run and
        // navigated in the page in the other: /projects/new, data-export and
        // email-update were reached broken in one of slot 190's two runs.)
        const here = (at) => pathOf(at) === pathOf(plantedPath(route));
        const elsewhere = diff && diff.startsWith('at ') && !this.r.clientNav.has(route) && !route.includes('#') && route !== this.r.boot && here(m.at) && !here(cold.at);
        // (A swap that stands on its route where a cold load of it was sent
        // elsewhere by the app's own boot: reached the way a user following a
        // link reaches it, booted at the entry and navigated in the page
        // (render.js clientNav). Vikunja signed in: its router guard and its
        // base store each ask for the user at boot, the second fetch cancels
        // the first, the guard finds no user and sends every cold load to
        // /login, which sends it on to /; navigated in the page, /projects
        // renders. That render is a fresh load of its own, and is the state:
        // not the swap, whose page can differ from it by what was shown
        // before (Vikunja's /labels/new, a modal over the page navigated
        // from: the entry's, or the session's empty away page; 15 deep routes
        // fell back to the cold load at /, scoreboard 2026-11-18). Kept when it
        // stands on the route (its address as the engine writes it,
        // plantedPath: /projects/:param/settings/archive) and is not the
        // entry's page under the route's address: an app that doesn't route
        // in the page, popstate unheard, keeps showing the page it booted on
        // (read-guard's /admin, links.test's /latest). Else the cold load
        // stands, as before.)
        if (elsewhere) {
          this.r.clientNav.add(route);
          const nav = await this.#check(route, world, screenshot);
          // (Not the entry's page: compared with the entry itself, loaded in
          // this world, and with the cold load. links.test's /latest, sent to
          // /item/apple cold, showed Home under /latest navigated.)
          const entry = nav.crashed || !here(nav.at) ? null : await this.#check(this.r.boot, world, false);
          if (entry && nav.screen !== entry.screen && nav.screen !== cold.screen) {
            this.stats.linkNav = (this.stats.linkNav ?? 0) + 1;
            this.log(`    live: ${route} is sent to ${cold.at} when loaded cold, and reached from the entry by navigating in the page: reached that way from now on${differs(m, nav) ? ' (its page from the entry, not the swap)' : ''}`);
            this.signatures.add(nav.signature);
            return nav;
          }
          this.r.clientNav.delete(route);
        }
        // (Not reached in the page: the noise rule, as before.)
        if (diff) {
          // (An app whose own loads differ, as one that makes random data
          // when it starts: the swap passes when two cold loads differ at
          // least as much as the swap and the cold load do.)
          const noise = differs(await this.#check(route, world, false), cold);
          if (noise && rank(noise) <= rank(diff)) {
            this.stats.noisy.push({ route, swap: diff, cold: noise });
            this.log(`    live: swap of ${route} kept: it differs from a cold load by ${diff}, and two cold loads differ by ${noise}`);
            diff = null;
          }
        }
        if (diff) {
          this.stats.verifyFailed++;
          const why = `a swapped state differs from a cold load: ${diff}`;
          if (process.env.WRKR_DEBUG) this.log(`      swap: ${m.at} ${m.screen.slice(0, 120)}
      cold: ${cold.at} ${cold.screen.slice(0, 120)}
      errors: ${JSON.stringify(m.errors).slice(0, 300)} vs ${JSON.stringify(cold.errors).slice(0, 300)}`);
          // (WRKR_LIVE_DUMP=<dir>: the world and both pages, to look into.)
          if (process.env.WRKR_LIVE_DUMP) {
            const { mkdirSync, writeFileSync } = await import('node:fs');
            mkdirSync(process.env.WRKR_LIVE_DUMP, { recursive: true });
            const page = (x) => ({ at: x.at, screen: x.screen, signature: x.signature, tree: x.tree, snippet: x.snippet, sinks: x.sinks, missing: x.missing, touched: x.touched, unknown: x.unknown, copied: x.copied, numbers: x.numbers, errors: x.errors, thrown: x.thrown, endpoints: x.endpoints });
            writeFileSync(`${process.env.WRKR_LIVE_DUMP}/${Date.now()}.json`, JSON.stringify({ route, world, diff, swap: page(m), cold: page(cold), swapProbe: await s.page?.evaluate(READ_PROBE).catch(() => null) }, null, 1));
          }
          this.coldKeys.set(lk, why);
          this.#fallback(route, world, why);
          return screenshot ? this.#check(route, world, true) : cold;
        }
        this.signatures.add(m.signature);
      }
      return m;
    } finally { this.stats.ms += Date.now() - t0; }
  }
}

// How far apart two differences are: lower is further (crashed, place,
// structure, text, errors, throws).
const rank = (d) => ['one of them', 'at ', 'accessibility', 'text', 'errors', 'thrown'].findIndex((k) => d.startsWith(k));

// A page's place without its query and hash: where a route stands.
const pathOf = (at) => String(at ?? '').split(/[?#]/)[0].replace(/(.)\/$/, '$1');

// How a settled swap differs from a cold load of the same world, or null:
// where it is, its structure, its text, its errors and what it threw.
export function differs(a, b) {
  if (a.crashed || b.crashed) return a.crashed === b.crashed ? null : 'one of them crashed';
  if (a.at !== b.at) return `at ${a.at} vs ${b.at}`;
  if (a.signature !== b.signature) return 'accessibility structure';
  if (a.screen !== b.screen) return 'text';
  if (JSON.stringify(a.errors) !== JSON.stringify(b.errors)) return `errors (${a.errors.length} vs ${b.errors.length})`;
  if (JSON.stringify(a.thrown) !== JSON.stringify(b.thrown)) return 'thrown';
  return null;
}
