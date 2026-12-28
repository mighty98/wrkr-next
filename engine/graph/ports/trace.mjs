// Where a value was written: from an expression back through names, parameters, fields, imports and calls, to what
// stands at the end of it.
//
// The resolver answers which function a call reaches; this answers what a value is made of, also when it comes from
// outside the project. A place to look from is a frame: an environment of the resolver, with the arguments of the call
// that led there. So a function that is a wrapper gives another answer for each of its callers.
//
// An end is one of
//   { k: 'written', e, frame }              an expression that is a value itself: a text, an object, a list, a function
//   { k: 'param', p, i, fn, path, frame }   a parameter nobody filled in on this way, and what is taken out of it
//   { k: 'outside', from, name, path }      something of a library (`from` null: of the language's own surroundings), and
//                                           what is taken out of it: a name, or { call, frame } where it is called
//   { k: 'object', v, made }                an object of a class of the project; `made` is the call that made it
//   { k: 'module', m } { k: 'function', f, self }
//
// An end that a function gave has `said`: { t, frame }, the type that function declares for it.
//   { k: 'nothing' }                        certainly not there: a field an object is written without, an argument left out
//   { k: 'unknown' }
//
// `waited`: it was waited for when its way was so long.
// `laid`: what the program puts into a thing it did not write itself, by the name the end came through: [{ way, e, frame, at }],
// at which way of names in it (null: any one), counted from the `at`th step of the end's own path.

import { REST, STARS, unit } from '../units.mjs';
import { FILLS, GIVES, KEEPS, PUTS, SAME, isKnown } from './libraries.mjs';

// what one question may cost; a value behind more than that is unknown, and `short` has the files where that was asked
const STEPS = 3000;   // expressions looked at
const DEEP = 120;     // one inside the other

/** Which argument a function of a library hands on, or null. `table`: { [module]: { [name]: argument } }. */
export function handsOn(table, x, lang) {
  const of = table[lang]?.[x.from];
  return of?.[[x.name, ...x.path].filter((p) => p !== '*' && p !== OBJECT).map((p) => (p.call ? '()' : p)).join('.')] ?? null;
}

/** What the code of a function puts into objects: [{ o, key, e, line, gone }], `key` null where the name is worked out, or all of something is put in; `gone`: it is taken out. */
export function putInto(x, lang) {
  const out = [], put = (o, key, e, line, gone = false) => out.push({ o, key: key ?? null, e: e || null, line, ...(gone ? { gone } : {}) });
  for (const g of x.gets || []) if (g.set) put(g.o, g.key, g.gives, g.line);
  for (const s of x.stores || []) put(s.to.o, s.to.n, s.e, s.to.line);
  for (const p of x.puts || []) put(p.o, p.key, p.e, p.line, p.gone);
  const { of = {}, on = {} } = FILLS[lang] || {};
  for (const c of x.refs || []) {
    const by = c.call && c.args && c.k === 'attr' ? on[c.n] || of[`${c.o?.n}.${c.n}`] : null;
    if (!by) continue;
    const [to, ...given] = by === on[c.n] ? [c.o, ...c.args] : c.args;
    if (by === 'one' || by === 'out') put(to, given[0]?.v, by === 'one' ? given[1] : null, c.line, by === 'out');
    else if (by === 'any') put(to, null, null, c.line);
    else for (const a of given) {
      if (a?.k === 'obj' && !a.spread.length) for (const [n, e] of a.p) put(to, n, e, c.line); else if (a?.k === 'map' && a.keys) a.keys.forEach((n, i) => put(to, n, a.e[i], c.line)); else put(to, null, null, c.line);
    }
    for (const [n, e] of Object.entries(c.kw || {})) put(to, n, e, c.line);
  }
  return out;
}

export class Trace {
  constructor(resolver) { this.short = new Set(); this.r = resolver; this.asking = false; this.left = 0; this.seen = null; this.frames = new Map(); this.next = 1; this.flow = null; this.cut = 0; this.on = null; this.floor = 0; this.made = new Map(); }

