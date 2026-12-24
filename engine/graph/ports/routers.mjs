// Routes that a program puts together while it starts, followed by value: a router is a value like any other. It is made by
// a library, gets a part of the address with every group and every sub-router, is kept in a variable or in a field, and is
// handed to functions. So the address of a route is written along the way from where its router was made.
//
//   api.BaseRoutes.Users = api.BaseRoutes.APIRoot.PathPrefix("/users").Subrouter()
//   api.BaseRoutes.Users.Handle("/{id}", api.SessionRequired(getUser)).Methods("GET")
//
// Nothing is guessed from a name: a route whose router's way is not known all along is not one of these.
import { ROUTERS } from './servers.mjs';
import { texts } from './text.mjs';
import { OBJECT } from './trace.mjs';

const FAR = 12;       // values handed on to each other before a router is given up
const VERBS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'CONNECT', 'TRACE']);
const argsOf = (call) => call.args || call.a || [];
const last = (n) => n.slice(n.lastIndexOf('.') + 1);

export class Routers {
  /** @param callsOf (function) => [{ e, site }]: who calls it */
  constructor(trace, callsOf) { this.trace = trace; this.r = trace.r; this.callsOf = callsOf; this.mounts = null; this.asked = new Map(); }

  /** The answer to a question about a field or a parameter, found once. Two that are given to each other add nothing to each other. */
  once(of, name, work) {
    if (!this.asked.has(of)) this.asked.set(of, new Map());
    const kept = this.asked.get(of);
    if (!kept.has(name)) { kept.set(name, []); kept.set(name, work()); }
    return kept.get(name);
  }

  /** What a library is called here: `github.com/go-chi/chi/v5` is chi. */
  table(from) { return from ? ROUTERS.go[from.replace(/\/v\d+$/, '')] || null : null; }

  /** The routes these files declare: [{ method, path, file, line, fn, framework, handler, laid }]. */
  routes(mods) {
    const out = [];
    for (const mod of mods) {
      if (mod.lang !== 'go') continue;
      for (const { chain, line } of this.ends(mod)) {
        const at = this.fold(chain);
        // (what answers may be another router: that one's routes are told where they are written)
        if (!at?.handler || this.child(at.handler).length) continue;
        const path = this.under(chain).map((p) => (chain.table.loose && p && at.path === '/' ? p : p + at.path));
        const methods = at.methods?.length ? at.methods : [null], fn = this.handler(at.handler.e, at.handler.frame);
        for (const p of path) for (const method of methods) out.push({ method, path: p || '/', file: mod.path, line: at.line ?? line, fn, framework: chain.table.framework, handler: fn?.q || '', laid: [...chain.files] });
      }
    }
    return out;
  }

  /** Every chain of calls on a router that ends in a file, the outermost call of each: `r.HandleFunc(...).Methods(...)` is one. */
  * ends(mod) {
    for (const site of this.r.sitesOf(mod.path)) {
      const refs = site.x.refs || [], inner = new Set(refs.filter((e) => e.o?.k === 'call').map((e) => e.o.f));
      for (const e of refs) if (e.call && e.args && e.k === 'attr' && NAMES.has(e.n) && !inner.has(e)) {
        const frame = this.trace.frame(site.env());
        for (const chain of this.chains(e, frame)) yield { chain: { ...chain, steps: [...chain.steps, { call: e, frame }], files: new Set([...chain.files, mod.path]) }, line: e.line };
      }
    }
  }

