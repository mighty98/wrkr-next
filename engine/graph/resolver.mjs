// The Nerve Graph's resolver: which function does this call reach?
//
// One resolver for every language. A reader (python.mjs, ecma.mjs, ...) turns each file into the same facts; the
// resolver works out what each value can be and follows it to the function. It never links by name alone: when it
// cannot tell what a value is, the reference is listed as unseen.
//
// Facts, as plain objects:
//   module    { path, lang, fns, classes, imports, binds, refs }
//   function  { name, q, start, end, params: [{ n, t, d, rest }], ret, returns, yields, decs, is: {...}, fns, classes,
//               imports, binds, refs }          is: static classm prop setter ctor abstract overload gen ctx lambda
//   class     { name, q, start, end, bases: [type], tps: [name], fields: [{ n, t, e, fn, static }], fns, classes }
//   import    { as, from, name }                name: exported name, '*' for the whole module
//   bind      { to, v }                         to: name | [to]; v: a source
//   source    { k: 'expr', e } | { k: 'type', t } | { k: 'elem', e } | { k: 'enter', e } | { k: 'item', i, of }
//   expr      { k: 'name', n } { k: 'attr', o, n } { k: 'call', f, a, kw } { k: 'sub', o, i } { k: 'seq', e } { k: 'map', e }
//             { k: 'tup', e } { k: 'any', e } { k: 'wait', e } { k: 'fn', fn } { k: 'bin', op, l, r } { k: 'cast', t, e }
//             { k: 'this' } { k: 'super' } { k: 'obj', p: [[name, expr]] } { k: 'lit', t }    refs carry line, call
//   type      { k: 't', n, a } { k: 'or', t } { k: 'fn', p, r } { k: 'tup', t } { k: 'seq', t } { k: 'map', t }
//             { k: 'class', t } { k: 'self' } { k: 'obj', p } { k: 'of', e }  (the type of an expression)

import { BY_FOLDER, BY_PATH, languageOf } from './load.mjs';
import { isTest } from './kinds.mjs';
import { Roots } from './roots.mjs';
import { inFile } from './who.mjs';

const NONE = new Set();
const DEEP = 80;
const EFFORT = 4000;   // steps one question may take before values that depend on each other are settled as they are

/** The type names written in these facts, and the objects, not in the functions and classes inside them. */
function written(x, objects) {
  const out = [], seen = new Set();
  const walk = (v) => {
    if (!v || typeof v !== 'object' || seen.has(v) || v.q !== undefined) return;
    seen.add(v);
    if (v.k === 't' && v.l) out.push(v);
    if (objects && v.k === 'obj') objects.push(v);
    if (v instanceof Map || v instanceof Set) return;
    for (const k in v) if (typeof v[k] === 'object') walk(v[k]);
  };
  for (const part of [x.params, x.ret, x.binds, x.bases, x.bounds, x.fields, x.typed, x.returns, x.refs]) walk(part);
  return out;
}

/** The object types written in these facts, not in the functions and classes inside them. */
function objectTypes(parts) {
  const out = [], seen = new Set();
  const walk = (v) => {
    if (!v || typeof v !== 'object' || seen.has(v) || v.q !== undefined || v instanceof Map) return;
    seen.add(v);
    if (v.k === 'obj' && v.typed) out.push(v);
    for (const k in v) walk(v[k]);
  };
  parts.forEach(walk);
  return out;
}

/** What everything written belongs to, and for each file what is written in it: a method can stand in another file than its class. */
class Owners extends Map {
  of = new Map();
  set(x, o) { if (!this.has(x)) { if (!this.of.has(o.mod)) this.of.set(o.mod, []); this.of.get(o.mod).push(x); } return super.set(x, o); }
}

export class Resolver {
  /**
   * @param modules facts per file; @param langs { [lang]: policy }
   * @param known every path of the project, when `modules` are only some of its files. A file that following a value leads
   *   to is taken in then: `more(path)` gives its facts; one it cannot give is put on the list `wanted`.
   * @param around who is on the other side of a definition in files that are not here: { heirs(path, name), callers(path,
   *   name) } give paths, from an earlier look at the whole project (who.mjs)
   * @param pages the html files: { paths() , text(path) }, for modules that are named from the root of a page (roots.mjs)
   */
  constructor(modules, langs, config = [], known = null, more = null, around = null, pages = { paths: () => [], text: () => '' }) {
    this.rooted = new Roots(this, pages.paths, pages.text, around?.givenOut);
    this.known = known; this.more = more; this.around = around; this.brought = new Set(); this.wanted = new Set(); this.still = false;
    this.mods = new Map(modules.map((m) => [m.path, m]));
    this.langs = langs;
    this.kept = new Map();       // interned values
    this.memo = new WeakMap();   // fact node -> (environment id -> values)
    this.ids = new WeakMap();
    this.next = 1;
    this.level = 0; this.cuts = 0; this.busy = 0;
    this.envs = new Map();
    this.owners = new Owners();  // class or function -> { mod, cls, up }
    this.tables = new Map();
    this.titles = new Set(around?.titles);     // names of constants and type aliases, and what imports call them
    for (const m of modules) { this.own(m, m, null, null); for (const x of m.names || []) { this.owners.set(x, { kind: 'name', mod: m }); this.titles.add(x.name); } }
    for (const m of modules) for (const i of m.imports || []) if (this.titles.has(i.name)) this.titles.add(i.as);
    // (a file of a language that has none here yet can be taken in later)
    for (const lang of new Set([...modules.map((m) => m.lang), ...(known ? Object.keys(langs) : [])])) langs[lang].open?.(this, modules.filter((m) => m.lang === lang), config);
    this.subs = new Map();
    this.objects = new Map();    // an interface or object type -> the object literals given that type
    const bare = known ? (lang, work) => (BY_FOLDER.has(lang) ? this.quiet(work) : work()) : (lang, work) => work();
    for (const [c, o] of this.owners) if (o.kind === 'class') bare(o.mod.lang, () => this.extend(c));
    for (const lang of new Set(modules.map((m) => m.lang))) bare(lang, () => langs[lang].close?.(this, modules.filter((m) => m.lang === lang)));
  }

  /** Objects written with a type: `const zoom: VideoAdapter = { createMeeting() {} }`. */
  link() {
    this.linked = true;
    for (const m of [...this.mods.values()]) this.linkIn(m);
  }
  linkIn(mod) {
    for (const x of mod.typed || []) {
      const env = this.env(x.fn);
      const put = (v) => {
        if (v.k === 'of') { for (const y of v.s) put(y); return; }
        const key = v.k === 'inst' ? v.c : v.k === 'shape' && v.node.typed ? v.node : null;
        if (!key) return;
        for (const k of v.k === 'inst' ? this.line(v).map((b) => b.c) : [key]) { if (!this.objects.has(k)) this.objects.set(k, []); this.objects.get(k).push(this.shape(x.e, env)); }
      };
      for (const v of this.type(x.t, env)) put(v);
    }
  }

  /** Work that looks at every import there is: no file is taken in by that. */
  quiet(work) {
    if (this.still || !this.known) { const was = this.still; this.still = true; try { return work(); } finally { this.still = was; } }
    // (what is worked out with files missing does not count afterwards)
    const { memo } = this;
    this.memo = new WeakMap(); this.still = {};
    try { return work(); } finally { this.still = false; this.memo = memo; }
  }

