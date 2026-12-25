// The side that answers: every route the project declares, tied to the function that handles it, with what that
// function takes out of the request and what it answers.
import { extractRouteInventory } from '../routes/index.mjs';
import { languageOf } from '../routes/lexical.mjs';
import { normalizeRoutePath, unmatchedRoutePath } from '../routes/route.mjs';
import { piecesOf } from './address.mjs';
import { filedRoutes } from './filed.mjs';
import { bound, holds, inFile, loaded, mentions } from './reach.mjs';
import { Replies } from './replies.mjs';
import { PLAIN_VIEWS, SERVERS, SERVER_MODULES } from './servers.mjs';
import { OBJECT } from './trace.mjs';

const port = (x) => ({
  kind: 'http', side: 'gives', method: x.method, name: x.path.split(/(\{[^{}]*\})/).filter(Boolean).map((p) => (/^\{.*\}$/.test(p) ? { param: p.slice(1, -1) } : p)),
  pieces: piecesOf(x.path), rest: !!x.rest, handler: x.fn, framework: x.framework, route: x.route, symbol: x.handler || '', at: { path: x.file, line: x.line, from: null },
});

export class Served {
  /**
   * @param read (paths) => Map path -> text
   * @param before when only a part of the project is open: { routes, changed }, every route there was at the look at the whole
   *   (as `plain` gives them), and the files that are other ones since
   * @param routers those that are followed by value (routers.mjs)
   */
  constructor(trace, reach, read, shapes, before = null, routers = null) { this.routers = routers; this.before = before; this.mounted = new Map(); this.shapes = shapes; this.unread = []; this.trace = trace; this.r = trace.r; this.reach = reach; this.read = read; }

  /** Every route as a port. */
  all() {
    const filed = filedRoutes(this.r, this.trace).map((x) => ({ ...port({ ...x, route: x.path }), closure: x.closure }));
    if (!this.before) return [...this.declared(this.files()), ...filed];
    // a route stays what it was unless one of the files it goes through is another one now; those are read again, with every
    // file that lays them under an address
    const { routes, changed } = this.before, stale = (x) => changed.has(x.file) || x.through.some((f) => changed.has(f)), again = routes.filter(stale);
    const own = this.declared([...new Set([...again.flatMap((x) => x.through), ...(changed.size ? this.led(changed) : [])])]);
    const id = (file, route) => `${file} ${route}`, here = new Set(filed.map((p) => id(p.at.path, p.route))), kept = routes.filter((x) => !stale(x) && !here.has(id(x.file, x.route))), had = new Set(kept.map((x) => id(x.file, x.route)));
    // whose handler is not here, though it was before: which methods it answers is written where the handler is
    const less = new Map(again.filter((x) => x.handler).map((x) => [id(x.file, x.route), x])), lost = (p) => !p.handler && less.has(id(p.at.path, p.route)) && !changed.has(less.get(id(p.at.path, p.route)).handler);
    return [...kept.map((x) => this.asBefore(x)), ...own.filter((p) => !had.has(id(p.at.path, p.route))).flatMap((p) => (lost(p) ? again.filter((x) => id(x.file, x.route) === id(p.at.path, p.route)).map((x) => this.asBefore(x)) : [p])), ...filed];
  }
  /** Of the files that can declare a route those that are changed, and what these take in: a router can be under an address for the first time. */
  led(changed) {
    const all = this.files(), out = new Set([...changed].filter((p) => all.has(p)));
    for (const p of out) {
      const mod = this.r.mods.get(p), near = (mod?.imports || []).flatMap((i) => this.r.langs[mod.lang].module?.(this.r, i, mod) || []);
      for (const m of [...near, ...(mod?.home ? [mod.home] : [])]) for (const x of m.mods || [m]) if (all.has(x.path)) out.add(x.path);
    }
    return out;
  }
  /** Routes as they are written in these files. */
  declared(files) {
    const groups = new Map(), out = [], valued = this.byValue(files), better = new Set(valued.map((p) => `${p.at.path}:${p.at.line}`));
    for (const path of files) { const l = languageOf(path); if (l) { if (!groups.has(l)) groups.set(l, []); groups.get(l).push(path); } }
    // one language at a time: routers are not handed from one to another, and the tokens of all at once take much memory
    for (const paths of groups.values()) {
      const texts = this.read(paths);
      const { routes, unread, mounted } = extractRouteInventory(paths.filter((p) => texts.get(p) !== undefined).map((path) => ({ path, content: texts.get(path) })));
      this.unread.push(...unread);
      for (const [f, l] of mounted) this.mounted.set(f, l);
      for (const x of routes) if (x.path !== unmatchedRoutePath && !better.has(`${x.file}:${x.line}`)) out.push(port({ ...x, method: x.method === 'ANY' ? null : x.method, fn: this.handler(x), route: x.path }));
    }
    return [...valued, ...out];
  }
  /** Routes whose router was followed from where it is made: these know what the text of a file does not say. */
  byValue(files) {
    const mods = [...files].map((p) => this.r.mods.get(p)).filter((m) => m?.lang === 'go');
    return (this.routers && mods.length ? this.routers.routes(mods) : []).flatMap((x) => { const path = normalizeRoutePath(x.path); return path ? [{ ...port({ ...x, path, route: path }), laid: x.laid }] : []; });
  }

