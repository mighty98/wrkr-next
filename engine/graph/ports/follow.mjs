// An answer, followed from the call of the library to where its fields are read: through the functions that ask for it and
// give it on, a component's state and its parts, and what is called with it.
//
// Below the call that says the address there is only what a project does with every answer alike: of that, what comes out
// at the other end counts (`Way.at`, see flow.mjs), once for all requests that go through it. From there on every field
// that is taken out counts, and every place where the answer goes on to somebody who is not seen.
import { isTest } from '../kinds.mjs';
import { lineOf } from './checks.mjs';
import { around, within } from './callers.mjs';
import { Flow, HELD, every } from './flow.mjs';
import { GIVES, HANDS, HOLDERS, ITEM, KEEPS, LISTS, LOOKS, PUTS, SAME, STREAMS, WAITS } from './libraries.mjs';
import { Hot } from './hot.mjs';
import { METHODS } from './shape.mjs';
import { OBJECT, handsOn } from './trace.mjs';

/** What every list and text has: an answer that is one of these has no fields to miss. */
const FIELDS_OF_ALL = new Set(['length']);

export class Follow {
  /** @param callers who calls a function (callers.mjs) */
  constructor(trace, callers) { this.trace = trace; this.r = trace.r; this.callers = callers; this.known = new Map(); }

  /**
   * What is taken out of an answer: { read: [{ names, line, path, sure }], open: [{ names, why, line, path }] }. `names` is the
   * way to the field, with ITEM for any one thing of a list; `sure`: what it is taken out of can be nothing else. What is at
   * the names of `open` goes on to where nobody looks: with nothing there, no other field is read. null when it is not known where the answer comes out.
   */
  of(port) {
    const { chain, got } = port, { gives } = got.thing.request;
    if (!gives?.length) return null;
    const ways = gives.map((at) => ({ at, of: [] })), flow = new Flow(this.trace);
    return this.with(flow, () => {
      if (chain.length === 1) flow.mark(chain[0].e, ways); else if (!this.handOver(flow, chain[0], this.below(chain, 1, ways))) return null;
      return this.pages(flow, chain[0].site, chain[0].e.line);
    });
  }
  with(flow, work) { const outer = this.trace.flow; this.trace.flow = flow; try { return work(); } finally { this.trace.flow = outer; } }

  /** What the function that is called by a link of the chain does with the answer: { ways, told }. */
  below(chain, k, ways) {
    // by its type alone: the function it was asked of, not the one that asks in its place
    const last = chain[k - 1], typed = last.by === 'type' ? this.trace.into(last.e.for, this.trace.frame(last.site.env()))[0]?.f : null, fn = typed || last.into || around(chain[k].site);
    if (!fn) return { ways: [], told: [] };
    const key = [fn, ...chain.slice(k).map((l) => l.e)].map((x) => this.r.id(x)).join(' ');
    if (!this.known.has(key)) {
      const flow = new Flow(this.trace);
      this.known.set(key, this.trace.watch(() => this.with(flow, () => {
        const inner = k === chain.length - 1 ? flow.mark(chain[k].e, ways) : this.handOver(flow, chain[k], this.below(chain, k + 1, ways)), got = inner && last.by !== 'type' ? new Round(this, flow, fn).go() : null;
        if (got && (got.ways.length || got.told.length)) return got;
        // a function that is given nothing of a type and gives back one has it from outside: from the answer
        return { ways: this.typed(fn), told: [] };
      })));
    }
    const [got, units] = this.known.get(key);
    // what it hangs on, it hangs on for every request that goes through it
    if (this.trace.seen) for (const u of units) this.trace.seen.add(u);
    return got;
  }
  /** Marks what a call gives back, and what it calls functions with that it was given. */
  handOver(flow, { e, site, into }, { ways, told }) {
    const at = this.trace.frame(site.env()), fn = into, put = [];
    if (e.gives !== null) put.push(flow.mark(e.for || e, ways.map((w) => ({ at: [...e.gives || [], ...w.at], of: w.of }))));
    for (const x of e.told || []) for (const f of this.functions(x.e, x.frame)) if (f.params[0]) put.push(flow.mark(f.params[0], ways));
    const args = told.length && fn ? this.trace.enter(fn, e, at).args : null;
    for (const t of told) { const given = args.get(t.p); if (given?.e) for (const y of this.trace.ends(within(given.e, t.path), given.frame)) { const to = y.k === 'function' ? y.f.params?.[t.i] : t.i === 0 && flow.setter(y); if (to) put.push(flow.mark(to, t.ways)); } }
    return ways.length + told.length > 0;
  }
  functions(e, frame) { return this.trace.ends(e, frame).filter((x) => x.k === 'function' && x.f.params).map((x) => x.f); }

