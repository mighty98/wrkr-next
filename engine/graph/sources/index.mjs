// Where a value comes from, whoever brings it: from an argument of a call back to every end it has, through the functions
// that hand it on and everybody who calls them.
//
// The trace (ports/trace.mjs) answers what a value is made of as far as one function and what it calls can say. Here it
// goes on from there: to the callers, into the pieces a text or an object is put together of, and through what a library
// makes out of what it is given. An end is { kind, name?, part?, path, line, through }:
//   request   somebody outside brings it, in the `part` query, body, form, header, cookie, param or url, by its `name`
//   setting   it is read from the surroundings of the program, by its `name`
//   stored    a library of a database gave it; `name` is the field that is taken out
//   reply     another server answered it
//   page      a person typed it into a page, or the page has it
//   written   it stands in the code
//   answer    a library made it out of nothing that is named here
//   unknown   the way ends, and `why`
// `name` is '*' for all of it. `through` are the calls it was handed on by, the outermost last.
import { thingOf } from '../ports/callers.mjs';
import { SERVERS } from '../ports/servers.mjs';
import { OBJECT } from '../ports/trace.mjs';
import { EVENTS } from '../reaches/tables.mjs';
import { COPIES, NAMED, NOTED, PARTS, RECORDS, REQUESTS, SETTINGS, SET_BY, STORES, TAKES, isOf } from './tables.mjs';

// what one question may cost; what is behind more than that is said to be unknown
const STEPS = 4000;
/** What everybody shares. */
const GLOBAL = new Set(['globalThis', 'global', 'window', 'self']);
/** Where a page's own things are found: what is typed there, its address, what it keeps. */
const PAGE = new Set(['document', 'location', 'localStorage', 'sessionStorage']);
/** What stands for the place of the file itself. */
const HERE = new Set(['__dirname', '__filename', '__file__', '__name__']);

export class Sources {
  constructor(graph) {
    this.graph = graph; this.r = graph.resolver; this.ports = graph.http;
    this.handlers = new Map(this.ports.gives().filter((p) => p.handler).map((p) => [p.handler, p]));
    this.trace = this.ports.trace; this.callers = this.ports.callers;
  }

  /** The ends of an argument of a call, or of a `field` of it; of the field written on that line where no call is named. null: there is no such place. */
  of({ path, line, call = null, arg = 0, field = null }) {
    for (const site of this.r.sitesOf(path)) {
      const e = call ? this.argument(site, line, call, arg, field) : this.written(site, line, field);
      if (e) return this.ends(e, this.trace.frame(site.env()));
    }
    return null;
  }
  argument(site, line, call, arg, field) {
    const c = (site.x.refs || []).find((x) => x.call && x.args && x.line === line && x.n === call), e = c && (typeof arg === 'string' ? c.kw?.[arg] : c.args[arg]);
    return e && field ? { k: 'attr', o: e, n: field, line } : e;
  }
  /** What stands at `field:` on a line. */
  written(site, line, field) {
    const seen = new Set();
    const look = (v) => {
      if (!v || typeof v !== 'object' || seen.has(v)) return null;
      seen.add(v);
      if (v.k === 'obj') for (const [k, e] of v.p || []) if (k === field && e && lineOf(e) === line) return e;
      if (v.k === 'fn') return null;   // a site of its own
      for (const x of Array.isArray(v) ? v : Object.values(v)) { const e = look(x); if (e) return e; }
      return null;
    };
    return look({ ...site.x, lambdas: null, fns: null, classes: null });
  }

