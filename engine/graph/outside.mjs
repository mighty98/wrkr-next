// A name of the project is gone, and a line still uses it. Is that wrong? Only where the name can come from nowhere else. The
// language may have one of that name, a file may take in everything of a library, a class may have it from a parent that is not
// of the project. Where every place it can come from is seen, the answer is certain; where one is not, it is not known.
import { EVERYBODY, SOMEWHERE } from './everybody.mjs';
import { isMarkup } from './markup.mjs';
import { gave, offers } from './proofs.mjs';

/** Languages in which code elsewhere adds methods to a type of the project: extensions, open classes, traits of a library. */
const ADDED = new Set(['kotlin', 'csharp', 'swift', 'ruby', 'rust']);
/** Languages in which a bare name may be a member of the class around it. */
const WITHIN = new Set(['java', 'kotlin', 'csharp', 'swift', 'cpp', 'ruby']);

/** Does the language itself give this name to every file? */
export const everybodys = (lang, name) => !!EVERYBODY[lang]?.has(name);

/** Can what `e` names come from a place that is not seen here? */
export function open(r, e, site) {
  const { mod } = site, env = site.env();
  if (e.k === 'attr') return member(r, e, env);
  // it is taken in by its name, and what it is taken from does not have it
  if ((mod.imports || []).some((i) => (i.as || i.name) === e.n && r.langs[mod.lang].module?.(r, i, mod)?.length)) return false;
  if (WITHIN.has(mod.lang)) for (let x = env; x; x = x.up) if (x.self && !whole(r, x.self)) return true;
  return FROM[mod.lang] ? FROM[mod.lang](r, mod, e, env) : true;
}
function member(r, e, env) {
  const on = [...(e.o?.k === 'super' ? r.above(e.n, env) : r.expr(e.o, env))];
  return !on.length || on.some((v) => (v.k === 'mod' ? gave(r, v.m.path, e.n) !== false : ADDED.has(env.mod.lang) || (v.k !== 'inst' && v.k !== 'class') || !whole(r, v)));
}
/** Is everything a class can have written in the project: no parent from outside, nothing that answers to any name? */
function whole(r, v) {
  return r.line(v).every(({ c, ...b }) => !c.open && !c.wrapped && !(c.fns || []).some((f) => /^(__getattr__|__getattribute__|method_missing|__call|__callStatic|invoke)$/.test(f.name))
    && (c.bases || []).every((t) => t && [...r.type(t, r.classEnv(c, { c, ...b }))].some((x) => x.k === 'inst')));
}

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
