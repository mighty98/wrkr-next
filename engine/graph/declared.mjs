// TypeScript: what files declare for others.
/** Stands for every object, among the names that files declare something for (ecma.mjs). */
export const EVERYONE = '<every object>';
/** Where `declare module 'name'` is written, and what is declared for every object: [name, file]. */
export const declarations = (r) => r.around?.declared || [...r.mods.values()].flatMap((m) => (m.declares || []).map((d) => [d, m.path]));