  /** The code of a function (or file) without a call that led there. */
  home(fn, self) { return this.frame(this.r.env(fn, self)); }
  frame(env, args = null, via = null, self = null) {
    const make = () => ({ env, args, via, self, id: this.next++ });
    if (args || via || self) return this.once(`${env.id}|${args ? [...args].map(([p, g]) => `${this.r.id(p)}:${this.given(g)}`).join() : ''}|${via ? `${this.r.id(via.e)}@${via.frame.id}` : ''}|${self ? this.sign(self) : ''}`, make);
    if (!this.frames.has(env.id)) this.frames.set(env.id, make());
    return this.frames.get(env.id);
  }
  /**
   * What is made on the way to an answer and is the same as something made before is that one: a function entered with the
   * same values, a list of the same things. So a question that comes round again is known as the same. It holds for one
   * question, or as long as an answer is followed.
   */
  once(key, make) { const { made } = this.flow || this; let x = made.get(key); if (!x) made.set(key, (x = make())); return x; }
  given({ e, frame, end }) { return end ? this.sign(end) : e ? `${this.r.id(e)}@${frame?.id}` : String(e); }
  /** An end in a few signs: two that say the same are the same. */
  sign(x) {
    const id = (y) => (y ? this.r.id(y) : ''), way = (p) => (p?.call ? `(${id(p.call)}@${p.frame?.id})` : String(p));
    return [x.k, id(x.e), id(x.f), id(x.p), x.i, id(x.v), id(x.m), x.frame?.id, x.from, x.name, x.path?.map(way).join('.'), x.made && `${id(x.made.e)}@${x.made.frame?.id}`, id(x.self), x.on && this.sign(x.on), x.ways && JSON.stringify(x.ways), x.field && `${id(x.field.c)}.${x.field.n}`,
      x.known?.map((y) => this.sign(y)).join('+'), x.more?.map((m) => `${m.gone ? '-' : ''}${m.key}:${id(m.e)}@${m.frame?.id}`).join('+'), x.waited, x.laid?.map((m) => `${m.at}.${m.way.join('.')}:${id(m.e)}@${m.frame?.id}`).join('+'), said(x.said, id)].join(' ');
  }

  /** The ends of an expression: a list, never empty. Asked on the way to another answer it still knows what is open there; only how deep it goes is counted anew. */
  ends(e, frame) {
    const l = this.ask((on) => { const { floor } = this; this.floor = on.size; try { return this.of(e, frame, on); } finally { this.floor = floor; } });
    return l.length ? l : [UNKNOWN];
  }

  /** Notes the piece of code that is looked at (units.mjs): a name of a file, or what a function or class stands under. */
  note(mod, name) { if (this.seen && mod.path) this.seen.add(unit(mod.path, name)); }
  noteCode(fn) { if (this.seen) for (const u of this.unitOf(fn)) this.seen.add(u); }
  unitOf(fn) {
    this.units ||= new Map();
    if (!this.units.has(fn)) {
      let x = fn, o = this.r.owners.get(x);
      while (o?.up) { x = o.up; o = this.r.owners.get(x); }
      const c = o?.cls || (o ? null : fn.cls), mod = o?.mod || (c && this.r.owners.get(c).mod);
      this.units.set(fn, !mod?.path ? [] : c ? [unit(mod.path, c.name), ...(x.name && x !== c && o ? [unit(mod.path, `${c.name}.${x.name}`)] : [])] : [unit(mod.path, x.name || REST)]);
    }
    return this.units.get(fn);
  }

  /** What some work gives, and the pieces of code it went through. */
  watch(work) {
    const outer = this.seen, mine = this.seen = new Set();
    try { return [work(), mine]; } finally { this.seen = outer; if (outer) for (const p of mine) outer.add(p); }
  }

  /** One question, with a measure of its own; what is asked on the way counts to it. `work` is handed what is open: everything it asks has to be told of that. */
  ask(work) {
    if (this.asking) return work(this.on);
    if (!this.native?.on) this.made = new Map();
    this.asking = true; this.left = STEPS; this.on = new Open((at) => this.native?.met(at)); this.floor = 0;
    try { return work(this.on); } finally { this.asking = false; this.on = null; }
  }

  of(e, frame, on) {
    if (!e) return [UNKNOWN];
    const key = `${this.r.id(e)}@${frame.id}`;
    if (on.has(key)) { this.cut++; return []; }   // it leads back to itself: what it is, its other values say
    if (on.size - this.floor > DEEP || --this.left <= 0) { this.cut++; this.short.add(frame.env.mod.path); return [UNKNOWN]; }
    const kept = this.flow?.kept(key);
    if (kept) return kept;
    const { cut } = this;
    on.add(key);
    if (frame.env.fn !== frame.env.mod) this.noteCode(frame.env.fn);
    try {
      const l = merge(this.look(e, frame, on));
      if (this.flow && cut === this.cut) this.flow.keep(key, l);
      return l;
    } finally { on.delete(key); }
  }

