// Open the app in a browser, on the engine's stage (engine/state/stage.js): a visit, what goes wrong on it, a sign-in,
// and a flow written as steps.
import { createHash } from 'node:crypto';
import { STEPS } from '../../engine/reading/steps.js';
import { EYES_SCRIPT } from '../../engine/flows/observe.js';
import { PARTS_SCRIPT } from './parts.js';
import { Count, failing } from './forks.js';
import { PENDING_SCRIPT } from '../../engine/state/pending.js';
import { MOMENT_SCRIPT } from '../../engine/state/moment.js';
import { DRAWN, Stage, pause, pauseTime } from '../../engine/state/stage.js';
import { EARS_SCRIPT } from './aim.js';
import { HOLD_SCRIPT } from './held.js';
import { documentOf, reads } from './outside.js';
import { OWN_SCRIPT, blankText } from './own-address.js';
import { SAME_DICE } from './ran.js';
import { TOUCH_SCRIPT } from './touch.js';
import { or, raise } from './fault.js';

const VIEWPORT = { width: 1280, height: 900 };
const LOAD_MS = 30_000;
const REBUILDS = 3;          // a file that changed more often than this is made anew for every request
const WORKER_MS = 3000;   // a worker asked and silent for so long is taken not to answer at all
const CALLED_BY = 8;       // so many calls back is asked who began a request, across timers and promises
const SAME_MOMENT = 1000;   // so many looks at the clock are one moment; a loop that waits for time makes more

// One moment and one seed for everything this run opens: the hour that has begun, so that two runs in it see the same time.
export const DICE = { now: Math.floor(Date.now() / 3_600_000) * 3_600_000, seed: 20 };

// Limits: how long an answer is waited for, on our clock; how far a step's own timers are followed, on the page's (what one
// second shows is looked at before the rest): both versions are looked at where they stand then, at the same moment. And
// how many timers go off at most in one go: a page that gets there stands anywhere, and is not compared from there on.
export const ANSWER_MS = 30_000;
const SOON_MS = 1000, AFTER_MS = 20_000, TIMERS = 2000;
const LOOP_MS = 250;   // so far apart are the frames of an animation that goes on for good

// What has to have arrived before a page stands still, in the browser's words (CDP); and which of it the app's code asked for.
const DATA = new Set(['XHR', 'Fetch']), ASKED = new Set([...DATA, 'Document', 'Script', 'Stylesheet', 'Image', 'Font']);
// In page: stands still for a moment as it begins, before anything of the app has run, and before it is left (`stopped`). What the app does itself as it is left is not seen.
const BEGINS = () => { if (window === window.top) (function __wrkrBegins() { debugger; })(); };   // eslint-disable-line no-debugger
const LEAVES = () => { if (window === window.top) addEventListener('beforeunload', function __wrkrLeaves() { debugger; }, true); };   // eslint-disable-line no-debugger
// In page: says of a request, before it is made, that it goes on when the page is left.
const OUTLIVES = () => { const ask = window.fetch; window.fetch = function (what, how) { if (how?.keepalive ?? what?.keepalive) window.__wrkrOutlives?.(new URL(what?.url ?? what, document.baseURI).href.split('#')[0]); return ask.apply(this, arguments); }; };

// What the browser has to be started with, so that its memory can be swept while a page stands still. (Nothing a page could
// see: it only lets the engine's own calls be read, written with a % in front, as no app's code can be.)
const SWEEP = '%CollectGarbage(0)';
export const SWEPT = ['--js-flags=--allow-natives-syntax'];

const LEFT = 'the page was left';
const NO_CHANCE = JSON.stringify({ names: {}, files: [], other: 0 });

/** Did the page itself ask for it, and not a frame in it? (One of a frame that is gone was asked for by nobody that is there.) */
const ofPage = (rq, page) => { try { const f = rq.frame(); return f === page.mainFrame() || f.isDetached(); } catch { return false; } };

/** A window of one side, used for one visit after another. */
class Visit extends Stage {
  constructor(side) { super(); this.side = side; this.deed = 0; this.w = null; this.open = new Map(); this.waits = ''; this.apart = null; this.gave = new Set(); this.loops = new Set(); this.dumb = new Set(); this.endless = false; this.asked = new Map(); this.workers = new Set(); this.leaving = false; this.shadow = 0; this.twin = null; this.other = 1; this.hears = 'all'; this.lost = false; this.solo = false; this.came = new Set(); }

