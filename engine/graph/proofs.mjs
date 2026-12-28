// What the graph can prove wrong without a model. Each one must be certain: when anything about a call is unknown
// (a spread, a decorator that may change the signature, an overload elsewhere), nothing is said.
import { BY_FOLDER, BY_PATH, languageOf } from './load.mjs';
import { ENUM, OBJECT as ANY_OBJECT } from './understood/java/types.mjs';
/** What every object of C# has, with its versions: a method of ours of that name is one more. */
const OBJECT = new Set(['Equals', 'ReferenceEquals', 'GetHashCode', 'ToString', 'GetType', 'MemberwiseClone']);

/** Languages where a call that does not fit is an error, and what counts. */
const STRICT = { java: 1, kotlin: 1, csharp: 1, go: 1, python: 1, ruby: 1, php: 1, ecma: 1 };

/** How many arguments a function takes: { min, max, names, only, open } without its own receiver. */
function takes(f, drop) {
  const p = f.params.filter((x) => !x.self && !x.block).slice(drop);
  const need = (x) => !x.rest && !x.opt && !x.d;
  const place = p.filter((x) => !x.only && !x.key && !x.rest);
  return {
    min: place.filter(need).length, max: p.some((x) => x.rest === 'seq') ? Infinity : place.length,
    names: new Set(p.filter((x) => !x.rest).map((x) => x.key || x.bare || x.n)), must: p.filter((x) => need(x)).map((x) => x.key || x.bare || x.n), keys: p.some((x) => x.key || x.only), open: p.some((x) => x.rest === 'map'), place: place.map((x) => x.key || x.bare || x.n),
  };
}

function accepts(f, e, drop, lang) {
  if (!f.params) return true;
  const t = takes(f, drop); let n = e.args.length;
  const kw = Object.keys(e.kw || {}).map((k) => k.replace(/^\$/, ''));
  // Kotlin and C# write a named argument in its place
  if (kw.length && (lang === 'kotlin' || lang === 'csharp' || lang === 'php')) n -= kw.length;
  if (lang === 'ruby' && kw.length && !t.keys && !t.open) { n += 1; return n >= t.min && n <= t.max; }
  if (kw.length) {
    if (!t.open && kw.some((k) => !t.names.has(k))) return false;
    // a block behind the call is its last argument
    const own = e.args.free ? e.args.free.map((i) => t.place[i]) : t.place.slice(0, e.args.tail ? n - 1 : n), by = new Set([...own, ...(e.args.tail ? [t.place.at(-1)] : []), ...kw]);
    return n <= t.max && (t.max === Infinity || t.must.every((m) => by.has(m)));
  }
  if (lang === 'php' || lang === 'ecma') return n >= t.min;   // more than asked for does no harm
  return n >= t.min && n <= t.max && (t.max === Infinity || !t.keys || t.must.every((m) => t.place.slice(0, n).includes(m)));
}

/** Is this certainly the function called: named directly or through an import, or a method of a class; not a variable that may hold another. */
function sure(r, e, env, fns) {
  if (e.k === 'attr') {
    if (fns.some((f) => f.is?.abstract && f.is?.overload)) return false;
    const on = e.o?.k === 'super' ? r.above(e.n, env) : r.expr(e.o, env);
    // `bags().clear()`, where one `bags` gives another thing than the other
    if (e.o?.k === 'call' && e.o.f?.n && fns.some((f) => r.owners.get(f).mod.lang !== 'ecma') && new Set([...r.targets(e.o.f, env)].flatMap(([f]) => { const c = r.owners.get(f).cls; return c ? (c.fns || []).filter((x) => x.name === f.name).map((x) => JSON.stringify(x.ret ?? null, (k, v) => (k === 'l' ? undefined : v))) : []; })).size > 1) return false;
    if (![...on].every((v) => v.k === 'inst' || v.k === 'class' || v.k === 'mod')) return false;
    // a function kept in a class under a name (`update = update`), or in a field, may get its object as well
    return fns.every((f) => r.owners.get(f).cls || [...on].every((v) => v.k === 'mod'));
  }
  if (e.k !== 'name') return true;
  for (let x = env; x; x = x.up) { const b = x.fn === x.mod ? null : r.table(x.fn).get(e.n); if (b) return b.length === 1 && direct(b[0]); }
  const b = r.table(env.mod).get(e.n);
  return !b || b.length > 0 && b.every(direct) && fns.length <= Math.max(1, b.filter((s) => s.k === 'def').length);
}
const direct = (s) => s.k === 'def' || s.k === 'import' || (s.k === 'expr' && s.e?.k === 'fn');