  /** A route as it was; the file its handler is in is only opened when somebody asks what is in it. */
  asBefore(x) {
    const p = { ...port({ ...x, path: x.route, handler: x.symbol, fn: null }), kept: x }, find = () => (x.span ? this.functions(x.handler).find((f) => f.start === x.span[0] && f.end === x.span[1]) || null : null);
    let f;
    return Object.defineProperty(p, 'handler', { enumerable: true, get: () => (f === undefined ? (f = find()) : f) });
  }
  /** A route in plain data, for `before`. */
  plain(p) {
    if (p.kept) return p.kept;
    const f = p.handler, handler = f && this.r.owners.get(f).mod.path;
    return { route: p.route, method: p.method, rest: p.rest, file: p.at.path, line: p.at.line, framework: p.framework, handler, span: f && [f.start, f.end], called: this.called(p), symbol: p.symbol, through: [...new Set([p.at.path, ...p.laid || [], ...this.mounted.get(p.at.path) || [], ...(handler ? this.between(p.at.path, f, handler) : [])])] };
  }
  /** The file and name of what handles a route, '' for a function without one. */
  called(p) { return p.kept ? p.kept.called : p.handler?.name ? `${this.r.owners.get(p.handler).mod.path} ${p.handler.q}` : ''; }
  /** The files that hand a handler on to the file its route is declared in. */
  between(from, f, to) {
    const mod = this.r.mods.get(from), out = new Set([to]);
    if (mod && to !== from) for (const n of new Set([f.name, this.r.owners.get(f).cls?.name].filter(Boolean))) this.follow(mod, n, out);
    return out;
  }

  /** The files a name of a file goes through to where it is written; `rest` is what is taken out of it: `go` of `views.go`. */
  follow(mod, name, out, rest = [], on = new Set()) {
    const key = `${mod.path} ${name}`;
    if (on.has(key)) return;
    on.add(key);
    const named = mod.imports.filter((i) => i.as === name), l = named.length ? named : this.r.table(mod).has(name) ? [] : (mod.stars || []).map((s) => ({ ...s, name }));
    const here = (m) => this.r.mods.get(m.path) === m;
    for (const i of l) {
      const to = (this.r.langs[mod.lang].module?.(this.r, i, mod) || []).filter(here);
      for (const m of to) { out.add(m.path); this.follow(m, i.name === '*' ? name : i.name, out, rest, on); }
      // `from . import views`: the name is a file, and what is taken out of it is what is meant
      if (named.length) for (const v of this.r.imported(i, this.r.env(mod))) if (v.k === 'mod' && here(v.m)) { out.add(v.m.path); if (rest.length) this.follow(v.m, rest[0], out, rest.slice(1), on); }
    }
  }

