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
// Ceilings of one drain: clock time run forward, and real time for what is still being received.
const CLOCK_CEILING_MS = 10000, REAL_CEILING_MS = 10000;
const CLOCK_STEP_MS = 1000, IO_PAUSE_MS = 4;
const IO_STALL_MS = 20, STALL_STEP_MS = 100;
// In step (below) the clock waits for the browser. What nothing in the browser is at work on for this long waits for the clock.
const ALONE_MS = 250;
// In step, the time an action takes ends on a mark, so many ms from one to the next: more than anything waited for takes.
const MARK_MS = 20_000;
// In step: what moves again each time it was brought to its end, so often, moves for ever.
const STIRS = 25;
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
 * (A page is stopped a second after `at`: attach. Marks are counted from there.)
 */
export async function pauseTime(context, { at = null, patience = 0 } = {}) {
  // (It runs until a page is stopped at its moment, which can only lie ahead. So it starts far behind: however long a
  // busy computer takes to get there, it is never too late, and no timer of a page is set yet that would notice.)
  await context.clock.install({ time: (at ?? Date.now()) - 24 * 3600_000 });
  await context.addInitScript(([patience, most, at]) => {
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
      if (how === 'step') {
        // Timer by timer, and no further once one of them has asked the browser for something: the answer comes in the
        // moment it was asked for, however long it really takes. Gives the time that went by.
        const S = window.__wrkrState, from = c._now.ticks, to = Math.ceil(from + ms), begun = S?.begun, messages = async () => { for (let n = 0; n < 50 && S?.pending.messages; n++) await new Promise(turn); };
        await messages();
        while (c.__wrkrLeft > 0 && c._firstTimer(to)) {
          const r = await c._callFirstTimer(to);
          if (!r.timerFound) break;
          if (r.error) (window.reportError ?? console.error)(r.error);
          await messages();
          if (S?.begun !== begun) return c._now.ticks - from;
        }
        c._advanceNow(to);
        return c._now.ticks - from;
      }
      // (on to the next mark)
      if (how === 'mark') { how = 'fastForward'; ms -= (((c._now.time - at) % ms) + ms) % ms; }
      try { await c[how](ms); } catch (e) { (window.reportError ?? console.error)(e); }
      return ms;
    };
  }, [patience, TIMERS_A_RUN, (at ?? 0) + 1000]);
}