  /** The file at a path. */
  file(path) {
    const had = this.mods.get(path);
    if (had || this.still || !this.known?.has(path)) return had;
    if (BY_FOLDER.has(languageOf(path))) { this.folder(path.slice(0, path.lastIndexOf('/') + 1), path); return this.mods.get(path); }
    const m = this.more?.(path);
    if (!m) { this.wanted.add(path); return undefined; }
    this.take([m]);
    return m;
  }
  /** Takes in a folder whose files are one piece of code, or what is missing of it. `also`: one of its tests, that nothing else needs. */
  folder(dir, also = null) {
    if (this.still || !this.known) return;
    if (!this.inFolder) { this.inFolder = new Map(); for (const p of this.known.keys()) if (BY_FOLDER.has(languageOf(p))) { const d = p.slice(0, p.lastIndexOf('/') + 1); if (!this.inFolder.has(d)) this.inFolder.set(d, []); this.inFolder.get(d).push(p); } }
    const out = [];
    for (const p of this.inFolder.get(dir) || []) if (!this.mods.has(p) && (p === also || !isTest(p))) { const m = this.more?.(p); if (m) out.push(m); else this.wanted.add(p); }
    if (out.length) this.take(out);
  }
  /** Adds the facts of more files. */
  take(mods) {
    for (const m of mods) {
      this.mods.set(m.path, m);
      this.own(m, m, null, null);
      for (const x of m.names || []) { this.owners.set(x, { kind: 'name', mod: m }); this.titles.add(x.name); }
    }
    for (const m of mods) for (const i of m.imports || []) if (this.titles.has(i.name)) this.titles.add(i.as);
    const { lang } = mods[0], policy = this.langs[lang];
    policy.admit?.(this, mods);
    const heirs = (x) => { for (const c of x.classes || []) { this.extend(c); heirs(c); } for (const f of [...x.fns || [], ...x.lambdas || []]) heirs(f); };
    // what a type of such a folder is made of can be anywhere: that is opened when it is asked about (see `heirs`)
    if (BY_FOLDER.has(lang)) this.quiet(() => { mods.forEach(heirs); policy.close?.(this, mods); }); else mods.forEach(heirs);
    if (this.linked) for (const m of mods) this.linkIn(m);
    if (this.words) this.quiet(() => this.list(mods.flatMap((m) => this.sitesOf(m.path))));
  }
  /** The type, class or function an object type is written in: `type Adapter = { get(): void } | undefined`. */
  titleOf(node) {
    this.written ||= new Map();
    if (this.writtenIn !== this.mods.size) for (const m of this.mods.values()) if (!this.written.has(m)) {
      this.written.set(m, null);
      const put = (x, parts) => { for (const o of objectTypes(parts)) if (!this.written.has(o)) this.written.set(o, x); };
      for (const n of m.names || []) put(n, m.binds.filter((b) => b.to === n.name && b.v?.k === 'type').map((b) => b.v));
      for (const x of inFile(this, m)) put(x, [x.params, x.ret, x.fields, x.bases]);
    }
    this.writtenIn = this.mods.size;
    return this.written.get(node) || null;
  }
  /** Takes in the files where something of this definition may be: `what` is 'heirs' or 'callers'. */
  bring(what, x) {
    if (!this.around || this.still || !x) return;
    const mod = this.owners.get(x)?.mod, key = `${what} ${mod?.path} ${x.q}`;
    if (!mod?.path || this.brought.has(key)) return;
    this.brought.add(key);
    const paths = this.around[what](mod.path, x.q);
    for (const p of paths) this.need(p);
    if (what === 'heirs') this.langs[mod.lang].fill?.(this, x, paths);
  }
  /** Takes a file in, or where its language can only be opened as a whole, puts it on the list for the next opening. */
  need(path) { if (this.mods.has(path) || !this.known?.has(path)) return; const lang = languageOf(path); if (BY_PATH.has(lang) || BY_FOLDER.has(lang)) this.file(path); else this.wanted.add(path); }
  /** A name nothing was found for: in languages that find files by the names in them, those that define it are needed. */
  seek(name, mod) { if (this.around && !this.still && !BY_PATH.has(mod.lang) && !BY_FOLDER.has(mod.lang)) for (const p of this.around.named(name)) if (!this.mods.has(p)) this.wanted.add(p); }
  /** The classes below a class, in the whole project. */
  heirs(c) {
    this.bring('heirs', c);
    const l = this.subs.get(c);
    if (!l || !this.around) return l || NONE;
    // in the order of their files, whatever came in first
    if (l.inOrder !== l.size) { const at = (x) => this.owners.get(x).mod.path, s = [...l].map((x, i) => [x, at(x), i]).sort(([, p, i], [, q, j]) => (p < q ? -1 : p > q ? 1 : i - j)); l.clear(); for (const [x] of s) l.add(x); l.inOrder = l.size; }
    return l;
  }
  /** The objects written for a type. */
  given(t) {
    const l = this.objects.get(t) || [];
    if (this.around && l.inOrder !== l.length) { l.sort((a, b) => (a.env.mod.path < b.env.mod.path ? -1 : a.env.mod.path > b.env.mod.path ? 1 : 0)); l.inOrder = l.length; }
    return l;
  }
  /** What was worked out so far is worked out again, now with who is around: see `alone`. */
  forget() { this.memo = new WeakMap(); }
  /** Work for which only the files that are here count. */
  alone(work) { const was = this.around; this.around = null; try { return work(); } finally { this.around = was; this.forget(); } }
  extend(c) { for (const b of this.line(this.inst(c)).slice(1)) if (b.c !== c) { if (!this.subs.has(b.c)) this.subs.set(b.c, new Set()); this.subs.get(b.c).add(c); } }

  own(x, mod, cls, up) {
    for (const f of x.fns || []) { this.owners.set(f, { kind: 'fn', mod, cls, up }); this.own(f, mod, null, f); }
    for (const c of x.classes || []) { this.owners.set(c, { kind: 'class', mod, cls, up }); this.own(c, mod, c, up); }
    for (const f of x.lambdas || []) { this.owners.set(f, { kind: 'fn', mod, cls, up }); this.own(f, mod, null, f); }
  }

  // ---- values
  id(x) { let i = this.ids.get(x); if (!i) this.ids.set(x, (i = this.next++)); return i; }
  keep(key, make) { let v = this.kept.get(key); if (!v) { v = make(); v.id = this.next++; this.kept.set(key, v); } return v; }
  setKey(s) { return [...s].map((v) => v.id).sort((a, b) => a - b).join(','); }
  inst(c0, args) { const c = c0.same || c0, a = args?.some((s) => s.size) ? args : null; return this.keep(`i${this.id(c)}<${a ? a.map((s) => this.setKey(s)).join(';') : ''}`, () => ({ k: 'inst', c, args: a })); }
  klass(c0, args) { const c = c0.same || c0, a = args?.some((s) => s.size) ? args : null; return this.keep(`c${this.id(c)}<${a ? a.map((s) => this.setKey(s)).join(';') : ''}`, () => ({ k: 'class', c, args: a })); }
  func(f, self) { return this.keep(`f${this.id(f)}@${self ? self.id : 0}`, () => ({ k: 'fn', f, self })); }
  of(kind, s) { return this.keep(`o${kind}(${this.setKey(s)}`, () => ({ k: 'of', kind, s: new Set(s) })); }
  tup(l) { return this.keep(`t(${l.map((s) => this.setKey(s)).join('|')}`, () => ({ k: 'tup', l })); }
  ret(s, p, env) { return this.keep(`r(${this.setKey(s)}#${p ? this.id(p) : 0}@${p && env ? env.id : 0}`, () => ({ k: 'ret', s: new Set(s), p, env })); }
  mod(m) { return this.keep(`m${this.id(m)}`, () => ({ k: 'mod', m })); }
  shape(node, env) { return this.keep(`s${this.id(node)}@${env.id}`, () => ({ k: 'shape', node, env })); }

  // ---- environments: a function (or module) as seen from one receiver
  env(fn, self) {
    const key = `${this.id(fn)}@${self ? self.id : 0}`;
    let e = this.envs.get(key);
    if (!e) {
      const o = this.owners.get(fn);
      const cls = o?.cls || null;
      if ((cls || fn.makes) && !self) return this.env(fn, this.inst(cls || fn.makes));
      const mod = o ? o.mod : fn;
      e = { id: this.next++, fn, mod, self: self || null, up: null, lang: this.langs[mod.lang] };
      this.envs.set(key, e);
      if (o?.up) e.up = this.env(o.up);
      if (!e.self && e.up) e.self = e.up.self;
      if (fn.on) for (const v of this.type(fn.on, e)) if (v.k === 'inst') { e.self = v; break; }
    }
    return e;
  }

  /** What each type parameter stands for here: `T` in `Repository<User>` is User. */
  typeVar(n, env) {
    for (let e = env; e; e = e.up) {
      const i = e.fn.tps?.indexOf(n) ?? -1;
      if (i >= 0) return e.fn.bounds?.[i] ? this.type(e.fn.bounds[i], e) : NONE;
      const c = e.self?.c, j = c?.tps?.indexOf(n) ?? -1;
      if (j >= 0) return e.self.args?.[j]?.size ? e.self.args[j] : c.bounds?.[j] ? this.type(c.bounds[j], this.classEnv(c)) : NONE;
    }
    return null;
  }