  look(e, frame, on) {
    const { r } = this, { env } = frame;
    switch (e.k) {
      case 'name': return this.named(e.n, env, frame, on);
      case 'this': {
        if (frame.self) return [frame.self];
        for (let x = env; x; x = x.up) { if (x.fn.is?.arrow) continue; if (x.fn.obj) return [{ k: 'written', e: x.fn.obj, frame: this.outer(frame, x.up || r.env(x.mod)) }]; break; }
        return env.self ? [{ k: 'object', v: env.self }] : [UNKNOWN];
      }
      case 'attr': return this.of(e.o, frame, on).flatMap((x) => this.member(x, e.n, on));
      case 'sub': {
        const l = this.of(e.o, frame, on);
        if (e.key !== undefined) return l.flatMap((x) => this.member(x, e.key, on));
        if (typeof e.i === 'number') return l.flatMap((x) => this.at(x, e.i, on));
        // `handlers[req.method]`: the one by that name when it is known, else any of them
        const by = e.by ? this.of(e.by, frame, on) : [];
        const names = by.length && by.every((x) => x.k === 'written' && x.e.v !== undefined) ? by.map((x) => x.e.v) : null;
        return l.flatMap((x) => (names ? names.flatMap((n) => this.member(x, n, on)) : this.each(x, on)));
      }
      case 'call': return this.called(e, frame, on);
      case 'wait': return this.of(e.e, frame, on).map((x) => (x.k === 'outside' || x.k === 'param' ? { ...x, waited: x.path.length } : x));
      case 'generic': return this.of(e.o, frame, on);
      case 'any': {
        // `options.data ? 'POST' : 'GET'`: which one it is, where it is known whether there is any
        const test = e.test ? this.of(e.test, frame, on) : [];
        if (test.length && test.every((x) => x.k === 'nothing')) return this.of(e.e[1], frame, on);
        if (test.length && test.every((x) => x.k === 'function' || x.k === 'object' || (x.k === 'written' && x.e.k !== 'lit'))) return this.of(e.e[0], frame, on);
        // `options.method || 'GET'`: the second only counts where the first may be missing
        const first = e.else && e.e.length === 2 ? this.of(e.e[0], frame, on) : null;
        if (first?.every((x) => x.k === 'function' || x.k === 'object' || (x.k === 'written' && x.e.v !== ''))) return first;
        return first ? [...first.filter((x) => x.k !== 'nothing'), ...this.of(e.e[1], frame, on)] : e.e.flatMap((x) => this.of(x, frame, on));
      }
      case 'cast': return e.e ? this.of(e.e, frame, on) : e.given ? [{ k: 'written', e, frame }] : this.typed(e.t, frame);
      case 'fn': return [{ k: 'function', f: e.fn, frame }];
      case 'ends': return e.l;   // worked out before
      case 'lit': case 'obj': case 'map': case 'seq': case 'tup': case 'bin': return [{ k: 'written', e, frame }];
      default: { const v = this.values(r.expr(e, env), frame); return v.length ? v : [UNKNOWN]; }
    }
  }

  /** A written name, in the innermost scope that has it. */
  named(n, env, frame, on) {
    const { r } = this;
    for (let x = env; x; x = x.up) {
      const b = r.table(x.fn).get(n);
      if (x.fn === x.mod) this.note(x.mod, n);
      // only set here: it is a name of a scope further out
      if (b?.length && !((x.up || x.fn !== x.mod) && b.every((s) => s.set))) return this.filled(x, n, frame, [...b.flatMap((s) => this.source(s, this.outer(frame, x), on)), ...this.setInside(x, n, on)]);
      if (x.lang.implicitThis && x.self && r.has(x.self, n)) return this.member(frame.self || { k: 'object', v: x.self }, n, on);
    }
    const top = env.up || env.fn !== env.mod ? this.exported(env.mod, n, true, on) : null;
    if (top) return [...top, ...this.setInside(r.env(env.mod), n, on)];
    const home = env.mod.home && r.tables.get(env.mod.home)?.get(n);   // another file of the same package
    if (home) return home.flatMap((s) => this.source(s, frame, on));
    const v = this.values(r.lookup(n, env), frame);
    return v.length ? v : [{ k: 'outside', from: null, name: n, path: [] }];
  }

  /** Notes on an object what is put into it by this name of it: `order['note'] = text`, `order.note = text`. */
  filled(env, n, frame, ends) {
    this.fills ||= new Map();
    if (!this.fills.has(env.fn)) {
      const m = new Map(), into = (name) => { if (!m.has(name)) m.set(name, { own: [], laid: [] }); return m.get(name); }, put = (name, x) => into(name).own.push(x);
      // `cart.lines.first = x`: at `lines.first` of whatever `cart` is
      const lay = (o, way, e, x) => { while (o?.k === 'attr' || o?.k === 'sub') { way = [o.k === 'attr' ? o.n : o.i ?? null, ...way]; o = o.o; } if (o?.k === 'name') into(o.n).laid.push({ way, e, x }); };
      const visit = (x) => {
        for (const { o, ...p } of putInto(x, env.mod.lang)) if (o?.k === 'name') put(o.n, { ...p, x });
        for (const s of x.stores || []) lay(s.to.o, [s.to.n], s.e, x);
        for (const p of x.puts || []) lay(p.o, [p.key ?? null], p.e, x);
        for (const c of x.refs || []) if (c.call && c.args) {
          if (PUTS[env.mod.lang]?.[c.n]) for (const a of c.args) lay(c.o, [null], a, x);
          else if (c.n === 'assign' && c.o?.n === 'Object') lay(c.args[0], [null], null, x);   // of what, is not looked at
        }
        for (const f of [...(x.lambdas || []), ...(x.params ? x.fns || [] : [])]) visit(f);
      };
      visit(env.fn);
      this.fills.set(env.fn, m);
    }
    const l = this.fills.get(env.fn).get(n), within = (x) => this.outer(frame, this.r.env(x));
    if (!l) return ends;
    const more = l.own.map(({ x, ...put }) => ({ ...put, frame: within(x) }));
    return ends.map((y) => (y.k === 'written' ? (more.length && y.e.k !== 'lit' ? { ...y, more: [...y.more || [], ...more] } : y) : l.laid.length && (y.k === 'outside' || y.k === 'param') ? { ...y, laid: [...y.laid || [], ...l.laid.map(({ way, e, x }) => ({ way, e, frame: within(x), at: y.path.length }))] } : y));
  }