  /** Everything that is done with the answer from the function on that asked for it. */
  pages(flow, site, line) {
    const read = new Map(), open = new Map(), own = new Set(), queue = [this.home(site)], times = new Map();
    while (queue.length) {
      const fn = queue.shift(), marks = flow.marks.size;
      if (times.get(fn) === marks) continue;
      times.set(fn, marks);
      const got = new Round(this, flow, fn, flow.homes.has(this.r.owners.get(fn)?.cls)).go();
      for (const x of got.read) read.set(`${x.names.join('.')} ${x.path}:${x.line}`, x);
      for (const x of got.open) open.set(`${x.names} ${x.why} ${x.path}:${x.line}`, x);
      for (const n of got.own) own.add(n);
      for (const f of got.next) queue.push(f);
      if (!fn.params || !(got.ways.length || got.told.length)) continue;
      const calls = [...this.callers.callsOf(fn), ...this.callers.shownAt(fn)].filter((u) => u.by !== 'type' && !isTest(u.site.mod.path));
      if (!calls.length && got.ways.length) { const o = this.r.owners.get(fn); for (const { of } of got.ways) open.set(`${of} up ${o.mod.path}:${fn.start}`, { names: of, why: `${fn.name || 'a function'} gives it back`, path: o.mod.path, line: fn.start }); }
      for (const u of calls) { this.handOver(flow, { ...u, into: fn }, got); queue.push(this.home(u.site)); for (const x of u.e.told || []) for (const f of this.functions(x.e, x.frame)) queue.push(this.top(f)); }
    }
    // what the page puts into the answer itself nobody has to give it; what is read where it was asked for comes first
    const near = (x) => (x.path === site.mod.path && x.line >= line ? 0 : 1);
    return { read: [...read.values()].filter((x) => !own.has(x.names.join('\0'))).sort((a, b) => near(a) - near(b)), open: [...open.values()] };
  }
  /** Where to look for what is done with something at a place: in all of the function that others call, or of the file. */
  home(site) { const f = around(site); return f ? this.top(f) : site.mod; }
  /** The function others call that this one is written in. */
  top(f) { let x = f; for (let o = this.r.owners.get(x); o?.up?.params; o = this.r.owners.get(x)) x = o.up; return x; }

  /** Where in what a value can be the answer is: [{ at, of }]. */
  ways(ends, on = new Set()) {
    const out = [];
    for (const x of ends) {
      if (x.from === HELD) {
        const path = x.path.filter((p) => p !== OBJECT).map((p) => (p.call ? '()' : p));
        for (const { at, of } of x.ways) {
          const n = Math.min(path.length, at.length);
          if (!at.slice(0, n).every((s, i) => s === path[i] || (s === ITEM && typeof path[i] === 'number') || (path[i] === ITEM && typeof s === 'number'))) continue;
          const rest = path.slice(n);
          if (!rest.some((p) => p === '()' || FIELDS_OF_ALL.has(p))) out.push({ at: at.slice(n), of: [...of, ...rest.map((p) => (typeof p === 'number' ? ITEM : p))] });
        }
      } else if (x.k === 'written' && !on.has(x.e)) {
        const { e, frame } = x, next = new Set([...on, x.e]), inner = (v, name) => { if (v && v.k !== 'fn') for (const w of this.ways(this.trace.ends(v, frame), next)) out.push({ at: name === null ? w.at : [name, ...w.at], of: w.of }); };
        if (e.k === 'obj') { for (const [k, v] of e.p) inner(v, k); for (const s of e.spread || []) inner(s, null); }
        else if (e.k === 'seq' || e.k === 'tup') e.e.forEach((v, i) => inner(v, e.many || v?.spread === true ? ITEM : i));
      }
    }
    return [...new Map(out.map((w) => [`${w.at}\0${w.of}`, w])).values()];
  }

