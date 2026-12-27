// Changed files that are there and could not be opened: no memory was left for them, they are too long, or their reader gave
// up. Nobody knows what such a file has now, so what seems to be gone elsewhere may be in it. What is found all the same is
// told, as not decided (analyze.js).
import { languageOf } from '../../../graph/load.mjs';
import { writers } from '../../../graph/project.mjs';
import { bare } from './links.js';

/** Which of these changed files are closed, in one version or in both: Map of the file -> why. */
export function closedOf(repo, files, links, old) {
  const { out } = repo.change, failed = (l, p) => l?.graph.failed.find((x) => x.path === p)?.reason, why = new Map();
  for (const f of files) {
    const was = f.oldPath || f.path, reason = out.has(f.path) || out.has(was) ? 'there was not enough memory to open it' : (f.status !== 'deleted' && failed(links, f.path)) || (f.status !== 'added' && failed(old, was));
    if (reason) why.set(f, reason);
  }
  return why;
}

/** Java and Kotlin call each other by name; every other language only takes a name from files of its own. */
const kin = (path) => { const l = languageOf(path); return l === 'kotlin' ? 'java' : l; };

/**
 * Which facts a file that is not open could explain: Map of the fact -> that file. Where the language has a reader
 * (engine/graph/understood) that one has looked already at every file that can have the name, open in the graph or not, and
 * said so where one could not be read. In the other languages any file of the language can give it. One that writes none of the names (`by`: the name, and the class it was looked for
 *   in) does not define them. It can still hand on what another file defines, without a name: a namespace opened for everybody,
 *   a trait for every type; then that other file is one that has it.
 */
export function open(repo, closed, facts, links) {
  const may = new Map(), { mods, around, understood } = links?.graph.resolver || {}, asked = facts.filter((f) => f.by && !understood?.reads(languageOf(f.file)));
  const changed = [...closed.keys()].flatMap((f) => [f.path, f.oldPath || f.path]), shut = [...new Set([...changed, ...repo.change.out, ...(links?.graph.failed || []).map((x) => x.path)])];
  if (!shut.length || !asked.length) return may;
  const written = [repo.base, repo.head].map((ref) => writers(repo.root, ref, [...new Set(asked.flatMap((f) => f.by))]));
  const defines = (p, n) => (mods.has(p) ? links.defs(p).some((d) => bare(d.name) === n) : [n, `.${n}`].some((x) => new Set(around?.named(x)).has(p)));
  for (const f of asked) {
    const near = shut.filter((p) => kin(p) === kin(f.of));
    const writes = near.find((p) => f.by.some((n) => written.some((m) => m.get(n).has(p))));
    const handed = !writes && near.length && [...written[1].get(f.by[0])].some((p) => p !== f.of && kin(p) === kin(f.of) && defines(p, f.by[0]));
    if (writes || handed) may.set(f, writes || near[0]);
  }
  return may;
}
