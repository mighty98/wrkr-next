// Graphs of a part of a project, in one or two versions: opened, asked, and opened again with what was missing.
import { languageOf } from './load.mjs';
import { open } from './version.mjs';

/** Reads the texts of these files for all versions in one go: starting git is most of the wait. */
export const versionsRead = (versions, paths) => versions[0].fetchIds(versions.flatMap((v) => paths.map((p) => v.files.get(p)?.id)));

/** Opens these files in each version and asks; what the answer went through and was not there is added, until nothing is. @param roomOf () => how much may be open at once (load.mjs `roomNow`), for all versions together; null: everything */
export async function rounds(versions, start, elsewhere, ask, roomOf = null) {
  const paths = new Set(), known = new Set(versions.flatMap((v) => [...v.known.keys()]));
  const add = (p) => { const l = p.endsWith('/') || p.endsWith('.go') ? [p, ...together(known, p)] : p.endsWith('.rs') ? [p, ...above(p)] : [p]; let n = 0; for (const x of l) if (known.has(x) && languageOf(x) && !paths.has(x)) { paths.add(x); n++; } return n; };
  start.forEach(add);
  for (;;) {
    versionsRead(versions, [...versions.flatMap((v) => v.configs), ...paths]);
    const graphs = [], room = roomOf?.() || null;
    for (const v of versions) graphs.push(await open(v, paths, elsewhere, v.around, room));
    const value = ask(graphs), more = graphs.flatMap((g) => g.wanted).filter((p) => !paths.has(p)).reduce((n, p) => n + add(p), 0);
    if (!more) return { value, paths, graphs, room };
  }
}
/** Go's files of one folder are one piece of code; its tests are part of it for each other. */
const together = (known, p) => { const dir = p.slice(0, p.lastIndexOf('/') + 1); return [...known].filter((x) => x.endsWith('.go') && (p.endsWith('_test.go') || !x.endsWith('_test.go')) && x.startsWith(dir) && !x.slice(dir.length).includes('/')); };

/** What a Rust file is called is said by those above it: `mod store;` in lib.rs, store.rs or store/mod.rs. */
const above = (p) => p.split('/').slice(0, -1).flatMap((_, i, l) => { const dir = l.slice(0, i + 1).join('/'); return [`${dir}/lib.rs`, `${dir}/main.rs`, `${dir}/mod.rs`, `${dir}.rs`]; });
