// A page whose time is ours: the one way this engine opens an app and knows that it is done.
//
// Timers, frames and dates run on Playwright's clock, paused from the start and run forward instead of waited for.
// What is under way is counted in the page (pending.js) and here (scripts, documents), so "done" is one look at
// nothing pending, never a quiet spell by the wall clock, and the same on a busy machine. The same page serves many
// visits: what the app kept is wiped, its files and compiled code stay.
//
// Used by the live sessions of an explored state (live.js) and by verify's visits (cli/verify/walk.js).

// A question to the page, answered in this long or the page is stuck.
const EVAL_MS = 10000;
// A question to the browser itself about a page, by whoever asks it. An emergency brake: a page that is alive answers. As
// long as an answer of a server is waited for, for some are given only once the page goes on.
const ASK_MS = 30_000;
// Ceilings of one drain: clock time run forward, and real time for what is still being received.
const CLOCK_CEILING_MS = 10000, REAL_CEILING_MS = 10000;
const CLOCK_STEP_MS = 1000, IO_PAUSE_MS = 4;
const IO_STALL_MS = 20, STALL_STEP_MS = 100;
// Longest wait for something of the browser's own (a window closed, its storage emptied): after that the window is given up.
const BROWSER_MS = 15_000;
// A worker asked and silent for this long is taken not to answer at all.
const WORKER_MS = 3000;
// A script that has arrived is read, and asks for what it imports, within this long; one that was only fetched ahead is not.
const READ_MS = 500;
// Timers fired in one run of the clock. A page may set a timer of 0 ms from a timer of 0 ms for ever.
const TIMERS_A_RUN = 2000;

