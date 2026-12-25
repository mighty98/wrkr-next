// Where other files of a project use a name of one file: what the graph of the code found, for whoever has it open (a
// review, a proof). A text is judged by what is done with it, and that can be in another file.
import { usesIn, waits } from './statement.js';

/**
 * @param defsIn (path) => what a file defines, @param users (def) => { uses, refs, unseen }: as graph/index.mjs has both
 * @param read (path) => the text of a file on that side of the change
 * @returns (path, name, need) => { uses: [{ path, text, parts }], unseen }, null when the graph does not know this name. `need`: a set that gets the files whose grammar has to be loaded first (statement.js); then the answer is not whole yet
 */
export function followed({ defsIn, users, read }) {
  const kept = new Map();
  return (path, name, need) => {
    const key = `${path}\n${name}`;
    if (kept.has(key)) return kept.get(key);
    const defs = defsIn(path).filter((d) => d.name === name), at = new Map(), out = { uses: [], unseen: false };
    let whole = true;
    for (const d of defs) { const u = users(d); out.unseen ||= u.unseen.length > 0; for (const x of [...u.uses, ...u.refs]) if (x.from.path !== path) (at.get(x.from.path) ?? at.set(x.from.path, new Set()).get(x.from.path)).add(x.line); }
    for (const [p, lines] of [...at].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const text = read(p), got = text === null ? null : usesIn(text, p, name, [...lines].sort((a, b) => a - b));
      if (got) for (const u of got) out.uses.push({ path: p, text, parts: u.parts }); else if (text !== null && need && waits(p)) { need.add(p); whole = false; } else out.unseen = true;
    }
    const answer = defs.length ? out : null;
    if (whole) kept.set(key, answer);
    return answer;
  };
}