  /** What functions written inside a scope put in a name of it: `let base = ''`, filled in when the settings are read. */
  setInside(env, n, on) {
    const { r } = this, { mod } = env;
    if (!mod.path || !mod.lambdas) return [];
    this.sets ||= new Map();
    if (!this.sets.has(mod)) {
      const m = new Map();
      for (const { x } of r.sitesOf(mod.path)) for (const b of x.params ? x.binds || [] : []) if (b.v?.set && typeof b.to === 'string') { if (!m.has(b.to)) m.set(b.to, []); m.get(b.to).push({ x, v: b.v }); }
      this.sets.set(mod, m);
    }
    return (this.sets.get(mod).get(n) || []).filter(({ x }) => x !== env.fn && this.scopeOf(x, n) === env.fn).flatMap(({ x, v }) => this.source(v, this.home(x), on));
  }
  /** The scope whose name this is, for a function that sets it without having one of its own. */
  scopeOf(x, n) { for (let e = this.r.env(x); e; e = e.up) if ((this.r.table(e.fn).get(n) || []).some((s) => !s.set)) return e.fn; return this.r.owners.get(x)?.mod || null; }

  /** The frame of a scope around this one: its own arguments stay known in the functions written inside it. */
  outer(frame, env) { return env === frame.env ? frame : frame.args || frame.self ? { ...frame, env, id: `${frame.base ?? frame.id}/${env.id}`, base: frame.base ?? frame.id } : this.frame(env); }

  source(s, frame, on) {
    const { r } = this;
    switch (s.k) {
      case 'expr': case 'fallback': return this.of(s.e, frame, on);
      case 'join': { const written = s.of.find((x) => x.k === 'fallback'); return written ? this.source(written, frame, on) : s.of.flatMap((x) => this.source(x, frame, on)); }
      case 'type': return this.typed(s.t, frame);
      case 'def': return [s.c ? { k: 'object', v: r.klass(s.c) } : { k: 'function', f: s.f, frame }];
      case 'in': return this.exported(s.m, s.n, true, on) || [UNKNOWN];
      case 'import': return this.imported(s.i, frame.env, on);
      case 'param': return this.param(s.p, s.i, frame, on);
      case 'prop': return this.source(s.of, frame, on).flatMap((x) => this.member(x, s.n, on));
      case 'item': return this.source(s.of, frame, on).flatMap((x) =>
        // Go's `value, err := call()`: the first is what the call gives
        (s.i === 0 && frame.env.lang.declares && !(x.k === 'written' && x.e.k === 'tup') ? [x] : this.at(x, s.i, on)));
      case 'rest': return this.source(s.of, frame, on);   // `{ page, ...options }`: the same object, but for what was taken
      case 'enter': return this.of(s.e, frame, on);
      case 'elem': return this.flow ? this.of(s.e, frame, on).flatMap((x) => this.each(x, on)) : [UNKNOWN];
      default: return [UNKNOWN];
    }
  }

  param(p, i, frame, on) {
    const given = frame.args?.get(p), held = this.flow?.param(p, i, frame, on);
    if (held) return held;
    if (given) return given.end ? [given.end] : given.e ? this.of(given.e, given.frame, on) : [given.e === undefined ? NOTHING : UNKNOWN];
    if (i === 0 && p.self) return [frame.self || (frame.env.self ? { k: 'object', v: p.self === 'class' ? this.r.klass(frame.env.self.c) : frame.env.self } : UNKNOWN)];
    const said = p.t ? this.typed(p.t, frame) : [], known = said.filter((x) => x.k === 'object');
    // a client of a library is that client, whoever hands it in; of another type nothing more is known than who gives it
    if (said.some((x) => x.k === 'outside' && isKnown(frame.env.mod.lang, x))) return said;
    const { arg } = frame.env.fn;
    if (arg && i === 0 && arg.i === 0 && promised(arg.call, frame)) return this.of(arg.call.f.o, this.outer(frame, frame.env.up || this.r.env(frame.env.mod)), on);
    const open = { k: 'param', p, i, fn: frame.env.fn, path: [], frame, known };
    return p.d ? [open, ...this.of(p.d, frame, on)] : [open];
  }