  ends(e, frame) {
    const out = new Map(), cx = { out, on: new Set(), left: STEPS };
    this.from(e, frame, cx, []);
    return [...out.values()];
  }
  put(cx, frame, e, through, end) {
    if (cx.end) { if (!cx.hit && cx.end({ ...end, node: e })) cx.hit = true; return; }
    const key = `${end.kind} ${end.part || ''} ${end.name || ''} ${end.why || ''}`;
    if (!cx.out.has(key)) cx.out.set(key, { ...end, path: frame?.env.mod.path ?? null, line: lineOf(e) || null, through });
  }
  /** Is one of the ends of an expression what `end` asks for? */
  leads(e, frame, end) { const cx = { out: new Map(), on: new Set(), left: STEPS, end, hit: false }; this.from(e, frame, cx, []); return cx.hit; }
  /** Is this something that reads a setting? */
  isSetting(x, lang) { const t = SETTINGS[lang]?.[x.from]; return !!t && Object.keys(t).some((k) => k === [x.name === '*' ? null : x.name, ...x.path.filter((p) => typeof p === 'string' && p !== OBJECT)].filter(Boolean).join('.')); }
  unknown(cx, frame, e, through, why) { this.put(cx, frame, e, through, { kind: 'unknown', why }); }

  /** What is behind an expression, and behind the `path` of names and calls that is taken out of it. @param one any one thing of a list */
  from(e, frame, cx, through, path = [], one = false) {
    if (!e || !frame || cx.hit) return;
    const key = `${this.r.id(e)}@${frame.id} ${path.map((p) => (p.call ? '()' : p)).join('.')}`;
    if (cx.on.has(key)) return;
    cx.on.add(key);
    if (--cx.left < 0) { this.unknown(cx, frame, e, through, 'it goes through too much'); return; }
    if (this.field(e, frame, cx, through, path)) return;
    const at = { e, frame, cx, through };
    for (const x of this.trace.ends(e, frame)) if (one && isList(x)) this.entries(x, path, at); else this.walk(x, path, at);
  }
  /** Each thing a list has: written into it, and put there later. */
  entries(x, path, at) {
    for (const y of (x.e.given || x.e).e || []) if (y) this.from(y.spread === true ? y.e || y : y, x.frame, at.cx, at.through, path);
    for (const y of this.ports.shapes.putIn(x.e, x.frame)) this.from(y.e, y.frame, at.cx, at.through, path);
  }

  /** One end, and what is taken out of it. */
  walk(x, path, at) {
    const { e, frame, cx, through } = at, [n, ...rest] = path;
    switch (x.k) {
      case 'nothing': case 'function': case 'module': return;
      case 'param': this.param({ ...x, path: [...x.path, ...path] }, e, x.frame || frame, cx, through); return;
      case 'outside': this.outside({ ...x, path: [...x.path, ...path] }, e, frame, cx, through); return;
      case 'object': this.object(x, path, at); return;
      case 'written': {
        if (!path.length) { this.pieces(x.e, x.frame || frame, cx, through); return; }
        const got = n.call ? [] : this.trace.member(x, n);
        if (got.length && got.every((y) => y.k !== 'unknown')) { for (const y of got) this.walk(y, rest, at); return; }
        if (isList(x)) this.entries(x, typeof n === 'number' ? rest : path, at); else this.pieces(x.e, x.frame || frame, cx, through);
        this.given(path, cx, through);
        return;
      }
      default: this.apart(e, frame, cx, through, path);
    }
  }
  /** `text.concat(more)`: what the calls on a value are given counts too, but for the name something is taken out by. */
  given(path, cx, through) {
    if (cx.end) return true;   // a signature is not the key it was made with: being given to that call was the use
    let any = false;
    path.forEach((c, i) => { if (c?.call) for (const [j, a] of [...c.call.args || c.call.a || [], ...Object.values(c.call.kw || {})].entries()) if (a && a.k !== 'fn' && !(j === 0 && TAKES.has(path[i - 1]) && this.text(c) !== null)) { any = true; this.from(a, c.frame, cx, through); } });
    return any;
  }
  /** An object of a class of the project: what it was made with, or what the class it extends is, when that is a library's. */
  object(x, path, at) {
    const { e, frame, cx, through } = at, { c } = x.v;
    if (path.length && !path[0].call) {
      if (!x.made && x.v.k === 'inst' && this.stored(c) && c.fields?.some((f) => f.n === path[0])) { this.put(cx, frame, e, through, { kind: 'stored', name: path[0] }); return; }
      const got = this.trace.member(x, path[0]).filter((y) => y.k !== 'unknown');
      if (got.length) { for (const y of got) this.walk(y, path.slice(1), at); return; }
      const base = this.based(c);
      if (base) { this.outside({ ...base, path: [OBJECT, ...path] }, e, frame, cx, through); return; }
    }
    if (!x.made) { this.unknown(cx, frame, e, through, `which ${c?.name || 'object'} it is`); return; }
    const call = x.made.e, all = [...call.args || call.a || [], ...Object.values(call.f?.kw || call.kw || {})];
    for (const a of all) this.from(a, x.made.frame, cx, through);
  }
  /** The thing of a library a class extends, or null. */
  based(c) {
    for (const t of c?.bases || []) {
      const at = this.trace.frame(this.r.classEnv(c)), found = (l) => l.find((z) => z.k === 'outside' && z.from), y = t && (found(this.trace.ask(() => this.trace.typed(t, at))) || (t.n && found(this.trace.ends(t.n.split('.').reduce((o, n) => (o ? { k: 'attr', o, n } : { k: 'name', n }), null), at))));
      if (y) return y;
    }
    return null;
  }

