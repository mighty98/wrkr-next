// The first part of a review, while the project is looked at as a whole for the first time: what is certain from the files
// a change reaches directly. Nothing told here is ever taken back, so what another file could still explain is left out:
// a method (a subclass may take other arguments, or have it), and what is only not found yet.
import { Early } from '../../../graph/early.mjs';
import { Links } from './links.js';
import { byWeight, changedIn, dangling, misfits, stillThere } from './proven.js';

/** @returns {{ facts, later }} later: changed names that too many files write to look at them now */
export async function analyzeEarly(repo, files) {
  const early = new Early(repo.change), read = files.filter((f) => !f.binary && early.covers(f.path) && Links.reads(f.path));
  if (!read.length) return { facts: [], later: [] };
  await early.open();
  const both = () => { const head = Links.early(early, 'head'), base = Links.early(early, 'base'); head.proofs = certain(head); return [head, base]; };
  const symbols = byWeight(await early.ask(() => changedIn(read, ...both()))).filter((s) => s.change === 'removed' || s.change === 'signature');
  await early.reach([...new Set(symbols.map((s) => s.name))].filter((n) => n && n[0] !== '<'));
  const now = symbols.filter((s) => !early.later.includes(s.name));
  const facts = await early.ask(() => {
    const [head, base] = both(), out = [];
    for (const s of now) {
      const def = s.change === 'removed' && !s.parent && base.find(s.file, { name: s.name, start: s.oldStart, end: s.oldEnd });
      const gone = def && dangling(files, s, base.users(def).map((u) => stillThere(repo, head, u, s)).filter(Boolean));
      if (gone) out.push(gone);
    }
    return [...out, ...misfits(read, head, (p) => early.covers(p), now)];
  });
  return { facts, later: early.later };
}
/** A function is what it is; what a method is depends on classes that are not here yet. */
const certain = (links) => { const all = links.proofs.bind(links); return (file, lines) => { const p = all(file, lines); return { calls: p.calls.filter((c) => !/[.#]|::/.test(c.to.name)), missing: [], loose: p.loose, twice: p.twice }; }; };
