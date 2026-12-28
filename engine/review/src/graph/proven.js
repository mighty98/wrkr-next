// What a change does to the definitions in it, and what can be proven wrong about that without a model: calls that cannot
// fit, names that are not there any more, something written twice. Asked with who uses what in the whole project
// (analyze.js), and before that is known with what the change reaches first (early.js).
import { said } from '../../../graph/understood/index.mjs';
import { RESOLUTION } from './resolution.js';
import { bare } from './links.js';

/** The definitions a change touches: [{ file, name, parent, kind, start, end, change: 'added', 'removed', 'signature' or 'body', oldStart, oldEnd }]. */
export function changedIn(read, links, old) {
  return read.flatMap((f) => {
    const now = f.status === 'deleted' ? [] : links.defs(f.path) || [], was = f.status === 'added' ? [] : old.defs(f.oldPath || f.path) || [];
    const nowBy = new Map(now.map((d) => [d.name, d])), wasBy = new Map(was.map((d) => [d.name, d])), touched = new Set();
    for (const h of f.hunks) for (const l of h.lines) {
      const [here, there, line] = l.type === '+' ? [now, wasBy, l.newLine] : l.type === '-' ? [was, nowBy, l.oldLine] : [[]], d = innermost(here, line);
      if (d) touched.add(d.name);
      // (a class and its methods can stand on one line: what the other version does not have changed for certain)
      for (const x of here) if (x.start <= line && line <= x.end && !there.has(x.name)) touched.add(x.name);
    }
    return [...touched].map((name) => {
      const d = nowBy.get(name), o = wasBy.get(name), parent = name.slice(0, name.lastIndexOf(bare(name))).split(/[.#]|::/).filter((x) => x && x[0] !== '<').join('.');   // (a function without a name is `<function>`)
      const change = !o ? 'added' : !d ? 'removed' : links.shape(d) !== old.shape(o) ? 'signature' : 'body';
      return { file: d ? f.path : f.oldPath || f.path, name: bare(name), parent: parent || null, kind: (d || o).kind, start: d?.start ?? null, end: d?.end ?? null, change, oldStart: o?.start, oldEnd: o?.end };
    });
  });
}

/** What is still used of something that was removed, as a fact, or null. `places`: [{ file, line }]. */
export function dangling(files, s, places) {
  const live = places.filter((u) => !u.via && !u.stops);
  return live.length ? gone(files, s, live) : null;
}
/** What the TypeScript compiler says about it, where all of these places are its to judge; and what is known of whether it is asked. Otherwise it is so when the program runs. */
const judged = (places) => {
  if (!places.every((u) => u.rejected)) return '';
  const out = [...new Set(places.filter((u) => !u.rejected.listed).map((u) => u.rejected.path))];
  return ` The TypeScript compiler rejects it.${out.length ? ` (No tsconfig of the project lists ${out.join(', ')}: it is only checked where another file takes it in.)` : ''}`;
};
const bareOf = (places) => places.map(({ rejected, ...u }) => u);
const gone = (files, s, live) => (
  { kind: 'dangling-reference', resolution: RESOLUTION.exact, file: s.file, line: removalLine(files, s), elsewhere: bareOf(live), symbol: s.name, by: [s.name, ...(s.parent ? s.parent.split('.') : [])], of: s.file, ...(s.parent ? { method: true } : {}), detail: `\`${s.name}\` is gone from ${s.file} but is still used at ${listed(live)}.${judged(live)}` });
/** The same where something that is not seen may give the name now: the finding, with `stops`, the places where it could not be followed; or null. */
export function maybeDangling(files, s, places) {
  const l = places.filter((u) => !u.via && u.stops);
  return l.length ? { ...gone(files, s, l), stops: l.flatMap((u) => u.stops) } : null;
}
/**
 * Where a finding could not be followed any further, from what the graph says: [{ file, line, what }]. In a language that is not
 * read closely enough there is no such place. Then it is both that the finding stands on: what was called, and what it was measured against.
 */
const stopsAt = (why, ...stands) => ({ stops: why.file ? [why] : stands.map(({ file, line }) => ({ file, line, what: why.what })) });
/** A fact as it is told: without `by`, the names it was looked for by, `of`, the file it was looked for in, and `method` (closed.js). */
export const told = ({ by, of, method, ...fact }) => fact;
/** `Shop.Orders.save` -> Shop, Orders, save */
const parts = (name) => name.split(/[.#]|::/).filter((x) => x && x[0] !== '<');
/** Every place, in words: a person has to go to each. */
const listed = (l) => [...new Set([...l].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line)).map((u) => `${u.file}:${u.line}`))].join(', ');

/**
 * What other files still take by name from the files of a change that do not have it any more, JavaScript and Python: a
 * program there ends at the import, and nobody compiles it before. { names: Map of `file name` -> places, facts } where
 * the facts are files that are gone as a whole. A file that may give the name in another way is not in it (proofs.mjs).
 * `stops` at such a fact: where it could not be followed, [{ file, line, what }].
 */
export function takenAway(files, links, old, covered) {
  const names = new Map(), facts = [], changed = new Set(files.map((f) => f.path));
  for (const f of files) {
    const was = f.status === 'added' ? null : f.oldPath || f.path;
    if (!was || !covered(was)) continue;
    const gone = f.status === 'deleted' || was !== f.path, had = old.graph.given(was), has = gone ? null : links.graph.given(f.path);
    if (!had || (has && [...had].every((n) => has.has(n)))) continue;
    const lost = [];
    for (const t of new Set([...old.takers([was]), ...links.takers([gone ? was : f.path])])) {
      const key = (i) => `${i.from} ${i.name}`, { loose, unsure } = links.proofs(t, null);
      // the file itself is not there: what was found under this address is not any more, or is not in its folder (`from . import views`)
      if (gone) {
        const before = new Set(old.graph.taken(t).filter((i) => i.to.includes(was)).map(key)), out = new Set(loose.map(key));
        const still = links.graph.taken(t).filter((i) => !i.soft && before.has(key(i)));
        for (const i of still) if (!i.to.length && i.shut) facts.push({ kind: 'missing-file', resolution: RESOLUTION.exact, file: f.path, line: 1, elsewhere: [{ file: t, line: i.line }], symbol: was, detail: `${was} is gone, and \`${i.from}\` is still taken in at ${t}:${i.line}.`, stops: [{ file: i.shut, line: 0, what: 'it is found under that name now and could not be opened' }] });
        for (const i of still.filter((x) => (!x.to.length && !x.shut) || out.has(key(x)))) { const why = links.graph.nowhere(t, i, was); if (why !== false) lost.push({ file: t, line: i.line, from: i.from.endsWith('.') ? `${i.from}${i.name}` : i.from, ...(why ? stopsAt(why, { file: t, line: i.line }) : { rejected: links.graph.nowhere(t, i, was, 'rejects') }) }); }
      }
      else for (const i of [...loose, ...unsure.filter((x) => had.has(x.name))]) if (i.to === f.path || changed.has(i.to)) { const k = `${i.to} ${i.name}`; if (!names.has(k)) names.set(k, []); if (!names.get(k).some((x) => x.file === t && x.line === i.line)) names.get(k).push({ file: t, line: i.line, ...(i.rejected ? { rejected: i.rejected } : {}), ...(i.unsure ? stopsAt(i.why, { file: t, line: i.line }, { file: i.to, line: 1 }) : {}) }); }
    }
    for (const l of [lost.filter((x) => !x.stops), lost.filter((x) => x.stops)]) if (l.length) facts.push({ kind: 'missing-file', resolution: RESOLUTION.exact, file: f.path, line: 1, elsewhere: bareOf(l), symbol: was, detail: `${was} is ${was === f.path ? 'gone' : `${f.path} now`}, but ${[...new Set(l.map((x) => `\`${x.from}\``))].join(', ')} is still imported at ${listed(l)}.${judged(l)}`, ...(l[0].stops ? { stops: l.flatMap((x) => x.stops) } : {}) });
  }
  return { names, facts };
}

/** On the new lines, and where functions are called that are called in another way now: [fact]. `unknown(file, reason)` is told what could not be decided. */
export function misfits(files, links, covered, symbols, unknown) {
  const facts = [], had = new Set(), added = new Map(files.filter((f) => f.status !== 'deleted' && covered(f.path)).map((f) => [f.path, new Set(f.hunks.flatMap((h) => h.lines.filter((l) => l.type === '+').map((l) => l.newLine)))]));
  const prove = (file, lines) => {
    const p = links.proofs(file, lines);
    for (const c of p.calls) {
      const k = `${file}:${c.line}:${c.to.name}`;
      if (had.has(k)) continue;
      had.add(k);
      const name = bare(c.to.name), want = c.min === c.max ? `${c.min}` : c.max === Infinity ? `at least ${c.min}` : `${c.min} to ${c.max}`;
      facts.push({ kind: 'wrong-call', resolution: RESOLUTION.exact, file, line: c.line, symbol: name, ...(c.why ? stopsAt(c.why, { file, line: c.line }, { file: c.to.path, line: c.to.start }) : {}), elsewhere: [{ file: c.to.path, line: c.to.start }], by: [name, ...parts(c.to.name)], of: c.to.path, detail: `\`${name}\` is called with ${c.given} argument${c.given === 1 ? '' : 's'}${c.unknown.length ? ` (\`${c.unknown.join('`, `')}\` is not one it knows)` : ''}, but it takes ${want}: ${c.to.path}:${c.to.start}.${judged([c])}` });
    }
    for (const m of p.missing) facts.push({ kind: 'missing-method', resolution: RESOLUTION.exact, file, line: m.line, symbol: m.name, elsewhere: [{ file: m.on.path, line: m.on.start }], by: [m.name, ...m.names], of: m.on.path, method: true, ...(m.why ? stopsAt(m.why, { file, line: m.line }, { file: m.on.path, line: m.on.start }) : {}), detail: `\`${m.name}\` is called on \`${m.on.name}\`, which has no such method: ${m.on.path}:${m.on.start}.${judged([m])}` });
    for (const i of p.loose) facts.push({ kind: 'missing-import', resolution: RESOLUTION.exact, file, line: i.line, symbol: i.name, elsewhere: [{ file: i.to, line: 1 }], by: [i.name], of: i.to, detail: `\`${i.name}\` is taken from \`${i.from}\`, but ${i.to} does not export that name.${judged([i])}` });
    for (const to of new Set(p.unsure.map((i) => i.to))) { const l = p.unsure.filter((i) => i.to === to); unknown(file, `whether ${to} gives ${[...new Set(l.map((i) => `\`${i.name}\``))].join(', ')} (line ${[...new Set(l.map((i) => i.line))].join(', ')}) could not be followed: ${said(l.map((i) => i.why))}`); }
    return p.twice;
  };
  for (const [file, lines] of added) for (const t of prove(file, lines)) {
    const has = (d) => [...lines].some((l) => l >= d.start && l <= d.end);
    if (has(t.first) || has(t.second)) facts.push({ kind: 'written-twice', resolution: RESOLUTION.exact, file, line: t.second.start, symbol: bare(t.second.name), detail: `\`${bare(t.second.name)}\` is defined at line ${t.first.start} and again at line ${t.second.start}. The second takes the place of the first, so the first never runs and callers written for it reach the second.` });
  }
  for (const s of symbols) if (s.change === 'signature' && covered(s.file)) { const d = links.find(s.file, s); if (d) for (const u of links.places(d)) if (!added.get(u.file)?.has(u.line)) prove(u.file, new Set([u.line])); }
  return facts;
}