  /** What a declared type says a value is: an object of the project, or of a library. */
  typed(t, frame) {
    if (!t) return [UNKNOWN];
    const { r } = this, ours = this.values(r.type(t, frame.env), frame);
    if (ours.length) return ours;
    if (t.k === 'or') return t.t.flatMap((x) => this.typed(x, frame)).filter((x) => x.k !== 'unknown').concat(UNKNOWN).slice(0, 1);
    if (t.k === 'wait') return this.typed(t.t, frame);
    if (t.k !== 't') return [UNKNOWN];
    const [head, ...rest] = t.n.split('.');
    for (let x = frame.env; x; x = x.up) {
      const i = (r.table(x.fn).get(head) || (x.up ? null : r.table(x.mod).get(head)))?.find((s) => s.k === 'import')?.i;
      if (i) return this.outside(i, frame.env) ? [{ k: 'outside', from: i.from, name: rest[0] || i.name, path: [OBJECT] }] : [UNKNOWN];
    }
    return [UNKNOWN];
  }

  /** Is what this import names nowhere in the project? */
  outside(i, env) { return !!i.from && !env.lang.module(this.r, i, env.mod).length; }

  imported(i, env, on) {
    const { r } = this, mods = env.lang.module(r, i, env.mod);
    if (i.name !== '*') for (const m of mods) { const got = this.exported(m, i.name, false, on); if (got) return got; }
    const v = this.values(r.imported(i, env), null);
    if (v.length) return v;
    // `import x from './common.js'`: what the file's module.exports was given
    for (const m of mods) { const whole = this.exported(m, '=', true, on); if (whole) return i.name === 'default' || i.name === '*' ? whole : whole.flatMap((x) => this.member(x, i.name, on)); }
    // `export * from 'library'` in a file of the project
    for (const m of mods) { const from = this.beyond(m); if (from && i.name !== '*' && i.name !== 'default') return [{ k: 'outside', from, name: i.name, path: [] }]; }
    return mods.length || !i.from ? [UNKNOWN] : [{ k: 'outside', from: i.from, name: i.name, path: [] }];
  }

  /** The library a file gives out whole, if there is just one. */
  beyond(m) { const l = (m.stars || []).filter((s) => !this.r.langs[m.lang].module(this.r, s, m).length); return l.length === 1 ? l[0].from : null; }

  exported(m, n, inside, on, seen = new Set()) {
    const { r } = this;
    if (seen.has(m)) return null;
    seen.add(m);
    this.note(m, n);
    if (m.stars?.length) this.note(m, STARS);
    if (!m.lambdas) { const l = r.tables.get(m)?.get(n); return l ? l.flatMap((s) => this.source(s, null, on)) : null; }   // a Go package
    const b = r.table(m).get(m.exports && !inside ? m.exports.get(n) ?? n : n);
    if (b?.length) {
      // two files that hand a name to each other: nobody has it
      const key = `${m.path}\0${n}\0${inside}`;
      if (on.has(key)) return null;
      on.add(key);
      try { return b.flatMap((s) => this.source(s, this.home(m), on)); } finally { on.delete(key); }
    }
    for (const i of m.stars || []) for (const t of r.langs[m.lang].module(r, i, m)) { const x = this.exported(t, n, false, on, seen); if (x) return x; }
    return null;
  }

  /** Values of the resolver as ends. */
  values(vals, frame) {
    const out = [];
    for (const v of vals) {
      if (v.k === 'inst' || v.k === 'class') out.push({ k: 'object', v });
      else if (v.k === 'fn') out.push({ k: 'function', f: v.f, self: v.self, frame });
      else if (v.k === 'mod') out.push({ k: 'module', m: v.m });
    }
    return out;
  }

  /** Walks a pattern, `{ body: { id }, ...rest }`, over what is taken apart: `each(pattern part, ends it is taken from)`. */
  apart(to, ends, each) { return this.ask(() => this.walkApart(to, ends, each)); }
  walkApart(to, ends, each) {
    for (const t of Array.isArray(to) ? to : []) if (t?.key || t?.rest) { each(t, ends); if (Array.isArray(t.to)) this.walkApart(t.to, ends.flatMap((x) => this.member(x, t.key)), each); } else if (Array.isArray(t)) this.walkApart(t, ends.flatMap((x) => this.at(x, to.indexOf(t), this.on)), each);
  }