  classEnv(c, self) {
    const o = this.owners.get(c);
    const key = `k${this.id(c)}@${self ? self.id : 0}`;
    let e = this.envs.get(key);
    if (!e) { e = { id: this.next++, fn: { binds: [], cls: c }, mod: o.mod, self: self || this.inst(c), up: o.up ? this.env(o.up) : null, lang: this.langs[o.mod.lang] }; this.envs.set(key, e); }
    return e;
  }

  table(x) {
    let t = this.tables.get(x);
    if (!t) {
      t = new Map(); this.tables.set(x, t);
      const add = (n, v) => { if (!n) return; if (!t.has(n)) t.set(n, []); t.get(n).push(v); };
      const names = (to, v) => { if (typeof to === 'string') add(to, v); else if (Array.isArray(to)) to.forEach((x2, i) => x2 && names(x2.rest ? x2.rest : x2.key ? x2.to : x2, x2.rest ? { k: 'rest', of: v } : x2.key ? { k: 'prop', n: x2.key, of: v } : { k: 'item', i, of: v })); };
      (x.params || []).forEach((p, i) => { if (typeof p.n === 'string') add(p.n, { k: 'param', p, i }); else names(p.n, { k: 'param', p, i }); });
      for (const f of x.fns || []) add(f.name, { k: 'def', f });
      for (const c of x.classes || []) add(c.name, { k: 'def', c });
      for (const i of x.imports || []) add(i.as, { k: 'import', i });
      for (const b of x.binds || []) names(b.to, b.v);
    }
    return t;
  }

  /** The values a written name can hold. */
  lookup(n, env, called = false) {
    // where methods and variables have names of their own (Java), `name = name(x)` calls the method
    const apart = called && env.lang.methodsApart;
    for (let e = env; e; e = e.up) {
      const found = this.table(e.fn).get(n), b = apart ? found?.filter((s) => s.k === 'def') : found;
      if (b?.length) {
        const r = new Set();
        for (const s of b) for (const v of this.source(s, e)) r.add(v);
        // only set here, declared further out: what the declaration says counts too
        if (b.every((s) => s.set) && !(r.size && !e.up)) { const out = e.up ? this.lookup(n, e.up) : this.exported(env.mod, n, true) || NONE; if (e.fn !== e.mod) for (const v of out) r.add(v); }
        return r;
      }
      if (e.lang.blockSelf && e.fn.is?.lambda) for (const v of e.lang.blockSelf(this, e)) if (v.k === 'inst' && this.has(v, n)) return this.member(v, n);
      if (e.lang.implicitThis && e.self && !e.fn.is?.lambda) { const r = this.outer(n, this.me(e)); if (r) return r; }
    }
    // where a file is only a place to write (C#), a type of this project comes before what the file happens to hold
    if (env.lang.filesApart) { const g = env.lang.global(this, n, env); if (g.size) return g; }
    const top = this.exported(env.mod, n, true);
    if (top) return top;
    return env.lang.global?.(this, n, env) || NONE;
  }

  /** A bare name that is a member of the class around it, or of a class around that one. */
  outer(n, self) {
    const env0 = self && this.langs[this.owners.get(self.c).mod.lang];
    for (let s = self; s;) {
      if (this.has(s, n)) return this.member(s, n);
      const o = this.owners.get(s.c);
      s = o?.cls && !env0?.apart ? this.inst(o.cls) : null;
    }
    return null;
  }

  /** What a module gives under a name; null when it does not have it. */
  exported(m, n, inside = false, seen = new Set()) {
    if (seen.has(m)) return null;
    seen.add(m);
    const b = this.table(m).get(m.exports && !inside ? m.exports.get(n) ?? n : n);
    if (b) { const env = this.env(m), r = new Set(); for (const s of b) for (const v of this.source(s, env)) r.add(v); return r; }
    for (const i of m.stars || []) for (const t of this.langs[m.lang].module(this, i, m)) { const r = this.exported(t, n, false, seen); if (r) return r; }
    return null;
  }

  /** The constant or type alias a written name stands for, wherever it is declared; null for anything else. */
  title(n, env) {
    if (env.lang.title) { for (let e = env; e; e = e.up) if (e.fn !== e.mod && this.table(e.fn).has(n)) return null; return env.lang.title(this, [n], env.lang.inside(env), env.mod); }
    for (let e = env; e; e = e.up) if (e.fn !== e.mod && this.table(e.fn).has(n)) return null;
    return this.titled(env.mod, n, true);
  }
  titled(m, n, inside = false, seen = new Set()) {
    if (seen.has(m)) return null;
    seen.add(m);
    const lang = this.langs[m.lang], local = m.exports && !inside ? m.exports.get(n) ?? n : n;
    const here = m.names?.find((x) => x.name === local);
    if (here) return here;
    for (const s of this.table(m).get(local) || []) if (s.k === 'import' && s.i.name !== '*') { for (const t of lang.module(this, s.i, m)) { const x = this.titled(t, s.i.name, false, seen); if (x) return x; } return null; }
    for (const t of lang.siblings?.(this, m) || []) { const x = t.names.find((y) => y.name === n); if (x) return x; }
    for (const i of m.stars || []) for (const t of lang.module(this, i, m)) { const x = this.titled(t, n, false, seen); if (x) return x; }
    return null;
  }

  // ---- evaluation, with cycles cut and never remembered as "nothing"
  guarded(node, env, work) {
    let per = this.memo.get(node);
    if (!per) this.memo.set(node, (per = new Map()));
    const had = per.get(env.id);
    if (had) { if (had.v) return had.v; this.cuts++; return NONE; }
    if (this.level > DEEP) { this.cuts++; return NONE; }
    const slot = { v: null }; per.set(env.id, slot);
    if (this.busy === 0) this.steps = 0;
    this.steps++;
    const before = this.cuts;
    this.level++; this.busy++;
    let r;
    try { r = work(); } finally { this.level--; this.busy--; }
    const again = (per.again ||= new Map()), t = (again.get(env.id) || 0) + 1;
    again.set(env.id, t);
    if (this.cuts === before || this.busy === 0 || t > 3 || this.steps > EFFORT) slot.v = r; else per.delete(env.id);
    return r;
  }

  source(s, env) {
    switch (s.k) {
      case 'expr': return this.expr(s.e, env);
      case 'type': return this.type(s.t, env);
      case 'def': return new Set([s.c ? this.klass(s.c) : this.func(s.f, null)]);
      case 'import': return this.imported(s.i, env);
      case 'first': { const l = new Set(); for (const v of this.expr(s.e, env)) if (v.k === 'of' && v.kind === 'wait') for (const x of v.s) l.add(x); return l; }
      case 'in': return this.exported(s.m, s.n, true) || NONE;
      case 'param': return this.param(s.p, s.i, env);
      case 'elem': return this.guarded(s, env, () => { const l = this.expr(s.e, env), r = this.elem(l); if (env.lang.entries) for (const v of l) if (v.k === 'of' && v.kind === 'map') r.add(this.tup([NONE, v.s])); return r; });
      case 'enter': return this.guarded(s, env, () => {
        const r = new Set();
        for (const v of this.expr(s.e, env)) {
          if (v.k === 'inst') { const m = env.lang.enter ? env.lang.enter.flatMap((n) => [...this.member(v, n)]) : []; if (m.length) for (const f of m) for (const x of this.call(f)) r.add(x); else r.add(v); }
          else if (v.k === 'of') for (const x of v.s) r.add(x);
        }
        return r;
      });
      case 'item': return this.guarded(s, env, () => {
        const r = new Set();
        for (const v of this.source(s.of, env)) {
          if (v.k === 'tup') for (const x of v.l[s.i] || []) r.add(x);
          else if (v.k === 'of' && v.kind === 'seq') for (const x of v.s) r.add(x);
        }
        return r;
      });
      case 'prop': return this.guarded(s, env, () => { const r = new Set(); for (const v of this.source(s.of, env)) for (const x of this.member(v, s.n)) r.add(x); return r; });
      case 'rest': return this.source(s.of, env);
      case 'fallback': return this.expr(s.e, env);
      case 'raise': return this.guarded(s, env, () => {
        const r = new Set();
        for (const v of this.expr(s.e, env)) for (const x of v.k === 'tup' ? v.l.flatMap((l) => [...l]) : [v]) if (x.k === 'class') r.add(this.inst(x.c));
        return r;
      });
      case 'join': { const r = new Set(); for (const x of s.of) { if (x.k === 'fallback' && r.size) break; for (const v of this.source(x, env)) r.add(v); } return r; }
      default: return NONE;
    }
  }