  // ---- by its type
  /** Where a function's result has what it was given nowhere: `get<T>(url: string): Promise<{ data: T }>`. */
  typed(f) {
    const free = (f.tps || []).filter((n) => !(f.params || []).some((p) => names(p.t, n)));
    return free.flatMap((n) => this.inType(f.ret, n, this.r.env(f))).map((at) => ({ at, of: [] }));
  }
  inType(t, n, env, on = new Set()) {
    if (!t || on.has(t)) return [];
    const next = new Set([...on, t]), inner = (x, name, at = env, as = n) => this.inType(x, as, at, next).map((l) => (name === null ? l : [name, ...l]));
    switch (t.k) {
      case 'wait': return inner(t.t, null);
      case 'seq': return inner(t.t, ITEM);
      case 'tup': return t.t.flatMap((x, i) => inner(x, i));
      case 'obj': return (t.p || []).flatMap(([k, x]) => inner(x, k));
      case 't': {
        if (t.n === n) return [[]];
        const at = (t.a || []).findIndex((x) => names(x, n));
        if (at < 0) return [];
        const ours = [...this.r.type({ ...t, a: undefined }, env)].filter((v) => v.k === 'inst' && v.c.tps?.[at]);
        if (ours.length) return ours.flatMap(({ c }) => (t.a[at].n === n ? (c.fields || []).flatMap((x) => inner(x.t, x.n, this.r.classEnv(c), c.tps[at])) : []));
        const x = this.trace.ask(() => this.trace.typed(t, this.trace.frame(env)))[0];
        return x?.k === 'outside' && HOLDERS[env.mod.lang]?.[x.from]?.[x.name] === at ? inner(t.a[at], null) : [];
      }
      default: return [];
    }
  }
}
/** Is this name written in a type? */
const names = (t, n) => !!t && typeof t === 'object' && (Array.isArray(t) ? t.some((x) => names(x, n)) : (t.k === 't' && t.n === n) || Object.entries(t).some(([k, x]) => k !== 'cut' && typeof x === 'object' && names(x, n)));

/** One function that has the answer, with those written in it and those it calls with it. */
class Round {
  constructor(follow, flow, fn, own = false) { this.follow = follow; this.flow = flow; this.hot = new Hot(flow, fn, [], own); this.trace = follow.trace; this.r = follow.r; this.fn = fn; this.read = []; this.open = []; this.next = new Set(); this.told = []; this.ways = []; this.seen = new Set(); this.own = new Set(); }

  go() {
    const { trace, fn } = this;
    if (fn.params) this.ways = this.held(fn.returns || [], trace.home(fn));
    this.walk(fn, trace.home(fn));
    return this;
  }
  held(list, at) { return this.follow.ways(list.flatMap((e) => this.ends(e, at))); }
  /** What an expression can be, when it can be this at all. */
  ends(e, at) { return e && this.hot.may(e) ? this.trace.ends(e, at) : []; }

