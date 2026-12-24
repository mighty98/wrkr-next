// What a handler answers in a language where it writes a text: the values that are made into that text.
//
// Two ways lead there. The handler, or what it hands its writer to, makes a text for the writer; or it gives back an object
// that holds one, or that writes one when it is asked to. A text that is made for somebody else, a file or a log, is none.
import { BACK, SAME } from './libraries.mjs';
import { OBJECT, handsOn } from './trace.mjs';

export class Replies {
  /** @param how { encodes, writes, on, writer, beside } of the framework: see servers.mjs */
  constructor(trace, shapes, how) { this.trace = trace; this.r = trace.r; this.shapes = shapes; this.how = how; this.holders = new Map(); }

  /** The ends of everything a handler answers with. */
  of(frame) {
    const out = [], seen = new Set();
    this.written(frame, out, seen);
    for (const x of this.given(frame, 0, new Set())) this.held(x, out, seen);
    return out;
  }
  /** The ends of what a function gives back at a place: of `answer, err` the first is the answer. */
  given(frame, i, on) {
    const { fn } = frame.env;
    if (on.has(fn)) return [];
    const next = new Set([...on, fn]);
    return (fn.returns || []).flatMap((e) => { const x = e?.k === 'tup' ? e.e[i] : i ? null : e; return x ? this.ends(x, frame, next) : []; });
  }
  /** What a function gives can be too much for one question: then each of its results is one of its own. */
  ends(e, frame, on) {
    const { trace } = this, l = trace.ends(e, frame).flatMap((x) => (x.k === 'written' && x.e.k === 'tup' ? trace.ends(x.e.e[0] || null, x.frame) : [x]));
    if (!l.some((x) => x.k === 'unknown')) return l;
    const calls = e.k === 'call' ? [[e, 0]] : e.k === 'name' ? (frame.env.fn.binds || []).flatMap((b) => { const c = b.v?.k === 'join' ? b.v.of.find((s) => s.e)?.e : b.v?.e, i = b.to === e.n ? 0 : Array.isArray(b.to) ? b.to.indexOf(e.n) : -1; return i >= 0 && c ? [[c, i]] : []; }) : [];
    if (!calls.length || calls.some(([c]) => c.k !== 'call' || !c.f)) return l;
    const got = calls.map(([c, i]) => trace.into(c.f, frame).filter(({ f }) => f.returns?.length).map((x) => [x, i]));
    return got.every((x) => x.length) ? got.flat().flatMap(([x, i]) => this.given(x.frame, i, on)) : l;
  }

  /** An object that is given back: a text it holds, and what its methods write. */
  held(x, out, seen, deep = 0) {
    const { trace, r } = this, body = this.encoded(x);
    if (body) { out.push(...body); return; }
    if (x.k !== 'written' || x.e.k !== 'cast' || deep > 2) { if (x.k === 'unknown' || x.k === 'param') out.push({ k: 'unknown' }); return; }
    const m = x.e.given;
    for (const v of m?.e || []) if (v) for (const y of trace.ends(v, x.frame)) if (y.k === 'outside' || (y.k === 'written' && y.e.k === 'cast')) this.held(y, out, seen, deep + 1);
    for (const y of trace.ask(() => trace.typed(x.e.t, x.frame))) if (y.k === 'object' && y.v.k === 'inst') for (const { c } of r.line(y.v)) for (const f of c.fns || []) if ((f.params || []).some((p) => !p.self && this.writes(trace.ask(() => trace.param(p, 1, trace.home(f), new Set()))))) this.written(trace.frame(r.env(f, y.v), null, null, x), out, seen);
  }
  /** What a text was made of, or null when this is none. */
  encoded(x) {
    const { trace, shapes, how } = this, call = x.path?.at(-1), lang = call?.frame?.env.mod.lang;
    if (x.k !== 'outside' || !call?.call) return null;
    const list = call.call.a || call.call.args, by = { ...x, path: x.path.slice(0, -1) }, at = handsOn(how.encodes, by, lang);
    if (at !== null) return list[at] ? shapes.behind(list[at], call.frame) : [];
    if (handsOn(BACK, by, lang)) return this.encoded({ ...x, path: x.path.slice(0, -2) });
    const same = handsOn(SAME, by, lang);
    if (same === null || !list[same]) return null;
    const l = trace.ends(list[same], call.frame).map((y) => this.encoded(y)).filter(Boolean);
    return l.length ? l.flat() : null;
  }