  imported(i, env) {
    return this.guarded(i, env, () => {
      if (env.lang.importValue) return env.lang.importValue(this, i, env);
      const r = new Set();
      for (const m of env.lang.module(this, i, env.mod)) {
        if (i.name === '*') { r.add(this.mod(m)); continue; }
        const got = this.exported(m, i.name);
        if (got) for (const v of got) r.add(v);
      }
      if (!r.size && env.lang.importFallback) for (const v of env.lang.importFallback(this, i, env.mod)) r.add(v);
      return r;
    });
  }

  param(p, i, env) {
    return this.guarded(p, env, () => {
      const r = new Set();
      const fn = env.fn;
      if (i === 0 && p.self) return env.self ? new Set([p.self === 'class' ? this.klass(env.self.c, env.self.args) : env.self]) : NONE;
      if (p.t) for (const v of this.type(p.t, env)) r.add(p.rest ? this.of(p.rest, new Set([v])) : v);
      if (!r.size && p.d) for (const v of this.expr(p.d, env)) r.add(v);
      // a callback's parameter is what its receiver hands it
      if (!p.t && fn.arg) for (const v of this.handed(fn.arg, i, env.up || this.env(env.mod))) r.add(v);
      if (!p.t && !r.size && env.lang.untyped && !fn.is?.lambda) for (const v of this.passed(fn, p, i)) r.add(v);
      if (!p.t && fn.want && !r.size) for (const v of this.single(fn.want, i, env.up || this.env(env.mod))) r.add(v);
      return r;
    });
  }

  /** What callers pass for a parameter, from every call that reaches this function. */
  passed(fn, p, i) {
    this.bring('callers', fn);
    const r = new Set(), { at } = this.index(), o = this.owners.get(fn), ctor = fn.is?.ctor;
    const names = ctor && o.cls ? [o.cls, ...this.heirs(o.cls)].map((c) => `new@${c.name}`) : [fn.name];
    let seen = 0;
    for (const n of names) for (const { site, e } of at.get(n) || []) {
      if (!e?.call || !e.args || e.args.rest) continue;
      const given = p.key ? e.kw?.[p.key] : p.rest || p.block ? null : e.args[i];
      if (!given) continue;
      if (++seen > 40) return r;
      const env = site.env();
      if (this.targets(e, env).has(fn)) for (const v of this.expr(given, env)) r.add(v);
    }
    return r;
  }

  /** The value parameter `i` of a callback gets, from the function the callback is passed to. */
  handed(arg, i, env) {
    const r = new Set();
    const f = arg.call.f;
    if (!f) return r;   // called on something the reader has no name for
    if (f.k === 'attr') for (const v of this.expr(f.o, env)) for (const x of env.lang.callback?.(this, v, f.n, i, arg, env) || []) r.add(x);
    if (f.k === 'fname' && env.lang.given) for (const x of env.lang.given(this, f.n, arg, i, env)) r.add(x);
    if (!r.size) for (const v of this.expr(f, env)) {
      const target = v.k === 'fn' ? v : v.k === 'class' ? [...this.member(this.inst(v.c, v.args), env.lang.ctor)].find((x) => x.k === 'fn') : null;
      if (arg.i === 'block') { for (const l of target?.f.yields || []) if (Array.isArray(l) && l[i]) for (const x of this.expr(l[i], this.env(target.f, target.self))) r.add(x); continue; }
      const p = target?.f.params.filter((x) => !x.self)[arg.i];
      if (p?.t && p.t.k === 't') for (const x of this.single(p.t, i, this.env(target.f, target.self))) r.add(x);
      if (p?.t) for (const t of this.type(p.t, this.env(target.f, target.self))) if (t.k === 'ret' && t.p?.[i]) for (const x of this.type(t.p[i], t.env)) r.add(x);
    }
    return r;
  }

  /** Parameter `i` of the one method a functional interface has: ours, or an outside `Function<A, B>`. */
  single(t, i, env) {
    const r = new Set();
    if (t.k !== 't') return r;
    for (const v of this.type(t, env)) if (v.k === 'inst') for (const b of this.line(v)) { const open = (b.c.fns || []).filter((f) => f.is?.abstract); if (open.length === 1) { const p = open[0].params.filter((x) => !x.self)[i]; if (p?.t) for (const x of this.type(p.t, this.env(open[0], b))) r.add(x); break; } }
    if (!r.size && t.a?.[i] && !this.lookup(t.n.split('.')[0], env).size) for (const x of this.type(t.a[i], env)) r.add(x);
    return r;
  }

  elem(vals) {
    const r = new Set();
    for (const v of vals) {
      if (v.k === 'of' && (v.kind === 'seq' || v.kind === 'wait')) for (const x of v.s) r.add(x);
      else if (v.k === 'tup') for (const s of v.l) for (const x of s) r.add(x);
      else if (v.k === 'inst' && v.c.under) for (const x of this.elem(this.under(v))) r.add(x);
      else if (v.k === 'inst') {
        for (const [a, b] of this.langs[this.owners.get(v.c).mod.lang].iterate || []) for (const m of this.member(v, a)) for (const u of this.call(m)) {
          if (u.k === 'inst') for (const n of this.member(u, b)) for (const x of this.call(n)) r.add(x);
          else for (const x of this.elem([u])) r.add(x);
        }
      }
    }
    return r;
  }

  type(t, env) {
    if (!t) return NONE;
    return this.guarded(t, env, () => {
      const r = new Set(), all = (l) => { for (const x of l) for (const v of this.type(x, env)) r.add(v); };
      switch (t.k) {
        case 'or': all(t.t); return r;
        case 'self': return env.self ? new Set([env.self]) : NONE;
        case 'seq': case 'map': case 'wait': if (t.as) { const own = this.type(t.as, env); if ([...own].some((v) => v.k === 'inst')) return own; } return new Set([this.of(t.k, this.type(t.t, env))]);
        case 'tup': return new Set([this.tup(t.t.map((x) => this.type(x, env)))]);
        case 'fn': return new Set([this.ret(t.r ? this.type(t.r, env) : NONE, t.p, env)]);
        case 'class': for (const v of this.type(t.t, env)) if (v.k === 'inst') r.add(this.klass(v.c, v.args)); return r;
        case 'of': return this.expr(t.e, env);
        case 'obj': return new Set([this.shape(t, env)]);
        case 'at': for (const v of this.type(t.t, env)) for (const x of t.n === null ? this.elem([v]) : this.member(v, t.n)) r.add(x); return r;
        case 'back': for (const v of this.type(t.t, env)) for (const x of this.call(v)) r.add(x); return r;
        case 'made': for (const v of this.type(t.t, env)) if (v.k === 'class') r.add(this.inst(v.c, v.args)); else if (v.k === 'inst') r.add(v); return r;
        case 't': {
          if (!t.n.includes('.')) { const tv = this.typeVar(t.n, env); if (tv) return tv; }
          const known = env.lang.type?.(this, t, env);
          if (known) return known;
          const path = t.n.split('.');
          let vals = this.lookup(path[0], env);
          for (const n of path.slice(1)) { const s = new Set(); for (const v of vals) for (const x of this.member(v, n)) s.add(x); vals = s; }
          for (const v of vals) {
            if (v.k === 'class') r.add(this.inst(v.c, t.a?.length ? t.a.map((x) => this.type(x, env)) : null));
            else if (v.k === 'alias') for (const x of this.alias(v, t, env)) r.add(x);
            else if (v.k !== 'fn' && v.k !== 'mod') r.add(v);
          }
          // an outside type around one of ours (`ContextVar[Session]`, `Optional<User>`): remember what is inside
          if (!vals.size) for (const n of new Set([path[0], path.at(-1)])) this.seek(n, env.mod);
          if (!vals.size && t.a?.length) { const inside = this.type(t.a.at(-1), env); if (inside.size) r.add(this.of('box', inside)); }
          return r;
        }
        default: return NONE;
      }
    });
  }