  /** What an expression is put together of, where nobody knows what it gives: a thing made by a function we cannot see is made of what that was given. */
  apart(e, frame, cx, through, path) {
    const go = (y, more = []) => this.from(y, frame, cx, through, more), { size } = cx.on;
    if (e.k === 'attr') go(e.o, [e.n, ...path]);
    else if (e.k === 'sub') go(e.o, [...(e.key !== undefined || typeof e.i === 'number' ? [e.key ?? e.i] : []), ...path]);
    else if (e.k === 'call' && e.f?.k === 'attr') go(e.f.o, [e.f.n, { call: { ...e, kw: e.f.kw }, frame }, ...path]);
    else if (e.k === 'call') { if (!cx.end) for (const a of [...e.a || [], ...Object.values(e.f?.kw || {})]) go(a); }
    else if (e.k === 'name') this.bound(e, frame, cx, through, path);
    else if (e.k === 'bin') { go(e.l); go(e.r); }
    else if (e.k === 'any') for (const y of e.e) go(y, path);
    else if (Array.isArray(e.e)) e.e.forEach((y) => go(y)); else if (e.e) go(e.e, path);
    if (cx.on.size === size) this.unknown(cx, frame, e, through, `what ${e.n || e.f?.n || 'it'} is`);
  }
  /** A name that stands for one thing after the other, `for (const order of orders)`, or for a part of something. */
  bound(e, frame, cx, through, path) {
    for (let x = frame.env; x; x = x.up) {
      const l = this.r.table(x.fn).get(e.n);
      if (!l?.length) continue;
      const at = this.trace.outer(frame, x);
      for (const s of l) {
        const way = [];
        let y = s, one = false;
        for (; y?.of && !Array.isArray(y.of); y = y.of) if (y.k === 'prop') way.unshift(y.n); else if (y.k === 'item' && !one) way.unshift(y.i);
        for (const z of y?.k === 'join' ? y.of : [y]) if (z?.e) { one = z.k === 'elem'; this.from(z.e, at, cx, through, [...way.filter((w) => !(one && typeof w === 'number')), ...path], one); }
      }
      return;
    }
  }

  /** The pieces of a value that is written. */
  pieces(e, frame, cx, through) {
    const go = (y) => this.from(y, frame, cx, through), word = () => this.put(cx, frame, e, through, { kind: 'written' });
    if (e.k === 'lit') { if (e.p) { if (e.p.some((y) => typeof y === 'string' && y)) word(); for (const y of e.p) if (y && typeof y !== 'string') go(y); } else if (!/^(none|null|nil)$/.test(e.t)) word(); return; }
    if (e.k === 'obj') { for (const [, y] of e.p) go(y); (e.spread || []).forEach(go); return; }
    if (e.k === 'cast') { if (e.given) this.pieces(e.given, frame, cx, through); return; }
    if (isList({ k: 'written', e })) { this.entries({ e, frame }, [], { e, frame, cx, through }); return; }
    this.apart(e, frame, cx, through, []);
  }

