// What an object holds where it is written, and what is taken out of a value by those who get it.
//
// A shape is { fields: Map name -> field, open: [{ why, path, line }], list }. A field is { line, path, must, is }:
// `must` true when it is always there (or always asked for), false when it may be missing, undefined when that is not
// known; `is` its plain kind, or undefined. `open` says what could bring more fields: with nothing in it, every field is
// known. So what is known of one field does not wait for the others.
import { lineOf } from './checks.mjs';
import { DECODES, ITEM, PUTS, SAME } from './libraries.mjs';
import { handsOn, putInto } from './trace.mjs';
import { each, either, empty, isClosed, listOf, unseen, with_ } from './types.mjs';

const GROUPS = new Set(['obj', 'map', 'seq', 'tup']);

export class Shapes {
  constructor(trace, types, checks) { this.trace = trace; this.r = trace.r; this.types = types; this.checks = checks; }

  /** The values behind an expression, through functions of a library that only write them in another form. */
  behind(e, frame, on = new Set()) {
    return this.trace.ends(e, frame).flatMap((x) => {
      const call = x.path?.at(-1), at = call?.call ? handsOn(SAME, { ...x, path: x.path.slice(0, -1) }, call.frame.env.mod.lang) : null;
      if (at === null) return [x];
      // `data = JSON.stringify(data)`: the same thing again, said by its other values
      if (on.has(call.call)) return [];
      return this.behind((call.call.args || call.call.a)[at], call.frame, new Set([...on, call.call]));
    });
  }

  // ---- what is written

  /** The shape of a value over everything it can be. null: there is certainly none. */
  of(ends, on = new Set()) {
    const all = ends.filter((x) => x.k !== 'nothing' && !on.has(x.e)).map((x) => this.one(x, on)).filter(Boolean);
    return all.length ? all.reduce(either) : null;
  }

  one(x, on) {
    // what is written is there, whatever is said of it; where that is not known whole, the type a function declares for what
    // it gives is the nearest thing to a promise
    const own = x.k === 'written' ? this.told(x, this.written(x, new Set([...on, x.e]))) : null;
    if (x.k === 'written' && (!own || (isClosed(own) && own.fields.size))) return own;
    for (let s = x.said; s; s = s.in) { const said = this.types.shape(s.t, s.frame.env); if (isClosed(said)) return said; }
    if (own) return own;
    if (x.k === 'object' && x.v.k === 'inst') return this.types.ofClass(x.v) || this.types.shape(x.v.c.under, this.r.classEnv(x.v.c)) || unseen(`an object of ${x.v.c.name}`);
    if (x.k === 'param') { const s = this.declared(x); if (s) return s; return unseen(`what is given for ${typeof x.p.n === 'string' ? x.p.n : 'an argument'}`, { path: x.frame.env.mod.path, line: x.fn.start }); }
    if (x.k === 'outside') return unseen(`what ${[x.name, ...x.path].filter((p) => typeof p === 'string').join('.')} gives`);
    return unseen('a value that cannot be followed');
  }

  /** A parameter, or a field of one, by the type it is declared with. */
  declared(x) {
    if (!x.p.t) return null;
    let s = this.types.shape(x.p.t, x.frame.env);
    for (const n of x.path) { const f = s?.fields.get(n); if (!f?.t) return null; s = this.types.shape(f.t, f.env); }
    return s;
  }

  /** What was put in by a name the value got on its way: `answer = make()`, `answer['note'] = ...`. */
  told(x, s) {
    if (!s || !x.more) return s;
    const fields = new Map(s.fields), open = [...s.open];
    for (const { key, e, line, frame, gone } of x.more) if (gone || key === null) { if (!s.list) lets(fields, open, key, gone, frame.env.mod.path, line); } else if (!fields.has(key) && !filed(s, key)) fields.set(key, { line, path: frame.env.mod.path, must: false, ...(e ? { e, frame } : {}) });
    return { ...s, fields, open };
  }

