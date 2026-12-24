// The same way in two versions of a project. A way has no name of its own, so it is known by what it is: the place in the
// project, the words on it, and what it runs. Two are the same only when these are equal, never when they are alike.

const what = (w) => JSON.stringify([w.kind, w.on.tag ?? null, w.on.address ?? null, w.on.key ?? null, w.on.command ?? null, w.row ? w.row.fields : null]);
const runs = (w) => JSON.stringify(w.code.filter((c) => !c.top).map((c) => c.name).filter(Boolean).sort());
/** From the closest to the loosest: each still says one thing for certain. */
const SAME = [
  (w) => `${w.path} ${what(w)} ${w.says} ${runs(w)}`,
  (w) => `${w.path} ${what(w)} ${w.says}`,                       // it runs something else now
  (w) => (runs(w) === '[]' ? null : `${w.path} ${what(w)} ${runs(w)}`),   // it is called something else
  (w) => (runs(w) === '[]' ? null : `${what(w)} ${w.says} ${runs(w)}`),   // it stands somewhere else
  (w) => (w.says && w.on.tag ? `${what(w)} ${w.says}` : null),
  (w) => (w.row || w.on.address || w.on.command ? what(w) : null),
];

/** Map from the id of a way now to the one it was before. */
export function pair(before, after) {
  const out = new Map(), was = new Set(before), now = new Set(after);
  for (const by of SAME) {
    const old = group(was, by), fresh = group(now, by);
    // several that are equal in all this are told apart by their order
    for (const [k, l] of fresh) { const o = old.get(k); if (!o || (l.length !== o.length && l.length + o.length > 2 && by !== SAME[0])) continue; l.forEach((w, i) => { if (o[i]) { out.set(w.id, o[i].id); was.delete(o[i]); now.delete(w); } }); }
  }
  return out;
}
const group = (l, by) => { const m = new Map(); for (const w of l) { const k = by(w); if (k !== null) m.set(k, [...m.get(k) || [], w]); } return m; };