  walk(x, at) {
    const { trace, r, follow } = this, { path, lang } = at.env.mod;
    if (this.seen.has(x) && !at.args) return;
    this.seen.add(x);
    const take = (l, name, line) => {
      if (FIELDS_OF_ALL.has(name)) return;
      const ways = follow.ways(l).filter((w) => !w.at.length), sure = ways.length === 1 && l.every((y) => y.from === HELD || y.k === 'nothing' || (y.k === 'written' && y.e.k === 'lit' && y.e.t === 'null'));
      for (const w of ways) this.read.push({ names: [...w.of, name], line, path, sure });
    };
    const apart = (to, l, line) => trace.apart(to, l, (t, ends) => { if (t.key) take(ends, t.key, line); });
    (x.params || []).forEach((p, i) => { if (Array.isArray(p.n) && (at.args?.has(p) || this.hot.gets(p))) apart(p.n, trace.ask(() => trace.param(p, i, at, new Set())), x.line); });
    for (const b of x.binds || []) if (Array.isArray(b.to) && b.v && this.hot.gives(b)) apart(b.to, trace.ask(() => trace.source(b.v, at, new Set())), lineOf(b.v.e) || x.start || 0);
    const gone = new Set(), on = (e) => { for (const y of parts(e)) if (!gone.has(y)) { gone.add(y); if (y.k === 'sub') this.byName(y, at, take); } };   // where it is taken on in a way that is looked at
    for (const b of x.binds || []) for (const s of b.v?.of?.length ? b.v.of : [b.v]) on(s?.e);
    for (const e of x.returns || []) on(e);
    const calls = [...(x.refs || []), ...(x.again || [])].filter((e) => e.call && (e.args || e.props));
    for (const g of x.gets || []) if (!g.set) { on(g.o); take(this.ends(g.o, at), g.key, g.line); }
    for (const e of x.refs || []) if (e.k === 'attr') {
      on(e.o);
      const by = METHODS[lang]?.[e.n];
      if (!e.call) { if (!e.store) take(this.ends(e.o, at), e.n, e.line); } else if (by !== undefined && e.args?.[by]?.v !== undefined) take(this.ends(e.o, at), e.args[by].v, e.line);
    }
    for (const e of calls) {
      const all = e.args ? [...e.args, ...Object.values(e.kw || {})] : [e.props];
      const mine = e.k === 'attr' && e.args?.[0] && e.args[0].k !== 'fn' && this.hot.may(e.o) && trace.ask(() => this.flow.handed(e, at));
      if (mine) for (const y of trace.ends(e.args[0], at)) if (y.k === 'function' && y.f.params) this.into(y, e, at, mine);
      all.forEach((a, i) => {
        if (!a || a.k === 'fn') return;
        on(a);
        // `tell(...args)`: each at its own place
        for (const [n, ways] of a.spread === true ? byArgument(this.held([a.o], at), 0, 'apply') : [[0, this.held([a], at)]]) if (ways.length) this.given(e, i + n, ways, at, path);
      });
    }
    for (const s of x.stores || []) { on(s.e); for (const { at: rest, of } of this.held([s.to.o], at)) if (!rest.length) this.own.add([...of, s.to.n].join('\0')); this.lost(this.held([s.e], at), `it is kept in ${s.to.n}`, path, s.to.line); }
    for (const p of x.puts || []) { on(p.e); if (!this.flow.writes(this.fn, p.o)) this.lost(this.held([p.e], at), 'it is kept in a list', path, p.line); }
    const { cls } = r.owners.get(x) || {};
    for (const f of cls?.fields || []) if (f.fn === x && f.e?.e) { on(f.e.e); const ways = this.held([f.e.e], at); if (ways.length) this.all(cls); this.lost(ways, `it is kept in ${f.n}`, path, lineOf(f.e.e) || x.start); }
    for (const e of x.refs || []) if (!gone.has(e) && !e.idle && !e.call && !e.store) this.lost(this.held([e], at), 'it goes somewhere else', path, e.line);
    for (const f of [...(x.lambdas || []), ...(x.params ? x.fns || [] : [])]) { const inner = trace.outer(at, r.env(f)); this.walk(f, inner); if (f !== this.fn) this.back(f, inner); }
  }

  /** `order[name]`: which field that is may be known, or one of a list. */
  byName(e, at, take) {
    if (e.key !== undefined || typeof e.i === 'number' || e.spread) return;
    const l = this.ends(e.o, at), ways = this.follow.ways(l).filter((w) => !w.at.length), by = ways.length && e.by ? this.trace.ends(e.by, at) : [], { path } = at.env.mod;
    if (by.length && by.every((x) => x.k === 'written' && typeof x.e.v === 'string')) for (const x of by) take(l, x.e.v, lineOf(e.by) || 0); else this.lost(ways, 'one is taken by a name or a number that is worked out', path, lineOf(e.by) || lineOf(e.o) || 0);
  }
  /** It goes on to where nobody looks. */
  lost(ways, why, path, line) { for (const { of } of ways) this.open.push({ names: of, why, path, line }); }

  /** What a function written here gives back: to the library it is given to, or to who calls it here. */
  back(f, at) {
    const ways = this.held(f.returns || [], at), hands = ways.length ? this.follow.callers.hands.of(f) : [], { path, lang } = at.env.mod;
    if (!ways.length || f.idle) return;
    if (!hands.length) {
      const by = f.arg?.call.f, x = by && this.trace.ends(by, at).find((y) => y.k === 'outside');
      if (by ? !(by.k === 'attr' && (LISTS[lang]?.[by.n] || WAITS[lang]?.[by.n])) && !(x && (KNOWN.some((t) => handsOn(t, x, lang) !== null) || STREAMS[lang]?.[x.from] || LOOKS[lang]?.[x.from])) : !f.name || f.obj || this.isGiven(f)) this.lost(ways, `${by ? by.n || 'a function' : f.name || 'somebody'} is given what makes it`, path, f.start);
      return;
    }
    for (const { e, site } of hands) if (this.follow.handOver(this.flow, { e, site, into: f }, { ways, told: [] })) { this.next.add(this.follow.home(site)); for (const x of e.told || []) for (const g of this.follow.functions(x.e, x.frame)) this.next.add(this.follow.top(g)); }
  }

  /** Is a function written here handed on, and not only called? */
  isGiven(f) { let got = false; every(this.fn, (x) => { for (const e of x.refs || []) if (e.k === 'name' && e.n === f.name && !e.call) got = true; }); return got; }