export class Stage {
  constructor() {
    this.inflight = new Set();   // scripts and documents under way
    this.unread = new Map();     // scripts that have arrived and are not read yet: address -> when they came
    this.never = new Set();      // requests nobody will answer
    this.stuck = false;
    this.drawn = false;          // is a page only at rest when the browser has drawn it so?
    // In step: the time on the page's clock depends only on what was done, never on how long the browser or a server
    // took; two pages that did the same are at the same moment. A function then: the answers of a server that are due.
    this.awaited = null;
    this.waits = '';             // in step: what the last drain gave up waiting for; '' when the page only goes on moving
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
    const done = (q) => { this.inflight.delete(q); if (q.resourceType() === 'script') this.unread.set(q.url(), Date.now()); };
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) this.unread.clear(); });
    page.on('request', (q) => { if (q.resourceType() === 'script' || this.waitsFor(q)) this.inflight.add(q); });
    page.on('requestfinished', done);
    page.on('crash', () => { this.stuck = true; });
    page.on('requestfailed', (q) => { this.inflight.delete(q); this.never.delete(q); });
    // Coverage: precise counts, reset by every reading. (The debugger is there for the scripts it names, not to stop in
    // them: a debugger statement in the app would hold the page for good.)
    const cdp = this.cdp = await context.newCDPSession(page);
    this.scripts = new Map();
    cdp.on('Debugger.scriptParsed', (e) => { if (e.url) { this.scripts.set(e.scriptId, e); this.unread.delete(e.url); } });
    cdp.on('Debugger.scriptFailedToParse', (e) => { this.unread.delete(e.url); });
    cdp.on('Debugger.paused', () => cdp.send('Debugger.resume').catch(() => {}));
    await cdp.send('Debugger.enable');
    await cdp.send('Debugger.setSkipAllPauses', { skip: true }).catch(() => {});
    await cdp.send('Profiler.enable');
    await this.#count();
  }
  #count() { return this.cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true }); }
  /** Is there a script that has come and was not read yet? */
  #reading() {
    for (const [url, since] of this.unread) if (Date.now() - since > READ_MS) this.unread.delete(url);
    return this.unread.size > 0;
  }
  /** What else than a script has to have arrived before the page is done. */
  waitsFor() { return false; }

  /** What ran since the last reading: V8's precise coverage, as it gives it. */
  coverage() { return this.#inTime(this.cdp.send('Profiler.takePreciseCoverage'), ' (what ran)').then((r) => r.result); }

  /**
   * Leave the app for an empty page. What the browser counted in the documents before is let go of: kept, it makes each
   * page open slower than the one before (measured: 100 ms at first, 220 ms after 24 pages; with this 85 and 92).
   */
  async leave() {
    await this.within((async () => {
      await this.cdp.send('Profiler.stopPreciseCoverage').catch(() => {});
      await this.page.goto('about:blank').catch(() => {});
      await this.cdp.send('HeapProfiler.collectGarbage').catch(() => {});
      await this.#count();
      // (what a document had to say about its scripts goes with it)
      this.scripts.clear();
    })(), 'could not be left');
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
    let timer;
    what.catch(() => {});
    const late = new Promise((_, reject) => { timer = setTimeout(() => {
      this.stuck = true;
      this.page?.close().catch(() => {});
      reject(new Error(`page ${why}`));
    }, ms); });
    return Promise.race([what, late]).finally(() => clearTimeout(timer));
  }
  ev(fn, arg) { return this.#inTime(this.page.evaluate(fn, arg), ''); }

  /**
   * Let `ms` pass on the page's clock, in every frame of it: 'runFor' in order, 'fastForward' skipped over, 'mark' skipped
   * to the next mark, 'step' in order until something is asked of the browser. Gives how much went by in the page itself.
   */
  async pass(ms, how = 'runFor') {
    this.lastLap = `clock at ${new Date().toISOString().slice(11, 19)}`;
    this.onClock(ms);
    return (await this.#inTime(Promise.all(this.page.frames().map((f) => f.evaluate(([how, ms]) => window.__wrkrPass?.(how, ms), [how, ms]).catch(() => ms))), ' (its clock)'))[0] || ms;
  }
  /** On to the next mark: from here on it does not count how much time what was done has taken. */
  mark() { return this.pass(MARK_MS, 'mark'); }

  /**
   * Run the page's work out: timers and frames on the clock; requests, scripts and messages as the browser delivers
   * them. held: requests somebody holds back on purpose, not waited for. False if a ceiling was reached first.
   */
  async drain({ held = () => 0, settling = async () => false } = {}) {
    const { page } = this;
    let clock = 0, last = '', since = Date.now(), busy = null, rested = false, stirred = 0;
    this.waits = '';
    const end = Date.now() + REAL_CEILING_MS;
    while (Date.now() < end) {
      const p = await this.ev(() => window.__wrkrState?.pending ?? null).catch(() => null);
      if (!p) {
        // between two documents, or a page that is no page of the app's
        this.waits = 'the page itself';
        if (this.inflight.size && !page.isClosed()) { await pause(IO_PAUSE_MS); continue; }
        return !page.isClosed() && (await this.ev(() => document.readyState === 'complete').catch(() => false));
      }
      const io = p.requests > held() + this.never.size || this.inflight.size > 0 || this.#reading() || p.workers > 0;
      if (p.workers && p.requests <= held() + this.never.size && !this.inflight.size) { busy ??= Date.now(); if (Date.now() - busy > WORKER_MS) await this.ev(() => window.__wrkrState.silence()).catch(() => {}); } else busy = null;
      if (!io && !p.timers && !p.frames && !p.messages) {
        this.waits = '';
        // Nothing pending, and nothing after the browser has drawn once more: with a frame it tells the page that an
        // address changed, that something has another size or came into view, and runs a module it has just read.
        if (this.drawn && !rested) { rested = true; await this.ev(DRAWN).catch(() => {}); continue; }
        // (what no counter sees: a service worker still on its way to taking over)
        if (!(await settling())) return true;
        if (this.awaited && ++stirred > STIRS) return false;   // it goes on moving, whatever is waited for
        rested = false;
        await pause(IO_PAUSE_MS);
        continue;
      }
      rested = false;
      const now = `${p.requests} ${p.timers} ${p.frames} ${p.messages} ${p.workers} ${this.inflight.size} ${this.awaited?.().length ?? ''}`;
      if (now !== last) { last = now; since = Date.now(); }
      if (this.awaited) {
        // In step. The browser is at work (a server, a worker, a database, a script): the page's clock stands still.
        // Messages are on their way without it. What is left when nobody works on it waits for the time itself.
        const browser = this.awaited().length > 0 || this.inflight.size > 0 || this.#reading() || p.workers > 0 || p.work > 0;
        this.waits = browser ? [...new Set([...this.awaited(), ...[...this.inflight].map((q) => `${q.method()} ${q.url().split('?')[0]}`), ...(p.workers > 0 ? ['a worker'] : []), ...(p.work > 0 ? ['the browser itself'] : [])])].sort().join(', ') : '';
        if (browser || ((io || (p.messages && !p.timers && !p.frames)) && Date.now() - since < ALONE_MS)) { await pause(IO_PAUSE_MS); continue; }
        if (clock >= CLOCK_CEILING_MS) return false;
        clock += await this.pass(io ? STALL_STEP_MS : CLOCK_STEP_MS, 'step');
        since = Date.now();
      } else if (!io && clock < CLOCK_CEILING_MS) { await this.pass(CLOCK_STEP_MS); clock += CLOCK_STEP_MS; }
      else if (!io) return false;
      else if ((p.timers || p.frames || p.workers) && clock < CLOCK_CEILING_MS && Date.now() - since >= IO_STALL_MS) {
        // (a request that waits on the page's own timers, as a mock service worker's delay() does)
        await this.pass(STALL_STEP_MS); clock += STALL_STEP_MS; since = Date.now();
      } else await pause(IO_PAUSE_MS);
    }
    if (process.env.WRKR_DEBUG) console.log(`    not drained at ${page.url()}`);
    return false;
  }
}
