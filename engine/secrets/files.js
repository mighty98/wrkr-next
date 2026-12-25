// The files of a project as they were read, whole. A piece of one does not say where it begins, in the middle of a
// comment, of a text over several lines or of a key; its file does, and it gives every place the same name whichever piece
// of it is looked at: what was judged in one question is known in the next, and in what we answer.
import { namesIn } from './names.js';
import { opened, textsAt } from './piece.js';
import { NUMBER, states } from './texts.js';

/** Lines git writes itself in a change, and the beginning of a hunk with a line of the file behind it. */
const GIT = /^(?:index [\da-f]+\.\.[\da-f]+(?: \d+)?|(?:new file|deleted file|old|new) mode \d+|similarity index \d+%|\\ No newline at end of file)$/, HUNK = /^@@ -[\d,]+ \+[\d,]+ @@ ?/, SIDE = /^(?:--- |\+\+\+ )(?:[ab]\/)?/, MOVED = /^(?:rename|copy) (?:from|to) /, NONE = {};
/** Is this a line in which git itself names this file, and nothing else? */
export const ofGit = (l, path) => l === `diff --git a/${path} b/${path}` || l === '--- /dev/null' || l === '+++ /dev/null' || ((SIDE.test(l) || MOVED.test(l)) && l.replace(MOVED, '').replace(SIDE, '') === path);
const ROOM = 60_000_000;   // characters of files that are kept in memory: of one that had to go every word counts, until it is read again

/** @param again (path) => the text of the file as it is now, when it is another one than before */
export function library(again) {
  const kept = new Map();   // a file -> its texts, before a change and after it: the one used last at the end
  let size = 0;
  function add(path, text) {
    const list = kept.get(path) ?? [];
    kept.delete(path); kept.set(path, list);
    if (list.some((v) => v.text === text)) return;
    list.push({ path, text, name: '', loose: false }); size += text.length;
    for (const [p, l] of kept) { if (size <= ROOM || p === path) break; size -= l.reduce((n, v) => n + v.text.length, 0); kept.set(p, []); }
  }
  /** What is known of a file once it is needed: its lines, where each stands, and what each is in. */
  function shape(v) {
    if (v.lines) return v;
    v.lines = v.text.split('\n'); v.trim = v.lines.map((l) => l.trim()); v.states = states(v.lines, v.path); v.names = new Set(namesIn(v.text, v.path)); v.at = new Map();
    v.trim.forEach((l, i) => { if (l) (v.at.get(l) ?? v.at.set(l, []).get(l)).push(i); });
    return v;
  }
  /** A line as it can stand in a piece: as it is, or behind its number: [its text, where that begins]. */
  const forms = (l) => { const n = NUMBER.exec(l)?.[0].length, one = (s, from) => [s.trim(), from + s.length - s.trimStart().length]; return [one(l, 0), ...(n ? [one(l.slice(n), n)] : [])]; };
  const starts = (v, i) => v.lines[i].length - v.lines[i].trimStart().length;
  /** Which line of the file each of these is: { v, i, shift }, NONE for one that says nothing, null for one that is not in it. */
  function find(path, lines) {
    const out = lines.map(() => null), all = lines.map(forms);
    let list = kept.get(path) ?? [], fresh = false;
    const best = (k) => {
      let got = null;
      for (const v of list.map(shape)) for (const [t] of all[k]) for (const i of v.at.get(t) ?? []) {
        let n = 1;
        while (k + n < lines.length && i + n < v.trim.length && all[k + n].some(([s]) => s === v.trim[i + n])) n++;
        if (!got || n > got.n) got = { v, i, n };
      }
      return got;
    };
    for (let k = 0; k < lines.length;) {
      const l = all[k].at(-1)[0];
      if (!l || GIT.test(l) || l === path || ofGit(l, path)) { out[k++] = NONE; continue; }
      let got = best(k);
      if (!got && !fresh) { fresh = true; const text = again(path); if (text !== null) { add(path, text); list = kept.get(path); got = best(k); } }
      if (!got && HUNK.test(l)) { const rest = l.replace(HUNK, ''); out[k] = rest ? cut(path, rest, lines[k].indexOf(rest)) : NONE; }
      if (!got) { k++; continue; }
      for (let n = 0; n < got.n; n++) { const i = got.i + n, form = all[k + n].find(([s]) => s === got.v.trim[i]); out[k + n] = form[0] ? { v: got.v, i, shift: form[1] - starts(got.v, i) } : NONE; }
      k += got.n;
    }
    return out;
  }
  /** The beginning or the end of a line of the file, as a report cuts a long one. @param from where it begins in the text it stands in @param secret (line) => a single word says enough when the line is one of a key */
  function cut(path, text, from = 0, secret = () => false) {
    const l = text.replace(/(?:…|\.\.\.)$/, '').trim(), at = from + text.length - text.trimStart().length;
    if (l) for (const v of (kept.get(path) ?? []).map(shape)) for (let i = 0; i < v.trim.length; i++) {
      const first = v.trim[i].startsWith(l);
      if (first || v.trim[i].endsWith(l)) if (/[^\p{L}\p{N}_]/u.test(l) || secret(v.lines[i])) return { v, i, shift: at - starts(v, i) - (first ? 0 : v.trim[i].length - l.length) };
    }
    return null;
  }
  /** The texts of a line of a file where they stand in another text (`value`: all of one that is cut off there). `of`, `a`, `b`: the file and where they are in it, by which they are known (piece.js). */
  function pieces({ v, i, shift }, length, known) {
    if (!v) return [];
    return textsAt(opened(v), i, known(v.names)).map((p) => ({ ...p, from: Math.max(0, p.from + shift), to: Math.min(length, p.to + shift), path: v.path, ...(p.from + shift < 0 || p.to + shift > length ? { value: v.lines[i].slice(p.from, p.to) } : {}) })).filter((p) => p.from < p.to);
  }
  /** Is there such a file? */
  const knows = (path) => { if (kept.has(path)) return true; const text = again(path); if (text !== null) add(path, text); return text !== null; };
  /** How many lines it has, before a change or after it. */
  const rows = (path) => Math.max(0, ...(kept.get(path) ?? []).map((v) => (v.rows ??= v.text.split('\n').length)));
  /** Is this very text of the file one of a set? */
  const righted = (path, text, set) => (kept.get(path) ?? []).some((v) => v.text === text && set.has(v));
  return { add, rows, righted, find, cut, pieces, knows, has: (path) => kept.has(path) };
}