  // ---- parameters
  param(x, e, frame, cx, through) {
    // FastAPI: `user: User = Depends(signed_in)` is what that function gives
    const by = x.p.d?.k === 'call' && this.trace.ends(x.p.d.f, this.trace.home(x.fn)).some((y) => y.k === 'outside' && y.from === 'fastapi' && y.name === 'Depends') && x.p.d.a?.[0];
    if (by) { this.from({ k: 'call', f: by, a: [], line: by.line }, this.trace.home(x.fn), cx, through, x.path); return; }
    const got = this.asked(x);
    if (got) { this.put(cx, frame, e, through, got); return; }
    const said = this.library(x.p.t, x.fn), { lang } = this.r.owners.get(x.fn).mod;
    if (said && (SETTINGS[lang]?.[said.from] || STORES[lang]?.some((l) => isOf(said.from, l)))) { this.outside({ ...said, path: [OBJECT, ...x.path] }, e, frame, cx, through); return; }
    if (this.set(x.p, frame, e, cx, through)) return;
    const known = this.callers.callsOf(x.fn).filter((c) => c.e), calls = known.length || !x.fn.is?.ctor ? known : this.madeAt(x.fn);
    for (const { e: c, site } of calls) {
      const at = this.trace.frame(site.env()), given = this.trace.enter(x.fn, c, at).args?.get(x.p);
      if (given?.e) this.from(given.e, given.frame, cx, [...through, { path: site.mod.path, line: c.line }], x.path); else if (given && given.e === null) this.unknown(cx, at, c, through, 'it is handed on with the rest');
    }
    if (calls.length) return;
    // a function written into a call: `orders.map((order) => ...)` gets what the thing it is called on holds
    const { arg } = x.fn, up = arg?.call && this.r.env(x.fn).up;
    if (up && arg.call.f?.k === 'attr') { this.from(arg.call.f.o, this.trace.frame(up), cx, through, x.path, true); return; }
    if (this.listens(x.fn)) { this.put(cx, frame, e, through, { kind: 'page', name: '*' }); return; }
    this.unknown(cx, frame, e, through, `who calls ${x.fn.name || 'the function'}`);
  }
  /** Where an object is made with this constructor: `new Desk(key)` names the class and not the function. */
  madeAt(ctor) {
    const name = this.r.owners.get(ctor)?.cls?.name, out = [];
    if (name) for (const site of this.r.sites()) for (const e of site.x.refs || []) if (e.call && e.args && e.n === name && this.r.targets(e, site.env()).has(ctor)) out.push({ e, site });
    return out;
  }
  /** Is this function given to an element of the browser to be told of an event it has: `<input onChange={(e) => ...}>`? What a library's part calls it with is not known. */
  listens(fn) { const name = /^on([A-Z]\w*?)(Capture)?$/.exec(fn.hears || '')?.[1].toLowerCase(); return EVENTS.has(name === 'doubleclick' ? 'dblclick' : name); }