/** Does another thing go by this name in the classes around the code: a field that holds a function, a method of the class outside? */
function furtherOut(r, n, env, f) {
  for (let x = env; x; x = x.up) for (let c = x.self?.c; c; c = r.owners.get(c)?.cls) if (c.fields.some((y) => y.n === n) || (c.fns || []).some((y) => (y.name === n && y !== f && r.owners.get(f).cls !== c) || (y.is?.ctor && y.params.some((p) => p.n === n)))) return true;
  return false;
}

/** `rejected`: the TypeScript compiler rejects it, { path, listed }. Without it the finding says what happens when the program runs. */
const rejected = (r, ...asked) => { const by = r.understood.rejects(...asked); return by ? { rejected: by } : {}; };

/** A call no version of the function it reaches can take, or null. */
export function misfit(r, e, site) {
  const lang = site.mod.lang;
  if (!STRICT[lang] || !e.call || !e.args || e.args.rest || (lang === 'ecma' && !/\.(ts|tsx|mts|cts)$/.test(site.mod.path))) return null;
  if (lang === 'go' && e.args.length === 1 && e.args[0]?.k === 'call') return null;  // f(g()) with g giving several values
  if (lang === 'ruby' && e.k === 'name' && site.x.is?.lambda) return null;            // a block may run as something else
  if (site.mod.broken) return null;
  const env = site.env(), hit = [...r.targets(e, env)];
  if (!hit.length || hit.some(([, via]) => via)) return null;
  const read = r.understood.reads(lang);   // (its reader looks at all of the following)
  if (!read && !sure(r, e, env, hit.map(([f]) => f))) return null;
  // plain JavaScript asks for nothing
  if (lang === 'ecma' && hit.some(([f]) => !/\.(ts|tsx|mts|cts)$/.test(r.owners.get(f).mod.path))) return null;
  const all = new Set();
  for (const [f] of hit) {
    if (f.is?.implied || f.is?.wrapped || f.is?.lambda || r.owners.get(f).mod.lang !== lang) return null;
    if (r.owners.get(f).mod.broken) return null;
    all.add(f);
    const o = r.owners.get(f);
    const near = o.cls ? r.line(r.inst(o.cls)).flatMap((b) => (b.c.fns || []).filter((x) => x.name === f.name)) : (o.up || o.mod).fns.filter((x) => x.name === f.name);
    for (const x of near) all.add(x);
    // a class with a base we cannot see may have more versions of it (where only the nearest one counts it does not matter)
    if (o.cls && !f.is?.ctor && lang !== 'ruby' && lang !== 'python' && !whole(r, r.inst(o.cls))) return null;
  }
  // one name taken from two places: which one is meant is up to what it takes
  if (e.k === 'name' && site.mod.imports.filter((i) => i.as === e.n).length > 1) return null;
  if (lang === 'csharp') {
    // `new Key(...)` makes a Key, also where a field of that name stands nearer; an extension is only meant on a value of ours
    if (e.made ? hit.some(([f]) => !f.is?.ctor) : OBJECT.has(e.n)) return null;
    if (!e.args.length && hit.some(([f]) => f.is?.ctor && r.owners.get(f).cls?.kind === 'struct')) return null;   // every struct can be made of nothing
    if (hit.some(([f]) => f.is?.ext) && (e.k !== 'attr' || !r.expr(e.o, env).size)) return null;
  }
  // `Shop.open(self)`: the object is handed over as the first argument
  if (lang === 'python' && e.k === 'attr' && hit.every(([f]) => f.params?.[0]?.self && f.params[0].self !== 'class') && [...r.expr(e.o, env)].every((v) => v.k === 'class')) e = { ...e, args: Object.assign(e.args.slice(1), { rest: e.args.rest }) };
  const drop = (f) => (f.is?.ext && lang === 'csharp' && e.k === 'attr' && ![...r.expr(e.o, env)].some((v) => v.k === 'class') ? 1 : 0);
  // a method of the value itself comes before an extension, and what a value of a library has is not known here
  if (lang === 'kotlin' && hit.some(([f]) => f.on)) return null;
  // Kotlin looks further out when what is nearest cannot take the call: also in what the file imports
  // (and in a block, `file.apply { write(text) }`, what the block is about)
  if (lang === 'kotlin' && e.k === 'name' && hit.every(([f]) => r.owners.get(f).cls && !f.is?.ctor) && (site.x.is?.lambda || site.mod.imports.some((i) => i.as === e.n || i.name === '*') || furtherOut(r, e.n, env, hit[0][0]))) return null;
  const fits = (l) => l.some((f) => f.is?.wrapped || f.is?.implied || accepts(f, e, drop(f), lang));
  if (fits([...all])) return null;
  // where files are found by the names in them, another of that name can be meant: one for each platform, or one further out
  if (!BY_PATH.has(lang) && !BY_FOLDER.has(lang) && fits([...r.owners].filter(([x, y]) => y.kind === 'fn' && !all.has(x) && y.mod.lang === lang && hit.some(([f]) => f.name === x.name && (y.cls ? y.cls.name === r.owners.get(f).cls?.name || x.is?.ext : !y.up))).map(([x]) => x))) return null;
  const f = hit[0][0], t = takes(f, drop(f)), kw = Object.keys(e.kw || {}), why = r.understood.ask(lang, 'misfit', site.mod.path, e.line, e.n, e.args.length, kw.join());
  if (why === false) return null;
  return { ...(why ? { why } : rejected(r, lang, 'misfit', site.mod.path, e.line, e.n, e.args.length, kw.join())), to: f, line: e.line, given: e.args.length + (lang === 'python' || lang === 'ruby' ? kw.length : 0), min: t.min, max: t.max, must: t.must, unknown: kw.map((k) => k.replace(/^\$/, '')).filter((k) => !t.names.has(k) && !t.open) };
}

