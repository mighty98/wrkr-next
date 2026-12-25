// The other way round: where a text that is written down ends up, or a setting that is read from outside. Asked of a line,
// because a line is what somebody points at: `KEY = "..."` in the code, `mail.key: ...` in a file of settings.
//
// Which code can have got it is followed by name (ports/reach.mjs) and through what calls hand on. Each place found so is
// then asked the way back (index.mjs): only where that leads to this very text is it a use. A use is { kind, path, line }:
//   given      to a function of a library: { to, arg }
//   compared   with something else: { with }, the ends of the other side
//   answered   it is in what a request gets back
import { SERVERS } from '../ports/servers.mjs';
import { inFile } from '../ports/reach.mjs';
import { OBJECT } from '../ports/trace.mjs';
import { settingsOn } from './settings.mjs';

export class Uses {
  constructor(sources) { this.sources = sources; this.r = sources.r; this.trace = sources.trace; this.reach = sources.ports.reach; }

  /** The uses of what stands on a line: { text, uses }; `text` false when nothing is written there. The same text twice in one file counts as one. */
  of({ path, line }, source) {
    const row = source.split('\n')[line - 1] ?? '', mod = this.r.mods.get(path), look = mod ? this.written(mod, row) : this.set(settingsOn(path, source, line));
    if (!look) return { text: false, uses: [] };
    const names = this.spread(look.start), uses = new Map(), put = (u) => uses.set(JSON.stringify([u.kind, u.to, u.path, u.line, u.arg]), u);
    for (const site of this.r.sites()) {
      if (!site.mod.path) continue;
      const near = (e) => !!e && (look.is(e) || this.touches(e, names, site.mod, look.is)), at = this.trace.frame(site.env());
      const leads = (e, frame = at) => near(e) && this.sources.leads(e, frame, look.end);
      for (const c of site.x.refs || []) if (c.call && c.args) this.given(c, site, at, leads, put);
      for (const c of site.x.compares || []) for (const [a, b] of [[c.l, c.r], [c.r, c.l]]) if (leads(a)) put({ kind: 'compared', with: this.sources.ends(b, at), path: site.mod.path, line: c.line });
      if (this.sources.handlers.has(site.x)) for (const e of site.x.returns || []) if (leads(e)) put({ kind: 'answered', path: site.mod.path, line: e.line || site.x.start });
    }
    return { text: true, uses: [...uses.values()] };
  }

