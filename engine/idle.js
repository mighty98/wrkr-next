import { AsyncLocalStorage } from 'node:async_hooks';

// Waiting for a page to finish reacting to input, instead of sleeping.
//
// The tracker counts work the page queued *because of the input*: short timers
// (<= 1s; longer ones are polling, toasts, autoplay), animation frames and
// MessageChannel messages (React's scheduler and similar) scheduled while the
// input's events are dispatched, or by callbacks of such work in turn
// (causality is passed from a callback to what it schedules). Work the page
// queues on its own (carousels, ad loops, polling) is not the input's
// reaction and is not waited for: v0.6 waited for the whole page to return to
// its pre-input activity level, which on busy pages often never happened, so
// every key press cost the full settle budget. "Settled" = no work caused by
// the input is pending.
export async function installIdleTracker(page) {
  await page.evaluate(() => {
    if (window.__wrkrIdle) return;
    // armed: id of the input about to be dispatched; open: its events are
    // being dispatched; current: cause of the callback running now; windows:
    // causes of messages in flight (a message's handler runs in that window).
    const t = { cause: 0, armed: 0, open: 0, current: 0, windows: [], pending: new Map() };
    const tag = () => t.current || t.open || t.windows[0] || 0;
    const add = (c, d) => { if (c) t.pending.set(c, (t.pending.get(c) ?? 0) + d); };
    // Run a callback under its cause; the cause stays set for the microtasks
    // it queues (promise reactions run right after it).
    const run = (c, fn, args) => {
      const prev = t.current;
      t.current = c;
      try { return fn(...args); } finally { queueMicrotask(() => { t.current = prev; }); }
    };
    const st = window.setTimeout, ct = window.clearTimeout, raf = window.requestAnimationFrame, caf = window.cancelAnimationFrame;
    const finishers = new Map();
    const wrap = (schedule, cancel, finishersMap, countable) => [
      function (fn, ...rest) {
        const c = typeof fn === 'function' && countable(rest) ? tag() : 0;
        if (!c) return schedule(fn, ...rest);
        add(c, 1);
        let done = false;
        const finish = () => { if (!done) { done = true; add(c, -1); } };
        const id = schedule((...a) => { finish(); return run(c, fn, a); }, ...rest);
        finishersMap.set(id, finish);
        return id;
      },
      function (id) { finishersMap.get(id)?.(); finishersMap.delete(id); return cancel(id); },
    ];
    [window.setTimeout, window.clearTimeout] = wrap(st, ct, finishers, (rest) => !(rest[0] > 1000));
    // A frame callback that asks for the next frame is an animation loop: it
    // runs every frame by design, for as long as the animation (or forever,
    // for a carousel), so it is not waited for. Its first frame is.
    let inFrame = false;
    const [rafW, cafW] = wrap(raf, caf, new Map(), () => !inFrame);
    window.requestAnimationFrame = function (fn) {
      if (typeof fn !== 'function') return rafW(fn);
      return rafW((ts) => { inFrame = true; try { return fn(ts); } finally { inFrame = false; } });
    };
    window.cancelAnimationFrame = cafW;
    // A message posted under a cause is in flight until a marker posted right
    // after it on our own channel arrives (port messages are delivered in
    // order), so its handler runs, and schedules, under that cause.
    const marker = new MessageChannel();
    const post = MessagePort.prototype.postMessage;
    marker.port1.onmessage = (e) => { const i = t.windows.indexOf(e.data); if (i >= 0) t.windows.splice(i, 1); add(e.data, -1); };
    MessagePort.prototype.postMessage = function (...a) {
      const c = this === marker.port2 ? 0 : tag();
      const r = post.apply(this, a);
      if (c) { add(c, 1); t.windows.push(c); post.call(marker.port2, c); }
      return r;
    };
    // The input's own events open its window.
    // (Kept on the tracker, t.input: checks that ask whether the page itself listens for keys,
    // render-checks.js characterKeyShortcuts, leave this one out.)
    const wrkrIdleInput = function wrkrIdleInput() { if (t.armed) t.open = t.armed; };
    for (const type of ['keydown', 'keypress', 'keyup', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'focusin', 'focusout', 'input', 'change', 'pointermove', 'mousemove', 'mouseover']) {
      window.addEventListener(type, wrkrIdleInput, { capture: true });
    }
    t.setTimeout = st;
    t.input = wrkrIdleInput;
    window.__wrkrIdle = t;
    window.__wrkrPending = (c) => (c === undefined ? [...t.pending.values()].reduce((a, b) => a + b, 0) : Math.max(0, t.pending.get(c) ?? 0));
  });
}

