// What a reader is shown of a file for one text in it.
//
//   source({ path, text, name, loose })   a text to look at, a file or a message; `name` the field it stands in, `loose`: nobody knows whether it begins in the middle of a comment
//   opened(v)                             the same with its lines, where each begins, and every text in it
//   blockOf(v, a, b, how)                 the piece for the text at these characters: { segs, quote, code }, null when it is too long to be read with care
//   veil(block)                           the piece with every text in it hidden
//   parted(block)                         what it stands in, and itself: two blocks
//   render(block, marks)                  the piece as a text, with marks(v, from, to) = [{ a, b, put }] in it
//
// In code the piece is the statement around the text with the uses of the name it gives (statement.js); of a comment all of
// it; of a sentence its paragraph; of a file nobody has a grammar for the lines beside it.
import { languageOf, statements, told, waits } from './statement.js';
import { NUMBER, isProse, more, piecesOf, states } from './texts.js';

const LINES = 5;             // on each side, where no grammar says what belongs together
export const MUCH = 20_000;  // characters of one question: with more a reader overlooks the plain ones

let opens = 0;
/** A text that is hidden and not asked about. */
export const covered = (t) => `[hidden: ${t.b - t.a}]`;
export const source = (v) => ({ name: '', loose: false, ...v });
export function opened(v) {
  // (the grammar of its language came since)
  if (v.starts && !(v.early && !waits(v.path))) return v;
  v.lines ??= v.text.split('\n'); v.starts = [0]; v.no ??= ++opens;
  for (const l of v.lines) v.starts.push(v.starts.at(-1) + l.length + 1);
  v.states ??= v.loose ? v.lines.map((l) => states([l], v.path)[0]) : states(v.lines, v.path);
  // (the number before a line of a message is a text of its own: nobody sees it here, and no grammar reads it)
  v.plain = v.at ? v.text : v.lines.map((l) => l.replace(NUMBER, (m) => m.replace(/\d/g, ' '))).join('\n');
  // Which of it is text the grammar says. Until that is loaded nobody knows, so every word is one.
  const code = !!v.path && !v.loose && !isProse(v.path);
  v.early = code && waits(v.path);
  v.tree = code && !v.early ? statements(v.plain, v.path) : null;
  v.told = code && languageOf(v.path) && !v.early ? told(v.tree) ?? { quotes: [], words: [[0, v.text.length]] } : null;
  v.more = code && !v.early ? more(v.plain, v.path, v.told) : [];
  v.all = v.lines.flatMap((_, i) => textsAt(v, i));
  return v;
}
/** The texts of one line, by their characters in the whole. @param known see piecesOf */
export const textsAt = (v, i, known) => piecesOf(v.lines[i], v.states[i], i, v.path, v.early ? undefined : known, v.loose || v.early, v.more?.[i]).map((p) => ({ ...p, of: v, a: v.starts[i] + p.from, b: v.starts[i] + p.to }));
/** The first of a sorted list that ends behind this character. */
const first = (list, from) => { let a = 0, b = list.length; while (a < b) { const m = (a + b) >> 1; if (list[m].b <= from) a = m + 1; else b = m; } return a; };
export function* within(list, from, to) { for (let i = first(list, from); i < list.length && list[i].a < to; i++) if (list[i].a >= from && list[i].b <= to) yield list[i]; }
const lineOf = (v, a) => { let lo = 0, hi = v.lines.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (v.starts[m] <= a) lo = m; else hi = m - 1; } return lo; };
export { lineOf };

