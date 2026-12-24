// The side that asks: every request the project makes with a library that the table knows.
//
// A request is found where the library is called. When its address is an argument of the function around it, the
// address is written by whoever calls that function, so the port belongs there: `api.post('/orders', order)` is one,
// however many wrappers lie between it and `fetch`.
import { isTest } from '../kinds.mjs';
import { REST } from '../units.mjs';
import { fits, join as address, mirrors, urlOf } from './address.mjs';
import { EVERYWHERE, LIBRARIES, SURROUNDINGS } from './libraries.mjs';
import { Hands } from './hands.mjs';
import { bound, holds, inFile, loaded, mentions } from './reach.mjs';
import { WAYS, closed, fixed, texts, upTo } from './text.mjs';
import { OBJECT } from './trace.mjs';

/** Where the path of an address ends. */
const QUERY = /[?#&]/;

/** The functions of the libraries that give a client, not an answer. */
const MAKERS = new Set();
const makers = (has, seen = new Set()) => { for (const [n, t] of Object.entries(has || {})) if (!seen.has(t)) { seen.add(t); if (t.makes) { MAKERS.add(n); makers(t.makes.has, seen); } makers(t.has, seen); } };
for (const l of Object.values(LIBRARIES)) for (const x of Object.values(l)) makers(x);

const FAR = 6;   // wrappers around wrappers that are followed

const inLibrary = (lib, name) => lib[name] ?? (name === '*' ? lib.default : lib.default?.has?.[name]);

/** What the table says a value from outside is: { thing, bases: [{ at, call, frame }] }, or null. */
export function thingOf(end, lang) {
  if (end.k !== 'outside') return null;
  let { name, path } = end;
  if (!end.from) while (EVERYWHERE[lang]?.includes(name) && typeof path[0] === 'string' && path[0] !== OBJECT) { name = path[0]; path = path.slice(1); }
  const lib = end.from ? LIBRARIES[lang]?.[end.from] : null;
  let thing = end.from ? lib && inLibrary(lib, name) : SURROUNDINGS[lang]?.[name];
  const bases = [];
  for (const p of path) {
    if (!thing) return null;
    if (p === OBJECT) continue;
    if (p.call) { if (!thing.makes) return null; if (thing.base) bases.push({ at: thing.base, call: p.call, frame: p.frame }); thing = thing.makes; } else thing = thing.has?.[p] ?? (name === '*' ? lib?.[p] : null);
  }
  return thing ? { thing, bases } : null;
}

/** The expression a table entry names in a call: '0', '1.body', 'kw.json'. */
function pick(call, at) {
  const kept = (call.picks ||= new Map());
  if (kept.has(at)) return kept.get(at);
  const [first, ...rest] = at.split('.'), args = call.args || call.a || [];
  let e = first === 'kw' ? call.kw?.[rest.shift()] : args.rest ? null : args[+first];
  if (e) for (const n of rest) e = { k: 'attr', o: e, n };
  kept.set(at, e || null);
  return e || null;
}
/** `options.method` of an argument, as an expression. */
export function within(e, path) {
  const kept = (e.within ||= new Map()), key = path.join('.');
  if (!kept.has(key)) kept.set(key, path.reduce((o, n) => (typeof n === 'number' ? { k: 'sub', o, i: n } : { k: 'attr', o, n }), e));
  return kept.get(key);
}
const list = (x) => (x === undefined ? [] : [x].flat());

export class Callers {
  /**
   * @param known who calls a function, from an earlier look: { users(fn) => Map path -> { calls: lines, others }, changed } where `changed` files
   *   are asked again; null when nobody looked
   * @param part only the files that are open count
   */
  constructor(trace, reach, known = null, part = false) { this.known = known; this.part = part; this.trace = trace; this.r = trace.r; this.reach = reach; this.hands = new Hands(trace, reach, pick); this.calls = new Map(); this.shown = new Map(); }

  /** Every request: [{ method, name, chain, thing }]. `gives`: the routes of the project. */
  all(gives = []) {
    const out = [], names = this.names();
    this.gives = gives;
    this.sets = this.settings();
    for (const site of this.r.sites()) for (const e of site.x.refs || []) {
      if (!e.call || !e.args || !LIBRARIES[site.mod.lang] || !mentions(e, names, site.mod)) continue;
      const lang = site.mod.lang, seen = new Set();
      for (const end of this.trace.ends(e, this.trace.frame(site.env()))) {
        const got = thingOf(end, lang);
        if (!got?.thing.request || seen.has(got.thing)) continue;
        seen.add(got.thing);
        out.push(...this.lift([{ e, site }], got));
      }
    }
    return out;
  }

  /**
   * One request at the place that decides its address. `chain` leads to the library: the outermost call first.
   */
  lift(chain, got, own = this.read(chain, got)) {
    const fn = this.owner(chain, own);
    // an address that a route serves as it is written needs nobody to complete it: what is open are values in it
    const open = fn && chain.length <= FAR && own.some((p) => p.open.some((q) => fn.params.includes(q))) && !own.some((p) => p.url.path && p.method && this.gives.some((g) => mirrors(p.url.path, g.pieces)));
    if (!open) return own;
    const better = [], least = Math.min(...own.map((p) => fixed(p.name))), known = own.every((p) => p.method);
    let left = false;
    for (const { e, site, by } of this.callsOf(fn)) {
      if (chain.some((c) => c.e === e)) continue;
      const link = { e, site, into: fn, by }, l = this.lift([link, ...chain], got, this.derive(own, link, fn) || undefined).filter((p) => fixed(p.name) > least || (!known && p.method && fixed(p.name)));
      if (l.length) better.push(...l); else left = true;
    }
    return left || !better.length ? [...better, ...own] : better;
  }

  /** The function whose callers can fill the holes: the one around the request, or one written into it that a library calls. */
  owner(chain, own) {
    const fn = around(chain[0].site), holes = own.flatMap((p) => [...p.name, ...(p.says || [])]).filter((x) => x.param);
    if (fn && holes.some((x) => fn.params.includes(x.param))) return fn;
    return holes.find((x) => x.fn !== fn && x.fn.params && this.hands.of(x.fn).length)?.fn || fn;
  }

  /** The calls of a function of the project. A method called `get` is written everywhere: only where an object of its class can have got to is looked at. */
  callsOf(fn) {
    if (this.calls.has(fn)) return this.calls.get(fn);
    return this.keep(fn, this.known ? this.calledAt(fn) : this.search(fn));
  }
  /** Where a function is a part of a page: `<Row order={order} />`. */
  shownAt(fn) { this.callsOf(fn); return this.shown.get(fn); }
  /** The calls of a function by what was kept: the lines are known, the expressions are looked up there. */
  calledAt(fn) {
    const { r } = this, { users, changed } = this.known, out = [];
    for (const [path, { calls, others }] of users(fn)) {
      if (changed.has(path) || isTest(path) || (this.part && !r.mods.has(path))) continue;
      if (others) out.push({ call: false });   // it is handed on there: see `written`
      const at = new Map([...calls].map((line) => [line, []]));
      if (at.size) for (const site of r.sitesOf(path)) for (const e of site.x.refs || []) if (e.call && (e.args || e.props)) at.get(e.line)?.push({ e, site, call: true });
      for (const l of at.values()) {
        const sure = l.filter(({ e, site }) => r.targets(e, site.env()).has(fn)), named = sure.length ? sure : l.filter(({ e }) => e.n === fn.name);
        out.push(...(named.length ? named : l.length === 1 ? l : []));
      }
    }
    return [...out, ...(changed.size ? this.search(fn, changed) : [])];
  }
  /** The same by looking for it, in some files or all. */
  search(fn, only = null) {
    const { r } = this, { cls, mod } = r.owners.get(fn), called = this.reach.from([inFile(mod, fn.name), `.${fn.name}`]);
    const named = (site, e) => holds(e, site.mod).some((n) => called.has(n));
    let where = named;
    if (cls) {
      // also where it goes by the name of what it extends or implements
      const family = [...new Set([...r.line(r.inst(cls)).map((v) => v.c), ...r.heirs(cls)])], names = this.reach.from(family.flatMap((c) => { const m = r.owners.get(c).mod, n = inFile(m, c.name); return [n, `${n}()`, `.${c.name}`]; }));
      const own = (site) => { const s = r.env(site.x.refs ? site.x : site.mod).self; return s && family.includes(s.c); };
      where = (site, e) => named(site, e) && (site.mod === mod || e.k !== 'attr' || mentions(e.o, names, site.mod) || e.o?.k === 'super' || own(site));
    }
    return fn.name ? r.users(fn, Infinity, only ? (site, e) => only.has(site.mod.path) && where(site, e) : where).refs : [];
  }
  keep(fn, refs) {
    const out = [...refs.filter((x) => x.call && x.e.args), ...this.hands.of(fn)];
    this.calls.set(fn, out);
    this.shown.set(fn, refs.filter((x) => x.call && x.e.props && !x.e.args));
    if (!out.length && refs.length) out.push(...this.written(fn));
    return out;
  }

  /** Nobody calls it by its name: the calls that write an object for the type it asks for stand in for its own. */
  written(fn) {
    const { params } = fn, at = params.findIndex((p) => p.t?.k === 't');
    if (at < 0) return [];
    return this.hands.byType(fn, params[at]).flatMap(({ f, q }) => (f.name ? this.callsOf(f) : [])
      .filter(({ e }) => e.args[f.params.filter((p) => !p.self).indexOf(q)]?.k === 'obj')
      .map(({ e, site }) => ({ e: { ...e, for: e, args: params.map((p, i) => (i === at ? e.args[f.params.filter((x) => !x.self).indexOf(q)] : null)) }, site, by: 'type' })));
  }

  /** The frame of the innermost call, with every call before it on the way. */
  frame(chain) {
    let frame = null;
    chain.forEach(({ site }, i) => {
      const env = site.env();
      if (!i) { frame = this.trace.frame(env); return; }
      const { e } = chain[i - 1], fn = chain[i - 1].into || around(site);
      const self = e.k === 'attr' ? this.trace.ends(e.o, frame).find((x) => x.k === 'object') : null;
      frame = this.trace.outer(this.trace.enter(fn, e, frame, self), env);
    });
    return frame;
  }

  /** A request as seen from the start of its chain, once for every address it can have. */
  read(chain, got) { return this.through(chain, [], () => this.readAll(chain, got)); }
  /** Requests with the pieces of code that decide what they are. */
  through(chain, before, work) {
    const { trace } = this, [ports, units] = trace.watch(() => { for (const { site, into } of chain) { for (const x of [site.from, into]) if (x) trace.noteCode(x); if (!site.from) trace.note(site.mod, REST); } return work(); });
    for (const u of before) units.add(u);
    for (const p of ports || []) p.units = units;
    return ports;
  }
  readAll(chain, got) {
    const { e, site } = chain.at(-1), { thing, bases } = got, { request } = thing, frame = this.frame(chain);
    let twice = false;
    // every place the table names is looked at; the one where something is written counts
    const say = (at, call = e, f = frame) => {
      let best = [], open = 0;
      for (const a of list(at)) {
        const x = pick(call, a), t = x ? texts(this.trace, x, f, QUERY) : [];
        if (t.flat().some((p) => p.param)) open++;
        const most = (l) => Math.max(-1, ...l.map(fixed));
        if (most(t) > most(best)) best = t;
      }
      if (open > 1) twice = true;
      return best.map((t) => closed(t.map((p) => (typeof p === 'string' ? p.replace(/\?$/, '') : p))));
    };
    const urls = say(request.url), methods = request.method ? say(request.method) : [];
    const starts = [...list(request.base).length ? say(request.base) : [], ...bases.flatMap((b) => say(b.at, b.call, b.frame)), ...this.sets.get(thing) || []];
    const all = (urls.length ? urls : [[{}]]).flatMap((url) => (starts.length ? starts : [[]]).flatMap((base) => (methods.length ? methods : [null]).map((method) => ({ name: address(base, url), method }))));
    return this.ports(all, twice, chain, got);
  }

  /**
   * The same request seen from a call of the function around it: what the call gives fills the holes, and what the object
   * it is called on was made with. null when the whole way has to be read again: an argument that can stand in two places.
   */
  derive(own, link, fn) { return this.through([link, ...own[0].chain], own[0].units, () => this.derived(own, link, fn)); }
  derived(own, link, fn) {
    const { e, site } = link;
    const holes = new Set(own.flatMap((p) => [...p.name, ...(p.says || [])]).flatMap((x) => x.param || []));
    if (own[0].twice) return null;
    const frame = this.trace.frame(site.env()), { args } = this.trace.enter(fn, e, frame), ctor = [...holes].find((q) => !fn.params.includes(q)) && own.flatMap((p) => [...p.name, ...(p.says || [])]).find((x) => x.param && !fn.params.includes(x.param)).fn;
    if (ctor) {
      if (!ctor.is?.ctor || [...holes].some((q) => !fn.params.includes(q) && !ctor.params.includes(q))) return null;
      const made = e.k === 'attr' && e.o?.k !== 'this' ? this.trace.ends(e.o, frame).find((x) => x.k === 'object' && x.made)?.made : null;
      if (made) for (const [q, given] of this.trace.enter(ctor, made.e, made.frame).args) if (ctor.params.includes(q)) args.set(q, given);
    }
    const filled = new Map();
    const fill = (hole) => {
      const key = `${this.r.id(hole.param)}.${hole.path.join('.')}`, given = args.get(hole.param);
      if (!given) return [[hole]];   // of the object, and who made that is not seen from here
      if (!filled.has(key)) filled.set(key, !given.e ? (given.e === undefined ? [] : [[{}]]) : hole.path.some((x) => x.call) ? [[{}]] : texts(this.trace, within(given.e, hole.path), given.frame, QUERY));
      return filled.get(key);
    };
    const put = (text) => { let l = [[]]; for (const x of text) l = l.flatMap((a) => (x.param ? fill(x) : [[x]]).map((b) => [...a, ...b])); return l.slice(0, WAYS).map((t) => closed(upTo(closed(t), QUERY).map((x) => (typeof x === 'string' ? x.replace(/\?$/, '') : x)))); };
    let all = own.flatMap((p) => { const says = p.says && put(p.says); return put(p.name).flatMap((name) => (says?.length ? says : [null]).map((method) => ({ name, method, dropped: !!p.says && !says.length }))); });
    // `options.method || 'GET'` is one method for this call, though it is two for the function
    const said = list(own[0].got.thing.request.method), several = new Set(own.map((p) => p.method)).size > 1;
    if (several && said.length) {
      const chain = [link, ...own[0].chain], inner = chain.at(-1).e, at = this.frame(chain), sure = said.map((a) => pick(inner, a)).filter(Boolean).flatMap((x) => texts(this.trace, x, at));
      if (sure.length) all = all.flatMap(({ name }) => sure.map((method) => ({ name, method })));
    }
    // a way that takes its method from an argument this call leaves out is not one it goes
    const left = all.some((x) => !x.dropped) ? all.filter((x) => !x.dropped) : all;
    if (!left.length) return null;
    return this.ports(left, false, [link, ...own[0].chain], own[0].got);
  }

  /** Requests from their addresses and methods, each once: the same path behind another unknown start is the same address. */
  ports(all, twice, chain, got) {
    const out = [], once = new Map(), self = this;
    for (const { name, method: says } of all) {
      const method = !says ? got.thing.request.verb || null : says.length === 1 && typeof says[0] === 'string' ? says[0].toUpperCase() : null, to = urlOf(name), key = JSON.stringify([method, to.host, to.start.length > 0, to.glued, to.path?.map((p) => p.map((x) => (typeof x === 'string' ? x : 0))) ?? name.length]);
      const had = once.get(key), open = [...new Set([...name, ...(says || [])].flatMap((x) => x.param || []))];
      if (had && (had.open.length || !open.length)) continue;   // of two that look the same, the one a caller can fill
      if (had) out.splice(out.indexOf(had), 1);
      const port = { kind: 'http', side: 'takes', ways: out, method, says, name, url: to, twice, open, chain, got, get frame() { return (chain.frame ||= self.frame(chain)); }, at: { path: chain[0].site.mod.path, line: chain[0].e.line, from: chain[0].site } };
      once.set(key, port);
      out.push(port);
    }
    return out;
  }

  /** `axios.defaults.baseURL = '/api'`, wherever it is written: it counts for every request. */
  settings() {
    const out = new Map(), things = new Set(Object.values(LIBRARIES).flatMap((l) => Object.values(l).flatMap((x) => Object.values(x))).filter((t) => t.sets?.base));
    for (const thing of things) {
      const [on, field] = thing.sets.base;
      for (const site of this.r.sites()) for (const b of site.x.stores || []) if (b.to.n === field && b.to.o?.n === on) {
        const frame = this.trace.frame(site.env());
        if (!this.trace.ends(b.to.o.o, frame).some((x) => thingOf(x, site.mod.lang)?.thing === thing)) continue;
        for (const t of [thing, ...Object.values(thing.has || {})]) out.set(t, [...out.get(t) || [], ...texts(this.trace, b.e, frame)]);
      }
    }
    return out;
  }

  /** Libraries the table does not know that are given an address this project serves: [{ library, name, path, line }]. */
  unknown(gives) {
    const out = [], declared = new Set(gives.map((g) => `${g.at.path}:${g.at.line}`));
    for (const site of this.r.sites()) for (const e of site.x.refs || []) {
      const a = e.call && e.args?.[0], head = a?.v ?? (typeof a?.p?.[0] === 'string' ? a.p[0] : '');
      if (head[0] !== '/' || declared.has(`${site.mod.path}:${e.line}`)) continue;
      let root = e;
      while (root.k !== 'name' && (root.o || root.f)) root = root.o || root.f;
      if (!this.r.table(site.mod).get(root.n)?.some((s) => s.k === 'import' || loaded(s.e))) continue;
      const frame = this.trace.frame(site.env()), { path } = urlOf(a.v !== undefined ? [a.v] : a.p.map((p) => (typeof p === 'string' ? p : {})));
      if (!path?.length || !gives.some((g) => g.pieces.some((p) => p !== null) && fits(path, g.pieces, g.rest) === 'same')) continue;
      const from = this.trace.ends(e, frame).find((x) => x.k === 'outside' && x.from && !thingOf(x, site.mod.lang));
      if (from) out.push({ library: from.from, name: [from.name, ...from.path].filter((p) => typeof p === 'string' && p !== OBJECT && p !== '*').join('.'), path: site.mod.path, line: e.line });
    }
    return out;
  }

  /** The names a library could have reached in this project: only calls that write one are followed. */
  names() {
    const start = [];
    for (const { x, mod } of this.r.sites()) {
      const known = LIBRARIES[mod.lang];
      if (!known) continue;
      if (x === mod) for (const n of Object.keys(SURROUNDINGS[mod.lang] || {})) start.push(inFile(mod, n), `.${n}`);
      for (const i of x.imports || []) if (known[i.from] && (i.name === '*' || i.name === 'default' || inLibrary(known[i.from], i.name))) start.push(inFile(mod, i.as));
      for (const b of x.binds || []) if (known[loaded(b.v?.e)?.from]) start.push(...bound(b.to).map((n) => inFile(mod, n)));
    }
    return this.reach.from(start, (n) => MAKERS.has(n));
  }
}

/** The function a place is in, that others can call: not one written into an argument. */
export function around(site) { return site.from && site.from.params ? site.from : null; }