  written({ e, frame }, on) {
    const out = empty(), m = e.given || e, { path } = frame.env.mod, line = lineOf(e);
    if (e.k === 'obj') {
      for (let i = 0; i <= e.p.length; i++) {
        this.spread(e, i, frame, out, on);
        if (i < e.p.length) out.fields.set(e.p[i][0], { line: lineOf(e.p[i][1]) || line, path, must: true, e: e.p[i][1], frame });
      }
    } else if (e.k === 'cast' && e.t && !this.types.isMap(e.t, frame.env)) {
      const s = this.types.shape(e.t, frame.env), set = new Set((e.given?.keys || []).filter(Boolean));
      if (!s) return unseen('a value of a type that is not read', { path, line });
      // Go sends every field of a struct, written or not; one that may be left out is sent when it is written
      return { ...s, fields: new Map([...s.fields].map(([n, f]) => [n, { ...f, must: f.given === undefined ? f.must : f.given || set.size > 0 && undefined }])) };
    } else if (m.keys) this.keyed(m, frame, out, line);
    else if (e.k === 'seq' || e.k === 'tup') { const s = e.e.some((x) => !x || x.spread === true) ? unseen('a list put together from others', { path, line }) : this.of([...e.e.flatMap((x) => this.behind(x, frame)), ...this.added(e, frame)], on); return listOf(s || unseen('an empty list', { path, line })); }
    else return LITERALS[e.t] || /^(none|null|nil)$/.test(e.t) || e.v !== undefined || e.p ? null : unseen('a value that is worked out', { path, line });   // a text or a number has no fields
    return this.later(e, frame, out);
  }
  keyed(m, frame, out, line) { m.keys.forEach((k, i) => { if (k === null) out.open.push({ why: 'a name that is worked out', path: frame.env.mod.path, line }); else out.fields.set(k, { line: lineOf(m.e[i]) || line, path: frame.env.mod.path, must: true, e: m.e[i], frame }); }); return out; }

  /** What `...x` brings in, where it stands: later fields go over it. */
  spread(e, at, frame, out, on) {
    (e.spread || []).forEach((s, j) => {
      if ((e.over?.[j] ?? 0) !== at) return;
      const maybe = s.k === 'any' && s.and, x = this.of(this.behind(maybe ? s.e.at(-1) : s, frame), on);
      if (!x) return;
      for (const [n, f] of x.fields) out.fields.set(n, maybe && !out.fields.has(n) ? { ...f, must: false } : f.must === false && out.fields.get(n)?.must ? out.fields.get(n) : f);
      out.open.push(...x.open);
    });
  }

  /** What is put into a list after it was written: `all.append(order)`. */
  added(e, frame) { return this.putIn(e, frame).flatMap((x) => this.behind(x.e, x.frame)); }
  /** The same as it stands there: [{ e, frame }]. */
  putIn(e, frame) {
    const { mod } = frame.env, names = this.heldBy(e, mod), out = [];
    if (names.size) for (const site of this.r.sitesOf(mod.path)) for (const c of site.x.refs || []) {
      if (!c.call || !c.args?.length || !PUTS[mod.lang]?.[c.n] || c.o?.k !== 'name' || !names.has(c.o.n)) continue;
      const at = this.trace.frame(site.env());
      if (this.trace.ends(c.o, at).some((y) => y.k === 'written' && y.e === e)) for (const a of c.args) out.push({ e: a, frame: at });
    }
    return out;
  }

