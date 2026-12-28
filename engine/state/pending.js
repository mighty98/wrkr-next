// What a page still has to do: requests, timers, frames, idle callbacks, messages between scripts and answers from
// workers are counted, so "done" is one look at nothing pending, never a quiet spell. Runs in the page before its own
// code. Used by whoever opens a page: a render of an explored state (render.js, with probe.js after it) and a visit of
// verify's (session.js).
export function installPending() {
  const S = (window.__wrkrState ??= {});
  // Quiescence: count work still queued so the engine waits for real idleness
  // instead of sleeping. Timers longer than a second (polling, toasts) aren't
  // pending work: a page that polls never goes idle otherwise.
  const SHORT_TIMER_MS = 1000;
  // (later: what waits for more time than that: a message that fades, a save once one stops typing, an interval, a
  // loop. Not waited for; who drives the page may let the time pass.)
  // (work: those of the requests that the browser itself is at, a file read, a picture unpacked: no server is asked.
  // begun: how often anything was asked for so far.)
  let open = 0;
  S.begun = 0;
  S.pending = { get requests() { return open; }, set requests(n) { if (n > open) S.begun += n - open; open = n; }, work: 0, timers: 0, frames: 0, later: 0, locks: [] };
  // (requested: the data requests the page made, by URL, to tell which of
  // them something in the browser answered before they reached the engine.)
  S.requested = [];
  const known = new Set(), requested = (u) => { try { const url = new URL(String(u), location.href).href.split('#')[0]; if (!known.has(url)) { known.add(url); S.requested.push(url); } } catch { /* no address */ } };
  const _open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) { requested(url); return _open.call(this, method, url, ...rest); };
  const _fetch = window.fetch;
  window.fetch = function (...a) {
    requested(a[0] instanceof Request ? a[0].url : a[0]);
    S.pending.requests++;
    return _fetch.apply(this, a).finally(() => { S.pending.requests--; });
  };
  // (A response's body read is the request still at work: a fetch resolves
  // before its body arrives, and a loop that fetches its next page once it
  // has read this one (`await (await fetch(...)).json()`) would otherwise be
  // idle in between, settled mid-loop or not by timing alone.)
  for (const k of ['json', 'text', 'arrayBuffer', 'blob', 'formData']) {
    const read = Response.prototype[k];
    Response.prototype[k] = function (...a) { S.pending.requests++; return read.apply(this, a).finally(() => { S.pending.requests--; }); };
  }
  const _send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...a) {
    S.pending.requests++;
    this.addEventListener('loadend', () => { S.pending.requests--; }, { once: true });
    return _send.apply(this, a);
  };
  // (A timer may be given its work as text, as a browser takes it.)
  const work = (fn) => (typeof fn === 'function' ? fn : () => (0, eval)(String(fn)));   // eslint-disable-line no-eval
  const finishers = new Map();
  const _setTimeout = window.setTimeout;
  const _clearTimeout = window.clearTimeout;
  // A timer each callback of which sets the next one (a progress bar
  // ticking with growing delays, a poll) is a loop, not pending work: past
  // LOOP_LINKS links of one chain its timers don't count, as a long timer
  // doesn't. (SvelteKit's realworld layout ticks for 4 s after every
  // navigation; counted, each render waited for the whole of it.)
  const LOOP_LINKS = 3;
  let link = 0; // the chain link of the timer callback running now (0: none)
  window.setTimeout = function (what, ms, ...rest) {
    const fn = work(what), mine = link + 1;
    const run = () => { const outer = link, by = S.by; link = mine; S.by = 'timer'; try { fn(...rest); } finally { link = outer; S.by = by; } };
    const kind = ms > SHORT_TIMER_MS || mine > LOOP_LINKS ? 'later' : 'timers';
    S.pending[kind]++;
    let done = false;
    const finish = () => { if (!done) { done = true; S.pending[kind]--; } };
    const id = _setTimeout(() => { finish(); run(); }, ms);
    finishers.set(id, finish);
    return id;
  };
  window.clearTimeout = function (id) { finishers.get(id)?.(); return _clearTimeout(id); };
  const intervals = new Set(), _setInterval = window.setInterval, _clearInterval = window.clearInterval;
  window.setInterval = function (what, ...a) { const fn = work(what), id = _setInterval.call(this, (...x) => { const by = S.by; S.by = 'timer'; try { fn(...x); } finally { S.by = by; } }, ...a); intervals.add(id); S.pending.later++; return id; };
  window.clearInterval = function (id) { if (intervals.delete(id)) S.pending.later--; return _clearInterval(id); };
  // In a live session (window.__wrkrCountIdle, live.js), an idle callback is
  // pending work too, until it has run or is cancelled: the session's fake
  // clock only runs it when the clock moves on, and uncounted, a page that
  // loads its data from one settled first. Chained past LOOP_LINKS, as
  // timers, it doesn't count. (Not in a cold load, on the real clock: there
  // it runs when the page is idle, and a page that asks for idle callbacks
  // for good, as Mealie's did, never looked idle: every cold render waited
  // out its settle ceiling.)
  if (window.requestIdleCallback) {
    const _ric = window.requestIdleCallback, _cic = window.cancelIdleCallback;
    const idles = new Map();
    window.requestIdleCallback = function (fn, opts) {
      const mine = link + 1;
      let done = mine > LOOP_LINKS;
      if (!window.__wrkrCountIdle) done = true;
      if (!done) S.pending.timers++;
      const finish = () => { if (!done) { done = true; S.pending.timers--; } };
      const id = _ric.call(window, (d) => { finish(); idles.delete(id); const outer = link; link = mine; try { fn(d); } finally { link = outer; } }, opts);
      idles.set(id, finish);
      return id;
    };
    window.cancelIdleCallback = function (id) { idles.get(id)?.(); idles.delete(id); return _cic.call(window, id); };
  }
  // (A timer cancelled by another kind's cancel, an idle callback with
  // clearTimeout, as Twenty's scheduler does: a browser does nothing; the
  // engine's fake clock (live.js) throws "Cannot clear timer". Nothing, as
  // in a browser.)
  for (const k of ['clearTimeout', 'clearInterval', 'cancelIdleCallback', 'cancelAnimationFrame']) {
    const cancel = window[k];
    if (typeof cancel !== 'function') continue;
    window[k] = function (...a) { try { return cancel.apply(this, a); } catch (e) { if (!/Cannot clear timer/.test(e?.message)) throw e; } };
  }
  // Schedulers (React's among them) queue work through MessageChannel, not
  // timers: count messages posted until their handler has run. Only messages
  // this page will handle count: the port's partner (known from the channel
  // that made both) is listening here. A message to a port handed to a
  // service worker or a frame (MSW's channel to its worker) is handled
  // elsewhere, and would otherwise hold the page busy for good. (A message
  // still undelivered after a short timer's time isn't pending work either.)
  S.pending.messages = 0;
  const partner = new WeakMap();
  const listening = new WeakSet();
  const _Channel = window.MessageChannel;
  window.MessageChannel = function MessageChannel() {
    const c = new _Channel();
    partner.set(c.port1, c.port2);
    partner.set(c.port2, c.port1);
    return c;
  };
  window.MessageChannel.prototype = _Channel.prototype;
  const _post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (...a) {
    const to = partner.get(this);
    if (to && listening.has(to)) {
      S.pending.messages++;
      let done = false;
      const finish = () => { if (!done) { done = true; S.pending.messages = Math.max(0, S.pending.messages - 1); } };
      to.addEventListener('message', finish, { once: true });
      S.own = true; try { _setTimeout(finish, SHORT_TIMER_MS); } finally { S.own = false; }   // (nothing the page set: moment.js)
    }
    return _post.apply(this, a);
  };
  const onmessage = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    configurable: true,
    get() { return onmessage.get.call(this); },
    set(fn) {
      if (typeof fn === 'function') listening.add(this); else listening.delete(this);
      onmessage.set.call(this, fn);
    },
  });
  const _start = MessagePort.prototype.start;
  MessagePort.prototype.start = function () { listening.add(this); return _start.call(this); };
  // (A frame cancelled before it ran isn't pending any more.) An animation
  // each frame of which asks for the next is a loop, not pending work, as a
  // re-arming timer is: past FRAME_LINKS links of one chain its frames don't
  // count. (refine's order page animates its banner every frame: counted,
  // no render went idle, and 409 of 535 were retried.)
  // Past them, the loop's frames come LOOP_FRAME_MS apart: the animation
  // runs as the app wrote it, a few frames a second, so renders at once
  // don't starve the machine (refine's banner, every frame, took 22% of a
  // core a page: on a 2-core runner its loads took 20-27 s and 257 of 402
  // renders were incomplete). Where the page's time is ours (moment.js) the
  // frames come as the browser draws them, and that one says which are slowed.
  const FRAME_LINKS = 3;
  const LOOP_FRAME_MS = 250;
  const _raf = window.requestAnimationFrame;
  const _caf = window.cancelAnimationFrame;
  const frames = new Set();
  const loops = new Map(); // a slowed loop frame's id (negative) -> its timer, then its frame
  let loopIds = 0;
  const ended = (id) => { if (loops.delete(id)) S.pending.later--; };
  let frameLink = 0; // the chain link of the frame callback running now (0: none)
  window.requestAnimationFrame = function (fn) {
    const mine = frameLink + 1;
    const run = (t) => { const outer = frameLink, by = S.by; frameLink = mine; S.by = 'frame'; try { fn(t); } finally { frameLink = outer; S.by = by; } };
    if (mine > FRAME_LINKS && !window.__wrkrMoment) {
      // (Its id is a timer's until the frame is asked for: cancelling either stops it.)
      const late = { raf: null };
      const id = -(++loopIds);
      S.pending.later++;
      const timer = _setTimeout(() => { late.raf = _raf((t) => { ended(id); run(t); }); }, LOOP_FRAME_MS);
      loops.set(id, { timer, late });
      return id;
    }
    S.pending.frames++;
    const id = _raf((t) => { if (frames.delete(id)) S.pending.frames--; run(t); });
    frames.add(id);
    return id;
  };
  window.cancelAnimationFrame = function (id) {
    const loop = loops.get(id);
    if (loop) { ended(id); _clearTimeout(loop.timer); if (loop.late.raf != null) _caf.call(window, loop.late.raf); return; }
    if (frames.delete(id)) S.pending.frames--;
    return _caf.call(window, id);
  };
  // Work the browser does for the page and answers later: what it promises, and what it says by an event. Counted as
  // requests are, until the page has been told.
  const until = (p) => { S.pending.requests++; S.pending.work++; const over = () => { S.pending.requests--; S.pending.work--; }; p.then(over, over); return p; };
  const promised = (on, names) => { for (const k of names) { const f = on?.[k]; if (typeof f === 'function') try { on[k] = function (...a) { const p = f.apply(this, a); return p instanceof Promise ? until(p) : p; }; } catch { /* sealed */ } } };
  promised(window.WebAssembly, ['compile', 'instantiate', 'compileStreaming', 'instantiateStreaming']);
  promised(window.SubtleCrypto?.prototype, ['encrypt', 'decrypt', 'sign', 'verify', 'digest', 'generateKey', 'deriveKey', 'deriveBits', 'importKey', 'exportKey', 'wrapKey', 'unwrapKey']);
  const _text = window.Blob?.prototype.text;
  promised(window.Blob?.prototype, ['arrayBuffer', 'text']);
  promised(window.HTMLImageElement?.prototype, ['decode']);
  promised(window.OffscreenCanvas?.prototype, ['convertToBlob']);
  promised(window.FontFace?.prototype, ['load']);
  promised(window.CacheStorage?.prototype, ['open', 'match', 'has', 'delete', 'keys']);
  promised(window.Cache?.prototype, ['match', 'matchAll', 'add', 'addAll', 'put', 'delete', 'keys']);
  // A lock is given by the browser too, when whoever has it lets it go. That may be never, so each is waited for by its name.
  const lock = window.LockManager?.prototype.request;
  if (lock) window.LockManager.prototype.request = function (name, ...rest) {
    const { locks } = S.pending, mine = String(name), told = rest.pop(); let asked = true; const over = () => { if (asked) locks.splice(locks.indexOf(mine), 1); asked = false; };
    if (typeof told !== 'function') return lock.call(this, name, ...rest, told);
    locks.push(mine); S.begun++;
    const p = lock.call(this, name, ...rest, function (...a) { over(); return told.apply(this, a); }); p.then(over, over); return p;
  };
  // A piece of a stream comes from whoever fills it, a server or the page itself: it is asked for, and the browser is not
  // at work for it.
  for (const [on, k] of [[window.ReadableStreamDefaultReader, 'read'], [window.ReadableStreamBYOBReader, 'read'], [window.ReadableStream, 'pipeTo']]) {
    const f = on?.prototype[k];
    if (f) on.prototype[k] = function (...a) { S.pending.requests++; const p = f.apply(this, a), over = () => { S.pending.requests--; }; p.then(over, over); return p; };
  }
  promised(window, ['createImageBitmap']);
  const toBlob = window.HTMLCanvasElement?.prototype.toBlob;
  if (toBlob) window.HTMLCanvasElement.prototype.toBlob = function (told, ...rest) { S.pending.requests++; return toBlob.call(this, (b) => { S.pending.requests--; told(b); }, ...rest); };
  for (const k of ['readAsText', 'readAsDataURL', 'readAsArrayBuffer', 'readAsBinaryString']) {
    const read = window.FileReader?.prototype[k];
    if (read) window.FileReader.prototype[k] = function (...a) { S.pending.requests++; this.addEventListener('loadend', () => { S.pending.requests--; }, { once: true }); return read.apply(this, a); };
  }
  // The database in the browser: every question to it has an answer by event. (A cursor answers again for each step.)
  const asks = (on, names) => { for (const k of names) { const f = on?.prototype[k]; if (f) on.prototype[k] = function (...a) { const q = f.apply(this, a); waits(q); return q; }; } };
  const waits = (q) => { if (!(q instanceof IDBRequest)) return; S.pending.requests++; let over = false; const done = () => { if (!over) { over = true; S.pending.requests--; } }; for (const e of ['success', 'error', 'blocked']) q.addEventListener(e, done, { once: true }); };
  if (window.IDBRequest) {
    asks(window.IDBFactory, ['open', 'deleteDatabase', 'databases']);
    asks(window.IDBObjectStore, ['get', 'getKey', 'getAll', 'getAllKeys', 'put', 'add', 'delete', 'clear', 'count', 'openCursor', 'openKeyCursor']);
    asks(window.IDBIndex, ['get', 'getKey', 'getAll', 'getAllKeys', 'count', 'openCursor', 'openKeyCursor']);
    for (const k of ['continue', 'advance', 'continuePrimaryKey']) { const f = window.IDBCursor.prototype[k]; window.IDBCursor.prototype[k] = function (...a) { waits(this.request); return f.apply(this, a); }; }
  }
  // What workers were asked and have not answered: one message back for each sent. One that sends more is ahead, and is
  // not waited for; what one never answers (it is told something, not asked) is known from having waited once
  // (stage.js), and from then on taken off.
  S.pending.workers = 0;
  const workers = new Map(), files = new WeakMap(), texts = new Map();
  // (Which file one was made from; or which text, for that has another address each time.)
  for (const [k, f] of [['createObjectURL', (u, [b]) => b instanceof Blob && texts.set(u, b)], ['revokeObjectURL', (_, [u]) => texts.delete(u)]]) URL[k] = new Proxy(URL[k], { apply(of, on, a) { const r = Reflect.apply(of, on, a); f(r, a); return r; } });
  const named = (t) => { let n = 0; for (let i = 0; i < t.length; i++) n = (Math.imul(n, 31) + t.charCodeAt(i)) | 0; return `text ${t.length} ${n}`; };
  if (window.Worker) window.Worker = new Proxy(window.Worker, { construct(of, a, as) { const w = Reflect.construct(of, a, as); try { const u = new URL(a[0], document.baseURI); if (u.protocol !== 'blob:') files.set(w, u.href.split(/[?#]/)[0]); else if (texts.has(u.href)) _text.call(texts.get(u.href)).then((t) => files.set(w, named(t)), () => {}); } catch { /* no address */ } return w; } });
  const owing = () => { S.pending.workers = [...workers.values()].reduce((n, w) => n + Math.max(0, w.open - w.told), 0); };
  const _ask = window.Worker?.prototype.postMessage;
  if (_ask) window.Worker.prototype.postMessage = function (...a) {
    let w = workers.get(this);
    if (!w) {
      workers.set(this, w = { open: 0, told: 0 });
      const answered = () => { w.open = Math.max(0, w.open - 1); w.told = Math.min(w.told, w.open); owing(); };
      this.addEventListener('message', answered);
      this.addEventListener('error', answered);
    }
    w.open++; owing();
    return _ask.apply(this, a);
  };
  const _end = window.Worker?.prototype.terminate;
  if (_end) window.Worker.prototype.terminate = function () { workers.delete(this); owing(); return _end.call(this); };
  S.owing = () => [...workers].filter(([, w]) => w.open > w.told).map(([k]) => files.get(k) ?? null);
  S.silence = () => { for (const w of workers.values()) w.told = w.open; owing(); };
  S.idle = (ignoreRequests) => (ignoreRequests || S.pending.requests === 0) && S.pending.timers === 0 && S.pending.frames === 0 && S.pending.messages === 0;
  // Quiet over counted frames: true once the page has been idle at n of its
  // own frames in a row. The window is the page's frames, not wall time: the
  // engine polling every 50 ms saw three quiet polls cover more or less of the
  // page's work as the machine's load changed, and one route rendered 2 blocks
  // in one run and 7 in the next at equal renders (slot 194). (A hidden page
  // gets no frames: there a frame is a 16 ms timer. The engine caps the wait.)
  S.quietFrames = (ignoreRequests, n) => new Promise((resolve) => {
    let quiet = 0;
    const next = (f) => (document.hidden ? _setTimeout(f, 16) : _raf(f));
    const tick = () => { quiet = S.idle(ignoreRequests) ? quiet + 1 : 0; if (quiet >= n) resolve(true); else next(tick); };
    next(tick);
  });
}

export const PENDING_SCRIPT = `(${installPending})();\n//# sourceURL=wrkr-probe`;
