// Calls of a function of the project that are not written as calls: it is given to a library, and the library calls it.
//
// `useQuery({ queryKey: [url], queryFn: load })` calls `load({ queryKey: [url] })`. Such a call is made up here in the
// form of any other: { e, site }, with `e.args` made of the places the table names.
//
// A function that is only handed on as a value (kept in a field, put in a queue) has no call to find. What reaches a
// parameter of it that has a type of the project is then every object written for that type: see `byType`.
import { HANDS } from './libraries.mjs';
import { inFile, loaded, mentions } from './reach.mjs';

export class Hands {
  constructor(trace, reach, pick) { this.trace = trace; this.r = trace.r; this.reach = reach; this.pick = pick; }

  /** Made-up calls of a function. */
  of(fn) { return this.all().get(fn) || []; }

  all() {
    if (this.calls) return this.calls;
    this.calls = new Map();
    const names = this.names(), later = new Set(Object.values(HANDS).flatMap((l) => Object.values(l)).flatMap((l) => Object.values(l)).flatMap((h) => h.later || []));
    for (const site of this.r.sites()) {
      const table = HANDS[site.mod.lang];
      if (!table) continue;
      for (const e of site.x.refs || []) {
        if (!e.call || !e.args) continue;
        const again = e.k === 'attr' ? later.has(e.n) : this.isLater(e, site, later);
        if (!again && !mentions(e, names, site.mod)) continue;
        const frame = this.trace.frame(site.env());
        for (const x of this.trace.ends(e, frame)) {
          if (x.k !== 'outside' || !x.from) continue;
          const made = x.path.findIndex((p) => p.call), how = table[x.from]?.[x.name === '*' ? x.path[0] : x.name];
          if (!how) continue;
          if (made < 0 && !how.later) this.put(this.pick(e, how.fn), frame, this.args(e, how.to), e, site, how, e);
          else if (made >= 0 && how.later?.includes(x.path[made + 1]) && x.path.length === made + 2) this.put(this.pick(x.path[made].call, how.fn), x.path[made].frame, how.to ? [...this.args(x.path[made].call, how.to), ...e.args] : e.args, e, site, how, x.path[made].call);
        }
      }
    }
    return this.calls;
  }

  /** `for`: the call that is really written; what the function gives is at `gives` of what that one gives, and `told` to others. */
  put(f, frame, args, e, site, how, given) {
    if (!f) return;
    const [turns, more] = [how.turns, how.told].map((at) => { const x = at && this.pick(given, at); return x && this.trace.ends(x, frame).some((y) => y.k === 'function') ? { e: x, frame } : null; }), told = [turns, more].filter(Boolean);
    for (const x of this.trace.ends(f, frame)) if (x.k === 'function') {
      if (!this.calls.has(x.f)) this.calls.set(x.f, []);
      this.calls.get(x.f).push({ e: { k: 'name', n: x.f.name || '', call: true, args, kw: {}, line: e.line, targs: e.targs, for: e, gives: turns ? null : how.gives, told }, site });
    }
  }
  args(e, to) { return to.map((x) => (typeof x === 'string' ? this.pick(e, x) : { k: 'obj', p: Object.entries(x).map(([k, at]) => [k, this.pick(e, at)]), spread: [] })); }

  /** `const { mutate } = useMutation(...)`: a plain name that holds one of those. */
  isLater(e, site, later) { for (let x = site.env(); x; x = x.up) { const b = this.r.table(x.fn).get(e.n); if (b) return b.some((s) => s.k === 'prop' && later.has(s.n)); } return false; }

  names() {
    const start = [];
    for (const { x, mod } of this.r.sites()) {
      const table = HANDS[mod.lang];
      if (!table) continue;
      const known = (n) => Object.values(table).some((l) => l[n]);
      for (const i of x.imports || []) {
        // (only a name the table has: looking where every import leads would open the project)
        const from = table[i.from] ? i.from : i.name !== '*' && i.name !== 'default' && known(i.name) ? this.r.langs[mod.lang].module(this.r, i, mod).map((m) => this.trace.beyond(m)).find((f) => table[f]) : null;
        if (from && (i.name === '*' || table[from][i.name])) start.push(inFile(mod, i.as));
      }
      for (const b of x.binds || []) if (table[loaded(b.v?.e)?.from]) for (const t of Array.isArray(b.to) ? b.to : [b.to]) start.push(inFile(mod, t?.to || t));
    }
    return this.reach.from(start, () => false);
  }

  /**
   * For a function nobody calls by name, that is handed on as a value: every object written straight into a call where
   * the called function asks for the same type of the project and gives it to somebody else as it is. One that only reads
   * it (what is its address?) sends it nowhere.
   */
  byType(fn, p) {
    const type = this.typeOf(p, fn);
    if (!type) return [];
    // by the name first, its own or what an import calls it: what every parameter there is stands for would open the project
    if (!this.asking) {
      this.asking = new Map();
      for (const [f, o] of this.r.owners) if (o.kind === 'fn') for (const q of f.params || []) if (q.t?.k === 't') { const n = last(q.t.n); if (!this.asking.has(n)) this.asking.set(n, []); this.asking.get(n).push({ f, q }); }
    }
    const names = new Set([type.name]);
    for (const m of this.r.modules()) for (const i of m.imports || []) if (i.as && (i.name === type.name || i.name === 'default')) names.add(i.as);
    return [...names].flatMap((n) => this.asking.get(n) || []).filter((x) => x.f !== fn && handsOver(x.f, x.q) && this.typeOf(x.q, x.f) === type);
  }
  typeOf(p, f) { const l = [...this.r.type(p.t, this.r.env(f))].filter((v) => v.k === 'inst'); return l.length === 1 ? l[0].c : null; }
}

const last = (n) => n.slice(n.lastIndexOf('.') + 1);

/** Does a function keep a parameter somewhere, or hand it on, as it is? */
function handsOver(f, p) {
  const it = (e) => e?.k === 'name' && e.n === p.n;
  const look = (x) => (x.stores || []).some((s) => it(s.e)) || (x.fields || []).some((s) => it(s.e)) || (x.refs || []).some((e) => e.call && (e.args || []).some(it)) || [...(x.lambdas || []), ...(x.fns || [])].some(look);
  return typeof p.n === 'string' && look(f);
}