  put({ key, e, line, gone }, frame, out) {
    const { path } = frame.env.mod;
    if (gone || key === null) { if (!out.list) lets(out.fields, out.open, key, gone, path, line); }
    else if (!filed(out, key)) out.fields.set(key, { line, path, must: out.fields.get(key)?.must || false, ...(e ? { e, frame } : {}) });
  }
  /** What is put into the object after it was written, and whether anybody else gets to put something in. */
  later(e, frame, out) {
    const { r, trace } = this, { mod } = frame.env, names = this.heldBy(e, mod);
    if (!names.size) return out;   // it stands where it is used
    const is = (x, at) => trace.ends(x, at).some((y) => y.k === 'written' && y.e === e);
    const may = (x) => { let y = x; while (y && y.k !== 'name') y = y.o || y.f || (y.e && !Array.isArray(y.e) ? y.e : null); return y && names.has(y.n); };
    for (const site of r.sitesOf(mod.path)) {
      let at = null;
      const here = () => (at ||= trace.frame(site.env()));
      for (const p of putInto(site.x, mod.lang)) if (may(p.o) && is(p.o, here())) this.put(p, here(), out);
      for (const c of site.x.refs || []) if (c.call && c.args && !c.args.rest) c.args.forEach((a, i) => {
        if (!a || (a.k !== 'name' && a.k !== 'attr') || !may(a) || !is(a, here())) return;
        for (const { f, frame: inner } of trace.into(c, here())) this.filled(f, inner, a, out);
      });
    }
    return out;
  }
  /** A function of the project that is given the object: what it puts in, one step in. */
  filled(f, frame, a, out) {
    const p = f.params.find((q) => frame.args.get(q)?.e === a), { mod } = this.r.owners.get(f);
    if (!p || typeof p.n !== 'string') { out.open.push({ why: `${f.name || 'a function'} gets it`, path: mod.path, line: f.start }); return; }
    const visit = (x) => {
      for (const y of putInto(x, mod.lang)) if (y.o?.k === 'name' && y.o.n === p.n) this.put(y, frame, out);
      for (const y of [...(x.lambdas || []), ...(x.fns || [])]) visit(y);
    };
    visit(f);
  }
  /** The names an object is given in its file. */
  heldBy(e, mod) {
    this.holding ||= new Map();
    if (!this.holding.has(mod)) {
      const m = new Map(), put = (x, n) => { if (!x) return; const y = x.k === 'wait' || (x.k === 'cast' && !x.given) ? x.e : x; if (y?.k === 'any') { for (const z of y.e) put(z, n); return; } if (!GROUPS.has((y?.given || y)?.k)) return; if (!m.has(y)) m.set(y, new Set()); m.get(y).add(n); };
      for (const { x } of this.r.sitesOf(mod.path)) for (const b of x.binds || []) if (typeof b.to === 'string') for (const s of b.v?.k === 'join' ? b.v.of : [b.v]) if (s?.e) put(s.e, b.to);
      this.holding.set(mod, m);
    }
    return this.holding.get(mod).get(e) || new Set();
  }

  /** The shape of what is in a field, or null when nothing is known of it. */
  inside(f) {
    if (f.in === undefined) { f.in = null; const own = f.e ? this.of(this.behind(f.e, f.frame)) : null; f.in = isClosed(own) || !f.t ? own : this.types.shape(f.t, f.env); }
    return f.in;
  }
  /**
   * What stands at the end of a way of names in a shape, for each shape the value can have: [{ f, home }], the field,
   * undefined when it is not there, and the shape it would be in; nothing where the way does not fit, as a thing of a list
   * in what is none. { home: null } where nothing is known of what it leads through.
   */
  at(shape, names) {
    return each(shape).flatMap((s) => {
      const one = names[0] === ITEM, [n, ...rest] = one ? names.slice(1) : names;
      if (!!s.list !== one || n === undefined || n === ITEM) return [];
      const f = s.fields.get(n);
      if (!rest.length) return [{ f, home: s }];
      if (!f) return [];
      const inner = this.inside(f);
      return inner ? this.at(inner, rest) : [{ home: null }];
    });
  }

  /** The plain kind of a field, worked out when it is asked for. */
  kindOf(f) {
    if (!f) return undefined;
    if (f.is || !f.e) return f.is;
    const l = new Set(this.trace.ends(f.e, f.frame).filter((x) => x.k !== 'nothing').map((x) => this.kindOfEnd(x)));
    return (f.is = l.size === 1 ? [...l][0] : undefined);
  }
  kindOfEnd(x) {
    if (x.k === 'written') { const { e, frame } = x; return e.k === 'obj' || (e.keys && e.k !== 'cast') ? 'object' : e.k === 'seq' || e.k === 'tup' ? 'list' : e.k === 'cast' ? this.types.kindOf(e.t, frame.env) : e.k === 'lit' ? LITERALS[e.t] : undefined; }
    if (x.k === 'param') { let { t, is } = x.p, env = x.frame.env; for (const n of x.path) { const f = this.types.shape(t, env)?.fields.get(n); if (!f) return undefined; ({ t, is, env } = f); } return is || this.types.kindOf(t, env); }
    if (x.said) return this.types.kindOf(x.said.t, x.said.frame.env);
    return x.k === 'object' ? 'object' : undefined;
  }

  // ---- what is taken out