/** Methods written twice in one class where the second silently takes the place of the first: [{ first, second }]. */
export function twice(r, path) {
  const out = [];
  // (a class whose methods stand in this file, looked for once for all files)
  if (r.writes?.of !== r.owners.size) {
    r.writes = { of: r.owners.size, by: new Map() };
    for (const [c, o] of r.owners) if (o.kind === 'class' && /^(ruby|python|php|ecma)$/.test(o.mod.lang)) for (const p of new Set((c.fns || []).map((f) => r.owners.get(f)?.mod?.path))) r.writes.by.set(p, [...r.writes.by.get(p) || [], c]);
  }
  for (const c of r.writes.by.get(path) || []) {
    const seen = new Map();
    for (const f of c.fns || []) {
      const m = r.owners.get(f)?.mod;
      if (m?.path !== path || f.is?.implied || f.is?.overload || f.is?.prop || f.is?.setter || f.is?.wrapped || f.is?.abstract || f.maybe) continue;
      const k = `${f.is?.static ? '.' : ''}${f.name}`;
      if (seen.has(k)) out.push({ first: seen.get(k), second: f }); else seen.set(k, f);
    }
  }
  return out;
}

/** Languages in which it is asked whether a method that is called exists. (Not Kotlin and C#: what everybody can call on everything there, `let` or an extension of a library, is not known here.) */
const ASKED = new Set(['go', 'java', 'python']);

/**
 * A method called on something that has none of that name, though everything it is made of is in the project; or null.
 * `names`: the classes it was looked for in. `why`: what is not worked out about it (understood/).
 */
