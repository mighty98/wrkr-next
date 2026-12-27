// Is what a method is called on the language's own: a list, a text, a Map? `orders.set(...)` changes a Map, and does who knows
// what on a thing of a library. The name of a method alone says nothing. So the kind of the thing is worked out from what
// it is made of, from the type it is declared with, and from who hands it over; where that does not say it, it is not known,
// and whoever asks concludes nothing from it.
//
// `data` is what came through JSON: whatever it holds, it is the language's own, since nothing else gets through. A value that
// can be of several kinds has all of them, `list|map`, and only what is so of each is said of it. `map!set` is a Map of the
// project's own class, which has a `set` of its own.
import { ITEM, isKnown } from './libraries.mjs';
import { thingOf, within as way } from './callers.mjs';
import { BEGINS, HOLDS, KEPT, SAME, SETS } from '../reaches/tables.mjs';
import { HELD } from './flow.mjs';
import { BRINGS, FIELDS, HOLDERS, MADE, METHODS, ONE, TYPES } from './standard.mjs';
import { OBJECT } from './trace.mjs';

/** The kind a shape of the graph's is (types.mjs). */
const OF_SHAPE = { string: 'text', number: 'number', boolean: 'boolean', list: 'list', object: 'object' };
/** What is known of a question at first: nothing arrives. */
const CIRCLE = 'circle';
/** The things with methods that JSON can say. */
const JSON_HAS = ['list', 'text', 'number', 'boolean'];
const has = (table, kind, name) => !!table[kind] && Object.hasOwn(table[kind], name);

export class Native {
  /**
   * @param shapes what is known of the shape of values; @param callsOf (function) => [{ e, frame }], who calls it
   */
  constructor(trace, shapes, callsOf) { Object.assign(this, { trace, shapes, callsOf }); this.kept = new Map(); this.open = new Map(); this.todo = []; this.on = null; this.fresh = false; }

  /** Does this method of a thing belong to the language itself? true, false where it is something else, null where that is not known. */
  owns(e, method, frame) {
    const kind = this.kind(e, frame);
    if (kind === null || kind === CIRCLE) return null;
    const l = kind.split('|').map((k) => { const { base, own } = parts(k); return base === 'language' || (!own.includes(method) && (base === 'data' ? Object.keys(METHODS) : [base]).some((x) => has(METHODS, x, method))); });
    return l.every((x) => x === l[0]) ? l[0] : null;
  }

