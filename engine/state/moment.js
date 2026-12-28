// What a page does by itself after a step, and when that is over.
//
// The page's clock is ours (stage.js), so somebody has to say how far it goes on. The page does: it moves from one of its
// own timers to the next until nothing that this step began is open. A step begins timers, those begin others: a family.
// What earlier steps left behind (a clock on the page, a poll) runs along when its time has come, and is not waited for.
// So where the clock stands after a step depends on what the page did and on nothing else: not on how fast the computer
// is, nor on how long an answer took, for while the page waits for the browser its clock stands still (verify's drive.js).
//
// Some never come to an end: a clock, an animation that goes on for good. Which these are is seen, not guessed: a timer set
// again and again from the same place in the code, and still set when the limit is reached. From then on a step does not
// wait for that place to come to rest; an animation that is known to go on for good is drawn a few times a second, and
// every other one as fast as the browser draws, so that it is over when somebody sees it over.
//
// MOST bounds the work and decides nothing: a page that reaches it stands wherever it happened to be, so that is told
// ('endless'), and whoever compares two pages does not compare them from there on.
//
// Movement made in CSS runs on the browser's own clock. It is brought to its end as soon as it is met, with the events an
// app waits for; what moves for ever stands at its start, and what begins again in the same step waits for the next one.
// Movement a picture brings along (animate in an svg) runs on a clock of each picture. That is stopped, and set to where
// the last movement that has an end is over: a page at rest is one that nothing moves on, and the browser draws nothing for it.
//
// Movement written in script goes from frame to frame (requestAnimationFrame). Whoever looks before all is over asks for a
// moment at which none of this step's is on its way (`drawing`): in the middle of it a page shows a thing nobody is meant to
// see standing. And what a page asks the browser to measure (ResizeObserver, IntersectionObserver) is told with the next
// frame the browser draws, however long that takes: the page's clock stands still until then, like for any other answer.