  /** The part of a request a parameter stands for, or null. */
  asked(x) {
    const { fn, p, path } = x, { mod } = this.r.owners.get(fn), port = this.handlers.get(fn), at = fn.params.filter((q) => !q.self).indexOf(p);
    for (const { n, v } of p.said || []) for (const [lib, parts] of Object.entries(NOTED)) if (parts[n] && this.uses(mod, lib)) return { kind: 'request', part: parts[n], name: v ?? (parts[n] === 'body' || n === 'ModelAttribute' ? this.taken(path, mod.lang) : p.n) };
    const how = port && SERVERS[port.framework]?.request;
    if (how?.at === at) return this.part(path, port.framework);
    const web = NAMED && Object.entries(NAMED).find(([lib, w]) => w.files.test(mod.path) && w.names.includes(fn.name || this.nameOf(fn, mod)) && this.uses(mod, lib, true));
    if (web && at === 0) { const as = web[1].given[path[0]]; return as === 'request' ? this.part(path.slice(1), 'web') : as ? { kind: 'request', part: as, name: this.taken(path.slice(1)) } : null; }
    // what stands in the address is handed over by its name: Flask, Django, FastAPI
    if (port && mod.lang === 'python' && typeof p.n === 'string' && port.route?.includes(`{${p.n}}`)) return { kind: 'request', part: 'param', name: p.n };
    // FastAPI: a parameter of a model of the project is the body, any other one of the query
    if (port?.framework === 'fastapi') {
      if (p.t && [...this.r.type(p.t, this.r.env(fn))].some((y) => y.k === 'inst')) return { kind: 'request', part: 'body', name: this.taken(path) };
      if (typeof p.n === 'string' && !this.library(p.t, fn)) return { kind: 'request', part: 'query', name: p.n };
    }
    const t = this.library(p.t, fn), known = t && isRequest(t);
    return known ? this.part(path, known) : null;
  }
  nameOf(fn, mod) { return mod.binds?.find((b) => b.v?.e?.fn === fn)?.to; }
  /** Has this file, or with `whole` the project, anything of a library? */
  uses(mod, lib, whole = false) { const has = (m) => [...m.imports || [], ...m.wide || [], ...m.stars || []].some((i) => i.from && isOf(i.from, lib)); return has(mod) || (whole && (this.libs ||= new Map()).get(lib)) || (whole && !this.libs.has(lib) && (this.libs.set(lib, this.r.modules().some(has)), this.libs.get(lib))); }

  /** Which part of a request a way of names and calls leads to. */
  part(path, whose) {
    const words = PARTS[whose] || {};
    let part = null, i = 0;
    for (; i < path.length; i++) { const p = typeof path[i] === 'string' && words[path[i]]; if (p && !(part && part !== 'url')) part = p; else if (part && !path[i]?.call) break; else if (path[i]?.call && this.text(path[i])) break; }
    if (!part) return { kind: 'request', part: '*', name: '*' };
    return { kind: 'request', part, name: this.taken(path.slice(i)) };
  }
  /** The name something is taken out by, first of all: `.id`, `.get('id')`; '*' for all of it. */
  taken(path, lang = null) { const first = path[0]?.call ? path[0] : typeof path[0] === 'string' && TAKES.has(path[0]) ? path[1] : null; return (first?.call && this.text(first)) || named(path, lang); }
  /** The text a call is given first. */
  text({ call, frame }, at = 0) { const a = (call.args || call.a || [])[at], l = a ? this.trace.ends(a, frame) : []; return l.length === 1 && l[0].k === 'written' && typeof l[0].e.v === 'string' ? l[0].e.v : null; }

  // ---- libraries
  /** The thing of a library a declared type is, or null. */
  library(t, fn) { if (!t) return null; const l = this.trace.ask(() => this.trace.typed(t, this.trace.home(fn))).filter((y) => y.k === 'outside' && y.from); return l[0] || null; }

