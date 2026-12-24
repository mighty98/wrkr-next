// Which expressions of a function can have what is followed at all, by the names in it: a value is worked out only there.
//
// More than that is let through, never less: names stand for all that has them, and whatever is called with it, or gives it
// to a function written into the call, can hand it on.
import { every } from './flow.mjs';

/** Every name a pattern gives. */
const namesOf = (to) => (typeof to === 'string' ? [to] : Array.isArray(to) ? to.flatMap((t) => (t ? namesOf(t.rest || (t.key ? t.to : t)) : [])) : []);
const root = (e) => { let x = e; while (x && x.k !== 'name' && x.k !== 'this') x = x.o || x.f || (x.e && !Array.isArray(x.e) ? x.e : null); return x; };

/** Functions written into an argument: itself, or in the object it is. */
const written = (a) => (!a ? [] : a.k === 'fn' ? [a.fn] : a.k === 'obj' ? a.p.flatMap(([, v]) => written(v)) : a.k === 'any' ? a.e.flatMap(written) : a.k === 'call' ? a.a.flatMap(written) : []);

export class Hot {
  /** @param given parameters of the function that have it; @param own is it in the object the function belongs to? */
  constructor(flow, fn, given = [], own = false) {
    this.flow = flow; this.names = new Set(given.flatMap((p) => namesOf(p.n))); this.own = own; this.kept = new Map();
    this.pieces = []; every(fn, (x) => this.pieces.push(x));
    this.local = new Map(this.pieces.filter((x) => x.name).map((x) => [x.name, x]));
    for (let size = -1; size !== this.names.size + this.own;) { size = this.names.size + this.own; this.kept.clear(); for (const x of this.pieces) this.spread(x); }
    this.kept.clear();
  }
  add(to) { for (const n of namesOf(to)) this.names.add(n); }

  spread(x) {
    for (const p of x.params || []) if (this.flow.marks.has(p)) this.add(p.n);
    for (const b of x.binds || []) if (this.gives(b)) this.add(b.to);
    for (const p of [...(x.puts || []), ...(x.stores || []).map((s) => ({ o: s.to.o, e: s.e }))]) if (this.may(p.e)) this.touch(p.o);
    if (x.name && (x.returns || []).some((e) => this.may(e))) this.names.add(x.name);
    for (const e of [...(x.refs || []), ...(x.again || [])]) {
      if (!e.call || !(e.args || e.props)) continue;
      const args = e.args ? [...e.args, ...Object.values(e.kw || {})] : [e.props];
      if (!(args.some((a) => this.may(a)) || (e.o && this.may(e.o)))) continue;
      for (const f of args.flatMap(written)) for (const p of f.params) this.add(p.n);
      if (e.k === 'attr') { this.touch(e.o); continue; }
      for (const p of this.local.get(e.n)?.params || []) this.add(p.n);
      // `const [order, setOrder] = useState()`: what one is given the other is
      for (const y of this.pieces) for (const b of y.binds || []) if (Array.isArray(b.to) && b.to.includes(e.n)) this.add(b.to);
    }
  }
  /** Something is put into what this expression starts from. */
  touch(o) { const x = root(o); if (x?.k === 'this') this.own = true; else if (x) this.names.add(x.n); }

  /** Has a parameter it, or what a name is given? */
  gets(p) { return namesOf(p.n).some((n) => this.names.has(n)); }
  gives(b) { return (b.v?.of?.length ? b.v.of : [b.v]).some((s) => s?.e && this.may(s.e)); }

  /** Can this expression have it? */
  may(e) {
    if (!e || typeof e !== 'object') return false;
    if (this.kept.has(e)) return this.kept.get(e);
    this.kept.set(e, false);
    const got = this.look(e);
    this.kept.set(e, got);
    return got;
  }
  look(e) {
    const { marks } = this.flow;
    if (marks.has(e)) return true;
    switch (e.k) {
      case 'name': return this.names.has(e.n);
      case 'this': return this.own;
      case 'fn': { let got = false; every(e.fn, (x) => { got ||= [...(x.refs || []), ...(x.returns || [])].some((y) => this.may(y)); }); return got; }
      default: return [e.o, e.f, ...[e.e, e.a, e.spread].flat(), ...(Array.isArray(e.p) ? e.p.map((x) => (Array.isArray(x) ? x[1] : x)) : []), ...Object.values(e.kw || {}), e.given].some((x) => x && typeof x === 'object' && this.may(x));
    }
  }
}