  /** Everything that is written for whoever asked, in a function and in what it hands the writer to. */
  written(frame, out, seen) {
    const { trace, r, how } = this, { lang } = frame.env.mod;
    const visit = (x, at) => {
      for (const e of x.refs || []) {
        if (!e.call || !e.args) continue;
        // called on the writer itself, whoever has made it: it writes a text, or says something about it
        if (e.k === 'attr' && trace.ends(e.o, at).some((y) => this.writer(y))) { const to = how.on[lang]?.[e.n]; if (to !== undefined) this.text(e.args[to], at, out); continue; }
        const given = [...e.args, e.k === 'attr' ? e.o : null].some((a) => a && a.k !== 'fn' && a.k !== 'lit' && this.writes(trace.ends(a, at))), into = given ? trace.into(e, at) : [];
        for (const y of trace.ends(e, at)) {
          if (y.k !== 'outside') continue;
          const to = handsOn(how.writes, y, lang);
          if (to === null) { if (how.beside[y.from]?.includes([y.name, ...y.path].filter((p) => p !== '*' && p !== OBJECT).join('.'))) seen.add(e); continue; }
          // `json.NewEncoder(w).Encode(order)`: for whom, says the call that made it
          const made = y.path.find((p) => p.call);
          if (made && !trace.ends((made.call.a || made.call.args)[0] || null, made.frame).some((z) => this.writer(z))) continue;
          if (e.args[to]) out.push(...this.shapes.behind(e.args[to], at));
        }
        if (seen.has(e)) continue;
        seen.add(e);
        // somebody who is not seen can write with it
        if (given && !into.some(({ f }) => !f.is?.abstract) && e.args.some((a) => a && a.k !== 'fn' && a.k !== 'lit' && this.writes(trace.ends(a, at)))) out.push({ k: 'unknown' });
        for (const { frame: inner } of into) this.written(inner, out, seen);
      }
      for (const f of [...(x.lambdas || []), ...(x.fns || [])]) visit(f, trace.outer(at, r.env(f)));
    };
    visit(frame.env.fn, frame);
  }

  /** A text that is written: what it was made of. One that is written here as it is has no fields. */
  text(e, at, out) { for (const x of this.trace.ends(e || null, at)) out.push(...this.encoded(x) || (x.k === 'written' && x.e.k === 'lit' ? [] : [{ k: 'unknown' }])); }

  // ---- who writes
  writes(ends) { return ends.some((x) => this.writer(x) || (x.k === 'param' ? (x.known || []).some((y) => this.holds(y)) : this.holds(x))); }
  /** Is this what the answer is written with? By its type, or because it can do the same. */
  writer(x) {
    if (x.k === 'param') return (x.known || []).some((y) => this.writer(y));
    if (x.k === 'outside') return this.how.writer[x.from] === x.name && x.path.every((p) => p === OBJECT);
    return x.k === 'object' && x.v.k === 'inst' && this.extends(x.v);
  }
  extends(v) { const { trace, r } = this; return r.line(v).some((b) => (b.c.bases || []).some((t) => { const x = trace.ask(() => trace.typed(t, trace.frame(r.classEnv(b.c))))[0]; return x?.k === 'outside' && this.how.writer[x.from] === x.name; })); }
  /** Does an object have one in a field, or in one of a field? */
  holds(x, deep = 0) {
    const { trace, r } = this;
    if (x.k === 'written' && x.e.k === 'cast') return trace.ask(() => trace.typed(x.e.t, x.frame)).some((y) => this.holds(y, deep));
    if (x.k !== 'object' || x.v.k !== 'inst' || deep > 2) return false;
    if (!this.holders.has(x.v.c)) {
      this.holders.set(x.v.c, false);
      this.holders.set(x.v.c, r.line(x.v).some(({ c }) => (c.fields || []).some((f) => f.t && trace.ask(() => trace.typed(f.t, trace.frame(r.classEnv(c)))).some((y) => this.writer(y) || this.holds(y, deep + 1)))));
    }
    return this.holders.get(x.v.c);
  }
}