  /** The kind of thing an expression gives: a key of METHODS, 'data', 'object', 'other' for what is not the language's own, several of them, or null. */
  kind(e, frame) {
    if (!e || !frame) return null;
    return this.asked(`${this.trace.r.id(e)}@${frame.id}`, () => this.look(e, frame));
  }
  /**
   * One question. What it needs of others is worked out before it goes on, one question after the other and never one inside the
   * other: so a chain may be as long as it likes, and functions that hand a value to each other in a circle are nothing special.
   * Each question begins with nothing and has what is known so far; when that grows, whoever asked for it (`by`) is worked out
   * again. It can only grow, from nothing over one kind and more of them to not known, so it ends; and what is reached in the
   * end is the same whoever asked first.
   *
   * @param work (q) => the kind; it may stop and give what it has when `fresh` says that something has to be worked out first
   */
  asked(key, work) {
    if (this.kept.has(key)) return this.kept.get(key);
    let q = this.open.get(key);
    if (!q) {
      q = { work, k: CIRCLE, by: new Set(), again: true, waits: true, at: 0 };
      this.open.set(key, q); this.todo.push(q); this.fresh = true;
    }
    if (!this.on) return this.run(q);
    if (q !== this.on) q.by.add(this.on);
    this.trace.cut++;   // the trace keeps nothing that rests on what is known only so far
    return q.k;
  }
  /** Works on everything that is asked until nothing grows any more. */
  run(q) {
    const { trace, todo } = this, { cut } = trace;
    this.base = trace.on?.size ?? 0; this.outer = false;
    if (!trace.asking) trace.made = new Map();
    try {
      while (todo.length) {
        const x = todo.at(-1);
        // (not known stays not known, whatever else is said)
        if (!x.again || x.k === null) { x.waits = false; todo.pop(); continue; }
        this.on = x; this.fresh = x.again = false;
        const k = same([x.k, x.work(x) ?? null]);
        if (this.fresh) x.again = true;
        if (k !== x.k) { x.k = k; for (const y of x.by) { y.again = true; y.at = 0; if (!y.waits) { y.waits = true; todo.push(y); } } }
      }
      // an answer that was found while an answer is followed holds for that alone; so does one that hangs on what the trace had open before
      if (!trace.flow && !this.outer) for (const [key, x] of this.open) this.kept.set(key, x.k);
      if (!this.outer) trace.cut = cut;
      return q.k;
    } finally { this.on = null; this.open = new Map(); this.todo.length = 0; }
  }
  /** The trace was led back to what was opened as the `n`th. */
  met(n) { if (this.on && n < this.base) this.outer = true; }
  /** What all of them are together, one after the other: when one is not known, or has to be worked out first, the rest need not be asked now. `from`: how far the question had come. */
  sameOf(l, kind, from = { at: 0 }) {
    const all = [];
    for (; from.at < l.length; from.at++) {
      const k = kind(l[from.at]) ?? null;
      if (k === null) return null;
      all.push(k);
      if (this.fresh) break;
    }
    return all.length ? same(all) : l.length ? CIRCLE : null;
  }
  look(e, frame) {
    // `orders.filter(open).map(...)`: what the method before gives
    if (e.k === 'call' && e.f?.k === 'attr' && frame.env.mod.lang === 'ecma') {
      const on = this.kind(e.f.o, frame);
      if (on === CIRCLE) return on;
      if (on) { const got = this.step(on, e.f.n, METHODS); if (got === ONE) return this.entry(e.f.o, frame); if (got !== undefined) return got; }
    }
    if (e.k === 'attr' && frame.env.mod.lang === 'ecma') { const on = this.kind(e.o, frame), got = on === CIRCLE ? on : on ? this.step(on, e.n, FIELDS) : undefined; if (got) return on.includes('data') ? same([got, ...this.trace.ends(e, frame).flatMap((x) => this.laid(x))]) : got; if (got === null) return got; }
    // (what a promise gives is seen where its ends are, or not at all)
    if (e.k === 'wait') { const k = this.kind(e.e, frame); if (k?.split('|').includes('promise')) { if (k !== 'promise') return null; } else if (k) return k; }
    return this.sameOf(this.trace.ends(e, frame).filter((x) => x.k !== 'nothing' && !isNull(x)), (x) => this.end(x));
  }
  end(x) {
    const k = this.endOf(x);
    // what is waited for is what a promise gives, and never a promise: that it looks like one says that nobody saw what it gives
    if (x.waited === x.path?.length && k?.split('|').includes('promise')) return null;
    return k && x.laid ? same([k, ...this.laid(x)]) : k;
  }
  /** The kinds of what the program itself has put where an end leads to, in something that came from elsewhere. @param more steps behind the end */
  laid(x, more = []) {
    return (x.laid || []).flatMap(({ way: put, e, frame, at }) => {
      const rest = [...x.path.slice(at), ...more], called = rest.findIndex((n) => n?.call);
      // (what a method in between makes of it is not looked at: `rows.filter(open)[0]`)
      if (called > 0 && called <= put.length) return put[0] === null || put[0] === rest[0] ? [null] : [];
      if (rest.length < put.length || put.some((n, i) => n !== null && typeof rest[i] === 'string' && rest[i] !== ITEM && String(n) !== rest[i])) return [];
      const left = rest.slice(put.length), names = rest.filter((n) => !n?.call);
      // `node.next = node.next.next`: there is no end to that
      return [!e || new Set(names).size < names.length ? null : left.length ? this.then(null, left, e, frame) : this.kind(e, frame)];
    });
  }
  endOf(x) {
    switch (x.k) {
      case 'written': {
        if (x.e.k === 'lit') return typeof x.e.v === 'string' || x.e.p ? 'text' : OF_SHAPE[this.shapes.kindOfEnd(x)] ?? (x.e.t === 'regex' ? 'regex' : null);
        if (x.e.k === 'cast') return this.type(x.e.t, x.frame) ?? OF_SHAPE[this.shapes.kindOfEnd(x)] ?? null;
        return x.e.k === 'call' ? 'text' : OF_SHAPE[this.shapes.kindOfEnd(x)] ?? null;   // (a call here is `text.replace(...)`)
      }
      case 'param': return this.param(x);
      case 'outside': return this.outside(x);
      case 'object': return this.extended(x.v.c);
      case 'function': return 'other';
      default: return x.said ? this.type(x.said.t, x.said.frame) : null;
    }
  }
  /** Is this a name of the project or of a library here, and not the one everybody has? */
  named(n, env) { const { r } = this.trace; for (let x = env; x; x = x.up) if (r.table(x.fn).get(n)?.length) return true; return !!r.table(env.mod).get(n)?.length; }
  /** What an object of a class of the project is: what the class it extends is, `class Orders extends Map`; 'other' when all it is made of is the project's; null where a parent is not known. */
  extended(c, on = new Set()) {
    if (!c || on.has(c)) return null;
    on.add(c);
    const own = [...(c.fns || []).filter((f) => !f.is?.ctor), ...c.fields || []].map((x) => x.name ?? x.n), env = this.trace.r.classEnv(c), l = (c.bases || []).map((t) => {
      const own = t ? [...this.trace.r.type(t, env)].filter((v) => v.k === 'inst') : [];
      if (own.length) return same(own.map((v) => this.extended(v.c, on)));
      return t?.n && Object.hasOwn(TYPES, t.n) && !this.named(t.n, env) ? TYPES[t.n] : null;
    }).filter((k) => k !== 'other');
    const k = l.length ? same(l) : 'other';
    return !k || !own.length ? k : same(k.split('|').map((x) => { const was = parts(x); return was.base === 'other' ? x : `${was.base}!${[...new Set([...was.own, ...own])].sort().join()}`; }));
  }
  /** What a declared type says. */
  type(t, frame) {
    if (!t) return null;
    if (t.k === 'wait') return 'promise';
    // `Map<string, Order>`, `Set<string>`: by the name, when it is the one everybody has; `string[]` has none
    if ((t.k === 'seq' || t.k === 'map') && t.n) return this.named(t.n, frame.env) ? null : TYPES[t.n] ?? (t.n === 'Record' ? 'object' : null);
    if (t.k === 't') {
      const l = [...this.trace.r.type(t, frame.env)].filter((v) => v.k === 'inst');
      if (!l.length) return Object.hasOwn(TYPES, t.n) && !this.named(t.n, frame.env) ? TYPES[t.n] : OF_SHAPE[this.shapes.types.kindOf(t, frame.env)] ?? null;
      const k = same(l.map((v) => this.extended(v.c)));
      if (k !== 'other') return k;
    }
    return OF_SHAPE[this.shapes.types.kindOf(t, frame.env)] ?? null;
  }

