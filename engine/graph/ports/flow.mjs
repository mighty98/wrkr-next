// What an answer becomes on its way through the language and its libraries, while it is followed: a list of its things, the
// state of a component, what a promise was told. The trace (trace.mjs) asks here first as long as something is followed.
//
// What is followed is marked where it comes in: a call that gives it, or a parameter that gets it. An end of the trace that
// is such a value is { k: 'outside', from: HELD, path, ways }: `ways` say where in the value the answer is, as
// [{ at, of }]: at `at` of the value lies what is at `of` in the answer. `[data, status]` holds it at { at: [0], of: [] }.
import { ITEM, LISTS, PUTS, STATEFUL, STATES, STREAMS, WAITS } from './libraries.mjs';
import { NOTHING, UNKNOWN } from './trace.mjs';

export const HELD = 'an answer';

export class Flow {
  constructor(trace) { this.trace = trace; this.r = trace.r; this.marks = new Map(); this.known = new Map(); this.homes = new Set(); this.made = new Map(); }

  /** Marks a call, by what is called, or a parameter; false when that was known. */
  mark(x, ways) {
    const had = this.marks.get(x) || [], fresh = ways.filter((w) => !inRounds(w.at) && !inRounds(w.of) && !had.some((h) => String(h.at) === String(w.at) && String(h.of) === String(w.of)));
    if (fresh.length) { this.marks.set(x, [...had, ...fresh]); this.known.clear(); }
    return fresh.length > 0;
  }
  end(x) { const ways = this.marks.get(x); return ways ? [{ k: 'outside', from: HELD, name: 'answer', path: [], ways }] : null; }
  is(x) { return x.from === HELD || (x.k === 'written' && x.e.many); }

  // ---- what the trace asks

  /** Values that were worked out since the last mark was made; those that lead back to themselves are not kept. */
  kept(key) { return this.known.get(key); }
  keep(key, l) { this.known.set(key, l); }

  /** What a call gives: { ends }, or { callee } when all that is known by now is what is called; null when nothing is. */
  called(e, frame, on) {
    const { trace } = this, { lang } = frame.env.mod, held = this.end(e.f);
    if (held) return { ends: held };
    if (trace.left <= 0) return { ends: [UNKNOWN] };
    if (e.made && e.f.k === 'name' && e.f.n === 'Promise' && e.a[0]?.k === 'fn' && !this.r.table(frame.env.mod).get('Promise')) return { ends: this.promised(e.a[0].fn, trace.outer(frame, this.r.env(e.a[0].fn)), on) };
    if (e.f.k !== 'attr') return null;
    const { n } = e.f, list = LISTS[lang]?.[n], wait = WAITS[lang]?.[n];
    if (n === 'allSettled' && e.a[0]) return { ends: [this.many(trace.of(e.a[0], frame, on).flatMap((x) => trace.each(x, on)).map((x) => written(trace.once(`settled ${trace.sign(x)}`, () => ({ k: 'obj', p: [['value', this.ends([x])]], spread: [] })), frame)), frame)] };
    if (!list && !wait && n !== 'pipe') return null;
    const l = trace.of(e.f.o, frame, on);
    if (l.some((x) => this.is(x))) return { ends: n === 'pipe' ? this.piped(l, e.a, frame, on) : wait === 'made' ? this.applied(e.a[0], [l], frame, on) : this.listOf(l, list || wait, e, frame, on) };
    // `regions.map((region) => api.get(region))`: a list made of answers
    if (list && trace.native?.owns(e.f.o, n, frame)) return { ends: this.listOf(l, list, e, frame, on) };
    return { callee: l.flatMap((x) => trace.member(x, n, on)) };
  }
  listOf(l, how, e, frame, on) {
    const { trace } = this, one = () => l.flatMap((x) => trace.each(x, on));
    if (how === 'same') return l;
    if (how === 'one') return one();
    if (how === 'join') return [this.many([...one(), ...e.a.flatMap((a) => trace.of(a, frame, on).flatMap((x) => { const l = trace.each(x, on); return l.length && l.every((y) => y.k === 'unknown') ? [x] : l; }))], frame)];
    if (how === 'flat') return [this.many(one().flatMap((x) => trace.each(x, on)), frame)];
    if (how === 'each' || how === 'each flat') { const made = this.applied(e.a[0], [one()], frame, on); return [this.many(how === 'each' ? made : made.flatMap((x) => trace.each(x, on)), frame)]; }
    if (how === 'all') return [...(e.a[1] ? trace.of(e.a[1], frame, on) : []), ...this.applied(e.a[0], [e.a[1] ? trace.of(e.a[1], frame, on) : [UNKNOWN], one()], frame, on)];
    return [UNKNOWN];
  }