  /**
   * What code takes out of a value. `look.is(end)` says whether an end is that value itself, `look.holds(end)` whether it
   * is something the value can be taken out of (the request around the body), and `look.other(name)` whether what is taken
   * out of that by this name is certainly something else. Looked for in a function and those written in it, and in every
   * function of the project the value is handed to. A type it is declared with, and a check it is put through, say it all.
   */
  taken(frame, look) {
    const out = { ...empty(), said: null, lent: [], files: new Set() };
    this.visit(frame, look, out, new Set());
    if (!out.said) return out;
    const fields = new Map(out.said.fields);
    for (const [n, f] of out.fields) if (!fields.has(n)) fields.set(n, f);
    return { ...out, open: out.said.open, list: out.said.list, renames: out.said.renames, fields };
  }

  visit(frame, look, out, seen) {
    const { r, trace } = this, fn = frame.env.fn, { lang, path } = frame.env.mod;
    if (seen.has(fn)) return;
    seen.add(fn);
    out.files.add(path);
    const put = new Set();   // what the program itself puts on the request
    const say = (s) => { out.said = out.said ? with_(out.said, s) : s; }, open = (why, line) => out.open.push({ why, path, line });
    const read = (n, line, must) => { const had = out.fields.get(n); out.fields.set(n, { line: had?.line || line, path: had?.path || path, must: had?.must || must }); };
    const walk = (x, at) => {
      const kept = new Map(), hits = (e) => { if (!kept.has(e)) { const l = trace.ends(e, at); kept.set(e, { is: this.behind(e, at).some(look.is), around: l.some(look.holds) }); } return kept.get(e); };
      const hit = (e) => !!e && hits(e).is, around = (e) => !!e && hits(e).around, whole = (e) => hit(e) || around(e), sources = new Set(), inside = new Set();
      const part = (t, ends, line) => {
        if (ends.some(look.is)) { if (t.key) read(t.key, line); else open('the rest of it is taken on', line); }
        if (ends.some(look.holds) && !(t.key && (look.other(t.key) || put.has(t.key)))) open(`${t.key || 'the rest'} is taken from the request`, line);
      };
      for (const s of x.stores || []) if (around(s.to.o) && !whole(s.e)) put.add(s.to.n);
      for (const b of x.binds || []) {
        const s = b.v?.k === 'join' ? b.v.of.find((y) => y.k === 'fallback') : b.v, e = s?.e, t = b.v?.k === 'join' ? b.v.of.find((y) => y.k === 'type')?.t : null;
        if (!e) continue;
        sources.add(e.k === 'wait' ? e.e : e);
        if (t && hit(e)) { const d = this.types.shape(t, at.env); if (d) say(d); }
        if (Array.isArray(b.to)) trace.apart(b.to, this.behind(e, at), (p, ends) => part(p, ends, lineOf(e)));
      }
      for (const c of casts(x)) if (hit(c.e)) { const d = this.types.shape(c.t, at.env); if (d) say(d); }
      (x.params || []).forEach((p, i) => { if (Array.isArray(p.n)) trace.apart(p.n, trace.ask((on) => trace.param(p, i, at, on)), (t, ends) => part(t, ends, x.line)); });
      for (const g of x.gets || []) { inside.add(g.o); if (!g.set && hit(g.o)) read(g.key, g.line, lang === 'python' && !g.maybe ? true : undefined); }
      for (const e of x.refs || []) {
        if (e.k === 'attr') {
          inside.add(e.o);
          if (hit(e.o)) {
            const how = METHODS[lang]?.[e.n];
            if (!e.call || how === undefined) read(e.n, e.line);
            else if (e.args?.[how]?.v !== undefined) read(e.args[how].v, e.line, false);
            else open(`${e.n}() of it`, e.line);
          } else if (!e.store && !look.other(e.n) && !put.has(e.n) && around(e.o)) open(`${e.n} of the request`, e.line);
        }
        if (!e.call || !e.args) continue;
        const filled = this.decoded(e, at, whole);
        if (filled) { say(filled); continue; }
        for (const a of [...e.args, ...Object.values(e.kw || {})]) {
          // in an object or a list it goes along as well
          if (!a || a.k === 'fn') continue;
          const group = GROUPS.has(a.k), all = group ? parts(a) : [a], body = all.some(hit);
          if (!body && !all.some(around)) continue;
          for (const y of all) inside.add(y);
          const checked = !group && body && this.checks.of(e, a, at);
          if (checked) { say(checked); continue; }
          if (keeps(e, at, trace)) continue;   // `JSON.parse(body)`: what it gives is followed
          const to = trace.into(e, at);
          // a library that is lent the request cannot ask for a field by a name of this program that is written nowhere
          if (!to.length && !body && trace.ends(e, at).every((y) => y.k === 'outside')) { out.lent.push({ why: `${e.n} gets the request`, path, line: e.line }); continue; }
          if (!to.length) { open(`${e.n || 'a function'} gets it`, e.line); continue; }
          for (const { f, frame: inner } of to) {
            // caught by `*args` or `**options`: from there it goes on unseen
            if (![...inner.args.values()].some((given) => given.e === a)) open(`${e.n} gets it`, e.line); else this.visit(inner, look, out, seen);
          }
        }
      }
      if ((x.returns || []).some((e) => whole(e))) open('it is given back', x.start);
      // written somewhere else than before a dot, as an argument or on the right of a name: it goes where we do not look
      for (const e of [...(x.refs || []), ...(x.gets || [])]) if (!inside.has(e) && !sources.has(e) && !e.call && !e.store && hit(e)) open('it goes somewhere else', e.line);
      for (const f of [...(x.lambdas || []), ...(x.fns || [])]) walk(f, trace.outer(at, r.env(f)));
    };
    walk(fn, frame);
  }