/** In page, before pending.js, which would count its messages too: window.__wrkrMoment. */
const MOMENT = (MOST, FRAME_MS) => {
  const c = globalThis.__pwClock?.controller, S = (window.__wrkrState ??= {});
  if (!c || window.__wrkrMoment) return;
  const call = c._callFirstTimer, real = c._embedder, channel = new MessageChannel(), turns = [], of = new Map(), add = c.addTimer;
  // Between two timers everything else gets its turn. By a message: the browser makes a timer of 0 ms wait 4 when many
  // follow each other, and an animation written in script has hundreds.
  channel.port1.onmessage = () => turns.shift()?.();
  const turn = () => new Promise((ok) => { turns.push(ok); channel.port2.postMessage(0); });
  const drawn = () => new Promise((ok) => { const b = globalThis.__pwClock.builtins; b.requestAnimationFrame(() => b.requestAnimationFrame(() => b.setTimeout(ok, 0))); });
  // (where in the code a timer was set, in the same words in both versions, each at an address of its own)
  const place = (id) => (c._timers.get(id)?.error?.stack ?? '').split('\n').slice(1).join('\n').replaceAll(location.origin, '');
  // (the browser stops noting what was loaded after 250 files, fewer than a page in development has)
  const loaded = globalThis.__pwClock.builtins.performance; loaded.setResourceTimingBufferSize?.(100_000);
  // The browser's own time limit for a request runs on its own clock. It is a timer like the page's others: it stands still with them.
  if (window.AbortSignal?.timeout) AbortSignal.timeout = (ms) => { const to = new AbortController(); setTimeout(() => to.abort(new DOMException('signal timed out', 'TimeoutError')), ms); return to.signal; };
  const forever = new Set();   // the places that are known never to come to rest
  let step = 1, family = 1, from = null, fired = new Map();
  c._embedder = { ...real, dateNow: () => real.dateNow(), performanceNow: () => real.performanceNow(), setTimeout: (f, ms) => (ms ? real.setTimeout(f, ms) : (turn().then(f), () => {})) };
  c.addTimer = function (o) {
    const mine = S.own ? 0 : family, f = o.func; let at = '';
    const E = Error, was = E.stackTraceLimit; E.stackTraceLimit = 16;   // (half of it is ours)
    const id = add.call(c, typeof f === 'function' ? { ...o, func: (...a) => { family = mine; if (mine === step) fired.set(at, (fired.get(at) ?? 0) + 1); turn().then(() => { family = step; }); return f(...a); } } : o);
    E.stackTraceLimit = was; at = place(id); of.set(id, { mine, at });
    if (o.type === 'AnimationFrame' && forever.has(at)) c._timers.get(id).callAt += FRAME_MS;
    return id;
  };
  // The document, and the trees of its own that web components keep, also those that are shut to everybody else.
  const trees = new Set(), attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function () { const root = attach.apply(this, arguments); trees.add(new WeakRef(root)); return root; };
  const roots = () => { const l = [document]; for (const r of trees) { const root = r.deref(); if (!root) trees.delete(r); else if (root.isConnected) l.push(root); } return l; };
  // (The document's own are kept by the browser from one look to the next, until something is put in or taken out.)
  const MOVES = ['animate', 'animateTransform', 'animateMotion', 'set'], own = MOVES.map((n) => document.getElementsByTagNameNS('http://www.w3.org/2000/svg', n));
  // (Once for each element in a step: whoever begins to watch it again whenever it is told would never be through.)
  let measured = new WeakSet(), measuring = false;
  for (const O of [window.ResizeObserver, window.IntersectionObserver]) if (O) { const observe = O.prototype.observe; O.prototype.observe = function (e) { if (e instanceof Element && !measured.has(e)) { measured.add(e); measuring = true; } return observe.apply(this, arguments); }; }
  const told = () => { const was = measuring; measuring = false; return was; };
  const outer = (e) => { let s = e.ownerSVGElement; while (s?.ownerSVGElement) s = s.ownerSVGElement; return s; };
  /** A length of time as an svg writes it: 3s, 500ms, 0:03. Infinity where it says none. */
  const seconds = (t) => { const m = /^(?:(?:(\d+):)?(\d+):)?([\d.]+)(h|min|ms|s)?$/.exec(t?.trim() ?? ''); return m ? Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3]) * ({ h: 3600, min: 60, ms: 0.001 }[m[4]] ?? 1) : Infinity; };
  /** When a movement of a picture is over, on the picture's clock; null: never, or it has not begun and nothing says that it will. */
  const over = (e) => {
    let start, once; try { start = e.getStartTime(); } catch { return null; }
    try { once = e.getSimpleDuration(); } catch { return start; }   // (one that lasts for good without moving: it is there from its start)
    const times = e.getAttribute('repeatCount'), long = e.getAttribute('repeatDur'), most = seconds(long), all = times === 'indefinite' || (!times && long) ? Infinity : once * (Number(times) || 1);
    return Number.isFinite(Math.min(all, most)) ? start + Math.min(all, most) : null;
  };
  /** Stops the clock of every picture that has movement, where what has an end has ended. Did any of it still go? */
  const stand = () => {
    const at = new Map(); let went = false;
    for (const e of [...own.flatMap((l) => [...l]), ...roots().slice(1).flatMap((r) => [...r.querySelectorAll(MOVES.join())])]) { const s = outer(e); if (s) at.set(s, [...at.get(s) ?? [], e]); }
    for (const [s, l] of at) {
      const had = ended.get(s) ?? ended.set(s, new Set()).get(s), first = !s.animationsPaused(), now = first ? 0 : s.getCurrentTime(), due = l.filter((e) => !had.has(e)).map((e) => [e, over(e)]).filter(([, t]) => t !== null && t > now), to = Math.max(now, ...due.map(([, t]) => t));
      if (!first && to === now) continue;
      s.pauseAnimations(); s.setCurrentTime(to); for (const [e] of due) had.add(e); went = true;
    }
    return went;
  };
  // ended: the movements that have ended in this step, each of an element. waiting: the ones that began again.
  let ended = new WeakMap(), waiting = [];
  const still = () => {
    const moving = [...new Set(roots().flatMap((r) => r.getAnimations()))].filter((a) => (a.playState === 'running' || a.pending) && !waiting.includes(a));
    for (const a of moving) try {
      const e = a.effect?.target, had = e && (ended.get(e) ?? ended.set(e, new Set()).get(e)), name = `${a.effect?.pseudoElement ?? ''} ${a.animationName ?? a.transitionProperty ?? a.id}`, again = had?.has(name);
      if (!again && Number.isFinite(Number(a.effect?.getComputedTiming().endTime))) { had?.add(name); a.finish(); } else { a.pause(); a.currentTime = 0; if (again) waiting.push(a); }
    } catch { a.cancel(); }
    return stand() || moving.length > 0;
  };
  /** Scripts' messages to themselves, movement, and what is to be measured: until none is under way. */
  const rest = async () => { let n = 0; do { for (; n < MOST && S.pending.messages; n++) await turn(); } while (n++ < MOST && [told(), still()].includes(true) && (await drawn(), true)); if (n >= MOST) S.pending.messages = 0; return n < MOST; };
  const open = (until, known = []) => [...c._timers.values()].filter((t) => { const x = of.get(t.id); return x?.mine === step && t.callAt <= until && !known.includes(x.at); });
  const fire = async (until) => { const r = await call.call(c, until); if (r.error) (window.reportError ?? console.error)(r.error); return r.timerFound; };
  window.__wrkrMoment = {
    /** A step begins. */
    begin(n) { step = family = n; from = c._now.ticks; fired = new Map(); ended = new WeakMap(); measured = new WeakSet(); for (const a of waiting.splice(0)) try { a.play(); } catch { /* gone with its element */ } for (const id of of.keys()) if (!c._timers.has(id)) of.delete(id); },
    /**
     * On from timer to timer, until this step has none open that is due within `limit` ms of its beginning, or one of them
     * has asked the browser for something: the answer comes in the moment it was asked for. Gives 'rest', 'asked', or
     * 'endless' when it goes on for more timers than anybody waits for. known: places that never come to rest, and are
     * not waited for; slow: the same, also where they are. begun: how
     * often the page had asked when somebody last saw that all of it is answered; if it has asked since, not one timer goes off.
     * drawing: only as far as nothing is on its way from frame to frame any more, whatever else is to come.
     */
    async run(limit, known, begun = S.begun, slow = [], drawing = false) {
      for (const at of slow) forever.add(at);
      c._replayLogOnce();   // (what Playwright was told before this document was there: taken in before the first timer, or it sets the clock back later)
      const until = (from ??= c._now.ticks) + limit;
      if (!(await rest())) return 'endless';
      for (let n = 0; S.begun === begun; n++) {
        const l = open(until, known);
        if (!(drawing ? l.filter((t) => t.type === 'AnimationFrame') : l).length) return 'rest';
        if (n >= MOST) return 'endless';
        await fire(Math.min(...l.map((t) => t.callAt)));
        if (!(await rest())) return 'endless';
      }
      return 'asked';
    },
    /** Is something of this step's still open within so many ms? drawing: something that goes from frame to frame? */
    open: (limit, known, drawing = false) => open((from ??= c._now.ticks) + limit, known).some((t) => !drawing || t.type === 'AnimationFrame'),
    /** The places that have set a timer again and again in this step and still do. */
    loops: () => [...new Set(open(Infinity).map((t) => of.get(t.id).at))].filter((at) => at && fired.get(at) > 1),
    now: () => { c._replayLogOnce(); return c._now.time; },
    /** Is there no timer at all, of any step, due within so many ms? Then the page shows until then what it shows now. */
    calm: (ms) => c._firstTimer(c._now.ticks + ms) === null,
    /**
     * What this step has set and nobody waited for, being too far off: [{ ms from now, stack: where it was set, again }].
     * again: it goes off over and over (a countdown), whichever step set it: how far that goes nobody knows, so a person
     * waits for the next time. Not the drawing of frames: that is no time anybody waits for.
     */
    waiting: () => [...c._timers.values()].filter((t) => of.has(t.id)).map((t) => ({ t, x: of.get(t.id) })).map(({ t, x }) => ({ t, x, again: t.type === 'Interval' || fired.get(x.at) > 1 }))
      .filter(({ t, x, again }) => (again ? t.type === 'Interval' || (t.type === 'Timeout' && x.mine === step) : x.mine === step)).map(({ t, again }) => ({ ms: t.callAt - c._now.ticks, stack: t.error?.stack ?? '', again })),
    /** Somebody waits for all of these now: they are this step's. And once they have gone off, what they began is followed from there. */
    adopt() { for (const [id, x] of of) if (x.mine && c._timers.has(id)) x.mine = step; },
    arrived() { from = c._now.ticks; },
    /** Will a script that has come be read? By what asked for it: `true`, `false` (fetched ahead, used perhaps later), or null, when this page does not know it. */
    reads(url) { const l = loaded.getEntriesByName(url); return l.length ? l.some((e) => e.initiatorType !== 'link') || [...document.querySelectorAll('link[rel~=modulepreload]')].some((e) => e.href === url) : null; },
    /** On to a moment another page of the same walk is at already, or until it asks for something. Gives what `run` gives. */
    async to(time) {
      c._replayLogOnce();
      const until = c._now.ticks + time - c._now.time, begun = S.begun;
      for (let n = 0; c._firstTimer(until); n++) { if (n >= MOST) return 'endless'; await fire(until); if (!(await rest())) return 'endless'; if (S.begun !== begun) return 'asked'; }
      c._advanceNow(until);
      return 'rest';
    },
  };
};
export const MOMENT_SCRIPT = (most, frame) => `(${MOMENT})(${most}, ${frame});`;