  /** The ways to what an expression is, when it is a router or something on one: [{ table, root, steps, files }]. */
  chains(e, frame, deep = 0) { return this.trace.ends(e, frame).flatMap((x) => this.way(x, deep)); }
  way(x, deep) {
    if (deep > FAR) return [];
    if (x.k === 'param') return this.given(x, deep);
    const table = x.k === 'outside' && this.table(x.from);
    if (!table) return [];
    const path = x.name === '*' ? x.path : [x.name, ...x.path];
    if (path[1] !== OBJECT) {
      if (!table.make.includes(path[0])) return table.itself?.includes(path[0]) ? [{ table, root: table, steps: path, files: new Set() }] : [];
      return path[1]?.call ? [{ table, root: path[1].call, steps: path.slice(2), files: new Set([path[1].frame.env.mod.path]) }] : [];
    }
    if (!x.field) return [];
    const ways = this.once(x.field.c, x.field.n, () => alike(this.kept(x.field.c, x.field.n).flatMap(({ e, frame }) => this.chains(e, frame, deep + 1))));
    return ways.map((w) => ({ ...w, steps: [...w.steps, ...path.slice(2)], files: new Set([...w.files, this.r.owners.get(x.field.c)?.mod.path].filter(Boolean)) }));
  }
  /** What a parameter is: `r.Route("/x", func(r chi.Router) { ... })` gets a router under /x, any other function what its callers put in. */
  given(x, deep) {
    const { trace, r } = this, { arg } = x.fn, more = (l) => l.map((w) => ({ ...w, steps: [...w.steps, ...x.path] }));
    if (arg && arg.call.f?.k === 'attr') {
      const outer = trace.frame(r.env(x.fn).up || r.env(r.owners.get(x.fn).mod));
      return more(this.once(x.fn, x.p, () => this.chains(arg.call.f, outer, deep + 1).map((w) => ({ ...w, steps: [...w.steps, { call: arg.call, frame: outer }] }))));
    }
    return more(this.once(x.fn, x.p, () => alike(this.callsOf(x.fn).flatMap(({ e, site }) => { const got = trace.enter(x.fn, e, trace.frame(site.env())).args?.get(x.p); return got?.e ? this.chains(got.e, got.frame, deep + 1) : []; }))));
  }
  /** Everything a field of a class is ever set to: `s.router = ...`, `&Server{router: ...}`. */
  kept(c, n) {
    if (!this.stores) {
      this.stores = new Map(); this.made = new Map();
      const put = (m, k, x) => { if (!m.has(k)) m.set(k, []); m.get(k).push(x); };
      for (const site of this.r.sites()) if (site.mod.lang === 'go') {
        for (const s of site.x.stores || []) put(this.stores, s.to.n, { o: s.to.o, e: s.e, site });
        const seen = new Set(), walk = (v) => { if (!v || typeof v !== 'object' || seen.has(v) || v.q !== undefined || v instanceof Map) return; seen.add(v); if (v.k === 'cast' && v.t?.n && v.given?.keys) put(this.made, last(v.t.n), { e: v, site }); for (const k in v) walk(v[k]); };
        for (const part of [site.x.binds, site.x.returns, site.x.refs, site.x.stores, site.x.fields]) walk(part);
      }
    }
    const env = (s) => s.env(), is = (vals) => [...vals].some((v) => v.k === 'inst' && v.c === c), frame = (s) => this.trace.frame(env(s));
    return [
      ...(this.stores.get(n) || []).filter((s) => is(this.r.expr(s.o, env(s.site)))).map((s) => ({ e: s.e, frame: frame(s.site) })),
      ...(this.made.get(c.name) || []).flatMap((m) => { const { keys, fields, e } = m.e.given, i = keys.includes(n) ? keys.indexOf(n) : fields?.[n]; return i !== undefined && is(this.r.type(m.e.t, env(m.site))) ? [{ e: e[i], frame: frame(m.site) }] : []; }),
    ];
  }

