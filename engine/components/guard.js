// A route's steps under a watchdog: a page that crashes, or a step that waits
// past its budget, ends the route (recorded with the step it was in) instead
// of hanging the run. The route's pages are closed so its pending calls end,
// and the run carries on with the next route.
//
//   const guard = new RouteGuard();
//   guard.begin();                       // per route
//   guard.watch(page, context);          // every page the route opens
//   await guard.run(async () => {        // the route's body
//     guard.at('base', 4 * MIN);         // each step: its name and budget
//     ...
//   });                                  // throws RouteAbort on a crash or an overrun
//   await guard.closeAll();
//
// An ended route's body may still be running when the next route begins (its
// calls end as its pages close): its steps and pages are told apart by the run
// they belong to, so they never touch the next route's budget.
import { AsyncLocalStorage } from 'node:async_hooks';

export class RouteAbort extends Error {
  constructor(kind, state, ms = null) {
    super(`${kind} during ${state ?? 'start'}${ms ? ` (budget ${Math.round(ms / 1000)} s)` : ''}`);
    this.kind = kind; // 'crashed' | 'step timeout' | 'ended'
    this.state = state;
  }
}

export class RouteGuard {
  constructor() { this.contexts = new Set(); this.store = new AsyncLocalStorage(); this.n = 0; this.begin(); }

  begin() {
    clearTimeout(this.timer);
    this.current = ++this.n;
    this.state = null;
    this.aborted = null;
    this.signal = new Promise((_, reject) => { this.fail = reject; });
    this.signal.catch(() => {});
  }

  // (A call from an ended route's body, or from outside run(): not this route's.)
  mine() { const r = this.store.getStore(); return r === undefined || r === this.current; }

  abort(e) {
    if (this.aborted) return;
    this.aborted = e;
    clearTimeout(this.timer);
    this.fail(e);
  }

  // A step starts: its name, and the most it may take.
  at(state, ms) {
    if (!this.mine()) throw new RouteAbort('ended', state);
    this.state = state;
    clearTimeout(this.timer);
    if (this.aborted) throw this.aborted;
    this.timer = setTimeout(() => this.abort(new RouteAbort('step timeout', state, ms)), ms);
  }

  // A page of this route: a renderer crash ends the route.
  watch(page, context = null) {
    const run = this.current;
    if (!this.mine()) { context?.close?.().catch(() => {}); throw new RouteAbort('ended', this.state); }
    if (context) { this.contexts.add(context); context.once?.('close', () => this.contexts.delete(context)); }
    page.once('crash', () => { if (run === this.current) this.abort(new RouteAbort('crashed', this.state)); });
  }

  // The route's body, raced against a crash or an overrun.
  async run(body) {
    const work = this.store.run(this.current, body);
    work.catch(() => {});
    try { return await Promise.race([work, this.signal]); } finally { clearTimeout(this.timer); }
  }

  // Close every page the route left open (a hung call on one ends with it).
  async closeAll() {
    const all = [...this.contexts];
    this.contexts.clear();
    await Promise.all(all.map((c) => c.close().catch(() => {})));
  }
}
