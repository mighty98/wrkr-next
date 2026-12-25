// TypeScript: the compiler knows every method of a class. They stand in the class, in what it is made of, and in what a file
// declares for it. So a method that none of them has is an error of the compiler, unless something is not seen. A program can
// also put one there while it runs and hide it from the compiler: whoever does that names the class, or marks it.
const TYPED = /\.(ts|tsx|mts|cts)$/;
/** Stands for every object, among the names that files declare something for (ecma.mjs). */
export const EVERYONE = '<every object>';

/** Who can give an object of this class a method that is not in it, for a call written in the file `from`? In words; null when all of them are seen and none does. */
export function closes(r, v, from) {
  if (!TYPED.test(from)) return 'JavaScript lets a program add it while it runs';
  for (const { c } of r.line(v)) {
    const { mod } = r.owners.get(c), by = addedTo(r, c);
    if (!TYPED.test(mod.path)) return 'JavaScript lets a program add it while it runs';
    if (by) return `${by} adds to what ${c.name} has`;
    if (c.marked) return `the decorator at ${c.name} can add it`;
    // a program that puts something into a class takes hold of its prototype, or of the class itself
    const users = r.around?.files?.size ? new Set([mod.path, ...r.around.referring(r.around.numbers(mod.path, c.q))]) : r.mods.keys();
    for (const p of users) {
      if (!r.file(p)) return `${p} uses ${c.name}, and could not be opened`;
      for (const s of r.sitesOf(p)) for (const e of s.x.refs || []) if (e.k === 'attr' && (e.n === 'prototype' || (e.store && v.k === 'class')) && [...r.expr(e.o, s.env())].some((x) => x.k === 'class' && x.c === c)) return `${p}:${e.line} can put it into ${c.name}`;
    }
  }
  return null;
}

/** Where `declare module 'name'` is written, and what is declared for every object: [name, file]. */
export const declarations = (r) => r.around?.declared || [...r.mods.values()].flatMap((m) => (m.declares || []).map((d) => [d, m.path]));
/** Does a file that adds to the class say that it has this method? Then it is there. */
export function declares(r, v, n) {
  return r.owners.get(v.c)?.mod.lang === 'ecma' && r.line(v).some(({ c }) => { const by = addedTo(r, c), m = by && r.file(by); return !!m && m.classes.some((x) => x.is?.interface && [...x.fns, ...x.fields].some((y) => (y.name ?? y.n) === n)); });
}
/** A file that adds to a class where it stands or where it is passed on (`declare module './shelf' { interface Shelf { far(): void } }`), or to every object; or null. */
export function addedTo(r, c) {
  const { ecma } = r.langs, own = r.owners.get(c).mod;
  for (const [name, path] of declarations(r)) {
    if (name === EVERYONE) return path;
    if (path === own.path && !name.startsWith('.')) continue;
    const to = ecma.module(r, { from: name, name: '*' }, { path });
    if (to.lack === own.path || to.some((m) => m === own || [c.name, ...m.exports?.keys() || []].some((n) => [...r.exported(m, n) || []].some((x) => x.c === c)))) return path;
  }
  return null;
}