  /** What stands at a place of a list. */
  at(x, i, on) {
    const held = this.flow?.at(x, i, on);
    if (held) return held;
    // of `order, err` each has a type of its own
    if (x.said?.t.k === 'tup' && x.said.t.t[i]) { const { said, ...bare } = x; return this.at(bare, i, on).map((y) => (y.k === 'nothing' ? y : { ...y, said: { t: said.t.t[i], frame: said.frame, in: y.said } })); }
    if (x.k === 'written') { const l = x.e.k === 'tup' || x.e.k === 'seq' ? x.e.e : null; return l?.[i] && !l.slice(0, i + 1).some((y) => y?.spread === true) ? this.of(l[i], x.frame, on) : l && i >= l.length && !l.some((y) => y?.spread === true) ? [NOTHING] : [UNKNOWN]; }
    return x.k === 'param' ? [{ ...x, path: [...x.path, i], known: [] }] : x.k === 'outside' ? [{ ...x, path: [...x.path, i] }] : [UNKNOWN];
  }
  /** Any one of what an object or a list holds. */
  each(x, on) {
    if (x.k !== 'written') return this.flow?.each(x) || [UNKNOWN];
    // (a part whose name is worked out is one of them; what else is taken in is not known)
    const { e, frame } = x, named = (e.spread || []).filter((s) => s.k === 'map' && s.keys?.every((k) => k === null)), l = e.k === 'obj' ? [...e.p.map(([, v]) => v), ...named.flatMap((s) => s.e)] : (e.given || e).e;
    const more = this.flow?.filled(x, on) || [];
    if (more.length) return [...(Array.isArray(l) ? l.flatMap((y) => (y ? this.of(y, frame, on) : [])) : []), ...more];
    return Array.isArray(l) && l.length ? [...l.flatMap((y) => (y ? this.of(y, frame, on) : [UNKNOWN])), ...((e.spread?.length || 0) > named.length ? [UNKNOWN] : [])] : [UNKNOWN];
  }

  /** What is taken out of an end by name. */
  member(x, n, on = this.on || new Set()) {
    if (x.k === 'outside' || x.k === 'nothing' || x.k === 'unknown') return this.part(x, n, on);
    // `options = { ...options, page }`: what it is made of leads back to itself
    const key = `${n} of ${this.r.id(x.e || x.v || x.p || x.m || x.f)}`;
    if (on.has(key)) return [];
    if (on.size - this.floor > DEEP) return [UNKNOWN];
    on.add(key);
    try { return this.part(x, n, on); } finally { on.delete(key); }
  }
  part(x, n, on) {
    const { r } = this;
    switch (x.k) {
      case 'param': {
        // what the declared type has of its own (a method) counts; a field is what the caller put there
        const own = (x.known || []).flatMap((y) => this.member(y, n, on)), fns = own.filter((y) => y.k === 'function' || y.k === 'outside');
        return fns.length ? fns : [{ ...x, path: [...x.path, n], known: own.filter((y) => y.k === 'object') }];
      }
      case 'outside': return x.fixed?.[n] && !x.path.length ? [{ k: 'written', e: x.fixed[n], frame: null }] : [{ ...x, path: [...x.path, n] }];
      case 'module': return this.exported(x.m, n, false, on) || (() => { const v = this.values(r.member(r.mod(x.m), n), null); return v.length ? v : [UNKNOWN]; })();
      case 'written': {
        // what is put in later under this name, or under one that is not known, may be there as well
        const own = this.written(x, n, on), late = x.e.k === 'seq' || x.e.k === 'tup' ? [] : (x.more || []).filter((m) => m.key === n || m.key === null);
        return late.length ? [...own.filter((y) => y.k !== 'nothing' || late.every((m) => m.key === null)), ...late.flatMap((m) => (m.gone ? [NOTHING] : m.e ? this.of(m.e, m.frame, on) : [UNKNOWN]))] : own;
      }
      case 'object': {
        const out = [];
        if (x.v.k !== 'inst' && x.v.k !== 'class') return [UNKNOWN];
        for (const [b, own] of r.held(x.v, n)) {
          for (const y of own) {
            if (y.f) { if (y.f.is?.prop) out.push(...this.gives(y.f, this.frame(r.env(y.f), null, null, x), on)); else if (!y.f.is?.setter) out.push({ k: 'function', f: y.f, self: x.v, on: x }); }
            else if (y.c) out.push({ k: 'object', v: r.klass(y.c) });
            else if (y.v.e && !(y.v.t && y.v.e.k === 'expr' && !y.v.e.e)) out.push(...this.source(y.v.e, y.v.fn ? this.within(y.v.fn, x) : this.frame(r.classEnv(b.c)), on));
            else out.push(...this.field(y.v, b.c, x, on));
          }
          if (out.length) break;
        }
        if (this.flow) out.push(...this.flow.given(x, n, on));
        return out.length ? out : [UNKNOWN];
      }
      case 'nothing': return [NOTHING];
      default: return [UNKNOWN];
    }
  }