export function absent(r, e, site) {
  const lang = site.mod.lang;
  if (!asked(site.mod.path) || !e.call || e.k !== 'attr' || e.quiet) return null;
  const env = site.env(), on = [...(e.o?.k === 'super' ? r.above(e.n, env) : r.expr(e.o, env))];
  if (!on.length || r.targets(e, env).size || r.expr(e, env).size) return null;
  for (const v of on) if ((v.k !== 'inst' && v.k !== 'class') || r.owners.get(v.c)?.mod.lang !== lang || r.held(v, e.n).length || !whole(r, v)) return null;
  // (Java: what every object and every enum has; and `shelf.getClass()` is an object of the language's own, only a class that is called by its name is that class)
  if (lang === 'java' && (ANY_OBJECT.has(e.n) || on.some((v) => (v.c.kind === 'enum' && ENUM.has(e.n)) || (v.k === 'class' && e.o.n !== v.c.name)))) return null;
  // (Python: a class that is made to be a part of others calls what those have)
  if (lang === 'python' && e.o.k === 'this' && on.some((v) => r.heirs(v.c).size)) return null;
  const why = r.understood.ask(lang, 'absent', site.mod.path, e.line, e.n);
  return why === false ? null : { ...(why ? {} : rejected(r, lang, 'absent', site.mod.path, e.line, e.n)), name: e.n, line: e.line, on: on[0].c, names: [...new Set(on.flatMap((v) => r.line(v)).map((b) => b.c.name))].filter(Boolean), ...(why ? { why } : {}) };
}
/** Is all that a class is made of in the project, and written down? */
const whole = (r, v) => r.line(v).every(({ c, ...b }) => {
  const m = r.owners.get(c).mod;
  return !c.open && !m.broken && !(c.fns || []).some((f) => ANY[m.lang]?.includes(f.name)) && !(m.lang === 'python' && c.kw?.metaclass) && (c.bases || []).every((t) => t && [...r.type(t, r.classEnv(c, { c, ...b }))].some((x) => x.k === 'inst'));
});
/** The method by which an object answers to a name that nobody has written, as each language calls it. */
const ANY = { python: ['__getattr__', '__getattribute__'], ruby: ['method_missing'], php: ['__call', '__callStatic'] };
/** Is it asked in this file whether a method that is called exists? */
export const asked = (path) => { const lang = languageOf(path); return lang === 'ecma' ? /\.(ts|tsx|mts|cts)$/.test(path) : ASKED.has(lang); };
/** Is this name among those that a module gives, as far as they are written down? */
function gives(r, m, n, seen = new Set()) {
  if (seen.has(m)) return false;
  seen.add(m);
  // CommonJS: `module.exports = { pay, total }` says it all. What else the file has is its own
  if (m.whole ? m.whole.includes(n) : m.exports.has(n) || r.table(m).has(n) || (m.names || []).some((x) => x.name === n)) return true;
  // plain JavaScript may have its types in a file beside it
  if (/\.[mc]?jsx?$/.test(m.path)) for (const end of ['.d.ts', '.d.mts', '.d.cts']) { const d = r.file(m.path.replace(/\.[mc]?jsx?$/, end)); if (d && gives(r, d, n, seen)) return true; }
  return (m.stars || []).some((s) => r.langs[m.lang].module(r, s, m).some((x) => gives(r, x, n, seen)));
}
/**
 * What a file takes from others, by name: [{ name, from, line, soft, to }], `to` the files of the project that is, none for a
 * library or for a file that is not there; `shut` is one that is there and could not be opened. `soft`: the program goes on without it. JavaScript and Python.
 */