  outside(x, e, frame, cx, through) {
    const { lang } = frame.env.mod, put = (end) => this.put(cx, frame, e, through, end), path = x.path.filter((p) => p !== OBJECT);
    const whose = Object.entries(SERVERS).find(([, s]) => s.request?.from && s.request.from === x.from && s.request.name === x.name)?.[0] || isRequest(x);
    if (whose) { put(this.part(path, whose)); return; }
    if (this.setting(x, path, lang, e, frame, cx, through)) return;
    if (x.from && STORES[lang]?.some((l) => isOf(x.from, l))) { put({ kind: 'stored', name: last(path) }); return; }
    const kept = !x.from && GLOBAL.has(x.name) && typeof path[0] === 'string' ? this.leftAt(path[0]) : [];
    if (kept.length) { for (const { e: y, site } of kept) this.from(y, this.trace.frame(site.env()), cx, through, path.slice(1)); return; }
    if (!x.from && PAGE.has(GLOBAL.has(x.name) ? path[0] : x.name)) { put({ kind: 'page', name: named(path) }); return; }
    // what another server answers
    for (let i = 0; i < x.path.length; i++) if (x.path[i]?.call && thingOf({ ...x, path: x.path.slice(0, i) }, lang)?.thing.request) { put({ kind: 'reply', name: last(x.path.slice(i)) }); return; }
    if (!x.from && HERE.has(x.name)) { put({ kind: 'written' }); return; }
    // `new URL(request.url).searchParams.get('page')`
    if (!x.from && x.name === 'URL' && path[0]?.call && path.includes('searchParams')) {
      const inner = { out: new Map(), on: cx.on, left: cx.left };
      for (const a of path[0].call.args || path[0].call.a || []) this.from(a, path[0].frame, inner, through);
      for (const y of inner.out.values()) if (y.kind === 'request' && y.part === 'url') put({ ...this.part(path.slice(1), 'web'), kind: 'request' }); else if (y.kind !== 'written') cx.out.set(`${y.kind} ${y.part || ''} ${y.name || ''} ${y.why || ''}`, y);
      return;
    }
    if (!path.some((p) => p.call)) { put({ kind: 'written' }); return; }   // a constant of the library
    const at = path.findIndex((p) => p.call), copy = path[at], one = COPIES[lang]?.includes([x.name === '*' ? null : x.name, ...path.slice(0, at)].filter(Boolean).join('.')) && (copy.call.args || copy.call.a || []).at(-1);
    if (one) { this.from(one, copy.frame, cx, through, path.slice(at + 1)); return; }
    if (!this.given(path, cx, through)) put({ kind: 'answer', name: [x.from, x.name === '*' ? null : x.name, ...path.filter((p) => typeof p === 'string')].filter(Boolean).join('.') });
  }

  /** What the project itself leaves with everybody under a name: `globalThis.pool = pool`. */
  leftAt(n) {
    if (!this.left) {
      this.left = new Map();
      for (const site of this.r.sites()) for (const s of site.x.stores || []) if (s.to?.o && this.trace.ends(s.to.o, this.trace.frame(site.env())).some((y) => y.k === 'outside' && !y.from && GLOBAL.has(y.name) && !y.path.length)) { if (!this.left.has(s.to.n)) this.left.set(s.to.n, []); this.left.get(s.to.n).push({ e: s.e, site }); }
    }
    return this.left.get(n) || [];
  }