/** A use of a removed definition that the new code still has, or null: its line, unless that name now means something else; `stops` where the file, or something outside the project, may give the name in a way that is not seen. */
export function stillThere(repo, links, user, s, files) {
  const src = repo.read(user.file, 'head');
  if (src === null) return null;
  // still given under that name in another way, or in one that only shows while it runs (Python's `globals()`)
  if (!s.parent && user.file !== s.file && repo.read(s.file, 'head') !== null && links.graph.gives(s.file, s.name)) return null;
  const lines = src.split('\n'), was = (repo.slice(user.file, user.line, user.line, 'base') || '').trim();
  const at = lines[user.line - 1]?.trim() === was ? user.line - 1 : lines.findIndex((l) => l.trim() === was);
  if (at < 0) return null;
  const alive = links.graph.alive(user.file, at + 1, s.name);
  if (alive === true || alive === null) return null;
  return { ...user, line: at + 1, ...(alive.rejected ? { rejected: alive.rejected } : {}), ...(alive.why ? stopsAt(alive.why, { file: user.file, line: at + 1 }, { file: s.file, line: removalLine(files, s) }) : {}) };
}

function removalLine(files, s) {
  const f = files.find((x) => (x.oldPath || x.path) === s.file || x.path === s.file);
  if (!f) return 1;
  for (const h of f.hunks) {
    let lastNew = h.newStart;
    for (const l of h.lines) {
      if (l.newLine) lastNew = l.newLine;
      if (l.type === '-' && l.oldLine >= s.oldStart && l.oldLine <= s.oldEnd) return Math.max(1, lastNew);
    }
  }
  return 1;
}
function innermost(symbols, line) {
  let best = null;
  for (const s of symbols) if (s.start <= line && line <= s.end && (!best || s.end - s.start < best.end - best.start)) best = s;
  return best;
}
