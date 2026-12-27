// Changed files that are there and could not be opened: no memory was left for them, they are too long, or their reader gave
// up. Nobody knows what such a file has now, so what seems to be gone elsewhere may be in it.
import { BY_PATH, languageOf } from '../../../graph/load.mjs';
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

/**
 * Which facts a file that is not open could still explain, by the names in `by`: that of what seems to be gone or not to fit, and
 * those of the class it was looked for in. Whoever gives such a name writes it down. So either it stands in that file, or
 * the file hands on, without a name, what another file defines: a namespace opened for everybody, a trait for every type.
 * Where a file names what it takes and from where (JavaScript, Python), the way there was followed: only a changed file can
 * have brought something new, and only by its name.
 */
export function open(repo, closed, facts, links) {
  const words = [...new Set(facts.flatMap((f) => f.by || []))], changed = new Set([...closed.keys()].flatMap((f) => [f.path, f.oldPath || f.path])), shut = new Set([...changed, ...repo.change.out, ...(links?.graph.failed || []).map((x) => x.path)]);
  if (!shut.size || !words.length) return new Set();
  const written = [repo.base, repo.head].map((ref) => writers(repo.root, ref, words)), { mods, around } = links.graph.resolver;
  const named = (p) => BY_PATH.has(languageOf(p)), silent = [...shut].some((p) => !named(p));
  const writes = (f, files) => f.by.some((n) => written.some((m) => [...m.get(n)].some((p) => files.has(p))));
  const defines = (p, n) => (mods.has(p) ? links.defs(p).some((d) => bare(d.name) === n) : [n, `.${n}`].some((x) => new Set(around?.named(x)).has(p)));
  const elsewhere = (f) => [...written[1].get(f.by[0])].some((p) => p !== f.of && languageOf(p) && !named(p) && defines(p, f.by[0]));
  return new Set(facts.filter((f) => f.by && (named(f.file) ? writes(f, changed) : writes(f, shut) || (silent && elsewhere(f)))));
}
