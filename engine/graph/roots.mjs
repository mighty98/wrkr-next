// Where an address that starts with `/` is found: `import { rate } from '/loan.js'`. That is up to whoever gives the files
// out: a server that names a folder, a dev server whose manual names one, or the page that loads the first of them.
import { posix } from 'node:path';
import { HTML, scriptsOf } from './html.mjs';
import { Trace } from './ports/trace.mjs';

/**
 * Library functions that give out a folder: which argument names it, or under which key. `strips`: an address the folder
 * is put under (`app.use('/assets', ...)`) is no part of the names of the files in it.
 */
const FOLDER = { at: 0, strips: true }, BY_KEY = { at: 0, key: 'root' };
const GIVES = {
  express: { static: FOLDER }, 'serve-static': { default: FOLDER, '*': FOLDER }, sirv: { default: FOLDER, '*': FOLDER }, 'koa-static': { default: { at: 0 }, '*': { at: 0 } },
  'hono/bun': { serveStatic: BY_KEY }, 'hono/deno': { serveStatic: BY_KEY }, 'hono/serve-static': { serveStatic: BY_KEY }, '@hono/node-server/serve-static': { serveStatic: BY_KEY },
};
/** Those that are handed to `app.register(...)` with their settings behind them. */
const HANDED = { '@fastify/static': { key: 'root', under: 'prefix' }, 'fastify-static': { key: 'root', under: 'prefix' } };
const PATHS = new Set(['path', 'node:path', 'path/posix', 'node:path/posix']);

const inside = (dir, path) => dir === '.' || path.startsWith(`${dir}/`);
const flat = (p) => posix.normalize(p).replace(/\/$/, '') || '.';
const field = (e, key) => (e?.k === 'obj' ? e.p.find(([n]) => n === key)?.[1] : null);

/** The folders these files give out: [{ file, dir, under }]. */
export function givenOut(r, mods = [...r.mods.values()]) {
  const trace = new Trace(r), out = [], names = new Set([...Object.keys(GIVES), ...Object.keys(HANDED)]);
  for (const mod of mods) {
    if (mod.lang !== 'ecma' || !r.sitesOf(mod.path).some(({ x }) => (x.imports || []).some((i) => names.has(i.from)) || (x.binds || []).some((b) => names.has(b.v?.e?.from)))) continue;
    for (const site of r.sitesOf(mod.path)) for (const e of site.x.refs || []) {
      if (!e.call || !e.args?.length) continue;
      const frame = trace.frame(site.env()), put = (dir, at, under) => { const d = folder(trace, dir, at); if (d !== null) out.push({ file: mod.path, dir: d, under: `/${(under || '').replace(/^\/|\/$/g, '')}` }); };
      for (const x of trace.ends(e, frame)) {
        const how = x.k === 'outside' && GIVES[x.from]?.[x.path.length === 1 && /^(default|\*)$/.test(x.name) ? x.path[0] : x.path.length ? '' : x.name];
        if (!how) continue;
        const given = how.key ? trace.ends(e.args[how.at], frame).find((y) => y.k === 'written') : null;
        const over = how.strips && (site.x.refs || []).find((y) => y.args?.length > 1 && y.args.some((a) => a?.f === e))?.args[0];
        put(how.key ? field(given?.e, how.key) : e.args[how.at], given?.frame || frame, over?.v);
      }
      if (e.n === 'register' && e.args.length > 1) for (const x of trace.ends(e.args[0], frame)) {
        const how = x.k === 'outside' && HANDED[x.from], given = how && trace.ends(e.args[1], frame).find((y) => y.k === 'written');
        if (given) put(field(given.e, how.key), given.frame, field(given.e, how.under)?.v);
      }
    }
  }
  return out;
}

/** The folder of the project an expression names, or null. A name that says nothing of where it starts is meant from where the program is started: the package. */
function folder(trace, e, frame) {
  const p = place(trace, e, frame);
  if (!p) return null;
  const from = frame.env.mod.path, home = (trace.r.homes || []).filter((x) => inside(x.dir, from)).sort((a, b) => b.dir.length - a.dir.length)[0]?.dir ?? '.';
  const at = flat(p.whole ?? posix.join(home, p.rest));
  return at.startsWith('..') ? null : at;
}
/** { whole } from the top of the project, { rest } from wherever the program is started, or null. */
export function place(trace, e, frame, on = []) {
  if (!e || on.includes(e)) return null;
  const file = frame.env.mod.path, next = (x, f = frame) => place(trace, x, f, [...on, e]), join = (a, b) => (!a || b?.rest === undefined ? null : a.whole !== undefined ? { whole: posix.join(a.whole, b.rest) } : { rest: posix.join(a.rest, b.rest) });
  if (e.k === 'name' && e.n === '__dirname') return { whole: posix.dirname(file) };
  if (e.k === 'attr' && e.o?.k === 'attr' && !e.o.o && e.o.n === 'meta') return { dirname: { whole: posix.dirname(file) }, url: { whole: file }, filename: { whole: file } }[e.n] || null;
  if (e.k === 'lit') {
    if (e.v !== undefined) return e.v[0] === '/' ? null : { rest: e.v };
    const parts = (e.p || []).filter((x) => x !== '');
    return parts.slice(1).every((x) => typeof x === 'string') && typeof parts[0] === 'object' ? join(next(parts[0]), { rest: `.${parts.slice(1).join('')}` }) : null;
  }
  const ends = trace.ends(e, frame), x = ends.length === 1 ? ends[0] : null;
  if (x?.k === 'written' && x.e !== e) return next(x.e, x.frame);
  if (x?.k !== 'outside') return null;
  const call = x.path.find((p) => p.call), args = call && (call.call.args || call.call.a), name = [x.name, ...x.path.slice(0, x.path.indexOf(call))].filter((n) => n !== 'default' && n !== '*').join('.');
  if (!args) return null;
  if (PATHS.has(x.from) && (name === 'join' || name === 'resolve')) return args.slice(1).reduce((a, b) => join(a, next(b, call.frame)), next(args[0], call.frame));
  if (PATHS.has(x.from) && name === 'dirname') { const p = next(args[0], call.frame); return p?.whole ? { whole: posix.dirname(p.whole) } : null; }
  if (/^(node:)?url$/.test(x.from || '') && name === 'fileURLToPath') return next(args[0], call.frame);
  if (!x.from && name === 'URL' && args.length === 2) { const p = next(args[1], call.frame); return p?.whole ? join({ whole: posix.dirname(p.whole) }, next(args[0], call.frame)) : null; }
  if (!x.from && name === 'process.cwd') return { rest: '.' };
  return null;
}