// Start tracking the reaction to the next input: call just before the input.
// Returns the input's cause id, for settle().
export const baseline = (page) => page.evaluate(() => {
  const t = window.__wrkrIdle;
  if (!t) return 0;
  t.armed = ++t.cause;
  t.open = 0;
  return t.cause;
}).catch(() => 0);

// No work caused by the input pending. With causality tracked, one
// observation is exact: a callback decrements and re-schedules within one
// task, which no check can see half-done (v0.6 needed three consecutive quiet
// checks because it compared page-wide counts). The cap is a run-time budget
// for pages that keep reacting.
const SETTLE_BUDGET_MS = 2000;
export const settle = (page, cause = 0) => page.waitForFunction((cause) => {
  const t = window.__wrkrIdle;
  if (!t || !cause) return true;
  t.armed = 0; t.open = 0;
  return window.__wrkrPending(cause) === 0;
}, cause, { polling: 16, timeout: SETTLE_BUDGET_MS }).catch(() => {});

// In-page form of settle (for use inside an evaluated function): resolves
// when no work caused by `cause` is pending, or after the settle budget.
export function settleInPage(cause, budget = SETTLE_BUDGET_MS) {
  const t = window.__wrkrIdle;
  if (!t || !cause) return Promise.resolve();
  t.armed = 0; t.open = 0;
  const end = performance.now() + budget;
  return new Promise((resolve) => {
    const poll = () => (window.__wrkrPending(cause) === 0 || performance.now() > end ? resolve() : t.setTimeout.call(window, poll, 16));
    poll();
  });
}
export { SETTLE_BUDGET_MS };

// In page: movement made in CSS is on the browser's own clock, and where a thing is while it moves depends on when one
// looks. What moves to an end is there at once, with the events an app waits for; what moves for ever stands at its
// start. Was there any? (The app is told with the next frame.)
export const STILL = () => {
  const moving = document.getAnimations().filter((a) => a.playState === 'running' || a.pending);
  if (!moving.length) return false;
  for (const a of moving) try { if (Number.isFinite(Number(a.effect?.getComputedTiming().endTime))) a.finish(); else { a.pause(); a.currentTime = 0; } } catch { a.cancel(); }
  return true;
};

/**
 * Has the page come to rest after an input? Not only that the work the input caused is done (settle): what it asked a server for
 * is there, what moved has stopped, and after two frames, in which the page is told of all that, there is still nothing.
 * asked: the requests that are open since the input. false: it was still at work when `until` came, and what it shows is halfway to something.
 */
export async function atRest(page, { cause, asked, until }) {
  const busy = () => page.evaluate((c) => window.__wrkrPending?.(c) ?? 0, cause);
  const frames = () => page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(() => ok()))));
  await page.evaluate(() => { const t = window.__wrkrIdle; if (t) t.armed = t.open = 0; });
  while (Date.now() < until) {
    if (asked.size || await busy()) { await new Promise((ok) => setTimeout(ok, 16)); continue; }
    const moved = await page.evaluate(STILL);
    await frames();
    if (!moved && !asked.size && !(await busy())) return true;
  }
  return false;
}

// Deadline for the check currently running; long loops stop when it passes,
// so a check over its budget ends cleanly instead of running on in the
// background while the next check starts. Checks run in two lanes at once
// (check.js): each lane has its own deadline, carried through the lane's
// async calls.
const mainLane = { at: Infinity };
export const lanes = new AsyncLocalStorage();
export const deadline = new Proxy({}, {
  get: (_, k) => (lanes.getStore() ?? mainLane)[k],
  set: (_, k, v) => { (lanes.getStore() ?? mainLane)[k] = v; return true; },
});
export const overBudget = () => Date.now() > deadline.at;