  /** An argument that has the answer in it: where does the call take it? */
  given(e, i, ways, at, path) {
    const { trace, r, flow } = this, { lang } = at.env.mod, open = () => this.lost(ways, `${e.n || 'a function'} gets it`, path, e.line);
    if (e.k === 'attr' && e.o?.k === 'this' && r.owners.get(at.env.fn)) { const c = at.env.self?.c; if (c && flow.stateful(c) === e.n) { this.all(c); return; } }
    // `f.apply(self, args)`, `f.call(self, order)`
    const through = e.k === 'attr' && (e.n === 'apply' || e.n === 'call') && trace.ends(e.o, at).some((y) => y.k === 'function' || y.k === 'param') ? e.n : null;
    let seen = false;
    for (const y of trace.ends(through ? e.o : e, at)) {
      if (y.k === 'function' && y.f.params) { seen = true; this.into(y, e, at, through === 'call' ? e.args.slice(1) : through ? (e.args[1]?.k === 'seq' ? e.args[1].e : null) : undefined); }
      else if (y.k === 'param' && this.fn.params?.includes(y.p)) { seen = true; for (const [n, l] of byArgument(ways, i, through)) this.told.push({ p: y.p, path: y.path, i: n, ways: l }); }
      else if (y.k === 'param' && y.fn?.arg?.call.f?.n === 'Promise') seen = true;
      else if (y.k === 'outside' && (flow.setter(y) || KNOWN.some((t) => handsOn(t, y, lang) !== null) || LOOKS[lang]?.[y.from]?.includes([y.name, ...y.path].filter((n) => n !== '*' && n !== 'default').join('.')) || HANDS[lang]?.[y.from])) seen = true;
    }
    if (seen || (e.k === 'attr' && (LISTS[lang]?.[e.n] || (PUTS[lang]?.[e.n] && flow.writes(this.fn, e.o))))) return;
    // (what a library made of a function of the project is called with something else)
    const l = e.k === 'call' || trace.ends(e, at).some((y) => y.k === 'outside') ? [] : [...r.targets(e, at.env)];
    for (const [f] of l) this.into({ f }, e, at);
    if (!l.length) open();
  }
  into(y, e, at, args) {
    if (args === null || this.seen.has(`${this.r.id(y.f)} ${this.r.id(e)}`)) return;
    this.seen.add(`${this.r.id(y.f)} ${this.r.id(e)}`);
    const { hot } = this, list = args || e.args || (e.props ? [e.props] : []), params = (y.f.params || []).filter((p) => !p.self);
    // (one that is written here is looked at with the rest already)
    if (![...hot.pieces].includes(y.f)) this.hot = new Hot(this.flow, y.f, params.filter((p, i) => list.rest || (p.rest ? list.slice(i) : [list[i]]).some((a) => a?.k === 'ends' || hot.may(a)) || Object.values(e.kw || {}).some((a) => hot.may(a))));
    this.walk(y.f, args ? this.trace.enter(y.f, e, at, y.on, y.frame || at, args) : this.trace.enter(y.f, e, at, y.on, y.frame || at));
    this.hot = hot;
  }
  /** It is in an object now that every method of its class can read. */
  all(c) { this.flow.homes.add(c); for (const f of c.fns || []) if (f !== this.fn) this.next.add(f); }
}

const KNOWN = [KEEPS, GIVES, SAME];
/** An expression without what only waits for it or says its type. */
const bare = (e) => { let x = e; while (x && (x.k === 'wait' || x.k === 'cast')) x = x.e; return x; };
/** An expression and all that is written into it: an object, a list, a choice, a text put together. */
function parts(e) {
  const x = bare(e);
  if (!x || typeof x !== 'object') return [];
  const l = x.k === 'obj' ? [...x.p.map(([, v]) => v), ...(x.spread || [])] : x.k === 'sub' ? [x.o] : [...(Array.isArray(x.e) ? x.e : []), ...(Array.isArray(x.p) ? x.p : [])];
  return [x, ...l.flatMap(parts)];
}
/** Ways into an argument, by the argument the called function has it in: that of `f.apply(self, args)` is a place in the list. */
function byArgument(ways, i, through) {
  if (through !== 'apply') return [[through ? i - 1 : i, ways]];
  const out = new Map();
  for (const { at: [n, ...at], of } of ways) if (typeof n === 'number') out.set(n, [...out.get(n) || [], { at, of }]);
  return out;
}