  expr(e, env) {
    if (!e) return NONE;
    return this.guarded(e, env, () => {
      const r = new Set(), all = (l) => { for (const x of l) for (const v of this.expr(x, env)) r.add(v); };
      switch (e.k) {
        case 'name': {
          const found = this.lookup(e.n, env, e.call);
          if (!found.size) { this.seek(e.n, env.mod); for (const i of env.mod.imports || []) if (i.as === e.n && i.name) this.seek(i.name, env.mod); }
          if (!e.self) return found;
          for (const v of found) if (v.k === 'class') r.add(this.inst(v.c));
          return r;
        }
        case 'ctor': for (const v of this.expr(e.f, env)) if (v.k === 'class') r.add(this.ret(new Set([this.inst(v.c, v.args)]))); return r;
        case 'this':
          for (let x = env; x; x = x.up) { if (x.fn.is?.arrow) continue; if (x.fn.obj) return new Set([this.shape(x.fn.obj, x.up || this.env(x.mod))]); break; }
          return env.self ? new Set([this.me(env)]) : NONE;
        case 'super': { const up = env.self ? this.line(env.self)[this.at(env)] : null; return up ? new Set([env.lang.apart && this.me(env).k === 'class' ? this.klass(up.c) : up]) : NONE; }
        case 'attr': for (const v of e.o?.k === 'super' ? this.above(e.n, env) : this.expr(e.o, env)) for (const x of this.member(v, e.n)) r.add(x); if (!r.size && env.lang.path) for (const x of env.lang.path(this, e, env)) r.add(x); return r;
        case 'call': {
          const known = env.lang.call?.(this, e, env);
          if (known) return known;
          for (const v of this.expr(e.f, env)) for (const x of this.call(v, e, env)) r.add(x);
          return r;
        }
        case 'sub':
          for (const v0 of this.expr(e.o, env)) for (const v of v0.k === 'inst' && v0.c.under && e.i !== 'slice' ? this.under(v0) : [v0]) {
            if (v.k === 'of') { if (e.i === 'slice') r.add(v); else for (const x of v.s) r.add(x); }
            else if (v.k === 'tup') { const i = typeof e.i === 'number' ? (e.i < 0 ? v.l.length + e.i : e.i) : -1; if (v.l[i]) for (const x of v.l[i]) r.add(x); }
            else if (v.k === 'class') r.add(v);
            else if (v.k === 'inst' && env.lang.pointers && !env.lang.index.some((n) => this.has(v, n))) r.add(v);
            else if (v.k === 'inst' && env.lang.index) for (const n of env.lang.index) for (const m of this.member(v, n)) for (const x of this.call(m)) r.add(x);
          }
          return r;
        case 'generic': for (const v of this.expr(e.o, env)) if (v.k === 'fn' || v.k === 'class') r.add(v); return r;
        case 'seq': case 'map': all(e.e); return new Set([this.of(e.k, r)]);
        case 'tup': return new Set([this.tup(e.e.map((x) => this.expr(x, env)))]);
        case 'any': all(e.e); return r;
        case 'wait': for (const v of this.expr(e.e, env)) if (v.k === 'of' && v.kind === 'wait') for (const x of v.s) r.add(x); else r.add(v); return r;
        case 'fn': return new Set([this.func(e.fn, null)]);
        case 'obj': return new Set([this.shape(e, env)]);
        case 'cast': for (const v of this.type(e.t, env)) r.add(v); if (!r.size) all([e.e]); return r;
        case 'bin': {
          const n = env.lang.operators?.[e.op];
          for (const v of this.expr(e.l, env)) if (v.k === 'inst' && n) for (const m of this.member(v, n)) for (const x of this.call(m)) r.add(x);
          if (!r.size) all([e.l]);
          return r;
        }
        default: return env.lang.value?.(this, e, env) || NONE;
      }
    });
  }

  /** What `super.name` is looked for in: the first class above this one, or module beside it, that has the name. */
  above(n, env) {
    if (!env.self) return NONE;
    const fixed = env.lang.apart && this.me(env).k === 'class';
    for (const b of this.line(env.self).slice(this.at(env))) if (this.own1(b.c, fixed ? `.${n}` : n)) return new Set([fixed ? this.klass(b.c) : b]);
    return NONE;
  }

  /** Where `super` starts: after the class the code is written in. */
  at(env) {
    const cls = this.owners.get(env.fn)?.cls || this.owners.get(env.up?.fn)?.cls;
    const l = this.line(env.self).findIndex((v) => v.c === cls);
    return l < 0 ? 1 : l + 1;
  }

  /** What a named type stands for (`type Handler func(Ctx)`, `type Users []User`): the values of the type behind it. */
  under(v) { return v.k === 'inst' && v.c.under ? this.type(v.c.under, this.classEnv(v.c, v)) : NONE; }

  /** A class and everything it extends, nearest first, with their type arguments filled in. */
  line(v) {
    const inst = v.k === 'class' ? this.inst(v.c, v.args) : v;
    // (see `quiet`: a line made with files missing is for that time only)
    if (this.still && this.known) { if (!inst.brief || inst.brief[0] !== this.still) inst.brief = null; if (inst.brief) return inst.brief[1]; } else if (inst.chain) return inst.chain;
    const out = [inst], seen = new Set([inst.c]);
    if (this.still && this.known) inst.brief = [this.still, out]; else inst.chain = out;
    const env = this.classEnv(inst.c, inst);
    const lists = (inst.c.bases || []).map((b) => { const l = []; for (const x of this.type(b, { ...env, self: inst })) if (x.k === 'inst') l.push(...this.line(x)); return l; });
    // Python looks in a shared parent only after every class that extends it: of two mentions, the later one counts
    if (env.lang.lastWins) { const all = lists.flat(); for (let i = all.length - 1; i >= 0; i--) if (!seen.has(all[i].c)) { seen.add(all[i].c); out.splice(1, 0, all[i]); } return out; }
    for (const l of lists) for (const x of l) if (!seen.has(x.c)) { seen.add(x.c); out.push(x); }
    return out;
  }

  /** Does this class, or one it extends, have a member of that name? */
  has(v, n) { return this.held(v, n).length > 0; }

  /**
   * Where a member of this name is held, nearest first: [[base, entries]]. Where a language keeps class methods apart
   * (Ruby), a class answers with its own and with those of the modules it extends.
   */
  held(v, n) {
    const out = [], lang = this.langs[this.owners.get(v.c).mod.lang];
    if (!lang.apart) {
      for (const b of this.line(v)) {
        const own = this.own1(b.c, n), c = !own && b.c.companion && b.c.classes.find((x) => x.name === b.c.companion), near = c && this.held(this.inst(c), n);
        if (own) out.push([b, own]); else if (near?.length) out.push(...near);
      }
      if (!out.length && lang.behind && v.c.deref && !v.seen) { v.seen = true; for (const x of lang.behind(this, v)) if (x.k === 'inst') out.push(...this.held(x, n)); v.seen = false; }
      // what a trait calls on itself is written in the classes that use it
      if (!out.length && lang.mixins && v.c.kind === 'trait' && this.subs) for (const c of this.heirs(v.c)) { for (const b of this.line(this.inst(c))) { const own = this.own1(b.c, n); if (own) out.push([b, own]); } if (out.length > 12) break; }
      return out;
    }
    const look = (l) => { for (const b of l) {
      const own = this.own1(b.c, v.k === 'class' ? `.${n}` : n);
      if (own) out.push([b, own]);
      if (v.k !== 'class') continue;
      const more = [...(b.c.selfish ? [this.inst(b.c)] : []), ...(b.c.given ? [this.inst(b.c.given)] : []), ...b.c.extends.flatMap((t) => [...this.type(t, this.classEnv(b.c, b))]).filter((x) => x.k === 'inst')];
      for (const m of more) for (const x of this.line(m)) { const got = this.own1(x.c, n); if (got) out.push([b, got]); }
    } };
    look(this.line(v));
    // a module's methods may be those of the classes that include it, a parent's those of its children
    if (!out.length && this.subs) for (const c of this.heirs(v.c)) { const l = this.line(this.inst(c)); look(v.c.kind === 'module' ? l : l.slice(0, 1)); if (out.length > 12) break; }
    return out;
  }

  /** `self` where this code runs: the object, or in a class method the class. */
  me(env) {
    if (!env.self || !env.lang.apart) return env.self;
    for (let x = env; x; x = x.up) { if (x.fn.is?.object) return env.self; if (!x.fn.is?.lambda) return x.fn.is?.static || x.fn.cls ? this.klass(env.self.c) : env.self; }
    return this.klass(env.self.c); // a block in the body of the class
  }

