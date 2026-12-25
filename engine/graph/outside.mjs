// A name of the project is gone, and a line still uses it. Is that wrong? Only where the name can come from nowhere else. The
// language may have one of that name, a file may take in everything of a library, a class may have it from a parent that is not
// of the project. Where every place it can come from is seen, the answer is certain; where one is not, it is not known.
import { EVERYBODY, SOMEWHERE } from './everybody.mjs';
import { isMarkup } from './markup.mjs';
import { closes } from './closes.mjs';
import { certain, gave, offers } from './proofs.mjs';

/** Languages in which a class is not closed: who else can give it a method. In the others all of them stand in the class, and in what it is made of. */
const ADDED = {
  kotlin: 'a library can have a function written for it', csharp: 'a library can have an extension method for it', swift: 'an extension in a library can have it', rust: 'a trait of a library can have it',
  ruby: 'Ruby lets a program add it while it runs', python: 'Python lets a program add it while it runs',
};
/** Languages in which a bare name may be a member of the class around it. */
const WITHIN = new Set(['java', 'kotlin', 'csharp', 'swift', 'cpp', 'ruby']);

/** Does the language itself give this name to every file? */
export const everybodys = (lang, name) => !!EVERYBODY[lang]?.has(name);

/** Can what `e` names come from a place that is not seen here? Which one, in words; null when there is none. */
export function open(r, e, site) {
  const { mod } = site, env = site.env();
  if (e.k === 'attr') return member(r, e, env);
  // it is taken in by its name, and what it is taken from does not have it
  if ((mod.imports || []).some((i) => (i.as || i.name) === e.n && r.langs[mod.lang].module?.(r, i, mod)?.length)) return null;
  if (WITHIN.has(mod.lang)) for (let x = env; x; x = x.up) { const why = x.self && made(r, x.self); if (why) return why; }
  return !FROM[mod.lang] || FROM[mod.lang](r, mod, e, env) ? 'something that the file takes in as a whole can give it' : null;
}
function member(r, e, env) {
  const on = [...(e.o?.k === 'super' ? r.above(e.n, env) : r.expr(e.o, env))];
  if (!on.length || (env.mod.lang === 'ecma' && !certain(r, e, env, on))) return 'what it is called on is not known';
  for (const v of on) { const why = v.k === 'mod' ? gave(r, v.m.path, e.n) !== false && `${v.m.path} can give it in a way that only shows while it runs` : v.k === 'inst' || v.k === 'class' ? elsewhere(r, v, env.mod.path) : 'what it is called on is not known'; if (why) return why; }
  return null;
}
/** Can an object of a class of the project have a method that stands neither in the class nor in what it is made of? From where, in words; null when it cannot. */
export function elsewhere(r, v, from) { return made(r, v) || written(r, v, from); }
/** The same for a class whose parts are all seen: who can write a method for it that does not stand there. `from`: the file of the call. */
export function written(r, v, from) {
  if (r.owners.get(v.c)?.mod.lang === 'ecma') return closes(r, v, from);
  for (const { c } of r.line(v)) {
    const w = r.owners.get(c).mod;
    // Go: a program writes more of the package. Java: a tool that the compiler runs may write into a class that has a mark of its own
    if (w.home?.mods?.some((m) => m.generates)) return `a program writes a part of this package (go:generate in ${w.home.mods.find((m) => m.generates).path})`;
    const mark = w.lang === 'java' && [c, ...(c.fields || [])].flatMap((x) => x.said || []).find((x) => !everybodys('java', x.n));
    if (mark) return `what @${mark.n} stands for can write it`;
  }
  return ADDED[r.owners.get(v.c)?.mod.lang] || null;
}
/** What a class is made of that is not seen: a parent from outside, something that answers to any name. In words, or null. */
export function made(r, v) {
  for (const { c, ...b } of r.line(v)) {
    const any = (c.fns || []).find((f) => ANY[r.owners.get(c).mod.lang]?.includes(f.name)), w = r.owners.get(c).mod;
    if (any) return `${c.name} answers to every name (${any.name})`;
    if (c.open || w.broken) return `not all of ${c.name} is written down`;
    if (w.lang === 'python' && (c.marked || c.kw?.metaclass)) return `the ${c.marked ? 'decorator' : 'metaclass'} of ${c.name} can put more into it`;
    if ((c.bases || []).some((t) => !t || ![...r.type(t, r.classEnv(c, { c, ...b }))].some((x) => x.k === 'inst'))) return `${c.name} is made from something outside of the project`;
  }
  return null;
}
/** The method by which an object answers to a name that nobody has written, as each language calls it. */
const ANY = { python: ['__getattr__', '__getattribute__'], ruby: ['method_missing'], php: ['__call', '__callStatic'] };

/** By language: can a bare name come from what a file takes in as a whole, or from what everybody is given? */
const FROM = {
  // the parts of a page get names from their framework; a test tool gives words to the tests
  ecma: (r, m, e) => SOMEWHERE.ecma.has(e.n) || isMarkup(m.path) || r.isTest(m.path),
  python: (r, m, e) => offers(r, m, e.n) !== false,
  java: (r, m) => m.wide.some((w) => (w.fixed ? !r.types.has(w.from) : !r.pkgs.has(w.from) && !r.types.has(w.from))),
  go: (r, m) => m.dots.some((d) => !r.langs.go.package(r, d.from)),
  cpp: (r, m) => { const seen = r.langs.cpp.reach(r, m); return [...seen].some((x) => (x.includes || []).some((i) => ![...seen].some((y) => y !== x && (y.path === i || y.path.endsWith(`/${i.replace(/^(\.\.?\/)+/, '')}`))))); },
  // a method called by its name alone is one of the classes around it, or of a class that is taken in with `using static`
  csharp: (r, m, e) => !e.call || e.made || (m.reach || m.wide).some((w) => w.fixed && !r.types.has(w.from)),
  // what a glob of the project gives can again be a glob of a crate
  rust: (r, m) => (m.uses || []).some((u) => u.glob) && [...r.mods.values()].some((x) => x.lang === 'rust' && (x.uses || []).some((u) => u.glob && !/^(crate|self|super)$/.test(u.path[0]) && ![...r.mods.values()].some((y) => y.lang === 'rust' && y.path.endsWith(`/${u.path[0]}.rs`)))),
  // a class goes by its full name; a function that is not there is looked for among everybody's
  php: (r, m, e) => !!e.call && !e.made,
};