  /** The files that can declare a route: those with something a server library could have reached. */
  files() {
    const out = new Set(), start = [], is = (lang, from) => SERVER_MODULES[lang].some((m) => from === m || from.startsWith(`${m}.`) || from.startsWith(`${m}/`));
    const calls = [], handed = [];
    for (const site of this.r.sites()) {
      const { x, mod } = site;
      if (!SERVER_MODULES[mod.lang]) { out.add(mod.path); continue; }
      for (const i of [...(x.imports || []), ...(x === mod ? mod.wide || [] : [])]) if (i.from && is(mod.lang, i.from)) { out.add(mod.path); if (i.as) start.push(inFile(mod, i.as)); }
      for (const b of x.binds || []) { const e = behind(b.v?.e); if (e && is(mod.lang, e.from)) { out.add(mod.path); start.push(...bound(b.to).map((n) => inFile(mod, n))); } }
      for (const e of x.refs || []) if (e.call && e.args?.length) calls.push([e, mod, site]);
    }
    const names = this.reach.from(start);
    for (const m of this.r.modules()) if (SERVER_MODULES[m.lang] && (m.imports.some((i) => names.has(inFile(m, i.as))) || m.binds.some((b) => loaded(b.v?.e) && bound(b.to).some((n) => names.has(inFile(m, n)))))) out.add(m.path);
    // `path('orders/', OrderView.as_view())`: the file the view is written in, and those that only hand it on
    for (const [e, mod] of calls) if (out.has(mod.path) && mentions(e, names, mod)) for (const a of e.args) { const l = written(a); if (l.length) handed.push([mod, l]); }
    // (of a part of a project only those that are in it: one file can name a thousand views)
    const follow = () => { for (const [mod, l] of handed) this.follow(mod, l[0], out, l.slice(1)); };
    if (this.before) this.r.quiet(follow); else follow();
    // `routes(app)`: the file the function is from gets the router, under the name of its parameter, and may hand it on
    const given = (e, site) => { const l = []; for (const [f] of this.r.targets(e, site.env())) e.args.forEach((a, i) => { if (holds(a, site.mod).some((n) => names.has(n))) for (const n of bound(f.params?.[i]?.n)) l.push(inFile(this.r.owners.get(f).mod, n)); }); return l; };
    for (let more = true; more;) {
      more = false;
      for (const [e, mod, site] of calls) {
        if (!out.has(mod.path) || !e.args.some((a) => holds(a, mod).some((n) => names.has(n)))) continue;
        const fresh = (this.before ? this.r.quiet(() => given(e, site)) : given(e, site)).filter((n) => !names.has(n));
        if (fresh.length) { more = true; for (const n of this.reach.from(fresh)) names.add(n); }
        const name = e.k === 'name' ? e.n : e.o?.n, l = this.r.table(mod).get(name) || [];
        for (const s of l) { const i = s.k === 'import' ? s.i : s.e?.from ? s.e : null; for (const m of i ? this.r.langs[mod.lang].module(this.r, i, mod) : []) if (m.path && !out.has(m.path)) { out.add(m.path); more = true; } }
      }
    }
    return out;
  }

  /** The function of the graph that handles a route: the one on the lines the reader names. */
  handler(x) {
    const m = /^(.+):(\d+)-(\d+)$/.exec(x.handlerRef || '');
    if (!m) return null;
    const [, path, a, b] = m, start = +a, end = +b;
    let best = null;
    for (const f of this.functions(path)) if (f.start <= start && f.end >= end && (!best || f.end - f.start < best.end - best.start)) best = f;
    return best || this.functions(path).filter((f) => f.start >= start && f.end <= end).sort((f, g) => (g.end - g.start) - (f.end - f.start))[0] || null;
  }
  functions(path) {
    this.byFile ||= new Map();
    if (!this.byFile.has(path)) this.byFile.set(path, [...new Set(this.r.sitesOf(path).map((s) => s.x))].filter((x) => x.params));
    return this.byFile.get(path);
  }

  /** What a handler takes out of the request, for one method: a shape, or null when this framework is not in the table. */
  takes(port, method = port.method) {
    const how = SERVERS[port.framework]?.request, f = port.handler;
    if (!how || !f) return null;
    const mark = how.from ? how : asked(SERVERS[port.framework]), steps = new Set(how.body.flat());
    const mine = (x) => x.k === 'outside' && x.from === mark.from && x.name === mark.name, path = (x) => (x.path[0] === OBJECT ? x.path.slice(1) : x.path);
    return this.shapes.taken(this.enter(port, f, method), {
      is: (x) => mine(x) && how.body.some((b) => way(path(x), b)),
      holds: (x) => mine(x) && how.body.some((b) => path(x).length < b.length && way(path(x), b.slice(0, path(x).length))),
      other: (n) => steps.has(n) || how.beside.includes(n),
    });
  }

  /** What a handler answers, over every answer it gives. */
  answers(port, method = port.method) {
    const how = SERVERS[port.framework], f = port.handler;
    if (!how || !f || (!how.answers && !how.gives && !how.text)) return null;
    const { lang } = this.r.owners.get(f).mod, ends = [], frame = this.enter(port, f, method);
    if (how.answers) this.sent(frame, how.answers, ends, new Set());
    if (how.text) ends.push(...(this.replies ||= new Replies(this.trace, this.shapes, how.text)).of(frame));
    if (how.gives) for (const e of f.returns || []) ends.push(...this.shapes.behind(e, frame).flatMap((x) => this.unwrapped(x, how, lang)));
    const said = ends.filter((x) => !(x.k === 'outside' && x.from === ANSWER.from));   // `return res.json(...)`
    return said.length ? this.shapes.of(said) : null;
  }
  /** `Response({...}, status=200)`, `jsonify({...})`, `({...}, 200)`: what is in it. */
  unwrapped(x, how, lang) {
    const { trace, shapes } = this, c = x.k === 'outside' && x.path.at(-1)?.call ? x.path.at(-1) : null;
    const name = c && [x.name, ...x.path.slice(0, -1).map((p) => (p.call ? '()' : p))].filter((p) => p !== '*' && p !== OBJECT).join('.');
    if (c && how.wraps?.[x.from]?.includes(name)) {
      const e = (c.call.args || c.call.a)[0] || c.call.kw?.data;
      return e ? shapes.behind(e, c.frame).flatMap((y) => this.unwrapped(y, how, lang)) : [];   // no content
    }
    return x.k === 'written' && x.e.k === 'tup' ? trace.ends(x.e.e[0], x.frame).flatMap((y) => this.unwrapped(y, how, lang)) : [x];
  }