  param(x) {
    const { p, fn, path } = x, frame = x.frame || this.trace.home(fn);
    if (p.t) { const k = this.along(p.t.k === 'wait' && x.waited === 0 ? p.t.t : p.t, frame, path); if (k) return k; }
    const at = path.findIndex((n) => n?.call);
    // `text.trim()`, where the text is a parameter: what that is, and what the methods behind it give
    if (at >= 0) { const k = at > 0 ? this.param({ ...x, path: path.slice(0, at - 1) }) : null; return k ? this.behind(k, path.slice(at - 1).map((n) => (n?.call ? '()' : n))) : null; }
    // a function written into a call of a list gets one thing of it
    const { arg } = fn, up = arg?.call?.f?.k === 'attr' && arg.i === 0 && this.trace.r.env(fn).up;
    if (up) {
      const out = this.trace.outer(frame, up), on = this.kind(arg.call.f.o, out), { n } = arg.call.f;
      if (on === CIRCLE) return on;
      // (the first thing `reduce` hands over is what the function gave the time before)
      if (on === 'data') return /^reduce/.test(n) && x.i === 0 ? null : same(['data', ...this.trace.ends(arg.call.f.o, out).flatMap((y) => this.laid(y, [ITEM]))]);
      if (on === 'list' && has(METHODS, 'list', n) && x.i === (/^reduce/.test(n) ? 1 : 0)) return this.entry(arg.call.f.o, out, path);
      if (on === 'promise' && x.i === 0) return this.kind((arg.call.f.o.waited ||= { k: 'wait', e: arg.call.f.o }), out);
    }
    // `walk(node.next)` within `walk(node)`: what is at `next` hangs on what is at `next.next`, and there is no end to that. So
    // a way that goes through the same name twice is not followed to who calls
    if (new Set(path).size < path.length) return null;
    const calls = this.callsOf(fn);
    if (!calls.length) return null;
    return this.asked(`handed ${this.trace.r.id(p)}.${path.join('.')}`, (q) => this.sameOf(calls, ({ e, frame: at }) => { const given = this.trace.enter(fn, e, at).args?.get(p); return given?.e ? this.kind(way(given.e, path), given.frame) : null; }, q));
  }
  /** What a type says of what is at a way of names and calls in it: `orders.filter(open)[0].lines` of `Order[]`. */
  along(t, frame, path) {
    let at = t, env = frame.env;
    for (let i = 0; i < path.length; i++) {
      const n = path[i], kind = this.type(at, { env });
      if (path[i + 1]?.call) {
        const got = has(METHODS, kind, n) ? METHODS[kind][n] : undefined;
        if (got === undefined || got === null) return null;
        i++;
        if (got === ONE) { if (at.k !== 'seq') return null; at = at.t; } else if (got !== kind || n === 'map' || n === 'flatMap' || n === 'flat') return this.behind(got, path.slice(i + 1).map((x) => (x?.call ? '()' : x)));
      } else if (typeof n === 'number') { if (at.k !== 'seq' && at.k !== 'tup') return null; at = at.k === 'tup' ? at.t[n] : at.t; } else {
        const f = this.shapes.types.shape(at, env)?.fields.get(n);
        if (!f) return null;
        if (!f.t) return i === path.length - 1 ? OF_SHAPE[f.is] ?? null : null;
        at = f.t; env = f.env;
      }
      if (!at) return null;
    }
    return this.type(at, { env });
  }
  /** One thing of a list, and what is at a way of names in it. */
  entry(e, frame, path = []) {
    const l = this.trace.ends(e, frame).filter((x) => x.k !== 'nothing' && !isNull(x));
    return same(l.map((x) => {
      if (x.k === 'written') { const list = (x.e.given || x.e).e; return Array.isArray(list) ? same([...list.map((y) => [y, x.frame]), ...this.shapes.putIn(x.e, x.frame).map((y) => [y.e, y.frame])].map(([y, at]) => (y ? this.kind(way(y, path), at) : null))) : null; }
      const t = x.k === 'param' && !x.path.length ? x.p.t : x.said?.t, at = x.k === 'param' ? x.frame : x.said?.frame;
      if (t?.k !== 'seq' || !at) return null;
      if (!path.length) return this.type(t.t, at);
      const f = path.length === 1 ? this.shapes.types.shape(t.t, at.env)?.fields.get(path[0]) : null;
      return f ? OF_SHAPE[f.is] ?? (f.t ? this.type(f.t, { env: f.env }) : null) : null;
    }));
  }