export function taken(r, path) {
  const m = r.file(path), lang = m && r.langs[m.lang];
  if (!/^(ecma|python)$/.test(m?.lang)) return [];
  const from = (i) => [...new Set([...lang.module(r, i, m).map((x) => x.path), ...(i.name !== '*' ? [...r.imported(i, r.env(m))].filter((v) => v.k === 'mod').map((v) => v.m.path) : [])])].filter(Boolean);
  const shut = (i) => lang.module(r, i, m).lack || lang.inside?.(r, i, m).lack;
  return r.sitesOf(path).flatMap((s) => [...s.x.imports || [], ...(s.x === m ? m.stars || [] : [])]).filter((i) => i.from).map((i) => ({ name: i.name || '*', from: i.from, line: i.line || 0, soft: !!i.soft, to: from(i), ...(shut(i) ? { shut: shut(i) } : {}) }));
}
/** Does a file give this name to others? true, false, or null when that cannot be known from here: names that are made while it runs, or that a library may give. undefined for languages this is not asked of. */
export function gave(r, path, n) {
  const m = r.file(path);
  if (m?.lang !== 'python' && m?.lang !== 'ecma') return undefined;
  if ((m.lang === 'python' ? offers : gives)(r, m, n)) return true;
  const why = r.understood.ask(m.lang, 'notGiven', path, n);
  return why === null ? false : why === false || null;
}
/** The names a file gives to others, or null where that cannot be known from here. */
export function given(r, path) {
  const m = r.file(path);
  if (!/^(ecma|python)$/.test(m?.lang)) return null;
  return new Set(m.lang === 'python' ? r.table(m).keys() : m.whole || [...m.exports.keys(), ...(m.exports.size ? [] : r.table(m).keys())]);
}

/** Names imported or passed on from a file of the project that does not have them: [{ name, from, line, to }]; with `unsure` and `why` ({ file, line, what }) where it may give them all the same. */
export function loose(r, path, lines = null) {
  const m = r.file(path), lang = m && r.langs[m.lang], out = [], has = { ecma: gives, python: offers }[m?.lang];
  if (!has) return out;
  for (const i of m.lang === 'ecma' ? [...m.imports, ...required(r, path)] : r.sitesOf(path).flatMap((s) => (s.x.imports || []).filter((x) => !x.soft && x.name !== '*'))) {
    if (!i.line || (m.lang === 'ecma' && i.name === 'default') || (lines && !lines.has(i.line))) continue;
    const all = lang.module(r, i, m), to = m.lang === 'ecma' ? all : fromTop(i, all);
    if (!to.length || to.some((x) => has(r, x, i.name))) continue;
    const why = to.map((x) => r.understood.ask(m.lang, 'notGiven', x.path, i.name, path, i.line, i.from));
    if (!why.includes(false)) { const w = all.lack ? { file: all.lack, line: 0, what: 'it could not be opened' } : why.find(Boolean); out.push({ name: i.name, from: i.from, line: i.line, to: to[0].path, ...(w ? { unsure: true, why: w } : rejected(r, m.lang, 'notGiven', to[0].path, i.name, path, i.line, i.from)) }); }
  }
  return out;
}
/** `const { pay } = require('./pay')` takes a name like an import does. */
const required = (r, path) => r.sitesOf(path).flatMap((s) => (s.x.binds || []).flatMap((b) => { const e = b.v?.e?.k === 'wait' ? b.v.e.e : b.v?.e; return e?.k === 'call' && e.from && Array.isArray(b.to) ? b.to.filter((t) => t?.key && !t.or).map((t) => ({ from: e.from, name: t.key, line: e.line })) : []; }));
/** `from a.b import c`: only where a.b can be nothing else, named from the file itself or from the top of the project. */
function fromTop(i, all) {
  const at = i.from.replaceAll('.', '/'), top = ['', 'src/'].flatMap((d) => [`${d}${at}.py`, `${d}${at}/__init__.py`]), l = all.filter((x) => i.from.startsWith('.') || top.includes(x.path));
  return l.length === 1 ? l : [];
}

/** Is this name among those that a Python module has, for an import or (`star`) for `import *`? */
function offers(r, m, n, star = false, seen = new Set()) {
  if (seen.has(m)) return false;
  seen.add(m);
  const t = r.table(m);
  if (star) { const all = t.get('__all__'); if (all ? !(all[0].e?.e || []).some?.((e) => e?.v === n) : n.startsWith('_')) return false; }
  if (t.has(n) || (m.names || []).some((x) => x.name === n) || r.sitesOf(m.path).some((s) => s.x.outer?.has?.(n))) return true;
  return (m.stars || []).some((s) => r.langs.python.module(r, s, m).some((x) => offers(r, x, n, true, seen)));
}
