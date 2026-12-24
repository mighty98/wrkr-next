// What a change does to the definitions in it, and what can be proven wrong about that without a model: calls that cannot
// fit, names that are not there any more, something written twice. Asked with who uses what in the whole project
// (analyze.js), and before that is known with what the change reaches first (early.js).
import { RESOLUTION } from './resolution.js';
import { bare } from './links.js';

/** The definitions a change touches: [{ file, name, parent, kind, start, end, change: 'added', 'removed', 'signature' or 'body', oldStart, oldEnd }]. */
export function changedIn(read, links, old) {
  return read.flatMap((f) => {
    const runs = (l) => (l || []).filter((d) => d.kind !== 'value'), now = f.status === 'deleted' ? [] : runs(links.defs(f.path)), was = f.status === 'added' ? [] : runs(old.defs(f.oldPath || f.path));
    const nowBy = new Map(now.map((d) => [d.name, d])), wasBy = new Map(was.map((d) => [d.name, d])), touched = new Set();
    for (const h of f.hunks) for (const l of h.lines) {
      const d = l.type === '+' ? innermost(now, l.newLine) : l.type === '-' ? innermost(was, l.oldLine) : null;
      if (d) touched.add(d.name);
    }
    return [...touched].map((name) => {
      const d = nowBy.get(name), o = wasBy.get(name), parent = name.slice(0, name.lastIndexOf(bare(name))).split(/[.#]|::/).filter((x) => x && x[0] !== '<').join('.');   // (a function without a name is `<function>`)
      const change = !o ? 'added' : !d ? 'removed' : links.shape(d) !== old.shape(o) ? 'signature' : 'body';
      return { file: d ? f.path : f.oldPath || f.path, name: bare(name), parent: parent || null, kind: (d || o).kind, start: d?.start ?? null, end: d?.end ?? null, change, oldStart: o?.start, oldEnd: o?.end };
    });
  }).slice(0, 400);
}
/** Those that matter most to others first. */
export const byWeight = (symbols) => [...symbols].sort((a, b) => rank(b) - rank(a));

/** What is still used of something that was removed, as a fact, or null. `users`: see Links.users. */
export function dangling(files, s, users) {
  const live = users.filter((u) => !u.via);
  if (!live.length) return null;
  return { kind: 'dangling-reference', resolution: RESOLUTION.exact, file: s.file, line: removalLine(files, s), elsewhere: live.slice(0, 3), symbol: s.name, detail: `\`${s.name}\` was removed from ${s.file} but is still used at ${live.slice(0, 3).map((u) => `${u.file}:${u.line}`).join(', ')}.` };
}

/** On the new lines, and where functions are called that are called in another way now: [fact]. */
export function misfits(files, links, covered, symbols) {
  const facts = [], said = new Set(), added = new Map(files.filter((f) => f.status !== 'deleted' && covered(f.path)).map((f) => [f.path, new Set(f.hunks.flatMap((h) => h.lines.filter((l) => l.type === '+').map((l) => l.newLine)))]));
  const prove = (file, lines) => {
    const p = links.proofs(file, lines);
    for (const c of p.calls) {
      const k = `${file}:${c.line}:${c.to.name}`;
      if (said.has(k)) continue;
      said.add(k);
      const name = bare(c.to.name), want = c.min === c.max ? `${c.min}` : c.max === Infinity ? `at least ${c.min}` : `${c.min} to ${c.max}`;
      facts.push({ kind: 'wrong-call', resolution: RESOLUTION.exact, file, line: c.line, symbol: name, elsewhere: [{ file: c.to.path, line: c.to.start }], detail: `\`${name}\` is called with ${c.given} argument${c.given === 1 ? '' : 's'}${c.unknown.length ? ` (\`${c.unknown.join('`, `')}\` is not one it knows)` : ''}, but it takes ${want}: ${c.to.path}:${c.to.start}.` });
    }
    for (const m of p.missing) facts.push({ kind: 'missing-method', resolution: RESOLUTION.exact, file, line: m.line, symbol: m.name, elsewhere: [{ file: m.on.path, line: m.on.start }], detail: `\`${m.name}\` is called on \`${m.on.name}\`, which has no such method: ${m.on.path}:${m.on.start}.` });
    for (const i of p.loose) facts.push({ kind: 'missing-import', resolution: RESOLUTION.exact, file, line: i.line, symbol: i.name, elsewhere: [{ file: i.to, line: 1 }], detail: `\`${i.name}\` is taken from \`${i.from}\`, but ${i.to} does not export that name.` });
    return p.twice;
  };
  for (const [file, lines] of added) for (const t of prove(file, lines)) {
    const has = (d) => [...lines].some((l) => l >= d.start && l <= d.end);
    if (has(t.first) || has(t.second)) facts.push({ kind: 'written-twice', resolution: RESOLUTION.exact, file, line: t.second.start, symbol: bare(t.second.name), detail: `\`${bare(t.second.name)}\` is defined at line ${t.first.start} and again at line ${t.second.start}. The second takes the place of the first, so the first never runs and callers written for it reach the second.` });
  }
  for (const s of symbols) if (s.change === 'signature' && covered(s.file)) { const d = links.find(s.file, s); if (d) for (const u of links.users(d).slice(0, 60)) if (!added.get(u.file)?.has(u.line)) prove(u.file, new Set([u.line])); }
  return facts;
}

/** A use of a removed definition that the new code still has, or null: its line, unless that name now means something else. */
export function stillThere(repo, links, user, s) {
  const src = repo.read(user.file, 'head');
  if (src === null) return null;
  const lines = src.split('\n'), was = (repo.slice(user.file, user.line, user.line, 'base') || '').trim();
  const at = lines[user.line - 1]?.trim() === was ? user.line - 1 : lines.findIndex((l) => l.trim() === was);
  if (at < 0) return null;
  if (links.graph.alive(user.file, at + 1, s.name) !== false) return null;
  return { ...user, line: at + 1 };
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
function rank(s) { return { removed: 4, signature: 3, body: 2, added: 1 }[s.change] + (s.kind === 'type' ? 0.5 : 0); }