/** In page: two frames of the browser's own, drawn, and what they brought delivered. (What the first one brings can change the page, and is told with the second.) */
export const DRAWN = () => new Promise((ok) => { const b = globalThis.__pwClock?.builtins ?? globalThis; b.requestAnimationFrame(() => b.requestAnimationFrame(() => b.setTimeout(ok, 0))); });
export const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Put a browser context on the paused clock, before any page of it opens.
 * at: the moment every document starts at (else now). patience: how often the time may be read in one moment before it
 * moves: a loop that runs until some time has passed must end, while two reads in a row are the same moment.
 * (A page is stopped a second after `at`: attach. With `at` every document begins there itself, stopped: the clock would
 * otherwise run by the computer's time until it is told to stop, and frames come by how far it had got.)
 */
export async function pauseTime(context, { at = null, patience = 0 } = {}) {
  // (It runs until a page is stopped at its moment, which can only lie ahead. So it starts far behind: however long a
  // busy computer takes to get there, it is never too late, and no timer of a page is set yet that would notice.)
  await context.clock.install({ time: (at ?? Date.now()) - 24 * 3600_000 });
  await context.addInitScript(([patience, most, from]) => {
    if (from !== null) { const c = globalThis.__pwClock?.controller; if (c) c._log = ['install', 'pauseAt'].map((type) => ({ type, time: 0, param: from })); }
    let reads = 0, last = -1;
    const zero = patience ? performance.now() : 0, pnow = performance.now.bind(performance), dnow = Date.now;
    const more = () => { if (patience) { const t = pnow(); if (t !== last) { last = t; reads = 0; } } return Math.max(0, ++reads - patience) * 0.05; };
    performance.now = () => pnow() - zero + more();
    Date.now = () => dnow() + Math.floor(more());
    // (Idle callbacks are pending work on this clock: pending.js.)
    window.__wrkrCountIdle = true;
    // Between two timers everything else gets its turn. By a message: the browser makes a timer of 0 ms wait 4 when many
    // follow each other, and an animation written in script has hundreds.
    const channel = new MessageChannel(), turns = [];
    channel.port1.onmessage = () => turns.shift()?.();
    const turn = (f) => { turns.push(f); channel.port2.postMessage(0); };
    // Run forward, or skipped as when a laptop is closed (what came due happens once); at most so many timers.
    window.__wrkrPass = async (how, ms) => {
      const c = globalThis.__pwClock?.controller;
      if (!c) return false;
      if (!c.__wrkrFirst) { const real = c._embedder; c._embedder = { ...real, dateNow: () => real.dateNow(), performanceNow: () => real.performanceNow(), setTimeout: (f, ms) => (ms ? real.setTimeout(f, ms) : (turn(f), () => {})) }; c.__wrkrFirst = c._callFirstTimer; c._callFirstTimer = function (to) { return c.__wrkrLeft-- > 0 ? c.__wrkrFirst(to) : { timerFound: false }; }; }
      c.__wrkrLeft = most;
      try { await c[how](ms); } catch (e) { (window.reportError ?? console.error)(e); }
      return ms;
    };
  }, [patience, TIMERS_A_RUN, at === null ? null : at + 1000]);
}

export class Stage {
  #ends = new Set();   // whoever waits for an answer of this window: how to tell them that none will come
  constructor() {
    this.inflight = new Set();   // scripts and documents under way
    this.unread = new Map();     // scripts that have arrived and are not read yet: address -> when they came
    this.never = new Set();      // requests nobody will answer
    this.stuck = false;
    this.lastLap = null;
    this.onClock = () => {};
  }

  /** Take over a new page of a context on the paused clock. */
  async attach(context, page, { at = Date.now() + 1000 } = {}) {
    this.context = context;
    this.page = page;
    this.inflight.clear();
    this.unread.clear();
    await page.clock.pauseAt(at);
    const workers = new Set(), done = (q) => { this.inflight.delete(q); if (q.resourceType() === 'script' && !workers.has(q.url())) this.unread.set(q.url(), Date.now()); };
    // (A worker's own script is read by the worker, and the page is told nothing of that; nor that it has come, for that is
    // said to the worker. Once the worker is there, nobody waits for its script, whichever of the two is told first.)
    page.on('worker', (k) => { const url = k.url(); workers.add(url); this.unread.delete(url); this.read(url); });
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) { this.unread.clear(); workers.clear(); } });
    page.on('request', (q) => { if ((q.resourceType() === 'script' || this.waitsFor(q)) && !workers.has(q.url())) this.inflight.add(q); });
    page.on('requestfinished', done);
    // PROBE: what was asked of the page last, and what had no answer yet, when it goes down.
    const calls = [], note = (what, p) => { const c = { what, at: Date.now(), over: 0 }; calls.push(c); if (calls.length > 40) calls.shift(); const end = () => { c.over = Date.now(); }; p.then(end, end); return p; }, short = (x) => JSON.stringify(x ?? null).slice(0, 260);
    for (const k of ['evaluate', 'goto']) { const f = page[k].bind(page); page[k] = (fn, ...a) => note(`${k} ${String(fn).replace(/\s+/g, ' ').slice(0, 140)}`, f(fn, ...a)); }
    let down = false;
    page.on('crash', () => {
      const now = Date.now(), open = calls.filter((c) => !c.over);
      globalThis.__wrkrCrash?.(`UNANSWERED ${open.map((c) => `[${now - c.at} ms] ${c.what}`).join(' || ') || 'nothing'}`);
      globalThis.__wrkrCrash?.(`LAST ASKED ${calls.slice(-14).map((c) => `[${now - c.at}${c.over ? `-${now - c.over}` : ''} ms] ${c.what}`).join(' || ')}`);
 this.stuck = down = true; for (const end of [...this.#ends]) end(new Error('page went down')); });
    page.on('requestfailed', (q) => { this.inflight.delete(q); this.never.delete(q); });
    // Coverage: precise counts, reset by every reading. (The debugger is there for the scripts it names, not to stop in
    // them: a debugger statement in the app would hold the page for good.)
    // (Playwright tells its own questions that a page went down, but not those of a connection somebody opened to it. So
    // each one asked here has its end here.)
    const cdp = this.cdp = await context.newCDPSession(page), send = cdp.send.bind(cdp);
    cdp.send = (method, ...x) => (down ? Promise.reject(new Error('page went down')) : this.within(note(`${method} ${short(x[0])}`, send(method, ...x)), `stopped answering (${method})`, ASK_MS));
    this.scripts = new Map();
    cdp.on('Debugger.scriptParsed', (e) => { if (e.url) { this.scripts.set(e.scriptId, e); this.unread.delete(e.url); } });
    cdp.on('Debugger.scriptFailedToParse', (e) => { this.unread.delete(e.url); });
    cdp.on('Debugger.paused', async (e) => { note(`PAUSED ${e.reason} ${e.hitBreakpoints?.length ?? 0} ${e.callFrames[0]?.functionName} ${e.callFrames[0]?.url?.slice(-50)}:${e.callFrames[0]?.location.lineNumber}`, Promise.resolve()); await this.stopped(e).catch(() => {}); await cdp.send('Debugger.resume').catch(() => {}); });
    await cdp.send('Debugger.enable');
    await cdp.send('Debugger.setSkipAllPauses', { skip: true }).catch(() => {});
    await cdp.send('Profiler.enable');
    await this.#count();
  }
  #count() { return this.cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); }
  /** Is there a script that has come and was not read yet? */
  reading() {
    for (const [url, since] of this.unread) if (Date.now() - since > READ_MS) this.unread.delete(url);
    return this.unread.size > 0;
  }
  /** The page has come to a debugger statement and stands still in it: it goes on when this is over. */
  async stopped() {}
  /** The script at this address is with its worker. */
  read(url) { for (const q of this.inflight) if (q.url() === url) this.inflight.delete(q); }
  /** What else than a script has to have arrived before the page is done. */
  waitsFor() { return false; }

  /** What ran since the last reading: V8's precise coverage, as it gives it. */
  coverage() { return this.#inTime(this.cdp.send('Profiler.takePreciseCoverage'), ' (what ran)').then((r) => r.result); }

  /**
   * Let go of what the browser counted in the documents before, and count anew. It holds every function it counts, and with
   * it the page that is from; and a count that begins takes up all that is still in memory. So the memory is swept in
   * between. Only for a page of which nothing has run yet: in what a page has read already, nothing is counted inside its functions any more.
   */
  async recount(sweep) {
    await this.cdp.send('Profiler.stopPreciseCoverage').catch(() => {});
    await sweep().catch(() => {});
    await this.#count().catch((e) => { this.stuck = true; throw e; });   // (with no count nothing would seem to run)
  }

  /** Everything the app kept in this window is gone; its files stay with the browser. */
  async wipe(origin) {
    await this.within((async () => {
      await this.cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }).catch(() => {});
      await this.context.clearCookies().catch(() => {});
    })(), 'could not be emptied');
  }

  // Answered in EVAL_MS or not at all: a page whose main thread is stuck answers nothing, and one would wait for good.
  #inTime(what, why) { return this.within(what, `stopped answering${why}`, EVAL_MS); }
  /** Nothing about a window is waited for without an end: one whose page has crashed answers no question, not even that it be closed. */
  async within(what, why, ms = BROWSER_MS) {
    let timer, end;
    what.catch(() => {});
    const late = new Promise((_, reject) => { end = reject; timer = setTimeout(() => {
      this.stuck = true;
      this.page?.close().catch(() => {});
      reject(new Error(`page ${why}`));
    }, ms); });
    this.#ends.add(end);
    return Promise.race([what, late]).finally(() => { clearTimeout(timer); this.#ends.delete(end); });
  }
  ev(fn, arg) { return this.#inTime(this.page.evaluate(fn, arg), ''); }

  /**
   * Let `ms` pass on the page's clock, in every frame of it: 'runFor' in order, 'fastForward' skipped over. Gives how much
   * went by in the page itself.
   */
  async pass(ms, how = 'runFor') {
    this.lastLap = `clock at ${new Date().toISOString().slice(11, 19)}`;
    this.onClock(ms);
    return (await this.#inTime(Promise.all(this.page.frames().map((f) => f.evaluate(([how, ms]) => window.__wrkrPass?.(how, ms), [how, ms]).catch(() => ms))), ' (its clock)'))[0] || ms;
  }
  /**
   * Run the page's work out: timers and frames on the clock; requests, scripts and messages as the browser delivers
   * them. held: requests somebody holds back on purpose, not waited for. False if a ceiling was reached first.
   */
  async drain({ held = () => 0, settling = async () => false } = {}) {
    const { page } = this;
    let clock = 0, last = '', since = Date.now(), busy = null;
    const end = Date.now() + REAL_CEILING_MS;
    while (Date.now() < end) {
      const p = await this.ev(() => window.__wrkrState?.pending ?? null).catch(() => null);
      if (!p) {
        // between two documents, or a page that is no page of the app's
        if (this.inflight.size && !page.isClosed()) { await pause(IO_PAUSE_MS); continue; }
        return !page.isClosed() && (await this.ev(() => document.readyState === 'complete').catch(() => false));
      }
      const io = p.requests > held() + this.never.size || this.inflight.size > 0 || this.reading() || p.workers > 0;
      if (p.workers && p.requests <= held() + this.never.size && !this.inflight.size) { busy ??= Date.now(); if (Date.now() - busy > WORKER_MS) await this.ev(() => window.__wrkrState.silence()).catch(() => {}); } else busy = null;
      if (!io && !p.timers && !p.frames && !p.messages) {
        // (what no counter sees: a service worker still on its way to taking over)
        if (!(await settling())) return true;
        await pause(IO_PAUSE_MS);
        continue;
      }
      const now = `${p.requests} ${p.timers} ${p.frames} ${p.messages} ${p.workers} ${this.inflight.size}`;
      if (now !== last) { last = now; since = Date.now(); }
      if (!io && clock < CLOCK_CEILING_MS) { await this.pass(CLOCK_STEP_MS); clock += CLOCK_STEP_MS; }
      else if (!io) return false;
      else if ((p.timers || p.frames || p.workers) && clock < CLOCK_CEILING_MS && Date.now() - since >= IO_STALL_MS) {
        // (a request that waits on the page's own timers, as a mock service worker's delay() does)
        await this.pass(STALL_STEP_MS); clock += STALL_STEP_MS; since = Date.now();
      } else await pause(IO_PAUSE_MS);
    }
    if (process.env.WRKR_DEBUG) console.error(`    not drained at ${page.url()}`);
    return false;
  }
}