  async make(browser) {
    const { side } = this, { origin, outside, ours, aim } = side;
    // (An app that asks whether movement is wanted is told no; what moves all the same: STILL.)
    const c = await browser.newContext({ viewport: VIEWPORT, reducedMotion: 'reduce', ...(outside ? { serviceWorkers: 'block' } : {}) });
    await c.addInitScript({ content: `(${BEGINS})();` });
    await pauseTime(c, { at: DICE.now, patience: SAME_MOMENT });
    await c.addInitScript(SAME_DICE, DICE.seed);
    await c.addInitScript({ content: `${MOMENT_SCRIPT(TIMERS, LOOP_MS)}\n${PENDING_SCRIPT}\n${EYES_SCRIPT}\n${PARTS_SCRIPT}\n${EARS_SCRIPT}\n${TOUCH_SCRIPT}\n${OWN_SCRIPT(origin)}\n(${OUTLIVES})();\n(${LEAVES})();` });
    if (aim) await c.addInitScript({ content: HOLD_SCRIPT(aim) });
    if (ours) await c.grantPermissions(['clipboard-read', 'clipboard-write'], { origin }).catch(() => {});
    if (outside) await outside.guard(c, origin, { own: ours });
    const page = await c.newPage();
    this.from = DICE.now + 1000;   // the moment every page opens at
    await this.attach(c, page, { at: this.from });
    if (outside) { this.cdp.on('Network.requestWillBeSent', (e) => outside.begun(c, origin, e)); await this.cdp.send('Debugger.setAsyncCallStackDepth', { maxDepth: CALLED_BY }); }
    // Files the app is served change while it is looked at when what serves them builds again; one that is another each
    // time it is asked for does so by design.
    this.cdp.on('Debugger.scriptParsed', (e) => {
      const file = e.url.split(/[?#]/)[0];
      if (!e.url.startsWith(`${origin}/`) || e.startLine || e.startColumn || e.executionContextAuxData?.isDefault === false) return;
      const was = side.served.get(file) ?? { hash: e.hash, other: 0 };
      side.served.set(file, was);
      if (was.hash === e.hash) return;
      was.hash = e.hash;
      if (++was.other <= REBUILDS) side.rebuilt++;
    });
    this.writes = 0;
    page.on('request', (rq) => {
      const data = /^(xhr|fetch)$/.test(rq.resourceType());
      if (data) this.open.set(rq, `${rq.method()} ${rq.url().split('?')[0]}`);
      if (reads(rq.method(), rq.postData())) return;
      const home = rq.url().startsWith(`${origin}/`); if (home) this.writes++;   // the app's own server, not somebody's statistics
      if (side.turns && (home || outside.shares(rq.url()))) outside.wrote++;   // what both look at is another thing from now on
    });
    for (const e of ['requestfinished', 'requestfailed']) page.on(e, (rq) => { this.open.delete(rq); });
    // (Of an answer that has come the page says itself whether it is reading it: waiting.)
    page.on('response', (r) => { const rq = r.request(); this.came.add(blankText(`${rq.method()} ${rq.url().split('?')[0]}`, origin)); if (ofPage(rq, page)) this.open.delete(rq); });
    this.w = watch(page, origin, { ours });
    // What came for a picture, by the address the page names: the same picture can have another address in each version.
    page.on('response', async (r) => {
      let rq = r.request(); if (rq.resourceType() !== 'image' || r.status() >= 300) return;
      while (rq.redirectedFrom()) rq = rq.redirectedFrom();
      const u = new URL(rq.url()), at = `${u.origin === origin ? '' : u.host}${u.pathname}${u.search}`;
      if (!side.pictures.has(at)) await r.body().then((b) => side.pictures.set(at, createHash('sha1').update(b).digest('hex')), () => {});
    });
    await this.hear();
    this.take = side.ran?.on(this) ?? null;
    this.count = new Count(this.cdp, () => super.coverage());
    return this;
  }
  reading() { return this.unread.size > 0; }
  /** What ran since the last reading, also in a page that was left in between: the browser forgets that one when it likes, so it is read as the page is about to be left (stopped). */
  coverage() { return this.count.read(); }
  fallen() { return this.count.fallen(); }
  // From the moment the next page is asked for, the browser hands on no question to this one until the other is there; and
  // then what ran here may be forgotten. So the page itself stands still just before (LEAVES), and is asked while it does.
  // It stands still as well where something is asked that only the browser may ask for (questions.js).
  async stopped(e) {
    if (failing(e)) return this.count.failed(e);
    const [{ functionName: at, callFrameId } = {}] = e.callFrames;
    // (The page before was read as it was left. It may have stayed, for what came was a file: so it is let go of only here.)
    if (at === '__wrkrBegins') { await this.count.keep(); return this.recount(() => this.sweep(callFrameId)); }
    if (at === '__wrkrLeaves') { this.count.stands(e); return this.count.keep(); }
    const { desk } = this.cdp; if (desk && !(await (this.take && !this.shadow ? this.count.aside(() => desk.stopped(e)) : desk.stopped(e)))) this.stuck = true;
  }
  /**
   * What the page itself asks for and where it goes, told in the same line of messages as its answer to `drawn`: once that
   * is here, so is every request made before. (Playwright tells of a request when the browser has let it out, some time
   * later; on a busy computer the page's clock went on in between.) What frames and workers ask for is told by Playwright alone.
   *
   * A request that is given up, the page left or itself called off before its answer, may never have arrived. That is noted
   * (`gaveUp`) as what it is, not as a failure. (The page's time stands while an answer is awaited, so it does not hang on
   * how fast the server is.) Not when it can only read, by its method or by what a GraphQL document says: what one sees
   * instead is compared; and not when the page sends the same to the same address once more, whatever the values in it are now:
   * the later one stands for it. (With GraphQL everything has one address: there the document says what it is.)
   */
  async hear() {
    const { cdp, w, page, side: { origin } } = this, { frameTree: { frame: { id: main } } } = await cdp.send('Page.getFrameTree'), kept = new Set();
    const given = (x, how) => { if (x.may && !x.given && !x.answered) { x.given = true; w.gaveUp.push({ ...x, how }); } };
    const left = () => { for (const x of this.asked.values()) given(x, LEFT); };
    this.workers.clear();
    let parting = false, next = null;   // the page is to be left, until another is there; the request for that one
    cdp.on('Network.requestWillBeSent', (e) => {
      if (e.frameId !== main || !ASKED.has(e.type) || /^data:/.test(e.request.url)) return;
      const { method, url, postData } = e.request, data = DATA.has(e.type);
      if (e.type === 'Document') { this.leaving = false; next = e.requestId; }
      if (e.type !== 'Document' && !data && this.workers.has(url)) return;
      const is = `${method} ${url.split('?')[0]}`, writes = data && !reads(method, postData), what = `${is} ${documentOf(postData) ?? ''}`;
      if (writes) w.gaveUp = w.gaveUp.filter((x) => x.what !== what || x.of !== e.loaderId);
      this.asked.set(e.requestId, { of: e.loaderId, url, data, is, what, got: 0, may: writes && url.startsWith(`${origin}/`) && !kept.delete(url) });
      if (parting) left();
    });
    cdp.on('Network.responseReceived', (e) => { const x = this.asked.get(e.requestId); if (x?.data) x.answered = true; });
    cdp.on('Network.dataReceived', (e) => { const x = this.asked.get(e.requestId); if (x) x.got += e.dataLength; });
    cdp.on('Network.loadingFinished', (e) => { this.asked.delete(e.requestId); });
    cdp.on('Network.loadingFailed', (e) => { if (e.requestId === next) stays(); const x = this.asked.get(e.requestId); this.asked.delete(e.requestId); if (x && e.canceled && !e.blockedReason && ![...this.asked.values()].some((y) => y.may && y.what === x.what && y.of === x.of)) given(x, 'it was called off'); });
    // (One that is to outlive its page is not given up with it.)
    cdp.on('Runtime.bindingCalled', (e) => { if (e.name === '__wrkrOutlives') kept.add(e.payload); });
    cdp.on('Page.frameRequestedNavigation', (e) => { if (e.frameId === main && e.disposition === 'currentTab' && /^https?:/.test(e.url)) { this.leaving = parting = true; left(); } });
    // (What a page asked for that is no longer there is nobody's.)
    cdp.on('Page.frameNavigated', ({ frame }) => { if (frame.id !== main) return; this.leaving = parting = false; kept.clear(); this.workers.clear(); for (const [id, x] of this.asked) if (x.of !== frame.loaderId) this.asked.delete(id); for (const rq of this.open.keys()) if (ofPage(rq, page)) this.open.delete(rq); });
    // (It was to be left and is still there, for what came was no page but a file, or nothing: then nothing was given up.)
    const stays = () => { if (!parting) return; this.leaving = parting = false; const back = [...this.asked.values()].filter((x) => x.given); for (const x of back) x.given = false; w.gaveUp = w.gaveUp.filter((x) => x.how !== LEFT || !back.some((y) => y.what === x.what)); };
    for (const k of ['navigatedWithinDocument', 'frameStoppedLoading']) cdp.on(`Page.${k}`, (e) => { if (e.frameId === main) stays(); });
    await cdp.send('Debugger.setSkipAllPauses', { skip: false });   // for LEAVES, and for questions
    await cdp.send('Runtime.enable'); await cdp.send('Runtime.addBinding', { name: '__wrkrOutlives' }); await cdp.send('Network.enable'); await cdp.send('Page.enable');
  }
  /** Sweep the memory of the browser. One that cannot (another version, or started by somebody else) keeps every page it had: that is said (reach.js). */
  async sweep(callFrameId) { const r = await this.cdp.send('Debugger.evaluateOnCallFrame', { callFrameId, expression: SWEEP, silent: true }).catch((e) => ({ exceptionDetails: e })); this.side.unswept = !!r.exceptionDetails; }
  /** Until the page has drawn, and what it asked for before is known here. */
  drawn() { return this.within(this.cdp.send('Runtime.evaluate', { expression: `(${DRAWN})()`, awaitPromise: true }), 'stopped answering', ANSWER_MS).catch((e) => { if (this.stuck) throw e; }); }
  read(url) { super.read(url); this.workers.add(url); for (const [id, x] of this.asked) if (x.url === url && !x.data) this.asked.delete(id); }
  waitsFor(q) { return ['document', 'stylesheet', 'image', 'font'].includes(q.resourceType()); }

  /** Open a page of the app as somebody does who was never here: { status }. */
  async goto(path) {
    const { page, side } = this;
    await side.app?.gate?.ask({ who: this, next: `when ${path} was opened` });
    if (page.url() !== 'about:blank') {
      await page.evaluate(() => { try { sessionStorage.clear(); } catch { /* none */ } }).catch(() => {});
      await this.within(page.goto('about:blank').catch(() => {}), 'could not be left');
      if (side.unswept) await this.recount(() => this.cdp.send('HeapProfiler.collectGarbage'));   // (on an empty page that does not stand still any browser can)
      this.scripts.clear();   // (what a document had to say about its scripts goes with it)
      await this.wipe(side.origin);
    }
    if (side.storageState?.cookies?.length) await this.context.addCookies(side.storageState.cookies);
    // what a sign-in left in the browser's storage is there when a visit begins, and not put back when the app removes it
    if (side.storageState && this.state !== side.storageState) {
      this.state = side.storageState; this.times = (this.times ?? 0) + 1;
      const kept = this.state.origins?.find((x) => x.origin === side.origin)?.localStorage;
      if (kept?.length) await this.context.addInitScript(([kept, n]) => { try { if (Number(sessionStorage.wrkrSignedIn ?? 0) >= n) return; sessionStorage.wrkrSignedIn = n; for (const { name, value } of kept) localStorage.setItem(name, value); } catch { /* no storage here */ } }, [kept, this.times]);
    }
    // (What is known of the dice: which file is which in the other version; and in a shadow, which have other dice.)
    const chance = { names: Object.fromEntries(side.names), files: this.shadow ? [...side.chance] : [], other: this.shadow }, as = JSON.stringify(chance);
    if (as !== (this.chance ?? NO_CHANCE)) { this.chance = as; await this.context.addInitScript((c) => { window.__wrkrChance = c; }, chance); }
    side.outside?.begin(this.context);
    // (Where something fails is of use only where conditions are counted.)
    await this.count.begin(!this.shadow && !!side.ran?.questions?.forks.size);
    this.open.clear(); this.came.clear(); this.inflight.clear(); this.asked.clear(); this.leaving = false; this.deed = 0; this.waits = ''; this.apart = null; this.endless = false; this.lost = false; this.solo = false; this.at = undefined;
    for (const k of ['thrown', 'console', 'failed', 'said', 'asks', 'gaveUp']) this.w[k].length = 0;
    this.writes = 0;
    this.cdp.hears = this.hears; await this.cdp.desk?.again();
    const r = await page.goto(side.at(path), { waitUntil: 'load', timeout: LOAD_MS });
    await this.cdp.send('Page.resetNavigationHistory').catch(() => {});
    await this.settle();
    return { status: r?.status() ?? null };
  }

  /** A step begins, if the app may be asked for more (gate.js): its dice, and its timers (engine/state/moment.js). */
  async begin(what) { await this.side.app?.gate?.ask({ who: this, next: `by this step: ${what}` }); const n = ++this.deed; await this.within(Promise.all(this.page.frames().map((f) => f.evaluate((n) => { window.__wrkrDeal?.(n); window.__wrkrMoment?.begin(n + 1); }, n).catch(() => {}))), 'stopped answering', ANSWER_MS); }

  /**
   * What the page waits for that is not its own time: requests, files, a worker, the browser itself. An answer that has come
   * is waited for only while the page reads it: it may never do that, and then the browser never says that it is over. A request nobody has answered once is not waited for
   * again in that version.
   */
  waiting(p) {
    const gone = this.silent.bind(this), asks = [...this.asked.values()], due = asks.filter((x) => !x.answered), reads = (p?.requests ?? 0) > due.filter((x) => x.data).length;
    return [...new Set([...this.open.values(), ...(reads ? asks : due).map((x) => x.is), ...[...this.inflight].map((q) => `${q.method()} ${q.url().split('?')[0]}`)].map((k) => blankText(k, this.side.origin)))].concat(p?.work > 0 ? ['the browser itself'] : [], (p?.locks ?? []).map((k) => `the lock "${k}"`)).filter((k) => !gone(k)).concat(this.leaving ? ['the next page'] : [], this.reading() ? ['a script to be read'] : [], !p ? ['the page itself'] : p.workers > 0 ? ['a worker'] : []);
  }

  /**
   * Until nothing is under way that this step began, up to `limit` ms of the page's time after it. While the browser is at
   * work the page's clock stands still; then it goes on from timer to timer (moment.js). false when an answer did not
   * come in the time there is: `waits` says which, and the page is halfway to something. drawing: only until nothing moves
   * from frame to frame any more.
   */
  async rest(limit, drawing = false) {
    const until = Date.now() + ANSWER_MS, known = limit > SOON_MS ? [...this.side.loops] : [];
    // (own: it waits for an answer that is none of the network's: its own time brings it. seen: how often it had asked by then.)
    const drawn = new Set(), own = (p) => p.requests > [...this.asked.values()].filter((x) => x.data).length; let seen = null, worker = null;   // worker: since when only a worker is waited for
    for (;;) {
      const p = await this.ev((come) => ({ ...window.__wrkrState?.pending, begun: window.__wrkrState?.begun, owing: window.__wrkrState?.owing?.(), reads: come.map((u) => [u, window.__wrkrMoment?.reads(u) ?? null]) }), [...this.unread.keys()]).catch(() => null);
      // A script that has come is waited for until the browser has read it, however slow it is. One the page only fetched
      // ahead is not; nor is one the page still knows nothing of once it has drawn (it is a worker's, or a frame's).
      for (const [u, reads] of p?.reads ?? []) if (reads === false || (reads === null && drawn.has(u))) this.unread.delete(u); else if (reads === null) { drawn.add(u); await this.drawn(); }
      const l = this.page.isClosed() ? [] : this.waiting(p && 'timers' in p ? p : null);
      // (One that did not answer once is not waited for again: it is told something, and not asked.)
      if (l.length === 1 && l[0] === 'a worker') {
        worker ??= Date.now();
        const over = Date.now() - worker > WORKER_MS, who = p.owing ?? [];
        if (over) for (const w of who) this.dumb.add(w);
        if (over || (who.length && who.every((w) => w && (this.dumb.has(w) || this.side.dumb.has(w))))) await this.ev(() => window.__wrkrState.silence()).catch(() => {});
      } else worker = null;
      if (l.length || Date.now() > until) {
        if (Date.now() > until) { for (const k of l) this.gave.add(k); this.waits = [...new Set(l.length ? l : ['the page itself'])].sort().join(', '); return false; }
        await pause(4); continue;
      }
      if (this.page.isClosed()) return false;
      // (Asked for, and no request is seen of it: after the next drawing it is, or the page answers itself.)
      if (own(p) && seen !== p.begun) { seen = p.begun; await this.drawn(); continue; }
      const how = await Promise.all(this.page.frames().map((f) => this.within(f.evaluate(([ms, known, begun, slow, drawing]) => window.__wrkrMoment?.run(ms, known, begun ?? undefined, slow, drawing), [limit, known, f === this.page.mainFrame() ? p.begun : null, [...this.side.loops], drawing]), 'stopped answering (its clock)', ANSWER_MS).catch((e) => { if (this.stuck) throw e; return 'asked'; })));
      if (how.includes('endless')) this.endless = true; else if (how.includes('asked')) continue;
      // With a frame the browser tells the page that an address changed, that something has another size or came into view, and runs a module it has just read.
      await this.drawn();
      const q = await this.ev(([ms, known, drawing]) => ({ ...window.__wrkrState?.pending, begun: window.__wrkrState?.begun, open: window.__wrkrMoment?.open(ms, known, drawing) }), [limit, known, drawing]).catch(() => null);
      if (!q || this.waiting(q).length || q.messages || (q.open && !this.endless) || (own(q) && seen !== q.begun)) continue;
      this.waits = this.still();
      if (limit > SOON_MS && !drawing) for (const l of await this.within(Promise.all(this.page.frames().map((f) => f.evaluate(() => window.__wrkrMoment?.loops() ?? []).catch(() => []))), 'stopped answering', ANSWER_MS)) for (const at of l) this.loops.add(at);
      return true;
    }
  }
  silent(k) { return this.side.never.has(k) || this.gave.has(k); }
  /** What was never answered and is still open: the same in both versions, or they do not wait for the same. */
  still() { return this.#unanswered().map(([k, got]) => `${k}${got ? `, ${got} bytes in` : ''}`).join(', '); }
  #unanswered() { return [...new Map([...[...this.open.values()].map((k) => [k, 0]), ...[...this.asked.values()].filter((x) => x.data).map((x) => [x.is, x.got])].map(([k, got]) => [blankText(k, this.side.origin), got]))].filter(([k]) => this.silent(k)).sort(([a], [b]) => (a < b ? -1 : 1)); }

  /**
   * Until the page is done. Not when `brief`: whoever acts at once finds what is there only for a moment. soon: what was
   * shown a second after the step, words and controls, when something was still to come then (a message fades, a save is
   * made), and at what moment; where something is moving then (a chart grows, a number counts up), as soon as that has ended:
   * how far it had come by then is nothing a page shows. calm: nothing at all is to come, so it shows a second after what it shows now. fleeting: was there more to act on then?
   */
  async settle({ brief = false, passing = false } = {}) {
    const usable = () => this.ev(() => window.__wrkrParts.all('a[href], button, input, select, textarea, summary').filter((e) => window.__flows?.isVisible(e)).map((e) => window.__flows.pathOf(e))).catch(() => []);
    this.soon = null; this.calm = false; this.fleeting = false;
    if (!(await this.rest(SOON_MS)) || brief) return;
    if (!(await this.ev(([ms, known]) => window.__wrkrMoment?.open(ms, known), [AFTER_MS, [...this.side.loops]]).catch(() => false))) { this.calm = await this.ev((ms) => window.__wrkrMoment?.calm(ms), AFTER_MS).catch(() => false); return; }
    if (passing) { await this.rest(AFTER_MS); return; }   // nobody looks here: a step of a way that is gone once more
    if (!(await this.rest(AFTER_MS, true))) return;
    this.soon = await this.ev(SNAP).catch(() => null);
    if (this.soon) this.soon.at = await this.now();
    const before = await usable();
    await this.rest(AFTER_MS);
    const after = new Set(await usable());
    this.fleeting = before.some((p) => !after.has(p));
  }
  /** What nobody has answered in the time there is, not even with a first word. */
  hangs() { return this.#unanswered().filter(([k, got]) => !got && ![...this.asked.values()].some((x) => x.answered && blankText(x.is, this.side.origin) === k)).map(([k]) => k).filter((k) => / https?:/.test(k)); }
  /** What this window has found never to answer is known to its side from now on, and what never rests to both. Said between two steps, or one of them would know it in the middle of one. */
  tell() { for (const [mine, all] of [[this.gave, this.side.never], [this.loops, this.side.loops], [this.dumb, this.side.dumb]]) { for (const x of mine) all.add(x); mine.clear(); } }
  /** The moment the page stands at; and on to one another page stands at. */
  now() { return this.ev(() => window.__wrkrMoment?.now() ?? null).catch(() => null); }
  async to(time) { await this.#on(time); await this.rest(AFTER_MS); }
  /** Somebody waits until a timer goes off that was too far away to be waited for, and sees what comes of it. */
  async wait(ms) { await this.ev(() => window.__wrkrMoment?.adopt()); await this.pass(ms); await this.ev(() => window.__wrkrMoment?.arrived()); }
  /** The timers this step has set in a changed file and nobody waited for, and those that go off over and over: [{ ms, at: 'path:line', again }]. */
  async later() {
    if (!this.side.ran || !this.take?.page) return [];
    const out = []; for (const { ms, stack, again } of await this.ev(() => window.__wrkrMoment?.waiting() ?? []).catch(() => [])) { const at = await this.side.ran.calledFrom(this, stack); if (at) out.push({ ms, at, again }); }
    return out;
  }
  /** So much time goes by on the page while something is done there. */
  async pass(ms) { const at = await this.now(); if (at !== null) await this.#on(at + ms); }
  async #on(time) {
    const until = Date.now() + ANSWER_MS;
    // (Asked for something on the way there, it gets its answer in that moment, as it would have by itself.)
    for (let at = await this.now(); at !== null && at < time && !this.endless; at = await this.now()) {
      const how = await this.within(Promise.all(this.page.frames().map((f) => f.evaluate((t) => window.__wrkrMoment?.to(t), time).catch(() => 'asked'))), 'stopped answering (its clock)', ANSWER_MS);
      if (how.includes('endless') || Date.now() > until) this.endless = true;
      if (!(await this.rest(0))) return;
    }
  }
  /** The files of the project a script is made from, by the name its dice go by (SAME_DICE); none where nobody knows. */
  async madeOf(name) {
    const meta = [...this.scripts.values()].find((s) => { try { const u = new URL(s.url); return `${u.origin === this.side.origin ? '' : u.host}${u.pathname}` === name; } catch { return false; } }), own = meta && await this.side.ran?.owner(this.cdp, meta);
    return own ? [...new Set([...own.of.values(), ...(own.path ? [own.path] : [])])] : [];
  }
  /** How often the page has rolled the dice, by the file that did, in the order of their first roll. */
  async draws() { return new Map(await this.ev(() => window.__wrkrDraws?.() ?? []).catch(() => [])); }
  lines() { return this.ev(() => window.__wrkrParts.text().split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean)).catch(() => []); }
}

/**
 * A side of the comparison: { name, url, storageState? }. ours: a copy the wrkr started itself, where any button may be
 * pressed. ran: what watches for the changed lines (ran.js). outside: what stands between the app and servers that are
 * not ours to change (outside.js). aim: the ways back from the change (aim.js); ears: the one that knows where this version's functions stand. app: the copy the wrkr runs (apps.js), which
 * it can start anew. turns: both versions change the same data, so what is done is done by one after the other. signIn: how to get in once more, for an app started anew may have forgotten who was in.
 */
export function side(browser, { name, url, storageState = null, ours = false, ran = null, outside = null, aim = null, ears = aim, app = null, signIn = null, turns = false }) {
  const origin = new URL(url).origin, idle = [], shadows = [];
  return {
    name, url, origin, ours, ran, aim, ears, storageState, outside, app, signIn, turns,
    /** The app as it was before anybody used it. */
    starts: 0,
    async again() { await app.again(); this.starts++; if (signIn) this.storageState = await signIn().catch(or(this.storageState)); },
    never: outside ? outside.never.get(origin) ?? outside.never.set(origin, new Set()).get(origin) : new Set(), loops: outside?.loops ?? new Set(),   // what nobody answered once, in this version; and what goes on for good, in either
    names: outside?.names ?? new Map(), chance: outside?.chance ?? new Set(),   // of the dice: the files that go by another name in the other version, and those that rolled another number of times there
    unswept: false,   // does the browser keep the pages that are gone?
    dumb: new Set(),   // the files of the workers that did not answer once (null: one made of a text nobody could read; else a word for that text)
    pictures: new Map(),   // address -> what came from there
    served: new Map(), rebuilt: 0,   // the scripts it was given, and how often one of them had become another
    at: (path) => new URL(path, url).href,
    /** A window nobody uses, or with `fresh` one that nobody ever used. shadow: its dice are others, the so many-th (level in walk.js). Give it back with `back`. */
    async window({ fresh = false, shadow = 0 } = {}) { const v = (!fresh && (shadow ? shadows : idle).pop()) || await made(Object.assign(new Visit(this), { shadow }), browser); Object.assign(v, { fresh, shadow, other: 1, hears: 'all' }); return v; },
    async back(v) { if (v.twin) { await this.back(v.twin); v.twin = null; } if (v.fresh || v.stuck || v.page.isClosed()) await v.within(v.context.close(), 'could not be closed').catch(() => {}); else (v.shadow ? shadows : idle).push(v); },
  };
}

const made = (v, browser) => v.within(v.make(browser), 'could not be made', 60_000);

/** What an error says, without its stack: that names the folder and the build of the copy it came from. */
export const told = (text) => text.split(/\n\s+at |\n\S*@https?:/)[0].trim();

/** What is written into a question for a text (prompt) that suggests none. */
export const WRITTEN = 'Sample item 9';

/**
 * Watch a page for what goes wrong: thrown errors, console errors, failed or refused requests of the app's own origin.
 * ours: a copy the wrkr started itself. There a question ("Delete this?") is answered with yes, elsewhere with no.
 * With `no` set the answer is no, for whoever wants to see that as well.
 * What a dialog said is kept in `said`: a person reads it. asks: the questions among them, [{ what, answer, leaves }], each
 * with the answer it got; leaves: the browser asks it, when a page is left.
 */
export function watch(page, origin, { ours = false } = {}) {
  const w = { thrown: [], console: [], failed: [], said: [], asks: [], gaveUp: [], no: false };
  page.on('pageerror', (e) => w.thrown.push(told(String(e.message ?? e))));
  page.on('console', (m) => { if (m.type() === 'error' && !/ERR_BLOCKED_BY_CLIENT/.test(m.text())) w.console.push(told(m.text())); });
  page.on('response', (r) => {
    try {
      const u = new URL(r.url()); if (r.status() >= 400 && u.origin === origin) w.failed.push(`${r.request().method()} ${u.pathname}${u.search} → ${r.status()}`);
    } catch { /* not a URL */ }
  });
  // (One that was given up did not fail: Visit.hear.)
  page.on('requestfailed', (r) => { try { const u = new URL(r.url()); if (u.origin === origin && r.failure()?.errorText !== 'net::ERR_ABORTED') w.failed.push(`${r.method()} ${u.pathname}${u.search} → ${r.failure()?.errorText ?? 'failed'}`); } catch { /* not a URL */ } });
  page.on('dialog', (d) => {
    if (d.type() !== 'beforeunload') w.said.push(`${d.type()}: ${told(d.message())}`);
    const leaves = d.type() === 'beforeunload', yes = (ours || w.yes) && (leaves || !w.no), text = yes && d.type() === 'prompt' ? d.defaultValue() || WRITTEN : undefined;
    if (d.type() !== 'alert') w.asks.push({ what: `"${leaves ? 'leave this page?' : told(d.message())}"`, answer: text === undefined ? (yes ? 'yes' : 'no') : `"${text}"`, leaves });
    (yes ? d.accept(text) : d.dismiss()).catch(() => {});
  });
  // a window the app opens is noted and closed: what it shows is another page
  page.on('popup', (p) => { w.said.push(`new window: ${p.url().replace(origin, '')}`); p.close().catch(() => {}); });
  return w;
}

/** What is said of a control that nobody can press, because something lies on it (touch.js). */
export const UNDER = 'out of reach';
// In page: what a person sees, as lines and controls, for comparing two renders of a state. Whole: what is left out here
// would be the same in both for whoever compares them. Only what is told is made shorter (walk.js).
export const SNAP = () => {
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const own = window.__wrkrOwn ?? ((t) => t), clean = (s) => own(String(s ?? '')).replace(/\s+/g, ' ').trim();
  const P = window.__wrkrParts, lines = P.text().split('\n').map(clean).filter(Boolean);
  // (What stands in a field is not its name. On a button it is, and a box or a dot has none to show.)
  const holds = (e) => e.localName === 'select' ? [...e.selectedOptions].map((o) => o.text).join(', ') : e.localName === 'textarea' ? e.value : e.localName !== 'input' || ['button', 'submit', 'reset', 'image', 'checkbox', 'radio'].includes(e.type) ? '' : e.type === 'password' ? '•'.repeat(e.value.length) : e.value;
  const nameOf = (e) => clean(e.getAttribute('aria-label') || e.innerText || (['button', 'submit', 'reset'].includes(e.type) && e.value) || e.getAttribute('title') || e.getAttribute('placeholder') || '');
  const address = (t) => { if (!t) return ''; try { const u = new URL(t, document.baseURI); return u.protocol === 'blob:' ? '→ a file made here' : u.protocol === 'data:' ? `→ a file in the page, ${hash(t)}` : `→ ${u.origin === location.origin ? '' : u.host}${u.host ? u.pathname + u.search + u.hash : clean(t)}`; } catch { return `→ ${clean(t)}`; } };
  const file = (t) => (/^data:/.test(t) ? `data:${hash(t)}` : address(t).replace(/^→ /, '').replace(/ /g, '+') || 'none');   // which picture: what comes from there is asked when two versions name another place (Visit.pictures)
  const hash = (t) => { let h = 0; for (const c of t) h = (h * 31 + c.charCodeAt(0)) | 0; return (h >>> 0).toString(36); };
  // How a drawing in the page is made: its shapes and where they stand.
  const shapes = (svg) => hash([...svg.querySelectorAll('*')].map((x) => [x.localName, ...[...x.attributes].filter((y) => /^(d|points|href|cx|cy|r|x|y|x1|x2|y1|y2|width|height)$/.test(y.name)).map((y) => y.value)].join(' ')).join('|'));
  const USED = 'a[href], button, input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=checkbox], [role=switch], [role=menuitem]', controls = [], shown = [], look = P.looks();
  for (const e of P.all(USED)) {
    if (!vis(e)) continue;
    const t = e.localName === 'input' ? `input:${e.type}` : e.localName;
    const bits = [t, `"${nameOf(e)}"`];
    if (e.disabled || e.getAttribute('aria-disabled') === 'true') bits.push('disabled');
    const spot = window.__wrkrTouch?.spot(e);
    if (window.__wrkrTouch && (!spot || spot.by)) bits.push('out of reach');
    if (e.checked) bits.push('checked');
    if (e.getAttribute('aria-pressed') === 'true' || e.getAttribute('aria-selected') === 'true' || e.getAttribute('aria-current')) bits.push('selected');
    bits.push(`look ${look(e)}`);   // the one that is chosen, or is not to be used: a page says it with whatever class it likes, and a person sees it
    const pic = e.querySelector('svg, img');   // a button that shows a tick now and showed two sheets before
    if (pic) bits.push(`picture ${pic.localName === 'img' ? file(pic.currentSrc || pic.src) : shapes(pic)}`);
    if (e.localName === 'a') bits.push(address(e.href));
    if (holds(e)) bits.push(`= ${clean(holds(e))}`);
    controls.push(bits.filter(Boolean).join(' ')); shown.push(e);
  }
  // What is only looked at: which picture it is, and what a drawing in the page is made of. Of what cannot be read, that it is there.
  const inUse = (e) => { for (let x = e; x; x = P.over(x)) if (x.matches(USED) || (x !== e && x.localName === 'svg')) return true; return false; };
  for (const e of P.all('img, svg, iframe, frame, canvas, video, object, embed')) if (vis(e) && !inUse(e)) shown.push(e) && controls.push([e.localName, `"${clean(e.getAttribute('alt') || e.getAttribute('aria-label') || e.getAttribute('title') || '')}"`, e.localName === 'svg' ? `picture ${shapes(e)}` : e.localName === 'img' ? `picture ${file(e.currentSrc || e.src)}` : address(e.src || e.data || '')].filter(Boolean).join(' '));
  // Where each of these stands: of every text the element it is written in, of every control its own (walk.js, shows).
  const where = P.places();
  return { unread: P.unread(), path: location.pathname + location.search + location.hash, title: document.title, lines, controls, texts: [...P.texts().map(([t, e]) => [clean(t), where(e)]).filter(([t]) => t), ...controls.map((c, i) => [c, where(shown[i])])] };
};

// In-page: what a person sees, briefly: title, headings, controls, fields, and the text.
const OUTLINE = () => {
  const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const t = (e) => (e.innerText ?? e.value ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const name = (e) => e.getAttribute('aria-label') || t(e) || e.getAttribute('title') || e.getAttribute('value') || '';
  const label = (f) => [...(f.labels ?? [])].map((l) => l.innerText.trim()).join(' ') || f.getAttribute('aria-label') || f.getAttribute('placeholder') || f.name || '';
  return {
    title: document.title,
    path: location.pathname + location.search + location.hash,
    headings: [...document.querySelectorAll('h1,h2,h3')].filter(vis).map(t).filter(Boolean).slice(0, 12),
    buttons: [...new Set([...document.querySelectorAll('button,[role=button],input[type=submit],input[type=button]')].filter(vis).map(name).filter(Boolean))].slice(0, 25),
    links: [...new Set([...document.querySelectorAll('a[href]')].filter(vis).map((a) => `${name(a)} → ${a.getAttribute('href')}`))].slice(0, 30),
    fields: [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(vis).map((f) => `${label(f)} (${f.type || f.localName})`).slice(0, 20),
    text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 1500),
    textLength: (document.body?.innerText ?? '').trim().length,
    // (without the number in a row of things alike)
    places: [...new Set([...document.querySelectorAll('a[href],button,[role=button],input:not([type=hidden]),select,textarea')].filter(vis).map((e) => window.__flows.pathOf(e).replace(/:nth-of-type\(\d+\)/g, '')))],
    sameOrigin: [...new Set([...document.querySelectorAll('a[href]')].map((a) => a.href).filter((h) => { try { const u = new URL(h); return u.origin === location.origin && !/\.(pdf|zip|png|jpe?g|svg)$/i.test(u.pathname); } catch { return false; } }).map((h) => { const u = new URL(h); return u.pathname + u.search; }))],
  };
};

/** Load a screen: { status, at, outline, problems: { thrown, console, failed } }. */
export async function load(s, path) {
  const v = await s.window();
  try {
    const { status } = await v.goto(path);
    const outline = await v.ev(OUTLINE).catch(() => null);
    return { path, status, at: new URL(v.page.url()).pathname, outline, ...(v.take ? { change: await v.take() } : {}), problems: problemsOf(v.w) };
  } catch (e) {
    raise(e);
    return { path, status: null, error: String(e.message ?? e).split('\n')[0], problems: problemsOf(v.w) };
  } finally { v.tell(); await s.back(v); }
}
const problemsOf = ({ thrown, console: said, failed }) => ({ thrown: [...thrown], console: [...said], failed: [...failed] });

/**
 * Sign in with a form: open the sign-in page, fill the user and password fields, submit, and keep
 * the browser's cookies and storage. Signed in = the password field is gone afterwards.
 */
export async function signIn(browser, { url, path, user, password }) {
  // (Git Bash rewrites /login in an environment variable into C:/Program Files/Git/login.)
  if (/^[A-Za-z]:[\\/]/.test(path)) throw new Error(`the sign-in page "${path}" is a file path, not a page of the app (Git Bash rewrites /paths in variables): write it without the leading slash, e.g. WRKR_VERIFY_LOGIN_PATH=login`);
  const ctx = await browser.newContext({ viewport: VIEWPORT });
  const page = await ctx.newPage();
  try {
    await page.goto(new URL(path, url).href, { waitUntil: 'load', timeout: LOAD_MS });
    const pass = page.locator('input[type=password]:visible').first();
    await pass.waitFor({ timeout: 10_000 });
    const userField = page.locator('input[type=email]:visible, input[autocomplete=username]:visible, input[name*=user i]:visible, input[name*=email i]:visible, input[name*=login i]:visible, input[type=text]:visible').first();
    await userField.fill(user);
    await pass.fill(password);
    const form = pass.locator('xpath=ancestor::form[1]');
    const submit = form.locator('button[type=submit], input[type=submit], button:not([type])').first();
    await Promise.all([page.waitForLoadState('load').catch(() => {}), (await submit.count()) ? submit.click() : pass.press('Enter')]);
    await page.waitForFunction(() => !document.querySelector('input[type=password]'), null, { timeout: 15_000 }).catch(() => {});
    if (await page.locator('input[type=password]:visible').count()) throw new Error(`still on the sign-in form after submitting at ${page.url()}`);
    return await ctx.storageState();
  } finally { await ctx.close().catch(() => {}); }
}

// ---- flows written as steps (the AI plan, and every repro test) ----
//   { do: 'goto', path } | { do: 'click', text | label | css } | { do: 'fill', label, value }
//   { do: 'select', label, value } | { do: 'press', key } | { do: 'check', label } | { do: 'back' } | { do: 'reload' } | { do: 'wait', ms }
//   { do: 'expect_as_before', lines: [[text, times]], controls, path }: what a walk saw differ, as the old version had it (walk.js)
//   { do: 'expect', text } | { do: 'expect_no', text } | { do: 'expect_url', path } | { do: 'expect_no_errors' }
export const STEP_KINDS = [...Object.keys(STEPS), 'expect', 'expect_no', 'expect_url', 'expect_no_errors'];
const WAIT_MS = 3000;

function target(page, st) {
  if (st.css) return page.locator(st.css).first();
  const n = st.text ?? st.label ?? '';
  const exact = { name: n, exact: false };
  return page.getByRole('button', exact).or(page.getByRole('link', exact)).or(page.getByRole('menuitem', exact)).or(page.getByRole('tab', exact)).or(page.getByLabel(n, { exact: false })).or(page.getByText(n, { exact: false })).first();
}
const field = (page, st) => (st.css ? page.locator(st.css).first() : page.getByLabel(st.label, { exact: false }).or(page.getByPlaceholder(st.label, { exact: false })).or(page.getByRole('textbox', { name: st.label })).first());

/** Run steps on one side: { ok, failedAt, step, error, after, problems }. Errors the page throws fail `expect_no_errors`. */
export async function runSteps(s, steps, { start = '/' } = {}) {
  const v = await s.window(), { page, w } = v, done = [];
  w.yes = w.no = false;
  const after = async () => { const at = new URL(page.url()), lines = await v.lines(); return { path: at.pathname + at.search + at.hash, title: await page.title(), text: lines.join(' ').slice(0, 4000), lines, said: [...w.said] }; };
  const see = async (st, shown) => { await page.getByText(String(st.text), { exact: false }).first().waitFor({ state: shown ? 'visible' : 'hidden', timeout: WAIT_MS }); };
  let opened = false;
  try {
    for (const [i, st] of steps.entries()) {
      const fail = (error) => ({ ok: false, failedAt: i, step: st, error, done, after: null, problems: problemsOf(w) });
      const loc = () => target(page, st), t = { timeout: WAIT_MS };
      try {
        if (!opened && !/^(goto|say_)/.test(st.do)) { await v.goto(start); opened = true; }
        if (opened && !st.do.startsWith('expect') && !st.do.startsWith('say_')) await v.begin([st.do, st.name ?? st.text ?? st.path ?? st.key].filter(Boolean).join(' '));
        switch (st.do) {
          case 'say_yes': w.yes = true; w.no = false; break;
          case 'say_no': w.no = true; break;
          case 'goto': if (opened) { await page.goto(s.at(st.path ?? '/'), { waitUntil: 'load', timeout: LOAD_MS }); await v.settle(); } else await v.goto(st.path ?? '/'); opened = true; break;
          case 'click': await loc().click(t); break;
          case 'hover': await loc().hover(t); break;
          case 'dblclick': await loc().dblclick(t); break;
          case 'rightclick': await loc().click({ button: 'right', ...t }); break;
          case 'fill': await field(page, st).fill(String(st.value ?? ''), t); break;
          case 'select': await field(page, st).selectOption({ label: String(st.value) }, t).catch(() => field(page, st).selectOption(String(st.value), t)); break;
          case 'check': await field(page, st).check(t); break;
          case 'press': await page.keyboard.press(st.key ?? 'Enter'); break;
          case 'back': await page.goBack({ waitUntil: 'commit', timeout: LOAD_MS }).catch(() => {}); break;
          case 'wait': await v.wait(st.ms); break;
          case 'reload': await page.reload({ waitUntil: 'load', timeout: LOAD_MS }); break;
          case 'expect': await see(st, true); break;
          case 'expect_no': await see(st, false); break;
          case 'expect_url': { const at = await after(); if (!at.path.startsWith(st.path)) return { ...fail(`it is at ${at.path}`), after: at }; break; }
          case 'expect_no_errors': if (w.thrown.length || w.failed.length) return fail(`the page reported ${[...w.thrown, ...w.failed].slice(0, 2).join('; ')}`); break;
          case 'expect_as_before': { const { see: state, notAsBefore } = await import('./walk.js'), no = notAsBefore((await state(v)).snap, st); if (no) return { ...fail(no), after: await after() }; break; }
          default: return fail(`unknown step "${st.do}"`);
        }
        if (!st.do.startsWith('expect') && !['goto', 'say_yes', 'say_no', 'fill', 'check'].includes(st.do)) await v.settle({ brief: st.brief });
      } catch (e) {
        raise(e);
        return { ...fail(String(e.message ?? e).split('\n')[0].replace(/^(locator|page)\.\w+: /, '')), after: await after().catch(() => null) };
      }
      done.push(i);
    }
    return { ok: true, done, after: await after().catch(() => null), problems: problemsOf(w) };
  } finally { await s.back(v); }
}