  own1(c, n) {
    let t = c.table;
    if (!t) {
      t = c.table = new Map();
      const add = (k, x) => { if (!t.has(k)) t.set(k, []); t.get(k).push(x); }, apart = this.langs[this.owners.get(c).mod.lang].apart;
      for (const f of c.fns || []) add(apart && f.is?.static ? `.${f.name}` : f.name, { f });
      for (const k of c.classes || []) add(k.name, { c: k });
      for (const f of c.fields || []) add(f.n, { v: f });
    }
    return t.get(n);
  }

  /** A member of a value, as values. */
  member(v, n) {
    if (v.k === 'mod') { const r = this.exported(v.m, n); return r || this.langs[v.m.lang].submodule?.(this, v.m, n) || NONE; }
    if (v.k === 'shape') {
      const p = v.node.p.find((x) => x[0] === n);
      if (p) return v.node.typed ? this.type(p[1], v.env) : p[1]?.prop ? this.call(this.func(p[1].fn, null)) : this.expr(p[1], v.env);
      // `{ ...base, x }`: each object answers a name once, however many ways lead to it
      const got = (v.got ||= new Map());
      if (got.has(n)) return got.get(n);
      const r = new Set();
      got.set(n, r);
      for (const s of v.node.spread || []) for (const o of this.expr(s, v.env)) for (const x of this.member(o, n)) r.add(x);
      return r;
    }
    if (v.k !== 'inst' && v.k !== 'class') return NONE;
    const r = new Set();
    for (const [b, own] of this.held(v, n)) {
      const self = v.k === 'class' ? this.inst(v.c, v.args) : v, lang = this.langs[this.owners.get(b.c).mod.lang];
      for (const x of own) {
        if (x.c) r.add(this.klass(x.c));
        else if (x.f) { const f = this.func(x.f, this.rebase(self, b)); if (x.f.is?.prop) for (const y of this.call(f)) r.add(y); else if (!x.f.is?.setter) r.add(f); }
        else {
          const env = x.v.fn ? this.env(x.v.fn, this.rebase(self, b)) : this.classEnv(b.c, b);
          if (x.v.t) for (const y of this.type(x.v.t, env)) r.add(y);
          if (x.v.e && !(x.v.t && r.size)) for (const y of this.source(x.v.e, env)) r.add(y);
        }
      }
      if (r.size || lang.shadow) return r;
    }
    return r;
  }

  /** A method inherited from `base` runs on the receiver's class, with the type arguments the base was given. */
  rebase(self, base) { return self.c === base.c ? self : base.args || this.langs[this.owners.get(base.c).mod.lang].embeds ? base : self; }

  /** What calling a value gives back. */
  call(v, e, env) {
    const env0 = (f) => this.langs[this.owners.get(f).mod.lang];
    if (v.k === 'class') return new Set([this.inst(v.c, v.args || (e && env ? this.inferred(v.c, e, env) : null))]);
    if (v.k === 'ret') return v.s;
    if (v.k === 'inst' && v.c.under) { const r = new Set(); for (const u of this.under(v)) for (const x of this.call(u, e, env)) r.add(x); return r; }
    if (v.k === 'inst') { const n = this.langs[this.owners.get(v.c).mod.lang].callable; const r = new Set(); if (n) for (const m of this.member(v, n)) if (m.k === 'fn') for (const x of this.call(m)) r.add(x); return r; }
    if (v.k !== 'fn') return NONE;
    const f = v.f;
    if (f.is?.ctor) return v.self ? new Set([v.self]) : NONE;
    const inner = this.env(f, v.self);
    return this.guarded(f.is?.setter ? f : (f.result ||= { of: f }), inner, () => {
      let r = new Set();
      if (f.ret) r = new Set(this.type(f.ret, inner));
      // where a result is always declared, a type we cannot read is a type we do not know: the body is no better guide
      if (!r.size && !(f.ret && env0(f).declares)) {
        for (const x of f.returns || []) for (const y of this.expr(x, inner)) r.add(y);
        if (f.is?.gen) r = new Set([this.of('seq', new Set((f.yields || []).flatMap((x) => [...this.expr(x, inner)])))]);
        else if (f.is?.async && inner.lang.promises) r = new Set([this.of('wait', new Set([...r].flatMap((x) => (x.k === 'of' && x.kind === 'wait' ? [...x.s] : [x]))))]);
      }
      if (f.is?.ctx) r = new Set([this.of('ctx', new Set([...r].flatMap((x) => (x.k === 'of' ? [...x.s] : [x]))))]);
      return r;
    });
  }

  /** `new Box(user)` for `class Box<T> { constructor(v: T) }` is a Box<User>. */
  inferred(c, e, env) {
    if (!c.tps?.length) return null;
    if (e.targs?.length) return e.targs.map((t) => this.type(t, env));
    const ctor = this.own1(c, this.langs[this.owners.get(c).mod.lang].ctor)?.find((x) => x.f)?.f;
    if (!ctor) return null;
    return c.tps.map((n) => { const i = ctor.params.filter((p) => !p.self).findIndex((p) => p.t?.k === 't' && p.t.n === n); return i >= 0 && e.a?.[i] ? this.expr(e.a[i], env) : NONE; });
  }

  /** An expression used as a type: `cast(Client, x)`, `X = A | B`. */
  asType(e, env) {
    const r = new Set();
    if (!e) return r;
    for (const x of e.k === 'bin' ? [e.l, e.r] : e.k === 'tup' ? e.e : e.k === 'sub' ? [e.o] : []) for (const v of this.asType(x, env)) r.add(v);
    if (e.k === 'name' || e.k === 'attr') for (const v of this.expr(e, env)) r.add(v.k === 'class' ? this.inst(v.c, v.args) : v);
    return r;
  }

  // ---- the question the graph asks
  /** The functions a written reference reaches: [{ f, via }]; `via` is 'override' for a version in a subclass. */
  targets(e, env) {
    const out = new Map(), put = (f, via) => { if (f && !f.is?.overload && !(out.get(f) === '')) out.set(f, via || ''); };
    const lang = env.lang;
    const constructed = (v) => { for (const b of this.line(this.inst(v.c, v.args))) { const c = this.own1(b.c, lang.ctor)?.filter((x) => x.f); if (c?.length) { const l = this.fit(c.map((y) => y.f), e, env), some = l.filter((x) => !x.is?.overload).length > 1; for (const x of l) put(x, lang.oneOf && some ? 'likely' : ''); return; } } };
    if (!this.linked) this.link();
    if (e.k === 'attr') {
      const on = e.o?.k === 'super' ? this.above(e.n, env) : this.expr(e.o, env);
      for (const v of on) {
        this.bring('heirs', v.k === 'inst' ? v.c : v.k === 'shape' ? this.titleOf(v.node) : null);
        if (lang.makes === e.n && v.k === 'class' && !this.has(v, e.n)) { constructed(v); continue; }
        for (const o of this.given(v.k === 'inst' ? v.c : v.node)) for (const x of this.member(o, e.n)) if (x.k === 'fn') put(x.f, 'override');
        if (v.k === 'inst' || v.k === 'class') {
          this.dispatch(v, e, env, put);
        } else for (const x of this.member(v, e.n)) { if (x.k === 'fn') put(x.f); else if (x.k === 'class' && e.call) constructed(x); }
      }
      if (!out.size) for (const x of this.expr(e, env)) { if (x.k === 'fn') put(x.f); else if (x.k === 'class' && e.call) constructed(x); }
      if (!out.size && (on.size || lang.extension)) this.seek(`.${e.n}`, env.mod);
      if (!out.size && lang.extension) for (const f of lang.extension(this, e, env)) put(f);
      if (!out.size && !on.size && lang.likely) { const v = lang.likely(this, e, env); if (v) this.dispatch(v, e, env, (f, via) => { if (!via) put(f, 'likely'); }); }
      return out;
    }
    if (lang.makes && e.n === lang.makes) { const v = this.me(env); if (v?.k === 'class' && !this.has(v, e.n)) { constructed(v); return out; } }
    const vals = this.expr(e, env);
    if (e.k === 'path' && !vals.size) { for (const n of new Set(e.s)) this.seek(n, env.mod); this.seek(`.${e.n}`, env.mod); }
    if (e.k === 'path' && !vals.size) for (const f of lang.extension(this, e, env)) put(f);
    let through = false;
    if (e.k === 'name' && lang.implicitThis) for (let x = env; x; x = x.up) { if (this.table(x.fn).has(e.n) && !(e.call && lang.methodsApart && !this.table(x.fn).get(e.n).some((s) => s.k === 'def'))) break; if (lang.blockSelf && x.fn.is?.lambda) { for (const v of lang.blockSelf(this, x)) if (v.k === 'inst' && this.has(v, e.n)) { this.dispatch(v, e, env, put); through = true; } if (through) break; } if (x.self && !x.fn.is?.lambda) { for (let s = this.me(x); s;) { if (this.has(s, e.n)) { if (this.held(s, e.n).some(([, own]) => own.some((y) => y.f))) { this.dispatch(s, e, env, put); through = true; } break; } const o = this.owners.get(s.c); s = o?.cls && !lang.apart ? this.inst(o.cls) : null; } if (through) break; } }
    if (!through) {
      const fns = [...vals].filter((v) => v.k === 'fn' && (v.f.named || !v.f.is?.lambda)).map((v) => v.f);
      const fit = this.fit(fns, e, env);
      for (const f of fit) put(f, lang.oneOf && fit.filter((x) => !x.is?.overload).length > 1 ? 'likely' : '');
      if (e.call) for (const v of vals) { if (v.k === 'class' && !lang.makes) constructed(v); else if (v.k === 'inst' && lang.callable) this.dispatch(v, { ...e, k: 'attr', n: lang.callable }, env, put); }
    }
    return out;
  }