  /** The first arguments of every call that sends an answer, in a function and in those that are handed the answer. */
  sent(frame, how, ends, seen) {
    const { trace, r } = this, fn = frame.env.fn;
    if (seen.has(fn)) return;
    seen.add(fn);
    const is = (x) => x.k === 'outside' && x.from === ANSWER.from && x.name === ANSWER.name;
    const visit = (x, at) => {
      for (const e of x.refs || []) {
        if (!e.call || !e.args) continue;
        for (const y of trace.ends(e, at)) if (is(y) && how.calls.includes(y.path.at(-1)) && y.path.slice(0, -1).every((p) => p.call || how.same.includes(p))) ends.push(...this.shapes.behind(e.args[0], at));
        if ([...e.args, ...Object.values(e.kw || {})].some((a) => a && a.k !== 'fn' && trace.ends(a, at).some((y) => is(y) && !y.path.length))) {
          const to = trace.into(e, at);
          if (!to.length) ends.push({ k: 'unknown' });   // somebody we cannot see may answer
          for (const { frame: inner } of to) this.sent(inner, how, ends, seen);
        }
      }
      for (const f of [...(x.lambdas || []), ...(x.fns || [])]) visit(f, trace.outer(at, r.env(f)));
    };
    visit(fn, frame);
  }

  /**
   * Can a route's handler answer a method it does not declare? A class can have it from a parent: one of the project is
   * looked at, one from outside counts as unknown unless the table says it brings none.
   */
  mayAnswer(port, method) {
    const cls = port.handler && this.r.owners.get(port.handler).cls;
    if (!cls) return !port.handler;
    return this.r.line(this.r.inst(cls)).some(({ c }) => (c.fns || []).some((f) => f.name === method.toLowerCase()) || (c.bases || []).some((t) => {
      const at = this.trace.frame(this.r.classEnv(c));
      return !this.trace.ask(() => this.trace.typed(t, at)).every((x) => x.k === 'object' || (x.k === 'outside' && PLAIN_VIEWS[x.from]?.includes(x.name)));
    }));
  }

  /** A handler as its framework calls it. */
  enter(port, f, method) {
    const how = SERVERS[port.framework], params = f.params.filter((p) => !p.self), args = new Map(port.closure?.args || []);
    if (how.answers && params[how.answers.at]) args.set(params[how.answers.at], { end: ANSWER });
    if (how.request?.at !== undefined && params[how.request.at]) args.set(params[how.request.at], { end: { ...asked(how), ...(method ? { fixed: { method: (this.said ||= new Map()).get(method) || (this.said.set(method, { k: 'lit', t: 'string', v: method }), this.said.get(method)) } } : {}) } });
    return this.trace.frame(this.r.env(f), args);
  }
}

const REQUEST = { k: 'outside', from: 'the framework', name: 'request', path: [] }, ANSWER = { k: 'outside', from: 'the framework', name: 'answer', path: [] };
/** Where one parameter is both, it is the one that answers. */
const asked = (how) => (how.answers?.at === how.request.at ? ANSWER : REQUEST);

/** Does a path of names and calls go this way? */
export const way = (path, names) => path.length === names.length && names.every((n, i) => (n === '()' ? !!path[i].call : path[i] === n));
/** The names an argument is written with: `views`, `OrderView`, `as_view` of `views.OrderView.as_view()`. */
/** The library a value begins with: `require('express')`, and `require('express').Router()`. */
const behind = (e) => { for (let x = e; x; x = x.k === 'attr' ? x.o : x.k === 'call' ? x.f : null) if (loaded(x)) return loaded(x); return null; };
const written = (e) => { const l = []; for (let x = e; x; x = x.k === 'attr' ? x.o : x.k === 'call' ? x.f : null) if (x.k === 'name') return [x.n, ...l]; else if (x.k === 'attr') l.unshift(x.n); return []; };