  /** The texts of a file that stand on a row of it, and the names they are given there. */
  written(mod, row) {
    const texts = new Set(), all = [];
    for (const { x } of this.r.sitesOf(mod.path)) walk(itself(x), (e) => { if (e.k === 'lit' && typeof e.v === 'string' && e.v && row.includes(e.v)) { texts.add(e.v); all.push(e); } });
    // (all of it, between its quotes: `pass` stands in "password" too)
    const quoted = (t) => { for (let i = row.indexOf(t); i >= 0; i = row.indexOf(t, i + 1)) if (/["'`]/.test(row[i - 1] || '') && row[i + t.length] === row[i - 1]) return true; return false; };
    const whole = [...texts].filter(quoted);
    if (!whole.length) return null;
    const mine = new Set(whole), is = (e) => e.k === 'lit' && mine.has(e.v) && all.includes(e);
    return { start: this.holders((e) => is(e), (m) => m === mod), is, end: (x) => x.kind === 'written' && x.node && is(x.node) };
  }
  /** The same for settings by their names. */
  set(found) {
    if (!found.length) return null;
    const names = new Set(found), is = (e) => (e.k === 'lit' && names.has(e.v)) || (e.k === 'attr' && names.has(e.n)), noted = (y) => (y.said || []).some(({ v }) => v && [...names].some((n) => v.includes(`{${n}}`) || v.includes(`{${n}:`)));
    const start = this.holders(is, () => true);
    for (const { x, mod } of this.r.sites()) { for (const f of x.fields || []) if (noted(f)) { start.add(`.${f.n}`); start.add(inFile(mod, f.n)); } for (const p of x.params || []) if (noted(p) && typeof p.n === 'string') start.add(inFile(mod, p.n)); }
    return { start, is, end: (x) => x.kind === 'setting' && names.has(x.name) };
  }

  /** The names that hold something with one of these in it, straight from where it stands. */
  holders(is, where) {
    const out = new Set();
    for (const { x, mod } of this.r.sites()) {
      if (!mod.path || !where(mod)) continue;
      const has = (v) => { let got = false; walk(v, (e) => { got ||= is(e); }); return got; }, own = (n) => out.add(inFile(mod, n)), names = (to) => (typeof to === 'string' ? own(to) : Array.isArray(to) ? to.forEach((t) => names(t?.to ?? t)) : null);
      for (const b of x.binds || []) if (has(b.v)) names(b.to);
      for (const f of x.fields || []) if (has(f.e)) { out.add(`.${f.n}`); own(f.n); }
      for (const s of x.stores || []) if (has(s.e)) out.add(`.${s.to.n}`);
      for (const p of x.params || []) if (has(p.d)) names(p.n);
      if (x.name && (x.returns || []).some(has)) { own(`${x.name}()`); out.add(`.${x.name}()`); }
      walk(itself(x), (e) => { if (e.k === 'obj') for (const [k, v] of e.p) if (has(v)) out.add(`.${k}`); });
    }
    return out;
  }
  /** Every name they can get to: by name, and into the parameters of whatever is called with one of them. */
  spread(start) {
    let names = this.reach.from(start);
    for (let more = true; more;) {
      more = false;
      const next = new Set(names);
      for (const site of this.r.sites()) {
        if (!site.mod.path) continue;
        for (const b of site.x.binds || []) if (b.v?.e && this.touches(b.v.e, names, site.mod)) for (const n of typeof b.to === 'string' ? [b.to] : []) next.add(inFile(site.mod, n));
        for (const s of site.x.stores || []) if (this.touches(s.e, names, site.mod)) next.add(`.${s.to.n}`);
        for (const e of site.x.returns || []) if (site.x.name && this.touches(e, names, site.mod)) { next.add(inFile(site.mod, `${site.x.name}()`)); next.add(`.${site.x.name}()`); }
        for (const e of site.x.refs || []) {
          if (!e.call || !e.args) continue;
          const l = [...e.args.map((a, i) => [a, i]), ...Object.entries(e.kw || {}).map(([k, a]) => [a, k])].filter(([a]) => a && this.touches(a, names, site.mod));
          if (l.length) for (const [f] of this.r.targets(e, site.env())) { const ps = (f.params || []).filter((p) => !p.self), to = this.r.owners.get(f)?.mod; for (const [, i] of l) { const p = typeof i === 'number' ? ps[Math.min(i, ps.length - 1)] : ps.find((q) => q.n === i); if (typeof p?.n === 'string' && to) { next.add(inFile(to, p.n)); if (f.is?.ctor) next.add(`.${p.n}`); } } }
        }
      }
      for (const n of this.reach.from(next)) if (!names.has(n)) { more = true; break; }
      names = this.reach.from(next);
    }
    return names;
  }
  /** Is one of these names, or one of these texts, anywhere in an expression? */
  touches(e, names, mod, is = null) {
    let got = false;
    walk(e, (y) => { got ||= is?.(y) || (y.k === 'name' && names.has(inFile(mod, y.n))) || (y.k === 'attr' && names.has(`.${y.n}`)) || (y.k === 'call' && !!y.f?.n && (names.has(inFile(mod, `${y.f.n}()`)) || names.has(`.${y.f.n}()`))); });
    return got;
  }

  given(c, site, at, leads, put) {
    // what a function gives back that is handed over goes there too: `register({ make: () => ({ secret }) })`
    const back = (a) => { const l = []; if (a) walk(a, (y) => { if (y.k === 'fn') l.push(y.fn); }); return l; };
    const through = (a) => back(a).some((f) => (f.returns || []).some((e) => leads(e, this.trace.outer(at, this.r.env(f)))));
    const hit = [...c.args.map((a, i) => [a, i]), ...Object.entries(c.kw || {}).map(([k, a]) => [a, k])].filter(([a]) => a && (leads(a) || through(a)));
    if (!hit.length || this.r.targets(c, site.env()).size) return;   // the project's own function: what that does with it is a place of its own
    const place = { path: site.mod.path, line: c.line };
    for (const x of this.trace.ends(c, at)) {
      if (x.k === 'function' || x.k === 'object') return;
      // `res.json(user)`: the parameter a framework hands over to answer with
      const port = x.k === 'param' && this.sources.handlers.get(x.fn), how = port && SERVERS[port.framework]?.answers;
      if (how && x.fn.params.filter((p) => !p.self).indexOf(x.p) === how.at) { put({ kind: 'answered', ...place }); return; }
      const lib = x.k === 'outside' ? x : x.k === 'param' ? this.sources.library(x.p.t, x.fn) : null, called = lib && x.k === 'param' ? { ...lib, path: [...lib.path, ...x.path] } : lib;
      if (called && this.sources.isSetting(called, site.mod.lang)) return;   // it is what stands in for a setting
      const to = called ? [called.from, called.name === '*' || called.name === 'default' || called.name === 'class' ? null : called.name, ...called.path.filter((p) => typeof p === 'string' && p !== OBJECT)].filter(Boolean).join('.') : c.n;
      for (const [, arg] of hit) put({ kind: 'given', to, arg, ...place });
      return;
    }
  }
}

/** What a function or file writes itself, without the functions in it. */
const itself = (x) => ({ ...x, lambdas: null, fns: null, classes: null });
/** Every expression in a piece of facts; functions written in it are pieces of their own. */
function walk(v, each, on = new Set()) {
  if (!v || typeof v !== 'object' || on.has(v)) return;
  on.add(v);
  if (typeof v.k === 'string') each(v);
  if (v.k === 'fn') return;
  for (const x of Array.isArray(v) ? v : Object.values(v)) if (x && typeof x === 'object') walk(x, each, on);
}