  /** A member reference on a receiver: the version its class has, and every version a subclass puts in its place. */
  dispatch(v, e, env, put) {
    const lang0 = this.langs[this.owners.get(v.c).mod.lang];
    const find = (inst) => { for (const [, own] of this.held(inst, e.n)) { { const f = own.filter((x) => x.f).map((x) => x.f); if (f.length && f.every((x) => x.is?.implied)) continue; if (f.length) return this.fit(f.filter((x) => (e.store ? x.is?.setter : !x.is?.setter) || f.length === 1), e, env); if (own.some((x) => x.v?.e?.k === 'expr' && x.v.e.e?.k === 'fn')) return own.map((x) => x.v?.e?.e?.fn).filter(Boolean); return []; } } return []; };
    const first = find(lang0.apart ? v : this.inst(v.c, v.args));
    for (const f of first) put(f, env.lang.oneOf && first.filter((x) => !x.is?.overload).length > 1 ? 'likely' : '');
    if (e.o?.k === 'super') return;
    if (env.lang.embeds) {
      // only an interface stands for other types; one embedded in a struct does too
      const c = v.c.kind === 'interface' ? v.c : first.map((f) => this.owners.get(f)?.cls).find((x) => x?.kind === 'interface');
      if (c) for (const s of this.heirs(c)) if (s.kind !== 'interface') for (const f of find(this.inst(s))) if (!f.is?.abstract) put(f, 'override');
      return;
    }
    for (const c of this.heirs(v.c)) for (const f of find(lang0.apart && v.k === 'class' ? this.klass(c) : this.inst(c))) if (!first.includes(f)) put(f, 'override');
  }

  /** Same-named versions a language picks between by their arguments. */
  fit(fns, e, env) {
    // where the labels of the arguments belong to the name (Swift)
    if (env.lang.fits && e.args) { const l = fns.filter((f) => env.lang.fits(e, f)); if (l.length) fns = l; }
    if (fns.length < 2 || !env.lang.overloads || !e.args) return fns;
    const n = e.args.length;
    const by = fns.filter((f) => { const p = f.params.filter((x) => !x.self), must = p.filter((x) => !x.d && !x.rest && !x.opt).length; return n >= must && (n <= p.length || p.some((x) => x.rest)); });
    if (by.length < 2) return by.length ? by : fns;
    if (e.kw) { const named = by.filter((f) => Object.keys(e.kw).every((k) => f.params.some((x) => x.n === k))); return named.length ? named : by; }
    const typed = by.filter((f) => { const p = f.params.filter((x) => !x.self), inner = this.env(f); return e.args.every((a, i) => { const t = p[i]?.t; if (!t || !a) return true; const got = this.expr(a, env), want = this.type(t, inner); if (!got.size) return a.k === 'lit' ? env.lang.literal?.(a, t) ?? true : true; if (!want.size) return ![...got].some((g) => g.k === 'inst') || !env.lang.basic?.(t); return [...got].some((g) => [...want].some((w) => g === w || (g.k === 'inst' && w.k === 'inst' && this.line(g).some((b) => b.c === w.c)) || (g.k !== 'inst' && g.k === w.k))); }); });
    return typed.length ? typed : by;
  }

  // ---- where references are written
  /**
   * From here on only these files count, and what they lead to: { mods, sites } say nothing of the others, and no class or
   * object of them stands behind a type. What was worked out with them is let go.
   */
  narrow(keep) {
    if (!this.linked) this.link();
    this.only = keep;
    this.places = null; this.byFile = null; this.words = null;
    const path = (x) => this.owners.get(x).mod.path;
    for (const l of this.subs.values()) { for (const c of l) if (!keep(path(c))) l.delete(c); l.inOrder = -1; }
    for (const [k, l] of this.objects) this.objects.set(k, l.filter((o) => keep(o.env.mod.path)));
    this.forget();
  }
  /** The files that count. */
  modules() { const l = [...this.mods.values()]; return this.only ? l.filter((m) => this.only(m.path)) : l; }
  /** Every stretch of code that has references of its own: { x, mod, from, env }. */
  sites() {
    return this.places ||= this.modules().flatMap((m) => this.sitesIn(m));
  }
  sitesIn(m) {
    const out = [];
    const visit = (x, mod, from, env) => {
      out.push({ x, mod, from, env });
      for (const f of x.lambdas || []) visit(f, mod, f.named ? f : from, () => this.env(f));
      for (const f of x.fns || []) visit(f, mod, f, () => this.env(f));
      for (const c of x.classes || []) {
        const own = () => this.classEnv(c), at = this.owners.get(c)?.mod || mod;   // a type can stand in another file than the one around it
        visit({ refs: c.refs, lambdas: c.lambdas, bases: c.bases, bounds: c.bounds, fields: c.fields }, at, from, own);
        for (const f of c.fns || []) visit(f, this.owners.get(f).mod, f, () => this.env(f));
        for (const k of c.classes || []) visit({ classes: [k] }, at, from, own);
      }
    };
    visit(m, m, null, () => this.env(m));
    return out;
  }

  /** What one written reference reaches, into `out`. */
  follow(e, site, out) {
    const { mod, from } = site, env = site.env(), t = this.targets(e, env);
    if (e.k === 'name' || e.k === 'attr' || e.k === 'const') for (const v of this.expr(e, env)) if (v.k === 'class') this.use(v.c, e.line, site, out);
    if (e.k === 'const') return;
    if (this.titles.has(e.n)) {
      let d = null;
      if (e.k === 'name') d = this.title(e.n, env); else if (e.k === 'path') d = env.lang.title(this, e.s, e.in, env.mod); else for (const v of this.expr(e.o, env)) if (v.k === 'mod') d ||= this.titled(v.m, e.n);
      if (d) this.use(d, e.line, site, out);
    }
    for (const [f, via] of t) if (f !== from || e.call) out.refs.push({ from, mod, to: f, line: e.line, call: !!e.call, via, e, site });
    this.functions ||= new Set([...this.owners].filter(([x, o]) => o.kind === 'fn' && x.name).map(([x]) => x.name));
    const blind = e.k === 'attr' ? !this.expr(e.o, env).size : e.k === 'path' && !!e.t && !this.type(e.t, env).size;
    if (!t.size && e.call && blind && this.functions.has(e.n) && !this.expr(e, env).size) out.unseen.push({ from, mod, name: e.n, line: e.line });
  }

  /** A type name in the code, into `out`. */
  mention(t, site, out) {
    const [head, ...rest] = t.n.split('.');
    if (this.titles.has(rest[0] || head) || this.titles.has(rest.at(-1))) { const env = site.env(); let d = null; if (!rest.length) d = this.title(head, env); else if (env.lang.title) d = env.lang.title(this, [head, ...rest], env.lang.inside(env), env.mod); else for (const v of this.lookup(head, env)) if (v.k === 'mod') d ||= this.titled(v.m, rest[0]); if (d) this.use(d, t.l, site, out); }
    for (const v of this.type(t, site.env())) if (v.k === 'inst' && v.c.name === t.n.split('.').pop()) this.use(v.c, t.l, site, out);
  }