  /** What a function that is given to the language or a library gets as this parameter. */
  param(p, i, frame, on) {
    const held = this.end(p);
    if (held) return held;
    const { trace, r } = this, { fn, mod } = frame.env;
    if (frame.args?.get(p) || (!fn.arg && !fn.obj) || trace.left <= 0) return null;
    const out = trace.outer(frame, frame.env.up || r.env(mod)), l = this.told(fn, i, mod, out, on);
    return l?.some((x) => this.is(x) || x.k === 'written') ? l : null;
  }
  told(fn, i, mod, frame, on) {
    const { trace } = this, { arg, obj } = fn, { lang } = mod;
    if (obj) { const by = this.within(mod).get(obj); return by && i === 0 && fn.name === 'next' && by.call.f?.n === 'subscribe' ? trace.of(by.call.f.o, frame, on) : null; }
    if (!arg?.call.f) return null;
    const { call } = arg, how = call.f.k === 'attr' && arg.i === 0 ? LISTS[lang]?.[call.f.n] : null;
    if (how === 'all' && i === 0) return call.a[1] ? trace.of(call.a[1], frame, on) : null;
    if (how) return i === (how === 'all' ? 1 : 0) ? trace.of(call.f.o, frame, on).filter((x) => x.from === HELD || x.k === 'written').flatMap((x) => trace.each(x, on)) : null;
    if (i !== 0) return null;
    if (call.f.k === 'attr' && call.f.n === 'subscribe') return trace.of(call.f.o, frame, on);
    const pipe = this.within(mod).get(call);
    return pipe?.call.f?.k === 'attr' && pipe.call.f.n === 'pipe' ? this.piped(trace.of(pipe.call.f.o, frame, on), pipe.call.a.slice(0, pipe.i), frame, on) : null;
  }

  /** What a function gets that is given to a call by its name: `request.then(show)`. null when it gets nothing of this. */
  handed(e, frame, on) {
    const { trace } = this, { lang } = frame.env.mod, how = LISTS[lang]?.[e.n], l = trace.of(e.o, frame, on).filter((x) => x.from === HELD || (how && x.k === 'written'));
    if (!l.length || (!how && e.n !== 'subscribe' && WAITS[lang]?.[e.n] !== 'made')) return null;
    return how ? [...(how === 'all' ? [[UNKNOWN]] : []), l.flatMap((x) => trace.each(x, on))].map((x) => this.ends(x)) : [this.ends(l)];
  }

  /** What was put into a list or an object after it was written: `all.push(order)`, `all[order.id] = order`. */
  filled({ e, frame }, on) {
    if (e.many || !frame || this.trace.left <= 0) return [];
    const { fn } = frame.env, name = nameOf(fn, (s) => s.e === e);
    if (!name) return [];
    return this.once(e, on, () => {
      const out = [], put = (v, x) => out.push(...this.trace.of(v, this.trace.outer(frame, this.r.env(x)), on));
      every(fn, (x) => {
        for (const p of x.puts || []) if (p.key === undefined && !p.gone && p.o?.k === 'name' && p.o.n === name) put(p.e, x);
        for (const y of x.refs || []) if (y.call && y.args && y.o?.k === 'name' && y.o.n === name && PUTS[frame.env.mod.lang]?.[y.n]) for (const a of y.args) if (a) put(a, x);
      });
      return out;
    });
  }

