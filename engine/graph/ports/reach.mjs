// Where something of a library may have got to: followed through imports, assignments, fields, parameters with a type
// and what functions give, by name alone. It decides nothing; it says which code is worth following properly.
//
// A name counts in its file (`a.ts:http`), what is taken out of something counts everywhere (`.http`). `()` after a
// name is what calling it gives: for a function of the project that is what it returns, for one of a library `from`
// is told which calls give something worth following.

const FILES = new Set(['ecma', 'python']);   // languages where a file's names are its own; elsewhere they count everywhere

export class Reach {
  constructor(r) {
    this.r = r;
    this.to = new Map();     // name -> the names that can hold what it holds
    this.made = new Map();   // name -> [{ as, by }]: the names that hold what a call gives whose callee starts from it
    const one = (n, as) => { if (!n || !as || n === as) return; if (!this.to.has(n)) this.to.set(n, []); this.to.get(n).push(as); };
    // another name for a function gives what the function gives
    const put = (n, as) => { one(n, as); if (!/\)$/.test(n) && !/\)$/.test(as)) one(`${n}()`, `${as}()`); };
    const whole = (i, mod, as) => { for (const m of r.langs[mod.lang].module?.(r, i, mod) || []) if (m.path) put(inFile(m, '='), as); };
    // `{ api, user: { id } }`: what is taken out of something by name
    const keys = (to, own) => { for (const t of Array.isArray(to) ? to : []) if (t?.key) { for (const as of bound(t.to)) put(`.${t.key}`, own(as)); keys(t.to, own); } };
    for (const { x, mod } of r.sites()) {
      const own = (n) => inFile(mod, n), flow = (v, as) => { for (const n of holds(v, mod)) put(n, as); for (const [n, by] of starts(v, mod)) { if (!this.made.has(n)) this.made.set(n, []); this.made.get(n).push({ as, by }); } };
      const typed = (t, as) => { if (t?.n) { const l = t.n.split('.'); put(own(l[0]), as); if (l.length > 1) put(`.${l.at(-1)}`, as); } };
      // `client = &http.Client{Timeout: 5}`: what is written says what it is
      const cast = (e, as) => { if (e?.k === 'cast') { typed(e.t, as); cast(e.e, as); } else if (e?.k === 'any') for (const y of e.e) cast(y, as); };
      const value = (s, as) => { if (!s) return; if (s.e) { flow(s.e, as); cast(s.e, as); } typed(s.t, as); for (const y of Array.isArray(s.of) ? s.of : []) value(y, as); };
      for (const i of x.imports || []) this.import(i, mod, own(i.as), put);
      for (const b of x.binds || []) {
        const from = loaded(b.v?.e);
        for (const as of bound(b.to)) { value(b.v, own(as)); if (from) whole(from, mod, own(as)); }
        keys(b.to, own);
      }
      for (const f of x.fields || []) { value(f.e, `.${f.n}`); typed(f.t, `.${f.n}`); }
      for (const p of x.params || []) keys(p.n, own);
      for (const p of x.params || []) for (const as of bound(p.n)) { typed(p.t, own(as)); if (p.d) flow(p.d, own(as)); }
      if (x.name && x.ret) { const t = x.ret.k === 'wait' ? x.ret.t : x.ret; typed(t, own(`${x.name}()`)); if (r.owners.get(x)?.cls) typed(t, `.${x.name}()`); }
      if (x.name) for (const e of x.returns || []) { flow(e, own(`${x.name}()`)); if (r.owners.get(x)?.cls) flow(e, `.${x.name}()`); }
      for (const s of x.stores || []) flow(s.e, `.${s.to.n}`);
      for (const o of objects(x)) for (const [k, v] of o.p) flow(v, `.${k}`);
      if (x === mod) for (const [as, n] of mod.exports || []) put(own(n), `.${as}`);
      if (x === mod && mod.lang === 'python') for (const n of r.table(mod).keys()) put(own(n), `.${n}`);
    }
  }

  import(i, mod, as, put) {
    const { r } = this;
    for (const m of r.langs[mod.lang].module?.(r, i, mod) || []) {
      if (!m.path || i.name === '*') { if (m.path) put(inFile(m, '='), as); continue; }
      const home = this.holder(m, i.name);
      if (home) put(inFile(home[0], home[1]), as);
      put(inFile(m, '='), as);
    }
  }
  /** The file, and the name in it, behind a name a module gives out. */
  holder(m, n, seen = new Set()) {
    if (seen.has(m)) return null;
    seen.add(m);
    const own = m.exports?.get(n) ?? n;
    if (this.r.table(m).has(own)) return [m, own];
    for (const s of m.stars || []) for (const t of this.r.langs[m.lang].module(this.r, s, m)) { const x = t.path && this.holder(t, n, seen); if (x) return x; }
    return null;
  }

  /**
   * Every name that what these names hold can get to. `makes(name)`: does calling a library's function of that name
   * give something of the library, and not only a result?
   */
  from(names, makes = () => true) {
    const out = new Set(names), next = [...out];
    while (next.length) {
      const n = next.pop();
      for (const as of this.to.get(n) || []) if (!out.has(as)) { out.add(as); next.push(as); }
      // what is made by calling it, or something taken out of it
      for (const how of this.made.get(n) || []) if (makes(how.by) && !out.has(how.as)) { out.add(how.as); next.push(how.as); }
    }
    return out;
  }
}

