// What the graph can prove wrong without a model. Each one must be certain: when anything about a call is unknown
// (a spread, a decorator that may change the signature, an overload elsewhere), nothing is said.
import { languageOf } from './load.mjs';
import { BY_FOLDER, BY_PATH } from './load.mjs';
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

/** A call no version of the function it reaches can take, or null. */
export function misfit(r, e, site) {
  const lang = site.mod.lang;
  if (!STRICT[lang] || !e.call || !e.args || e.args.rest || (lang === 'ecma' && !/\.(ts|tsx|mts|cts)$/.test(site.mod.path))) return null;
  if (lang === 'go' && e.args.length === 1 && e.args[0]?.k === 'call') return null;  // f(g()) with g giving several values
  if (lang === 'ruby' && e.k === 'name' && site.x.is?.lambda) return null;            // a block may run as something else
  if (site.mod.broken) return null;
  const env = site.env(), hit = [...r.targets(e, env)];
  if (!hit.length || hit.some(([, via]) => via)) return null;
  if (!sure(r, e, env, hit.map(([f]) => f))) return null;
  // plain JavaScript asks for nothing, and what an interface method is called on may take less
  if (lang === 'ecma' && hit.some(([f]) => f.is?.abstract || !/\.(ts|tsx|mts|cts)$/.test(r.owners.get(f).mod.path))) return null;
  const all = new Set();
  for (const [f] of hit) {
    if (f.is?.implied || f.is?.wrapped || f.is?.lambda || r.owners.get(f).mod.lang !== lang) return null;
    if (r.owners.get(f).mod.broken) return null;
    all.add(f);
    const o = r.owners.get(f);
    const near = o.cls ? r.line(r.inst(o.cls)).flatMap((b) => (b.c.fns || []).filter((x) => x.name === f.name)) : (o.up || o.mod).fns.filter((x) => x.name === f.name);
    for (const x of near) all.add(x);
    // a class with a base we cannot see may have more versions of it
    if (o.cls && !f.is?.ctor && r.line(r.inst(o.cls)).some((b) => (b.c.bases || []).some((t) => t && ![...r.type(t, r.classEnv(b.c))].some((v) => v.k === 'inst'))) && lang !== 'ruby' && lang !== 'python') return null;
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
  const f = hit[0][0], t = takes(f, drop(f)), kw = Object.keys(e.kw || {});
  return { to: f, line: e.line, given: e.args.length + (lang === 'python' || lang === 'ruby' ? kw.length : 0), min: t.min, max: t.max, must: t.must, unknown: kw.map((k) => k.replace(/^\$/, '')).filter((k) => !t.names.has(k) && !t.open) };
}

/** Methods written twice in one class where the second silently takes the place of the first: [{ first, second }]. */
export function twice(r, path) {
  const out = [];
  for (const [c, o] of r.owners) {
    if (o.kind !== 'class' || !/^(ruby|python|php|ecma)$/.test(o.mod.lang)) continue;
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

/** What every object of a language answers to, whatever its class says. */
const EVERY = {
  java: /^(getClass|hashCode|equals|toString|notify|notifyAll|wait|clone|finalize|name|ordinal|compareTo|getDeclaringClass|values|valueOf|describeConstable)$/,
  kotlin: /^(hashCode|equals|toString|copy|component\d|name|ordinal|compareTo|values|valueOf|entries|let|run|apply|also|takeIf|takeUnless|to|javaClass|invoke|getClass|class)$/,
  csharp: /^(ToString|Equals|GetHashCode|GetType|MemberwiseClone|ReferenceEquals|CompareTo|HasFlag|Invoke|Deconstruct|With|BeginInvoke|EndInvoke|HasValue|Value)$/,
  python: /^(__\w+__|mro|name|value|replace|_\w+)$/, go: /^$/,
  ecma: /^(toString|valueOf|hasOwnProperty|isPrototypeOf|toLocaleString|constructor|call|apply|bind|name|length|prototype|displayName|then|catch|finally|\$\w+|_\w+|__\w+)$/,
};

/** A method called on something that has none of that name, though everything it is made of is in the project; or null. `names`: the classes it was looked for in. */
export function absent(r, e, site) {
  const lang = site.mod.lang;
  if (!EVERY[lang] || !e.call || e.k !== 'attr' || e.quiet || EVERY[lang].test(e.n) || (lang === 'ecma' && !/\.(ts|tsx|mts|cts)$/.test(site.mod.path))) return null;
  if (lang === 'ecma' || lang === 'kotlin') { if (e.o?.k === 'super') return null; }
  const env = site.env(), on = [...(e.o?.k === 'super' ? r.above(e.n, env) : r.expr(e.o, env))];
  if (!on.length || r.targets(e, env).size || r.expr(e, env).size) return null;
  // only a value whose type is written down or that was made here: not one worked out from what passes through
  const certain = e.o.k === 'this' || e.o.k === 'const' || fresh(r, e.o, env) || (e.o.k === 'name' && told(r, e.o.n, env, on)) || (lang === 'go' && typed(r, e.o, env, on));
  if (!certain || (lang === 'ecma' && /^on[a-z]/.test(e.n))) return null;
  for (const v of on) {
    if ((v.k !== 'inst' && v.k !== 'class') || r.owners.get(v.c)?.mod.lang !== lang || r.held(v, e.n).length) return null;
    for (const b of r.line(v)) {
      const c = b.c, w = r.owners.get(c);
      if (lang === 'ecma' && addedTo(r, w.mod) || w.mod.home?.mods?.some((m) => m.generates)) return null;
      if (c.same || c.union || c.under || c.tps?.length && lang === 'ecma' || w.kind !== 'class') return null;
      if ((c.bases || []).some((t) => !t || ![...r.type(t, r.classEnv(c, b))].some((x) => x.k === 'inst'))) return null;   // a parent from outside
      if (c.open || c.wrapped || (c.fns || []).some((f) => /^(__getattr__|__getattribute__|method_missing|__call|__callStatic|invoke)$/.test(f.name))) return null;
      if (/^(annotation|enum|record|delegate)$/.test(c.kind || '')) return null;
    }
    if (e.o.k === 'this' && r.heirs(v.c).size) return null;                                   // a subclass may have it
  }
  return { name: e.n, line: e.line, on: on[0].c, names: [...new Set(on.flatMap((v) => r.line(v)).map((b) => b.c.name))].filter(Boolean) };
}
/** `Pay()`, `new Pay()`: an object made on the spot. */
function fresh(r, e, env) { if (e?.k !== 'call' || !e.f) return false; if (e.made) return true; const f = [...r.expr(e.f, env)]; return f.length === 1 && f[0].k === 'class'; }
/** A name whose type is written where it is declared, or that holds one thing made on the spot. */
function told(r, n, env, on) {
  // the type written must be the very one found: `Props` that stands for two others proves nothing
  const same = (t) => t?.k === 't' && on.every((v) => v.c?.name === t.n.split(/[.\\]/).pop());
  for (let x = env; x; x = x.up) { const b = r.table(x.fn).get(n); if (b && env.lang.implicitThis && env.self && r.has(env.self, n)) return false; if (b) return b.length === 1 && ((b[0].k === 'type' && same(b[0].t)) || (b[0].k === 'param' && same(b[0].p.t)) || (b[0].k === 'expr' && fresh(r, b[0].e, x)) || (b[0].k === 'join' && b[0].of[0]?.k === 'type' && same(b[0].of[0].t))); }
  const b = r.table(env.mod).get(n); return !!b && b.length === 1 && b[0].k === 'def' && !!b[0].c;
}

/**
 * Go: the type of a value is fixed where the value comes in, and it is written there: in `Shelf{}` and `new(Shelf)`, as the
 * result of the function that is called, at the receiver, or at the field. A name has the type of what it was made with.
 */
function typed(r, e, env, on) {
  const same = (t) => t?.k === 't' && on.every((v) => v.c?.name === t.n.split('.').pop());
  // (of the one function that is called; in `func Same[T any](x T) T` the name is not that of a type)
  const result = (call, i) => { const [f, more] = call?.k === 'call' && call.f ? r.targets(call.f, env).keys() : [], t = i === undefined ? f?.ret : f?.ret?.t?.[i]; return !more && !f?.tps?.includes(t?.n) && same(t); };
  if (e?.k === 'cast') return !e.e && same(e.t);
  if (e?.k === 'call') return result(e);
  if (e?.k === 'attr') { const l = [...r.expr(e.o, env)]; return l.length === 1 && l[0].k === 'inst' && typed(r, e.o, env, l) && same(r.line(l[0]).map((b) => b.c.fields?.find((x) => x.n === e.n)).find(Boolean)?.t); }
  if (e?.k !== 'name') return false;
  const made = (b, x) => (b.k === 'param' ? !!b.p.self || (!b.p.rest && same(b.p.t)) : b.k === 'type' ? same(b.t) : b.k === 'join' ? (b.of[0]?.k === 'type' ? same(b.of[0].t) : b.of.every((y) => made(y, x))) : b.k === 'fallback' || b.k === 'expr' ? typed(r, b.e, x, on) : b.k === 'item' && b.of?.k === 'expr' ? result(b.of.e, b.i) : false);
  for (let x = env; x; x = x.up) { const b = r.table(x.fn).get(e.n); if (b) return b.length > 0 && b.every((y) => made(y, x)); }
  return false;
}

/** Can somebody put more into the object a CommonJS file gives out (commonjs.mjs)? Everybody who takes the file in is looked at; one that cannot be looked at may. */
function reachable(r, m) {
  r.reachable ||= new Map();
  if (!r.reachable.has(m)) {
    const unseen = r.around?.files?.size ? r.around.takers([m.path]).some((p) => !r.file(p)) : [...r.known?.keys() || []].some((p) => languageOf(p) === 'ecma' && !r.mods.has(p));
    r.reachable.set(m, unseen || [...r.mods.values()].some((x) => x !== m && x.lets?.some((from) => r.langs.ecma.module(r, { from, name: '*' }, x).includes(m))));
  }
  return r.reachable.get(m);
}
/** Does a module give out this name? true, false, or null when that cannot be known from here. */
function gives(r, m, n, seen = new Set()) {
  if (seen.has(m)) return false;
  seen.add(m);
  const lang = r.langs[m.lang], t = r.table(m);
  // CommonJS: `module.exports = { pay, total }` says it all. What else the file has is its own
  if (m.whole ? m.whole.includes(n) : m.exports.has(n) || t.has(n) || (m.names || []).some((x) => x.name === n)) return true;
  // plain JavaScript may have its types in a file beside it
  if (/\.[mc]?jsx?$/.test(m.path)) for (const end of ['.d.ts', '.d.mts', '.d.cts']) { const d = r.file(m.path.replace(/\.[mc]?jsx?$/, end)); if (d) { const g = gives(r, d, n, seen); if (g !== false) return g; } }
  if (m.open) return null;
  // (unless somebody else has that object, and may put more into it)
  if (t.has('=')) return !m.whole || reachable(r, m) ? null : false;
  if (!m.gives) return null;
  let known = false;
  for (const s of m.stars || []) { const to = lang.module(r, s, m); if (!to.length) known = null; for (const x of to) { const g = gives(r, x, n, seen); if (g) return true; if (g === null) known = null; } }
  return known;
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
export function gave(r, path, n) { const m = r.file(path); return m?.lang === 'python' ? offers(r, m, n) : m?.lang === 'ecma' ? gives(r, m, n) : undefined; }
/** The names a file gives to others, or null where that cannot be known from here. */
export function given(r, path) {
  const m = r.file(path);
  if (!/^(ecma|python)$/.test(m?.lang)) return null;
  return new Set(m.lang === 'python' ? r.table(m).keys() : m.whole || [...m.exports.keys(), ...(m.exports.size ? [] : r.table(m).keys())]);
}

/** Where `declare module 'name'` is written: [name, file]. */
const declarations = (r) => r.around?.declared || [...r.mods.values()].flatMap((m) => (m.declares || []).map((d) => [d, m.path]));
/** Does another file add to what is in this one: `declare module './shelf' { interface Shelf { far(): void } }`? */
function addedTo(r, m) {
  r.addedTo ||= new Set(declarations(r).flatMap(([from, path]) => { const to = r.langs.ecma.module(r, { from, name: '*' }, { path }); return [...to.map((x) => x.path), to.lack]; }));
  return r.addedTo.has(m.path);
}

/** Names imported or passed on from a file of the project that does not have them: [{ name, from, line, to }]; `unsure` where it may give them in a way that is not seen. */
export function loose(r, path, lines = null) {
  const m = r.file(path), out = [];
  if (m?.lang === 'python') return loosePython(r, m, lines);
  if (m?.lang !== 'ecma') return out;
  r.declared ||= new Set(declarations(r).map(([n]) => n));
  // `const { pay } = require('./pay')` takes a name like an import does
  const required = r.sitesOf(path).flatMap((s) => (s.x.binds || []).flatMap((b) => { const e = b.v?.e?.k === 'wait' ? b.v.e.e : b.v?.e; return e?.k === 'call' && e.from && Array.isArray(b.to) ? b.to.filter((t) => t?.key && !t.or).map((t) => ({ from: e.from, name: t.key, line: e.line })) : []; }));
  for (const i of [...m.imports, ...required]) {
    if (r.declared.has(i.from) || !i.line || i.name === 'default' || (lines && !lines.has(i.line))) continue;
    const to = r.langs.ecma.module(r, i, m);
    const has = to.map((x) => gives(r, x, i.name));
    if (to.length && !has.includes(true)) out.push({ name: i.name, from: i.from, line: i.line, to: to[0].path, ...(has.includes(null) ? { unsure: true } : {}) });
  }
  return out;
}

/** Does a Python module give out this name, to an import or (`star`) to `import *`? true, false, or null when that cannot be known from here. */
export function offers(r, m, n, star = false, seen = new Set()) {
  if (seen.has(m)) return null;
  seen.add(m);
  const sites = r.sitesOf(m.path), t = r.table(m);
  // names that come and go while it runs, and those every module has: there a no is not known. What is written there is there
  const no = /^__\w+__$/.test(n) || (m.fns || []).some((f) => f.name === '__getattr__') || sites.some((s) => (s.x.refs || []).some((e) => (e.k === 'name' && /^(globals|exec|import_module)$/.test(e.n) && e.call) || (e.k === 'attr' && (e.n === 'import_module' || (e.n === 'modules' && e.o?.n === 'sys'))))) ? null : false;
  if (star) {
    const all = t.get('__all__');
    if (all) { const l = all.length === 1 && all[0].k === 'expr' && all[0].e?.e, names = Array.isArray(l) && l.map((e) => e?.v); if (!names || names.some((x) => typeof x !== 'string')) return null; if (!names.includes(n)) return no; }
    else if (n.startsWith('_')) return no;
  }
  if (t.has(n) || (m.names || []).some((x) => x.name === n) || sites.some((s) => s.x.outer?.has?.(n))) return true;
  // a file or a folder beside it
  const dir = m.path.replace(/[^/]*$/, '');
  if (/(^|\/)__init__\.py$/.test(m.path) && [...(r.known || r.mods).keys()].some((p) => p === `${dir}${n}.py` || p.startsWith(`${dir}${n}/`))) return true;
  let known = no;
  for (const s of m.stars || []) { const to = r.langs.python.module(r, s, m); if (!to.length || to.lack) known = null; for (const x of to) { const g = offers(r, x, n, true, seen); if (g) return true; if (g === null) known = null; } }
  return known;
}
/** `from a.b import c` where a/b.py is in the project and has no c. Only where a.b can be nothing else: named from the file itself or from the top of the project. */
function loosePython(r, m, lines) {
  const out = [];
  for (const site of r.sitesOf(m.path)) for (const i of site.x.imports || []) {
    if (!i.line || i.soft || i.name === '*' || (lines && !lines.has(i.line))) continue;
    const at = i.from.replaceAll('.', '/'), top = ['', 'src/'].flatMap((d) => [`${d}${at}.py`, `${d}${at}/__init__.py`]);
    const to = r.langs.python.module(r, i, m).filter((x) => i.from.startsWith('.') || top.includes(x.path));
    // (`a.py` and `a/__init__.py`: the one that could not be opened may be the one that is meant)
    let has = to.length !== 1 || offers(r, to[0], i.name);
    if (has === false && r.langs.python.module(r, i, m).lack) has = null;
    if (!has) out.push({ name: i.name, from: i.from, line: i.line, to: to[0].path, ...(has === null ? { unsure: true } : {}) });
  }
  return out;
}