  /** Something read from the surroundings of the program: puts it down and says so. */
  setting(x, path, lang, e, frame, cx, through) {
    const table = SETTINGS[lang]?.[x.from] || (x.from === null ? SETTINGS[lang]?.null : null);
    if (!table) return false;
    const names = [x.name === '*' ? null : x.name, ...path], at = names[0] === null ? names.slice(1) : names;
    for (let i = at.length; i > 0; i--) {
      const how = at.slice(0, i).every((p) => typeof p === 'string') && table[at.slice(0, i).join('.')];
      if (!how) continue;
      const call = at[i]?.call ? at[i] : null;
      if (how.at === undefined) { this.put(cx, frame, e, through, { kind: 'setting', name: named(at.slice(i)) }); return true; }
      if (!call) return false;
      this.put(cx, frame, e, through, { kind: 'setting', name: this.text(call, how.at) ?? '*' });
      const or = how.or === undefined ? null : typeof how.or === 'number' ? (call.call.args || call.call.a)[how.or] : call.call.kw?.[how.or];
      if (or) this.from(or, call.frame, cx, through);
      return true;
    }
    return false;
  }
  /** `@Value("${mail.key:none}")` at a field or a parameter. */
  set(f, frame, e, cx, through) {
    const mod = frame.env.mod, v = (f.said || []).find(({ n, v }) => v !== undefined && Object.entries(SET_BY).some(([lib, names]) => names.includes(n) && this.uses(mod, lib)))?.v, m = v !== undefined && /^\\?\$\{([^:}]+)(:[^}]*)?\}$/.exec(v);
    if (v === undefined) return false;
    this.put(cx, frame, e, through, m ? { kind: 'setting', name: m[1] } : { kind: 'written' });
    if (m?.[2]) this.put(cx, frame, e, through, { kind: 'written' });
    return true;
  }

  // ---- fields
  /** A field of a stored record, or one a note puts a setting into: puts it down and says so. */
  field(e, frame, cx, through, path) {
    const { env } = frame, by = e.k === 'call' && e.f?.k === 'attr' && !e.a?.length ? e.f : e.k === 'attr' ? e : null, own = e.k === 'name' && env.self && !this.near(e.n, env) ? env.self.c : null;
    if (!by && !own) return false;
    // `order.note = text` a few lines before
    const put = by?.o?.k === 'name' && e.k === 'attr' && (env.fn.stores || []).filter((s) => s.to.n === by.n && s.to.o?.k === 'name' && s.to.o.n === by.o.n && s.to.line <= (e.line || Infinity)).at(-1);
    if (put) { this.from(put.e, frame, cx, through, path); return true; }
    const n = by ? by.n : e.n, plain = by && e.k === 'call' && BEANS.has(env.mod.lang) ? n.replace(/^(get|is)(?=[A-Z])/, '').replace(/^./, (c) => (c === n[0] ? c : c.toLowerCase())) : n;
    for (const c of own ? [own] : [...this.r.expr(by.o, env)].filter((v) => v.k === 'inst' && v.c).map((v) => v.c)) {
      const f = (c.fields || []).find((y) => y.n === plain);
      if (!f) continue;
      if (this.set(f, this.trace.frame(this.r.classEnv(c)), e, cx, through)) return true;
      if (by && this.stored(c) && !this.trace.ends(by.o, frame).some((y) => y.k === 'object' && y.made)) { this.put(cx, frame, e, through, { kind: 'stored', name: plain }); return true; }
    }
    return false;
  }
  near(n, env) { for (let x = env; x && x.fn !== x.mod; x = x.up) if (this.r.table(x.fn).get(n)?.length) return true; return false; }
  /** Is this a class of records of a database, by its note or by what it extends? */
  stored(c) {
    const { mod } = this.r.owners.get(c), libs = STORES[mod.lang] || [];
    return (c.said || []).some(({ n }) => RECORDS[n]) && libs.some((l) => this.uses(mod, l)) || libs.some((l) => isOf(this.based(c)?.from || '', l));
  }
}

/** Whose request a thing of a library is, as PARTS has it, or null. (Java imports a class by its whole name.) */
const isRequest = (x) => (x.from ? Object.entries(REQUESTS).filter(([lib]) => isOf(x.from, lib)).flatMap(([, names]) => Object.entries(names)).find(([n]) => n === x.name || x.from.endsWith(`.${n}`))?.[1] || null : null);
/** Languages in which `getName()` is the field name: JavaBeans says so. */
const BEANS = new Set(['java', 'kotlin']);
const isList = (x) => x.k === 'written' && /^(seq|tup)$/.test((x.e.given || x.e).k);
const lineOf = (e) => e?.line || e?.f?.line || e?.o?.line || (Array.isArray(e?.e) ? e.e.map(lineOf).find(Boolean) : lineOfOne(e?.e)) || 0;
const lineOfOne = (e) => (e && typeof e === 'object' ? lineOf(e) : 0);
/** The innermost field behind the first call of a way: `title` of `find().owner.title.trim()`. */
function last(path) { const i = path.findIndex((p) => p.call); return path.findLast((p, j) => j > i && typeof p === 'string' && !path[j + 1]?.call) ?? '*'; }
/** The field a way of names ends in: the first name of it, '*' for all. A getter goes by its field. */
function named(path, lang = null) {
  const n = path.find((p) => typeof p === 'string'), i = path.indexOf(n);
  if (n === undefined) return '*';
  return !path[i + 1]?.call ? n : BEANS.has(lang) && /^(get|is)[A-Z]/.test(n) ? n.replace(/^(get|is)/, '').replace(/^./, (c) => c.toLowerCase()) : '*';
}