  /** A field of an object as it is written. */
  written(x, n, on) {
    const { r } = this, { e, frame } = x;
    if (e.k === 'obj') {
      const more = this.flow?.filled(x, on);
      if (more?.length && !e.p.some(([k]) => k === n)) return more;
      // `{ method: 'GET', ...options }`: what stands later counts, when it has the field
      const i = e.p.findLastIndex(([k]) => k === n), p = i < 0 ? null : e.p[i][1];
      const own = i < 0 ? [NOTHING] : p?.k === 'fn' ? [{ k: 'function', f: p.fn, frame }] : p ? this.of(p, frame, on) : [UNKNOWN];
      return (e.spread || []).reduce((was, s, j) => {
        if (e.over[j] <= i) return was;
        const got = this.of(s, frame, on).flatMap((y) => this.member(y, n, on)), sure = got.filter((y) => y.k !== 'nothing');
        return !sure.length ? was : sure.length === got.length && sure.every((y) => y.k === 'written') ? sure : [...was.filter((y) => y.k !== 'nothing'), ...sure];
      }, own);
    }
    const m = e.given || e, i = m.keys?.lastIndexOf(n) ?? -1;
    if (i < 0 && m.fields?.[n] !== undefined && e.t && this.typed(e.t, frame).some((y) => y.k === 'object' && r.held(y.v, n).length)) return this.of(m.e[m.fields[n]], frame, on);
    // Go: a field left out of `Order{}` is there, and filled in later
    // (and a method called on it is called on this very one)
    if (i < 0 && e.k === 'cast' && e.t) return this.typed(e.t, frame).flatMap((y) => this.member(y, n, on)).map((y) => (y.k === 'function' && y.on ? { ...y, on: x } : y));
    const open = !m.keys || m.keys.includes(null, i + 1);   // `{ 'note': text, **more, key: value }`: one behind it may have the name
    return [...(i >= 0 ? this.of(m.e[i], frame, on) : []), ...(open ? [UNKNOWN] : i < 0 ? [NOTHING] : [])];
  }

  /** The function that sets a field, called as this object was made. */
  within(fn, x) { return fn.is?.ctor && x.made ? this.enter(fn, x.made.e, x.made.frame, x) : this.frame(this.r.env(fn), null, null, x); }

  /** `constructor(private base: string)`: a field that is an argument of whoever made the object, else what its type says. */
  field(v, c, x, on) {
    const ctor = (c.fns || []).find((f) => f.is?.ctor), p = ctor?.params.find((q) => q.n === v.n);
    if (p && x.made) { const got = this.param(p, 1, this.within(ctor, x), on); if (got.some((y) => y.k !== 'param')) return got; }
    // (of a library's thing in a field: which field, for whoever knows what is put there)
    const said = this.typed(v.t, this.frame(this.r.classEnv(c))).map((y) => (y.k === 'outside' ? { ...y, field: { c, n: v.n } } : y));
    return p && !x.made && said.every((y) => y.k === 'unknown') ? [{ k: 'param', p, i: 1, fn: ctor, path: [], known: [] }] : said;
  }

  /** What a call gives. */
  called(e, frame, on) {
    const { r } = this;
    if (e.from) { const l = this.imported({ from: e.from, name: '*' }, frame.env, on); return l; }   // require('./x'), import('./x')
    if (!e.f) return [UNKNOWN];
    const held = this.flow?.called(e, frame, on);
    if (held?.ends) return held.ends;
    // `request.then((answer) => answer.data)`: a promise of what the function gives
    if (promised(e, frame) && e.a[0]?.k === 'fn') return this.gives(e.a[0].fn, this.outer(frame, r.env(e.a[0].fn)), on);
    // `path.replace(/:id/, id)`: another text, made of the one that is written
    if (e.f.k === 'attr' && REPLACE.has(e.f.n) && frame.env.mod.lang === 'ecma' && this.of(e.f.o, frame, on).some((x) => x.k === 'written' && x.e.k === 'lit')) return [{ k: 'written', e, frame }];
    const l = e.a || e.args || [];   // (of `make(1)(2)` the inner call: `args` are those of the outer one)
    return (held?.callee || this.of(e.f, frame, on)).flatMap((x) => {
      if (x.k === 'outside') {
        // `Promise.resolve(x)` is x
        const { lang } = frame.env.mod, at = handsOn(KEEPS, x, lang) ?? (this.flow ? handsOn(SAME, x, lang) : null);
        const by = handsOn(GIVES, x, lang), f = by !== null && l[by]?.k === 'fn' ? l[by].fn : null;
        if (f) return this.gives(f, this.outer(frame, r.env(f)), on);
        return at !== null && l[at] ? this.of(l[at], frame, on) : [{ ...x, path: [...x.path, { call: e, frame }] }];
      }
      if (x.k === 'param') return [{ ...x, path: [...x.path, { call: e, frame }] }];
      if (x.k === 'object' && x.v.k === 'class') return [{ k: 'object', v: r.inst(x.v.c, x.v.args), made: { e, frame } }];
      if (x.k === 'function' && inside(x.f, frame)) return [];   // it calls itself: what it gives, its other results say
      // Python: an object that can be called
      if (x.k === 'object' && x.v.k === 'inst' && r.langs[r.owners.get(x.v.c).mod.lang].callable) return this.member(x, r.langs[r.owners.get(x.v.c).mod.lang].callable, on).flatMap((y) => (y.k === 'function' && !inside(y.f, frame) ? this.gives(y.f, this.enter(y.f, e, frame, y.on, frame, l), on) : [UNKNOWN]));
      if (x.k === 'function') return this.gives(x.f, this.enter(x.f, e, frame, x.on, x.frame || frame, l), on);
      return [UNKNOWN];
    });
  }