  outside(x) {
    const path = x.path.filter((p) => p !== OBJECT);
    if (x.from === HELD) return this.behind('data', path.map((p) => (p.call ? '()' : p)));   // an answer that is followed
    if (x.from === null) {
      // the longest thing the language has under this name, and what the methods behind it give
      const parts = [x.name, ...path.map((p) => (p.call ? (p.call.made ? 'new()' : '()') : String(p)))];
      // what comes out of JSON is the language's own, unless a function of the program makes it something else
      const text = parts.slice(0, 3).join('.') === 'JSON.parse.()' ? path[1].call : null;
      if (text) return (text.args || text.a || []).length > 1 ? null : this.behind('data', path.slice(2).map((p) => (p.call ? '()' : p)));
      while (/^(window|globalThis|self)$/.test(parts[0]) && parts.length > 1) parts.shift();
      if (parts.length === 1 && HOLDERS.has(parts[0])) return 'language';
      for (let i = parts.length; i > 0; i--) { const n = parts.slice(0, i).join('.'); if (Object.hasOwn(MADE, n)) return this.behind(MADE[n], parts.slice(i)); }
    }
    // what another server answers came as JSON
    for (let i = 0; i < x.path.length; i++) {
      const gives = x.path[i]?.call ? thingOf({ ...x, path: x.path.slice(0, i) }, 'ecma')?.thing.request?.gives : null, rest = x.path.slice(i + 1).map((p) => (p.call ? '()' : p));
      if (gives) { const g = gives.find((l) => l.length <= rest.length && l.every((n, j) => n === rest[j])); return g ? this.behind('data', rest.slice(g.length)) : rest.length ? null : 'promise'; }
    }
    const hand = path[0]?.call ? SAME[x.from]?.[x.name] : undefined;
    if (hand !== undefined) { const { call, frame } = path[0], a = (call.args || call.a || [])[hand]; return a ? this.then(this.kind(a, frame), path.slice(1), a, frame) : null; }
    const [first, ...rest] = path, held = first?.call ? HOLDS[x.from]?.[x.name] : undefined;
    if (held !== undefined) return held && rest[0] !== held ? 'other' : this.first(first, held ? rest.slice(1) : rest, x);
    if (first?.call && SETS[x.from]?.[x.name] && rest[0] === 0) return this.first(first, rest.slice(1), x);
    return isKnown('ecma', x) ? 'other' : null;
  }
  /** What is left of a thing of the language after the methods behind it. */
  behind(k, rest) {
    for (let i = 0; i < rest.length; i++) {
      if (k === CIRCLE) return k;
      if (rest[i] === '()') continue;
      const got = this.step(k, rest[i], rest[i + 1] === '()' ? METHODS : FIELDS) ?? null;
      if (got === null || got === ONE) return null;
      k = got;
    }
    return k;
  }
  /** What a method or a field of a kind gives, by one of the tables: undefined where the table has none of that name, ONE for one thing of it, null where it is not known. */
  step(kind, n, table) {
    const l = kind.split('|').map((k) => {
      const { base, own } = parts(k);
      if (own.includes(n)) return null;
      // what is given to `concat`, or what the function of `map` gives, need not come from JSON: it is a list, and more is not known
      if (base === 'data') { const l = JSON_HAS.filter((x) => has(METHODS, x, n)).map((x) => METHODS[x][n]); return table !== METHODS || !BRINGS.has(n) ? 'data' : l.length && !l.includes(ONE) ? same(l) : null; }
      return has(table, base, n) ? table[base][n] : undefined;
    });
    return l.length === 1 ? l[0] : l.includes(undefined) || l.includes(ONE) ? null : same(l);
  }
  /** What a holder of a library holds: what it was given first, or what it says it holds: `useState<Order[]>([])`. */
  first({ call, frame }, rest, { from, name }) {
    const said = (call.f?.targs || call.targs)?.[0], l = call.args || call.a || [], a = l[KEPT[from]?.[name]?.first ?? (BEGINS[from]?.[name] || [0]).find((i) => i < l.length) ?? 0];
    if (said) { const k = this.along(said, frame, rest); if (k) return k; }
    if (!a) return null;
    const makes = a.k === 'fn' && a.fn.returns?.length === 1, e = makes ? a.fn.returns[0] : a, at = makes ? this.trace.home(a.fn) : frame;
    return this.then(rest.length ? null : this.kind(e, at), rest, e, at);
  }
  /** What is at a way of names and calls behind an expression of a kind. */
  then(kind, rest, e, frame) {
    const at = rest.findIndex((n) => n?.call), plain = at < 0 ? rest : rest.slice(0, at - 1);
    const k = plain.length ? this.kind(way(e, plain), frame) : kind ?? this.kind(e, frame);
    return at < 0 || !k ? k : this.behind(k, rest.slice(at - 1).map((n) => (n?.call ? '()' : n)));
  }
}

const isNull = (x) => x.k === 'written' && x.e.k === 'lit' && /^(null|undefined|nil|none)$/.test(x.e.t) && x.e.v === undefined;
/** `map!get,set`: the kind, and the names a class of the project has of its own. */
const parts = (k) => { const [base, own] = k.split('!'); return { base, own: own?.split(',') || [] }; };
/** What all of them are together: each kind once; null where one is not known. */
const same = (all) => { const l = all.filter((k) => k !== CIRCLE); return l.some((k) => !k) || !all.length ? null : !l.length ? CIRCLE : [...new Set(l.flatMap((k) => k.split('|')))].sort().join('|'); };