/** @param how { follow, need, epoch, settings, others }: follow(path, name, need) the uses in other files (elsewhere.js), `follow.having` finds the files that have a name in them; need: files whose grammar has to be loaded first; settings: Map name -> places where the code reads that setting; others: Map of the files its answers are from */
export function blockOf(v, a, b, how) {
  opened(v);
  // (a file is read in one way as long as the process runs, with the uses in other files or without: a graph that opens later is no reason to ask everything again)
  v.follow ??= how.follow ?? NOBODY;
  if (v.epoch !== how.epoch) { v.epoch = how.epoch; v.blocks = new Map(); v.made = new Map(); }
  const at = `${a} ${b}`;
  if (!v.blocks.has(at)) v.blocks.set(at, fresh(v, a, b, how));
  return v.blocks.get(at);
}
function fresh(v, a, b, how) {
  const line = lineOf(v, a), last = lineOf(v, b), same = (block) => { const k = JSON.stringify(block.segs.map((s) => (typeof s === 'string' ? s : [opened(s.of).no, s.from, s.to]))); if (!v.made.has(k)) v.made.set(k, { ...block, id: k }); const one = v.made.get(k); return one.quote[0] === block.quote[0] && one.quote[1] === block.quote[1] ? one : { ...one, quote: block.quote, base: one }; };
  const lines = (from, to, quote = quoteAt(v, line, a, b)) => ({ segs: [{ of: v, from: v.starts[Math.max(0, from)], to: v.starts[Math.min(v.lines.length, to + 1)] - 1 }], quote });
  // (of a file with local settings no other line is shown: the one that sets it, and where the code reads it)
  if (how.settings && LOCAL.test(v.path)) { const name = /^\s*(?:export\s+)?([\w.-]+)\s*[=:]/.exec(v.lines[line])?.[1]; return same({ ...lines(line, last), shows: name, segs: [...lines(line, last).segs, ...(how.settings.get(name) ?? []).flatMap((u) => [`\n  > ${u.of.path}: `, { of: u.of, from: opened(u.of).starts[u.top], to: u.of.starts[Math.min(u.of.lines.length, u.end)] - 1 }])] }); }
  const fits = (block) => block && veil(block).length <= MUCH;
  let block = null;
  if (v.path && !v.loose && !isProse(v.path)) {
    if (waits(v.path)) how.need?.add(v.path);
    const s = v.tree?.of(a, b);
    if (s?.comment) block = lines(lineOf(v, s.comment[0]), lineOf(v, Math.max(s.comment[0], s.comment[1] - 1)), [a, b]);
    else if (s) block = { code: true, quote: s.quote, heads: s.heads.flat().length + s.heads.length, segs: [...s.heads.flatMap((h) => [...cutOut(v, h), '\n']), ...cutOut(v, s.parts), ...s.uses.flatMap((u) => ['\n  > ', ...cutOut(v, u.parts)]), ...s.open.flatMap((o) => outside(v, o, how))] };
  } else {
    // (a message has no statements: its paragraph, and a few lines more, so that a list keeps what stands above it)
    let top = line, end = last;
    while (top > 0 && v.lines[top - 1].trim()) top--;
    while (end < v.lines.length - 1 && v.lines[end + 1].trim()) end++;
    block = lines(top - LINES, end + LINES);
  }
  // (where no grammar says what belongs together lines go ten by ten, each with the ones beside: lines that stand close are shown once)
  if (!block) { const top = line - line % (2 * LINES); block = lines(top - LINES, Math.max(last, top + 2 * LINES - 1) + LINES); }
  if (!fits(block)) block = lines(line - LINES, last + LINES);
  return fits(block) ? same(block) : null;
}
const NOBODY = () => null;
const LOCAL = /(^|\/)\.env(\.[^/]*)?$/;
const cutOut = (of, parts) => parts.map((p) => (p ? { of, from: p[0], to: p[1] } : '...'));
/** The uses of a name in other files, and a word for the reader where nobody looked. */
function outside(v, { name, how: way }, how) {
  if (way === 'field') return [`\n  > (other files can use the field \`${name}\` too, that is not seen here)`];
  const got = v.follow(v.path, name, how.need), { having, words } = v.follow, seen = new Set([v.path, ...(got?.uses ?? []).map((u) => u.path)]);
  // (what the graph found is what it could follow: whether that is all says a search for the name)
  if (having && !words.has(name) && ![...(how.need ?? [])].some((n) => n.name === name)) how.need?.add({ name, by: v.follow });
  const rest = words?.get(name) && [...words.get(name)].filter((f) => !seen.has(f)).length;
  const more = way === 'other' ? 'other files can use it under another name, that is not seen here' : rest === 0 ? (got?.uses.length ? '' : `no other file has the name \`${name}\``) : rest > 0 ? `${rest} more ${rest === 1 ? 'file has' : 'files have'} the name \`${name}\`, what they do with it is not seen here` : `whether other files use \`${name}\` is not known`;
  return [...(got?.uses ?? []).flatMap((u) => { const k = `${u.path}\n${u.text.length}\n${u.text}`; if (!how.others.has(k)) how.others.set(k, source({ path: u.path, text: u.text })); return [`\n  > ${u.path}: `, ...cutOut(opened(how.others.get(k)), u.parts)]; }),
    ...(more ? [`\n  > (${more})`] : [])];
}
/** The whole text in quotes on a line that a word is one of. */
function quoteAt(v, line, a, b) {
  const l = v.lines[line], [list] = v.states[line];
  const q = (list ?? []).find(([x, y]) => v.starts[line] + x <= a && b <= v.starts[line] + y);
  return q && l ? [v.starts[line] + q[0], v.starts[line] + q[1]] : [a, b];
}

export const parted = (block) => [{ ...block, segs: block.segs.slice(0, block.heads ?? 0) }, { ...block, segs: block.segs.slice(block.heads ?? 0) }];
/** @param marks (v, from, to) => [{ a, b, put }] in their order, `put` null for what stays */
export function render(block, marks) {
  let out = '';
  for (const s of block.segs) {
    if (typeof s === 'string') { out += s; continue; }
    let at = s.from, t = '';
    const code = (a, b) => { const c = s.of.plain.slice(a, b); t += block.code ? c.replace(/[ \t]+/g, ' ') : c; };
    for (const m of marks(s.of, s.from, s.to)) { if (m.a < at) continue; code(at, m.a); t += m.put ?? s.of.plain.slice(m.a, m.b); at = m.b; }
    code(at, s.to);
    out += t;
  }
  return out;
}
/** (The number before a line of a message is no part of it: the same lines are known further down too.) */
export function veil(block) { const one = block.base ?? block; return (one.veiled ??= render(one, (v, from, to) => [...within(v.all, from, to)].map((t) => ({ ...t, put: covered(t) }))).split('\n').map((l) => (one.code ? l : l.replace(NUMBER, ''))).join('\n')); }
