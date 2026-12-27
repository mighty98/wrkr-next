// Graphs of a part of a project, in one or two versions: opened, asked, and opened again with what was missing.
import { languageOf, load } from './load.mjs';
import { LONG } from './project.mjs';
import { open } from './version.mjs';

/** Reads the texts of these files for all versions in one go: starting git is most of the wait. */
export const versionsRead = (versions, paths) => versions[0].fetchIds(versions.flatMap((v) => paths.map((p) => v.files.get(p)?.id)));

/** Opens these files in each version and asks; what the answer went through and was not there is added, until nothing is. @param roomOf () => how much may be open at once (load.mjs `roomNow`), for all versions together; null: everything; @param first files that come before all others when there is little room, in every version or in none */
export async function rounds(versions, start, elsewhere, ask, roomOf = null, first = []) {
  const paths = new Set(), known = new Set(versions.flatMap((v) => [...v.known.keys()]));
  const add = (p) => { const l = p.endsWith('/') || p.endsWith('.go') ? [p, ...together(known, p)] : p.endsWith('.rs') ? [p, ...above(p)] : [p]; let n = 0; for (const x of l) if (known.has(x) && languageOf(x) && !paths.has(x)) { paths.add(x); n++; } return n; };
  start.forEach(add);
  for (;;) {
    versionsRead(versions, [...versions.flatMap((v) => v.configs), ...paths]);
    const graphs = [], room = roomOf?.() || null, had = room && first.length ? await firstOf(versions, first, room) : [];
    for (const [i, v] of versions.entries()) graphs.push(await open(v, paths, elsewhere, v.around, room, had[i]));
    const value = ask(graphs), more = graphs.flatMap((g) => g.wanted).filter((p) => !paths.has(p)).reduce((n, p) => n + add(p), 0);
    if (!more) return { value, paths, graphs, room };
  }
}
/** The facts of these files, for each version: Map path -> facts, without those that did not fit in one of them. */
async function firstOf(versions, first, room) {
  const had = [];
  for (const v of versions) had.push(new Map((await load(first.filter((p) => v.files.has(p)).map((p) => v.files.get(p)), { store: v.store, read: v.read, limit: LONG, room })).mods.map((m) => [m.path, m])));
  for (const m of had) for (const p of room.out || []) m.delete(p);
  return had;
}
/** Go's files of one folder are one piece of code; its tests are part of it for each other. */
const together = (known, p) => { const dir = p.slice(0, p.lastIndexOf('/') + 1); return [...known].filter((x) => x.endsWith('.go') && (p.endsWith('_test.go') || !x.endsWith('_test.go')) && x.startsWith(dir) && !x.slice(dir.length).includes('/')); };

/** What a Rust file is called is said by those above it: `mod store;` in lib.rs, store.rs or store/mod.rs. */
const above = (p) => p.split('/').slice(0, -1).flatMap((_, i, l) => { const dir = l.slice(0, i + 1).join('/'); return [`${dir}/lib.rs`, `${dir}/main.rs`, `${dir}/mod.rs`, `${dir}.rs`]; });