  use(c, line, { from, mod }, out) {
    if (!/^(class|name)$/.test(this.owners.get(c)?.kind)) return;
    const key = `${this.id(c)}:${from ? this.id(from) : mod.path}:${line}`;
    if (out.seen.has(key)) return;
    out.seen.add(key);
    out.uses.push({ from, mod, to: c, line });
  }

  /** Every reference in the project: [{ from, to, line, call, via }], class and type uses, and what it could not see through. */
  references(sites = this.sites()) {
    const out = { refs: [], uses: [], unseen: [], seen: new Set() };
    for (const site of sites) {
      for (const t of written(site.x)) this.mention(t, site, out);
      for (const e of site.x.refs || []) this.follow(e, site, out);
    }
    return out;
  }

  /** What one file refers to. */
  inFile(path) { return this.references(this.sitesOf(path)); }
  sitesOf(path) {
    this.byFile ||= Map.groupBy ? Map.groupBy(this.sites(), (s) => s.mod.path) : this.sites().reduce((m, s) => m.set(s.mod.path, [...(m.get(s.mod.path) || []), s]), new Map());
    // a file that came in after all were listed
    if (!this.byFile.has(path) && this.file(path)) { const l = this.sitesIn(this.mods.get(path)); this.byFile.set(path, l); this.places.push(...l); }
    return this.byFile.get(path) || [];
  }

  /** References written with each name, and the other names a name is given: imports, exports, assignments. */
  index() { return this.words ||= this.quiet(() => this.listed()); }
  listed() { this.words = { at: new Map(), also: new Map(), got: [], gives: new Map() }; return this.list(this.sites()); }
  /** Adds what is written in these places. */
  list(sites) {
    const { at, also, got, gives } = this.words, before = got.length;
    const put = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
    const alias = (n, as) => { if (n && as && n !== as) put(also, n, as); };
    const last = (e) => (!e ? [] : e.k === 'name' || e.k === 'attr' ? [e.n] : e.k === 'call' || e.k === 'any' || e.k === 'bin' || e.k === 'tup' ? [...(Array.isArray(e.a) ? e.a : []), ...(Array.isArray(e.e) ? e.e : []), e.l, e.r].flatMap((x) => last(x)) : e.k === 'cast' || e.k === 'wait' ? last(e.e) : []);
    const targets = (to) => (typeof to === 'string' ? [to] : Array.isArray(to) ? to.flatMap((x) => (x ? targets(x.rest || (x.key ? x.to : x)) : [])) : to?.key ? targets(to.to) : []);
    const keys = (to) => { if (Array.isArray(to)) for (const x of to) if (x?.key) { for (const n of targets(x.to)) alias(x.key, n); keys(x.to); } };
    // `import x from './a'`, `const x = require('./a')`: the name belongs to that file's export, not to every one called default
    const whole = (i, mod, kind, as) => { for (const m of this.langs[mod.lang].module(this, i, mod) || []) alias(`${kind}@${m.path}`, as); };
    const loaded = (e) => (e?.k === 'wait' ? loaded(e.e) : e?.k === 'call' && e.from ? e : null);
    const source = (v) => (!v ? [] : v.k === 'expr' || v.k === 'fallback' || v.k === 'elem' || v.k === 'enter' || v.k === 'item' ? last(v.e || v.of) : v.k === 'join' ? v.of.flatMap(source) : []);
    for (const site of sites) {
      const objects = [];
      for (const t of written(site.x, objects)) put(at, t.n.split('.').pop(), { site, t });
      for (const o of objects) for (const [as, e] of Array.isArray(o.p) ? o.p : []) for (const n of last(e)) alias(n, as);
      const makes = this.langs[site.mod.lang].makes;
      for (const e of site.x.refs || []) put(at, makes && e.n === makes && e.o?.k === 'const' ? `${makes}@${e.o.n}` : e.n, { site, e });
      for (const i of site.x.imports || []) if (i.name === 'default' || i.name === '*') whole(i, site.mod, i.name === '*' ? '=' : 'default', i.as); else alias(i.name, i.as);
      for (const u of site.x.uses || []) if (u.as) alias(u.path.at(-1), u.as);
      for (const b of site.x.binds || []) {
        const from = loaded(b.v?.e), tup = Array.isArray(b.to) && b.v?.k === 'expr' && (b.v.e?.k === 'wait' ? b.v.e.e : b.v.e);
        keys(b.to);
        if (from) { for (const to of targets(b.to)) whole(from, site.mod, '=', to); for (const x of Array.isArray(b.to) ? b.to : []) if (x?.key === 'default') for (const to of targets(x.to)) whole(from, site.mod, 'default', to); }
        if (tup?.k === 'call' && tup.f?.n) got.push([tup.f.n, b.to]);
        for (const n of source(b.v)) for (const to of targets(b.to)) alias(n, to === '=' ? `=@${site.mod.path}` : to);
      }
      for (const e of site.x.returns || []) if (e?.k === 'tup' && site.x.name) put(gives, site.x.name, e.e);
      for (const f of site.x.fields || []) if (f.e) for (const n of source(f.e)) alias(n, f.n);
      for (const p of site.x.params || []) keys(p.n);
      if (site.x === site.mod) for (const [as, n] of site.mod.exports || []) alias(n, as === 'default' ? `default@${site.mod.path}` : as);
    }
    for (const [n, to] of got.slice(before)) for (const l of gives.get(n) || []) to.forEach((x, i) => { if (typeof x === 'string') for (const m of last(l[i])) alias(m, x); });
    return this.words;
  }

  /**
   * What refers to this function or class. Only code that writes its name, or a name it was given elsewhere, is followed;
   * whether it is really this one is decided as always, by following the value.
   *
   * `get` may be written fifty thousand times: with `ms`, the likeliest places come first (the same file, then files that
   * name its class or module) and `left` says how many were not looked at. `where(site, e)` leaves out places the caller
   * knows cannot be meant.
   */
  users(d, ms = Infinity, where = null) {
    const { at, also } = this.index(), o = this.owners.get(d), lang = this.langs[o.mod.lang];
    const names = new Set([d.name]), cls = o.kind === 'class' ? d : d.is?.ctor || d.name === lang.ctor ? o.cls : null;
    if (cls) for (const c of [cls, ...this.heirs(cls)]) names.add(lang.makes && o.kind !== 'class' ? `${lang.makes}@${c.name}` : c.name);
    if (cls && lang.makes && o.kind !== 'class') names.add(lang.makes);
    if (o.kind === 'fn') for (const n of lang.spoken?.(d) || []) names.add(n);
    const own = new Set(names);
    if (d.name === 'default' || d.name === 'exports') { names.add(`default@${o.mod.path}`); names.add(`=@${o.mod.path}`); }
    for (const n of names) if (names.size < 400) for (const as of also.get(n) || []) if (own.has(n) || n.includes('@') || (also.get(as)?.length || 0) < 200) names.add(as);
    const out = { refs: [], uses: [], unseen: [], seen: new Set() };
    const places = [...names].flatMap((n) => at.get(n) || []), until = performance.now() + ms;
    if (ms < Infinity && places.length > 2000) {
      const near = new Set([o.cls?.name, d.name.length > 5 ? d.name : null, o.mod.path.split('/').pop().replace(/\.\w+$/, '')].filter(Boolean)), rank = new Map();
      const of = (m) => { if (!rank.has(m)) rank.set(m, m === o.mod ? 0 : m.imports.some((i) => near.has(i.as) || near.has(i.name) || near.has(String(i.from || '').split(/[./]/).pop())) ? 1 : 2); return rank.get(m); };
      places.sort((a, b) => of(a.site.mod) - of(b.site.mod));
    }
    let left = 0;
    for (let i = 0; i < places.length; i++) {
      if (!(i & 63) && performance.now() > until) { left = places.length - i; break; }
      const { site, e, t } = places[i];
      if (where && e && !where(site, e)) continue;
      if (t) { if (o.kind !== 'fn') this.mention(t, site, out); } else this.follow(e, site, out);
    }
    return { refs: out.refs.filter((r) => r.to === d), uses: out.uses.filter((u) => u.to === d), unseen: out.unseen.filter((u) => u.name === d.name), left };
  }
}