/** A name of a file. */
export const inFile = (mod, n) => (FILES.has(mod.lang) ? `${mod.path}:${n}` : n);
/** The `require` or `import()` behind a value, when it is one. */
export const loaded = (e) => (e?.k === 'wait' ? loaded(e.e) : e?.from ? e : null);
/** The names a pattern gives. */
export const bound = (t) => (typeof t === 'string' ? [t] : Array.isArray(t) ? t.flatMap((x) => (x ? bound(x.rest || (x.key ? x.to : x)) : [])) : []);

/** The names an expression can take its value from. */
export function holds(e, mod) {
  switch (e?.k) {
    case 'name': return [inFile(mod, e.n)];
    case 'attr': return [`.${e.n}`];
    case 'call': return e.f?.k === 'name' ? [inFile(mod, `${e.f.n}()`)] : e.f?.k === 'attr' ? [`.${e.f.n}()`] : [];
    case 'any': case 'seq': case 'tup': return e.e.flatMap((x) => holds(x, mod));
    case 'wait': case 'cast': return holds(e.e, mod);
    default: return [];
  }
}

/** For a value that a call gives: the names its callee starts from, each with the name of the function called. */
function starts(e, mod) {
  switch (e?.k) {
    case 'any': case 'seq': case 'tup': return e.e.flatMap((x) => starts(x, mod));
    case 'wait': case 'cast': return starts(e.e, mod);
    case 'call': { if (!e.f?.n) return []; const out = [], by = e.f.n; for (let x = e.f; x; x = x.k === 'attr' ? x.o : x.k === 'call' ? x.f : null) if (x.k !== 'call') for (const n of holds(x, mod)) out.push([n, by]); return out; }
    default: return [];
  }
}

/** Does this callee name something of `names`, at any place of its chain? */
export function mentions(e, names, mod) {
  if (!e) return false;
  if (holds(e, mod).some((n) => names.has(n))) return true;
  return mentions(e.k === 'attr' ? e.o : e.k === 'call' ? e.f : e.k === 'wait' || e.k === 'cast' ? e.e : null, names, mod);
}

/** The objects written in what a stretch of code sets, keeps, gives back or hands to a call. */
function objects(x) {
  const out = [], look = (e) => { if (!e) return; if (e.k === 'obj') { out.push(e); for (const [, v] of e.p) look(v); } else if (e.k === 'wait' || e.k === 'cast') look(e.e); else if (e.k === 'any') e.e.forEach(look); };
  const value = (s) => { if (s?.e) look(s.e); else if (Array.isArray(s?.of)) s.of.forEach(value); };
  for (const b of x.binds || []) value(b.v);
  for (const f of x.fields || []) value(f.e);
  for (const s of x.stores || []) look(s.e);
  (x.returns || []).forEach(look);
  for (const e of x.refs || []) if (e.call) for (const a of e.args || []) look(a);
  return out;
}
