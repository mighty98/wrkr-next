// TypeScript: what files declare for others.
/** Stands for every object, among the names that files declare something for (ecma.mjs). */
export const EVERYONE = '<every object>';
/** Where `declare module 'name'` is written, and what is declared for every object: [name, file]. What an open file says counts, and of the others what was kept of them; `there`: is this file in the project now? */
export const declarations = (r, there) => [...(r.around?.declared || []).filter(([, p]) => !r.mods.has(p) && there(p)), ...[...r.mods.values()].flatMap((m) => (m.declares || []).map((d) => [d, m.path]))];