  /** `json.NewDecoder(req.Body).Decode(&cmd)`: the fields of what it is decoded into, when `hit(e)` is what it reads. */
  decoded(e, at, hit) {
    const { lang } = at.env.mod;
    for (const x of DECODES[lang] ? this.trace.ends(e, at) : []) {
      const how = x.k === 'outside' ? handsOn(DECODES, x, lang) : null;
      if (!how) continue;
      const inner = x.path.find((p) => p.call), read = how.from === 'made' ? inner.call.args || inner.call.a : e.args;
      if (hit(read[how.from === 'made' ? 0 : how.from])) {
        const s = this.of(this.trace.ends(e.args[how.into] || null, at)) || unseen('what it is read into', { path: at.env.mod.path, line: e.line });
        // what is not in the text is left as it was: nothing says that a field has to be there
        return { ...s, fields: new Map([...s.fields].map(([n, f]) => [n, { ...f, must: undefined }])) };
      }
    }
    return null;
  }
}

/** In Go every field of a struct is there from the start, under the name its text has. */
/** A field whose name is not known is put in or taken out, or a known one is taken out: from then on it is not known what is there. */
function lets(fields, open, key, gone, path, line) {
  if (gone && key === null) fields.clear(); else if (gone) fields.delete(key);
  if (!open.some((o) => o.path === path && o.line === line)) open.push({ why: gone ? 'a field that is taken out again' : 'a name that is worked out', path, line });
}
const filed = (s, n) => [...s.fields.values()].some((f) => f.as === n);
const parts = (e) => (e.k === 'obj' ? [...e.p.map(([, v]) => v), ...(e.spread || [])] : e.e || []).flatMap((v) => (GROUPS.has(v?.k) ? parts(v) : [v]));
/** `body as Order`, wherever it is written in the values and results of some code. */
function casts(x) {
  const out = [], look = (e) => { if (!e) return; if (e.k === 'cast' && e.t && e.e) out.push(e); if (e.e && !Array.isArray(e.e)) look(e.e); };
  for (const b of x.binds || []) look(b.v?.e);
  for (const e of x.refs || []) if (e.call) for (const a of e.args || []) look(a);
  return out;
}
/** A way to a field as it is told: `items.name` for the name of each of the items. */
export const spelled = (names) => names.filter((n) => n !== ITEM).join('.');
const keeps = (e, at, trace) => trace.ends(e, at).some((x) => x.k === 'outside' && handsOn(SAME, x, at.env.mod.lang) !== null);
const LITERALS = { string: 'string', str: 'string', String: 'string', number: 'number', int: 'number', integer: 'number', float: 'number', double: 'number', long: 'number', true: 'boolean', false: 'boolean', bool: 'boolean', boolean: 'boolean' };
/** Methods every dictionary has that take out one field by name: which argument the name is. */
export const METHODS = { python: { get: 0, pop: 0 } };