/** The addresses of the modules a page loads, as they are written: `src`, and what a script inside it imports. */
const modulesOf = (html) => scriptsOf(html).filter((x) => /module/i.test(x.attrs.type ?? '')).flatMap((x) => (x.attrs.src !== undefined ? [x.attrs.src] : [...x.code.matchAll(/\b(?:from|import)\s*\(?\s*(["'])([^"']+)\1/g)].map((m) => m[2]))).map(bare);
/** Those of its other scripts. */
const classicOf = (html) => scriptsOf(html).filter((x) => !/module/i.test(x.attrs.type ?? '') && x.attrs.src !== undefined).map((x) => bare(x.attrs.src));
const bare = (s) => s.split(/[?#]/)[0];

export class Roots {
  /** @param pages paths of the project's html files; @param text (path) => its text; @param before folders given out by files that are not here: [{ file, dir, under }] */
  constructor(r, pages, text, before = []) { this.r = r; this.pages = pages; this.text = text; this.before = before; this.busy = false; this.loads = new Map(); }

  /** The folders a server gives out. */
  given() {
    if (this.folders) return this.folders;
    this.busy = true;   // finding them asks where imports lead, too
    try { return (this.folders = [...this.before.filter((x) => !this.r.mods.has(x.file)), ...givenOut(this.r)]); } finally { this.busy = false; }
  }
  /** The files `/loan.js` can be for a module of the project, by the first kind of giver that has it. */
  of(from, address, file) {
    const at = address.split(/[?#]/)[0], got = (folders) => {
      const l = folders.filter((x) => inside(x.dir, from) && (x.under === '/' || at.startsWith(`${x.under}/`))).map((x) => file(posix.join(x.dir, x.under === '/' ? at : at.slice(x.under.length)))).filter(Boolean);
      return new Set(l);
    };
    // a server says it; Vite's manual says it of the folder of its package and of `public` in it; else the page that loads modules by such an address
    const vite = (this.r.homes || []).filter((p) => p.needs.has('vite') && inside(p.dir, from)).sort((a, b) => b.dir.length - a.dir.length).flatMap((p) => [posix.join(p.dir, 'public'), p.dir]);
    for (const tier of [() => got(this.given()), () => { for (const dir of vite) { const f = file(posix.join(dir, at)); if (f) return new Set([f]); } return new Set(); }, () => this.byPage(from, at, file)]) {
      const l = tier();
      if (l.size) return l.size === 1 ? [...l][0] : null;
    }
    return null;
  }
  /** The other scripts of the pages that load this one, from a folder around it: what stands at the top of one, all of them have. */
  beside(path) {
    this.shared ||= new Map();
    if (this.shared.has(path)) return this.shared.get(path);
    const out = new Set();
    for (let dir = posix.dirname(path); ; dir = posix.dirname(dir)) {
      for (const p of this.inFolder(dir)) {
        // (the scripts written into the page itself share theirs too)
        const l = [p, ...classicOf(this.text(p) || '').filter((s) => !/^([a-z]+:)?\/\//i.test(s)).map((s) => posix.join(dir, s))];
        if (l.includes(path)) for (const x of l) if (this.r.known?.has(x) || this.r.mods.has(x)) out.add(x);
      }
      if (dir === '.' || dir === '/') break;
    }
    out.delete(path);
    this.shared.set(path, [...out]);
    return this.shared.get(path);
  }
  /** The nearest folder around a module with a page in it that loads a module of that folder. */
  byPage(from, at, file) {
    for (let dir = posix.dirname(from); ; dir = posix.dirname(dir)) {
      // a page asks for it itself: it is in the nearest folder around the page that has it
      if (HTML.test(from)) { const hit = file(posix.join(dir, at)); if (hit) return new Set([hit]); }
      for (const p of this.inFolder(dir)) {
        if (!this.loads.has(p)) this.loads.set(p, modulesOf(this.text(p) || ''));
        if (!this.loads.get(p).some((s) => /^(\/(?!\/)|\.\.?\/)/.test(s) && file(posix.join(dir, s)))) continue;
        const hit = file(posix.join(dir, at));
        if (hit) return new Set([hit]);
      }
      if (dir === '.' || dir === '/') return new Set();
    }
  }
  inFolder(dir) {
    if (!this.byFolder) { this.byFolder = new Map(); for (const p of this.pages()) { const d = posix.dirname(p); if (!this.byFolder.has(d)) this.byFolder.set(d, []); this.byFolder.get(d).push(p); } }
    return this.byFolder.get(dir) || [];
  }
}
