// What names mean where they are written: is there still something behind one, where does an import lead, and
// where is a value read after it was set.
import { EVERYBODY } from './everybody.mjs';

/** Does the language itself give this name to every file? */
const everybodys = (lang, name) => !!EVERYBODY[lang]?.has(name);
/** Can what `e` names come from a place that is not seen here? Where, and what: { file, line, what }; null when there is none, false when it is there after all (understood/). */
const asked = (e, site) => [site.mod.lang, e.k === 'attr' ? 'absent' : 'unbound', site.mod.path, e.line, e.n], open = (r, e, site) => r.understood.ask(...asked(e, site));

/** Every scope around some code, inside out; the file itself is the last. */
function* scopes(r, env) { for (let e = env; e; e = e.up) if (e.fn !== e.mod) yield r.table(e.fn); yield r.table(env.mod); }

/** Does a file of the project have this name, whatever it holds? A file outside the project may. */
function brings(r, i, mod) {
  const to = r.langs[mod.lang].module?.(r, i, mod) || [];
  return !to.length || i.name === '*' || to.some((m) => r.exported(m, i.name) !== null);
}

/** One written name: true when something of the project, or a package, stands behind it; false when nothing does. */
function meant(r, e, env) {
  if (e.k === 'name') for (const t of scopes(r, env)) { const b = t.get(e.n); if (b?.length) return b.some((s) => s.k !== 'import' || brings(r, s.i, env.mod)); }
  return r.expr(e, env).size > 0 || r.targets(e, env).size > 0;
}

/** Does `name`, as written on a line of a file, still mean something there? true, false, { why } where it may come from a place that is not seen (understood/), null when the line does not use it. { rejected } is false too, where the TypeScript compiler rejects it (understood/). */
export function alive(r, path, line, name) {
  let seen = null;
  for (const site of r.sitesOf(path)) for (const e of site.x.refs || []) {
    if (e.line !== line || e.n !== name) continue;
    if (meant(r, e, site.env()) || (e.k !== 'attr' && everybodys(site.mod.lang, name))) return true;
    const why = seen?.why || open(r, e, site);
    if (why === false) return true;
    const rejected = why ? null : r.understood.rejects(...asked(e, site));
    seen = why ? { why } : rejected ? { rejected } : false;
  }
  return seen;
}

/** The line a fact was written on: its own, or the first one inside it. */
function lineOf(v, deep = 0) {
  if (!v || typeof v !== 'object' || deep > 6) return 0;
  if (v.line || v.l > 0) return v.line || v.l;
  for (const k in v) { const l = typeof v[k] === 'object' ? lineOf(v[k], deep + 1) : 0; if (l) return l; }
  return 0;
}
const named = (to) => (typeof to === 'string' ? [to] : Array.isArray(to) ? to.flatMap((x) => (x ? named(x.rest || (x.key ? x.to : x)) : [])) : to?.key ? named(to.to) : []);

/** Where what these lines of a function set is read outside them, in that function: [{ name, line }] by line. */
export function readsAfter(r, path, lines) {
  const out = new Map();
  for (const site of r.sitesOf(path)) {
    const f = site.x;
    if (f === site.mod) continue;
    const set = new Set((f.binds || []).filter((b) => lines.has(lineOf(b.v))).flatMap((b) => named(b.to)));
    if (lines.has(f.line ?? f.start)) for (const p of f.params || []) for (const n of named(p.n)) set.add(n);
    if (!set.size) continue;
    // in the function itself and in those written inside it, unless they have that name of their own
    const walk = (x, names) => {
      for (const e of x.refs || []) if (e.k === 'name' && names.has(e.n) && !lines.has(e.line)) out.set(`${e.line} ${e.n}`, { name: e.n, line: e.line });
      for (const y of [...(x.fns || []), ...(x.lambdas || [])]) { const own = r.table(y), left = new Set([...names].filter((n) => !own.has(n))); if (left.size) walk(y, left); }
    };
    walk(f, set);
  }
  return [...out.values()].sort((a, b) => a.line - b.line);
}

/** Where the names a file takes from other files of the project come from: [{ name, path, to }], `to` the function or class when it is one. */
export function broughtIn(r, path, names) {
  const mod = r.file(path), out = [];
  if (!mod) return out;
  const env = r.env(mod);
  for (const n of names) {
    const b = r.table(mod).get(n);
    if (!b?.length || b.some((s) => s.k === 'def')) continue;
    for (const v of r.lookup(n, env)) {
      const x = v.k === 'fn' ? v.f : v.k === 'class' || v.k === 'inst' ? v.c : null, o = x && r.owners.get(x);
      if (o && o.mod !== mod) { out.push({ name: n, to: x }); break; }
    }
  }
  return out;
}

/** The files of the project that this one imports, requires or passes on from. */
export function takesFrom(r, path) {
  const mod = r.file(path), out = new Set(), lang = mod && r.langs[mod.lang];
  if (!lang?.module) return [];
  const add = (i) => { for (const m of lang.module(r, i, mod) || []) if (m !== mod) out.add(m.path); };
  for (const s of mod.stars || []) add(s);
  for (const from of mod.loads || []) add({ from, name: '*' });   // `make(() => import('./a'))`
  for (const { x } of r.sitesOf(path)) {
    // (Python: `from . import views` takes a file of the folder)
    for (const i of x.imports || []) { add(i); if (mod.lang === 'python' && i.from && i.name && i.name !== '*') add({ ...i, from: `${i.from}${i.from.endsWith('.') ? '' : '.'}${i.name}`, name: '*' }); }
    // `const { a } = require('./a')`, `(await import('./a')).default`
    for (const b of x.binds || []) for (let v = b.v; v && typeof v === 'object'; v = v.e ?? v.of ?? v.o ?? v.f) if (v.k === 'call' && v.from) { add({ from: v.from, name: '*' }); break; }
  }
  return [...out];
}