  gives(f, frame, on) {
    const l = f.returns?.length ? f.returns.flatMap((x) => this.of(x, frame, on)) : f.ret ? (f.ret.k === 'tup' ? [{ k: 'written', e: { k: 'tup', e: f.ret.t.map(ofType) }, frame }] : this.typed(f.ret, frame)) : [UNKNOWN];
    return f.ret ? l.map((x) => (x.k === 'nothing' ? x : { ...x, said: { t: f.ret, frame, in: x.said } })) : l;
  }

  /** The functions a call reaches from here, each entered with what the call gives: [{ f, frame }]. */
  into(e, frame) {
    const own = this.ends(e, frame).filter((x) => x.k === 'function' && x.f.params);
    if (own.length) return own.map((x) => ({ f: x.f, frame: this.enter(x.f, e, frame, x.on, x.frame || frame) }));
    return [...this.r.targets(e, frame.env)].map(([f]) => ({ f, frame: this.enter(f, e, frame) }));
  }

  /**
   * The frame of a function called from `e`: each parameter with what this call puts in it. `written` is the frame the
   * function was written in: what that knows, the function knows. `list` is what the call gives it.
   */
  enter(f, e, frame, self = null, written = frame, list = given(e)) {
    const args = new Map(written.args || []), kw = e.kw || {};
    let at = 0;
    for (const p of f.params || []) {
      if (p.self) continue;
      const i = at++, named = typeof p.n === 'string' && Object.hasOwn(kw, p.key || p.n) ? kw[p.key || p.n] : undefined;
      if (p.rest) { args.set(p, list.rest || p.rest !== 'seq' ? { e: null } : { e: this.once(`rest ${list.slice(i).map((x) => x && this.r.id(x)).join()}`, () => ({ k: 'seq', e: list.slice(i) })), frame }); continue; }
      if (named !== undefined) args.set(p, { e: named, frame });
      else if (i < (list.rest ? list.sure ?? 0 : list.length)) args.set(p, { e: list[i], frame }); else if (p.d) args.set(p, { e: p.d, frame: this.home(f) }); else args.set(p, list.rest ? { e: null } : {});
    }
    return this.frame(this.r.env(f, self?.v?.k === 'inst' ? this.r.inst(self.v.c, self.v.args) : undefined), args, { e, frame }, self);
  }
}

const said = (s, id) => (s ? `${id(s.t)}@${s.frame?.id} ${said(s.in, id)}` : '');
/** What is open, in the order it was opened; `met` is told where something stands that is asked for again. */
class Open {
  constructor(met) { this.m = new Map(); this.met = met; }
  get size() { return this.m.size; }
  has(key) { const at = this.m.get(key); if (at === undefined) return false; this.met(at); return true; }
  add(key) { this.m.set(key, this.m.size); }
  delete(key) { this.m.delete(key); }
}

const casts = new WeakMap();
/** Something of a type, of which no more is known: the same for the same type. */
const ofType = (t) => {
  if (t && !casts.has(t)) casts.set(t, { k: 'cast', t, e: null, ...(t.k === 'seq' ? { given: { k: 'seq', e: [] } } : t.k === 'map' ? { given: { k: 'map', e: [null], keys: [null] } } : {}) });
  return t && casts.get(t);
};
/** What a function is called with: `<Row order={order} />` gives it one object. */
const given = (e) => e.args || e.a || (e.props ? [e.props] : []);
const inside = (f, frame) => { for (let x = frame; x; x = x.via?.frame) if (x.env.fn === f) return true; return false; };
/** Is this a call of a promise's own way to hand its value on? */
const promised = (e, frame) => frame.env.lang.promises && e.f?.k === 'attr' && e.f.n === 'then';

/** Marks an object of a library's type, as against the type itself. */
export const OBJECT = '{}';
export const UNKNOWN = { k: 'unknown' };
export const NOTHING = { k: 'nothing' };

/** The same end once: many ways lead to one value. */
function merge(list) {
  if (list.length < 2) return list;
  const out = new Map();
  for (const x of list) { const k = x.e || x.f || x.p || x.m || x.v || x.name; const same = out.get(k); if (!same) out.set(k, [x]); else if (!same.some((y) => alike(x, y))) same.push(x); }
  return [...out.values()].flat();
}
const alike = (x, y) => x.k === y.k && (x.frame?.id ?? 0) === (y.frame?.id ?? 0) && x.from === y.from && x.field?.c === y.field?.c && x.field?.n === y.field?.n && (x.path || []).length === (y.path || []).length && (x.path || []).every((p, i) => p === y.path[i] || (p.call && p.call === y.path[i].call));
const REPLACE = new Set(['replace', 'replaceAll']);
