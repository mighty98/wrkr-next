// What the wrkr said itself. Whoever builds a sentence knows which part of it is his own and which he put in, so it is
// written down there and then, and nobody has to guess it later from the words.
//
//   ours`3 findings on ${base}`   the sentence, a plain string. Beside it is remembered, for each of its lines, which
//                                 stretches were put in: every value, but one that was said this way itself (it keeps the
//                                 stretches inside it) and one in own()
//   own(value)                    a count or a word of our own, to put into such a sentence
//   its(object, name)             the value of a field for such a sentence, or a list of them: ours when fields() said so
//   reworded(text, words, by)     such a sentence with other words for some of its own
//   ours(text, ...)               whole texts of our own: our questions, a sentence out of a table
//   fields(report, wrote, down)   which fields of a report hold what we wrote ourselves; nameFields(names) names of our
//                                 fields (both for our own formats: report.js)
//   all(value)                    a structure that is ours through and through: a schema, a list of tools
//   shape(schema)                 the same for the schema of an answer, but for what a field may say
//   written(value)                what a model wrote that was only shown what went through the door: it can hold nothing else
//   put(line)                     what was put into a line, [[from, to]], or null: nobody said this line
//   isOurs(name, value), named(name)   a field with this value, the name of a field
//   sealed(value), opened(value)  for a report that goes to another process of ours or to the disk, and back: a field
//                                 `ours` with places alone, no text and no hash of one. It is taken off where the
//                                 report is read, and never leaves this computer.
//
// A sentence that nobody wrote down counts as text of the project: a forgotten mark hides too much, never too little.

const ROOM = 300_000;   // of each kind: which was used longest ago goes, and of a line that is gone every word counts
const keep = (map, key, value) => { map.delete(key); map.set(key, value); if (map.size > ROOM) map.delete(map.keys().next().value); };
// (what stands in our code word for word has room of its own: a server that runs for months still knows its questions)
const still = new Map(), lines = new Map(), always = new Map(), pairs = new Map(), names = new Set();

class Own { constructor(v) { this.v = String(v); } toString() { return this.v; } }
export const own = (v) => new Own(v);

/** Two lists of stretches as one, in order, without what lies in another. */
const joined = (list) => { const out = []; for (const [a, b] of list.filter(([a, b]) => a < b).sort((x, y) => x[0] - y[0])) { const last = out.at(-1); if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]); } return out; };
/** @param put what was put into this line @param heard it was not we who worded it */
function note(line, put, heard = false) {
  const text = line.trim(), shift = line.length - line.trimStart().length;
  if (!text) return;
  // (said twice with other things put in: what was put in once counts as put in)
  const was = still.get(text) ?? lines.get(text) ?? [], list = joined([...was, ...put.map(([a, b]) => [Math.max(0, a - shift), Math.min(text.length, b - shift)])]);
  if (list.length) still.delete(text);
  keep(list.length || (heard && !still.has(text)) ? lines : still, text, list);
}
export function put(line) {
  const text = line.trim(), map = still.has(text) ? still : lines, got = map.get(text), shift = line.length - line.trimStart().length;
  if (!got) return null;
  keep(map, text, got);
  return got.map(([a, b]) => [a + shift, b + shift]);
}
/** What was put into a text of several lines, from its beginning; a line that nobody said is put in as a whole. */
const within = (text) => { let at = 0; return text.split('\n').flatMap((l) => { const from = at, got = put(l) ?? (l.trim() ? [[0, l.length]] : []); at += l.length + 1; return got.map(([a, b]) => [a + from, b + from]); }); };
/** A text with what was put into it, by its places in the whole. */
export function say(text, put) {
  let at = 0;
  for (const l of text.split('\n')) { const from = at, to = at + l.length; note(l, put.filter(([a, b]) => a < to && from < b).map(([a, b]) => [Math.max(a, from) - from, Math.min(b, to) - from])); at = to + 1; }
  return text;
}
export function ours(first, ...values) {
  if (!first?.raw) { for (const t of [first, ...values]) say(String(t), []); return first; }
  let text = first[0];
  const put = [];
  values.forEach((v, i) => {
    const s = String(v), from = text.length;
    if (!(v instanceof Own)) put.push(...within(s).map(([a, b]) => [a + from, b + from]));
    text += s + first[i + 1];
  });
  return say(text, put);
}
/** Sentences and pieces of them one after the other: what each was, it stays. */
export const together = (list, between = '', end = '') => { let out = ''; const put = []; list.forEach((v, i) => { if (i) out += between; if (!(v instanceof Own)) put.push(...within(String(v)).map(([a, b]) => [a + out.length, b + out.length])); out += String(v); }); return end ? ours`${say(out, put)}${end}` : say(out, put); };

/** A sentence of ours with other words for some of its own: what was put into it is not looked at and stays put in. */
export function reworded(text, words, by) {
  const at = put(text) ?? [[0, text.length]], out = [];
  let i = 0;
  for (let k; (k = text.indexOf(words, i)) >= 0; i = k + words.length) if (!at.some(([a, b]) => a < k + words.length && k < b)) out.push([k, k + words.length]);
  let end = 0;
  const parts = [], piece = (from, to) => { const p = text.slice(from, to); say(p, at.map(([a, b]) => [Math.max(a, from) - from, Math.min(b, to) - from]).filter(([a, b]) => a < b)); return p; };
  for (const [a, b] of out) { parts.push(piece(end, a), by); end = b; }
  return out.length ? together([...parts, piece(end, text.length)].filter((x) => String(x))) : text;
}