  /** Is this a list or an object that a function writes, or one in it, so that `filled` knows what is put into it? */
  writes(fn, e) { let got = false; if (e?.k === 'name') every(fn, (x) => { if ((x.binds || []).some((b) => b.to === e.n && sources(b).some((s) => ['seq', 'obj'].includes(s.e?.k)))) got = true; }); return got; }

  /** What stands at a place of what a call gave: the state of a component is what it began with, and all it was set to. */
  at(x, i, on) {
    if (x.k === 'written' && x.e.many) return this.each(x);
    const { trace } = this, call = x.k === 'outside' && i === 0 ? x.path.at(-1) : null;
    if (!call?.call || !STATES[call.frame.env.mod.lang]?.[x.from]?.[x.path.length > 1 ? x.path[0] : x.name]) return null;
    return this.once(call.call, on, () => [...this.end(call.call) || [], ...(call.call.a[0] ? this.value(call.call.a[0], call.frame, on) : [NOTHING]), ...this.sets(call).flatMap((s) => this.value(s.e, trace.outer(call.frame, this.r.env(s.x)), on))]);
  }
  /** The call that gave this, when it is what sets such a state: marked, the state holds what it is marked with. */
  setter(x) { const call = x.k === 'outside' && x.path.at(-1) === 1 ? x.path.at(-2) : null; return call?.call && STATES[call.frame.env.mod.lang]?.[x.from] ? call.call : null; }
  /** Every call of the setter that came with it: `const [order, setOrder] = useState()`. */
  sets({ call, frame: { env: { fn } } }) {
    this.setting ||= new Map();
    if (!this.setting.has(call)) {
      const name = (fn.binds || []).find((b) => Array.isArray(b.to) && sources(b).some((s) => s.e === call))?.to[1], out = [];
      if (typeof name === 'string') every(fn, (x) => { for (const e of x.refs || []) if (e.k === 'name' && e.n === name && e.call && e.args?.[0]) out.push({ e: e.args[0], x }); });
      this.setting.set(call, out);
    }
    return this.setting.get(call);
  }

  /** What else is in a field of an object: `this.state` holds what was given to `this.setState`. */
  given(x, n, on) {
    const { trace, r } = this, set = x.v.k === 'inst' && this.stateful(x.v.c, n);
    if (!set || trace.left <= 0) return [];
    return this.once(x.v.c, on, () => r.line(x.v).flatMap(({ c }) => (c.fns || []).flatMap((f) => {
      const out = [];
      every(f, (y) => { for (const e of y.refs || []) if (e.call && e.n === set && e.o?.k === 'this' && e.args?.[0]) out.push(...this.value(e.args[0], trace.frame(r.env(y)), on)); });
      return out;
    })));
  }
  /** The method that fills this field of a class, when a library says so. */
  stateful(c, n) {
    const { trace, r } = this;
    this.classes ||= new Map();
    if (!this.classes.has(c)) {
      this.classes.set(c, null);
      for (const b of r.line(r.inst(c))) for (const t of b.c.bases || []) { const x = trace.ask(() => trace.typed(t, trace.frame(r.classEnv(b.c))))[0], how = x?.k === 'outside' && STATEFUL[r.owners.get(b.c).mod.lang]?.[x.from]?.[x.name]; if (how) this.classes.set(c, how); }
    }
    const how = this.classes.get(c);
    return how && (n === undefined || how.field === n) ? how.set : null;
  }

  /** Any one thing of what is followed, or of a list made of it. */
  each(x) { return x.from === HELD ? [{ ...x, path: [...x.path, ITEM] }] : x.k === 'written' && x.e.many ? x.e.e[0].l : null; }

  // ----