  /** What the calls on the way add up to: { path, methods, handler, line }, or null when one of them is not known. */
  fold({ table, steps }) {
    const out = { path: '', methods: null, handler: null, line: null };
    for (let i = 0; i < steps.length; i++) {
      const n = steps[i], next = steps[i + 1];
      if (typeof n !== 'string' || !next?.call) return null;
      i++;
      const args = argsOf(next.call), text = (at) => this.text(args[at], next.frame), how = table.calls[n];
      if (!how) return null;
      if (how.path !== undefined) {
        let t = text(how.path);
        // `router.PathPrefix(settings.subpath)`: a start that comes from the settings is the same for every route of this server
        if (t === null && !out.path && how.group) t = '';
        if (t === null) return null;
        const typed = how.typed && /^([A-Z]+)\s+(.*)$/.exec(t);
        if (typed) { out.methods = [typed[1]]; t = typed[2]; }
        out.path += t;
      }
      if (how.method) out.methods = how.method === true ? null : [how.method];
      const said = how.methodAt !== undefined ? [args[how.methodAt]] : how.methods ? args : null;
      if (said) { out.methods = said.flatMap((a) => this.verbs(a, next.frame)); if (!out.methods.length) return null; }
      if (how.handler !== undefined) { out.handler = { e: args.at(how.handler), frame: next.frame }; out.line = next.call.line ?? next.call.f?.line ?? null; }
    }
    return out;
  }
  text(e, frame) { const l = e ? texts(this.trace, e, frame) : [], t = l.length === 1 && l[0].every((p) => typeof p === 'string') ? l[0].join('') : null; return t; }
  verbs(e, frame) {
    return this.trace.ends(e, frame).flatMap((x) => {
      if (x.k === 'written') { const t = this.text(e, frame); return t && VERBS.has(t.toUpperCase()) ? [t.toUpperCase()] : x.e.k === 'seq' ? x.e.e.flatMap((y) => this.verbs(y, x.frame)) : []; }
      const m = x.k === 'outside' && x.from === 'net/http' && /^Method([A-Z]\w+)$/.exec(x.name === '*' ? x.path[0] : x.name);
      return m ? [m[1].toUpperCase()] : [];
    });
  }

  /** The addresses a router was put under by another one: `r.Mount("/articles", articleRouter())`; '' for one that stands by itself. */
  under(chain, on = new Set()) {
    if (!this.mounts) {
      this.mounts = new Map();
      for (const mod of this.r.modules()) if (mod.lang === 'go') for (const { chain: c } of this.ends(mod)) {
        const at = this.fold(c), handler = at?.handler;
        if (!handler) continue;
        const [, strip] = this.stripped(handler.e, handler.frame);
        for (const w of this.child(handler)) if (w.root !== c.root) { if (!this.mounts.has(w.root)) this.mounts.set(w.root, []); this.mounts.get(w.root).push({ parent: c, path: (strip ?? at.path).replace(/\/+$/, '') }); }
      }
    }
    const l = this.mounts.get(chain.root);
    if (!l || on.has(chain.root)) return [''];
    return [...new Set(l.flatMap((m) => this.under(m.parent, new Set([...on, chain.root])).map((p) => p + m.path)))];
  }
  /** The routers a handler is. */
  child(handler) { const [{ e, frame }] = this.stripped(handler.e, handler.frame); return e ? this.chains(e, frame).filter((w) => !w.steps.length) : []; }
  /** `http.StripPrefix("/api", r)`: what r sees is what comes after. */
  stripped(e, frame) {
    for (const x of this.trace.ends(e, frame)) {
      const path = x.k === 'outside' && x.from === 'net/http' ? (x.name === '*' ? x.path : [x.name, ...x.path]) : [];
      if (path[0] === 'StripPrefix' && path[1]?.call) return [{ e: argsOf(path[1].call)[1], frame: path[1].frame }, this.text(argsOf(path[1].call)[0], path[1].frame)];
    }
    return [{ e, frame }, null];
  }

  /** The function of the project that answers: what a wrapper is given, not the wrapper. */
  handler(e, frame, deep = 0) {
    if (!e || deep > 6) return null;
    const one = (l) => { const s = [...new Set(l.filter(Boolean))]; return s.length === 1 ? s[0] : null; };
    if (e.k === 'call') { const inside = one(argsOf(e).map((a) => this.handler(a, frame, deep + 1))); if (inside) return inside; }
    return one(this.trace.ends(e, frame).map((x) => {
      if (x.k === 'function') return x.f.params ? x.f : null;
      if (x.k === 'written') return one((x.e.given?.e || []).map((y) => this.handler(y, x.frame, deep + 1)));
      if (x.k === 'object' && x.v.k === 'inst') return this.r.held(x.v, 'ServeHTTP').flatMap(([, own]) => own.map((y) => y.f))[0] || null;
      return null;
    }));
  }
}
const NAMES = new Set(Object.values(ROUTERS.go).flatMap((t) => Object.keys(t.calls)));
/** The same way found twice is one. */
const alike = (ways) => { const seen = new Set(); return ways.filter((w) => { const k = w.steps.map((s) => (typeof s === 'string' ? s : s.call.line)).join() + (w.root.line ?? ''); return !seen.has(k) && seen.add(k); }); };