const pair = (name, v) => `${name}\n${typeof v}\n${v}`;
/**
 * What we wrote into the fields of something we built: called where it is built, never for what somebody else answered.
 * Numbers are ours; a text is when its field is in `wrote`. Only what is in `down` is gone into: any other field can hold
 * what a program or a person said, with names of its own.
 * @param wrote,down names of fields, as Sets
 */
export function fields(value, wrote, down) {
  const go = (v, name) => {
    if (Array.isArray(v)) for (const x of v) go(x, name);
    else if (v && typeof v === 'object') { for (const [n, x] of Object.entries(v)) if (x && typeof x === 'object' ? down.has(n) || wrote.has(n) : wrote.has(n) || typeof x === 'number') go(x, n); }
    else if (typeof v === 'string' || typeof v === 'number') keep(pairs, pair(name, v), true);
  };
  go(value, '');
  return value;
}
/** Names of fields that we chose. */
export const nameFields = (list) => { for (const n of list) names.add(n); };
export function all(value, name = '') {
  if (Array.isArray(value)) for (const v of value) all(v, name);
  else if (value && typeof value === 'object') for (const [n, v] of Object.entries(value)) { names.add(n); all(v, n); }
  else if (typeof value === 'string' || typeof value === 'number') keep(always, pair(name, value), true);
  return value;
}
/** The JSON schema of an answer we ask for: the names of its fields, and which have to be there. What a field may say can be a choice out of the project, so it is looked at. */
export function shape(schema) {
  const go = (v) => { if (Array.isArray(v)) v.forEach(go); else if (v && typeof v === 'object') for (const [n, x] of Object.entries(v)) { names.add(n); if (n === 'type' || n === 'required') all(x, n); else go(x); } };
  go(schema);
  return schema;
}
export const written = (value) => { walk(value, (v) => { if (typeof v === 'string') for (const l of v.split('\n')) note(l, [], true); }); return value; };
export const isOurs = (name, value) => { const p = pair(name, value); return always.has(p) || pairs.has(p); };
/** The value of a field, for a sentence: as our own when whoever built the object said so (of a list each by itself, with a comma between). @param as what is written of it, its beginning say */
export const its = (object, name, as = (v) => v) => (Array.isArray(object?.[name]) ? (object[name].every((v) => isOurs(name, v)) ? own(object[name].map(as).join(', ')) : together(object[name].map((v) => (isOurs(name, v) ? own(as(v)) : as(v))), ', ')) : object && isOurs(name, object[name]) ? own(as(object[name])) : object?.[name] == null ? object?.[name] : as(object[name]));
export const named = (name) => names.has(name);

/** Every text and number of a value, in an order that is the same wherever it is read (a name before the one after it in the alphabet, as the engine of the security check writes them): leaf(value, name). */
const byText = (a, b) => (/[\ud800-\udfff]/.test(a + b) ? Buffer.compare(Buffer.from(a), Buffer.from(b)) : a < b ? -1 : a > b ? 1 : 0);
function walk(value, leaf, name = '') {
  if (Array.isArray(value)) for (const v of value) walk(v, leaf, name);
  else if (value && typeof value === 'object') for (const n of Object.keys(value).sort(byText)) walk(value[n], leaf, n);
  else if (typeof value === 'string' || typeof value === 'number') leaf(value, name);
}
function marksOf(value) {
  const said = [], wrote = [];
  let n = 0;
  walk(value, (v, name) => {
    if (isOurs(name, v)) wrote.push(n);
    if (typeof v === 'string') v.split('\n').forEach((l, i) => { const got = put(l); if (got) said.push([n, i, ...got.flat()]); });
    n++;
  });
  return { n, said, wrote };
}
/** Of the very value they were made for, as it was read back: one with more places or fewer is another. */
function believe(value, marks) {
  let n = 0;
  walk(value, () => n++);
  if (!Array.isArray(marks?.said) || marks.n !== n) return value;
  const said = Map.groupBy(marks.said, (x) => x[0]), wrote = new Set(marks.wrote);
  n = 0;
  walk(value, (v, name) => {
    if (wrote.has(n)) keep(pairs, pair(name, v), true);
    if (typeof v === 'string' && said.has(n)) { const l = v.split('\n'); for (const [, i, ...at] of said.get(n)) if (l[i] !== undefined) note(l[i], Array.from({ length: at.length / 2 }, (_, k) => [at[2 * k], at[2 * k + 1]])); }
    n++;
  });
  return value;
}
/** (Only for another process of ours, which says so when it starts this one, WRKR_OURS: what a person or a CI prints has no such field.) */
export const sealed = (value, forUs = !!process.env.WRKR_OURS) => (forUs ? { ...value, ours: marksOf(value) } : value);
export function opened(value) {
  if (!value || typeof value !== 'object' || !('ours' in value)) return value;
  const { ours: marks, ...rest } = value;
  return believe(rest, marks);
}