  /** `new Promise((resolve) => ...)`: what `resolve` is called with. */
  promised(fn, frame, on) {
    const { trace, r } = this, name = fn.params[0]?.n, out = [];
    if (typeof name !== 'string') return [UNKNOWN];
    every(fn, (x) => { for (const e of x.refs || []) if (e.k === 'name' && e.n === name && e.call && e.args) out.push(...(e.args[0] ? trace.of(e.args[0], trace.outer(frame, r.env(x)), on) : [NOTHING])); });
    return out.length ? out : [UNKNOWN];
  }
  /** A value after these steps of a stream. */
  piped(l, steps, frame, on) {
    const { trace } = this, { lang } = frame.env.mod;
    return steps.reduce((now, s) => {
      const x = s?.k === 'call' && s.f ? trace.of(s.f, frame, on)[0] : null, how = x?.k === 'outside' ? STREAMS[lang]?.[x.from]?.[x.path[0] ?? x.name] : null;
      return how === 'same' ? now : how === 'made' ? this.applied(s.a[0], [now], frame, on) : [UNKNOWN];
    }, l);
  }
  /** What a function gives for these arguments, each a list of ends. */
  applied(e, args, frame, on) {
    const { trace } = this;
    return e ? trace.of(e, frame, on).flatMap((x) => (x.k === 'function' && x.f.params ? trace.gives(x.f, trace.enter(x.f, NOBODY, frame, x.on, x.frame || frame, args.map((l) => this.ends(l))), on) : [UNKNOWN])) : [UNKNOWN];
  }
  /** What is set: a value, or what a function makes of the one before. */
  value(e, frame, on) { return e.k === 'fn' ? this.applied(e, [[UNKNOWN]], frame, on) : this.trace.of(e, frame, on); }
  /** (Lists made of lists grow: what is in one counts to what a question may cost.) */
  many(l, frame) { this.trace.left -= l.length; const e = this.ends(l); return written(this.trace.once(`many ${this.r.id(e)}`, () => ({ k: 'seq', e: [e], many: true })), frame); }
  /** Values that were worked out, as an expression. */
  ends(l) { const { trace } = this; return trace.once(`ends ${l.map((x) => trace.sign(x)).join('/')}`, () => ({ k: 'ends', l })); }
  /** A state set to what was made of itself leads back to itself: what it is, its other values say. */
  once(x, on, work) { const key = `state ${this.r.id(x)}`; if (on.has(key)) return []; on.add(key); try { return work(); } finally { on.delete(key); } }

  /** The call each call or object of a file is written into as an argument. */
  within(mod) {
    this.outer ||= new Map();
    if (!this.outer.has(mod)) {
      const m = new Map();
      for (const { x } of this.r.sitesOf(mod.path)) for (const e of [...(x.refs || []), ...(x.again || [])]) if (e.call && e.args) e.args.forEach((a, i) => { if (a?.k === 'call' || a?.k === 'obj') m.set(a, { call: { f: e, a: e.args }, i }); });
      this.outer.set(mod, m);
    }
    return this.outer.get(mod);
  }
}

/** Does a way end in the same steps twice? What is made of itself has no end: a tree of trees, a list put into itself. */
const inRounds = (way) => way.some((_, k) => k > 0 && k * 2 <= way.length && way.slice(-k).every((s, i) => s === way[way.length - 2 * k + i]));
const sources = (b) => (b.v?.k === 'join' ? b.v.of : [b.v]).filter(Boolean);
/** The name a function gives to a value it writes. */
const nameOf = (fn, is) => (fn.binds || []).find((b) => typeof b.to === 'string' && sources(b).some(is))?.to;
/** The call of a function that a library makes: it is written nowhere. */
const NOBODY = {};
const written = (e, frame) => ({ k: 'written', e, frame });
/** A function and those written in it. */
export function every(fn, visit) { visit(fn); for (const f of [...(fn.lambdas || []), ...(fn.params ? fn.fns || [] : [])]) every(f, visit); }
