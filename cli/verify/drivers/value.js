// A value as a guest wrote it down, and as it is kept here: short enough to be told, and still the whole of it to compare.
//
// A guest writes a value as a list of its parts, { $all: [part, ...] }, the first being the value itself. A part that
// stands in another is named by its place in the list, { $n: 3 }: so it does not matter how deep a value goes, how often
// one thing stands in it, or that things point at each other. A text, a number, true, false and null stand for themselves.
//   [x, ...]  a list        { key: x }  an object (none of its keys begins with $)
//   { $: kind, v?, ... }    what JSON has no word for; { $: 'Map' } and { $: 'object' } have pairs [[key, x], ...]
//   { ..., unread: true }   something nobody can read (a function, a socket), or the place where the guest had to stop
//
// Beside its parts a value may have an `aside`, { private: value, order: text }: what is there and is not for others to see,
// the private fields in it and the order in which its fields were put in. Of that only a mark is kept (asideOf).
//
// What is kept is that value written out, up to some size. Where it is cut stands { $: 'more', n, mark }: how much was left
// out, and a mark worked out from all of it. Two values are the same when what is kept of them is.

import { createHash } from 'node:crypto';

// What is written out of one value: parts in all, entries of one list or object, how far in, letters of one text, letters
// in all. They decide only what a person can be shown.
const PARTS = 2000, WIDE = 500, DEEP = 100, TEXT = 20_000, LETTERS = 200_000;

const markOf = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const isPart = (x) => x !== null && typeof x === 'object' && Number.isInteger(x.$n);
/** Shows `see` every object written in one part, itself first, and every place where another part stands in it. */
function look(x, see) {
  if (x === null || typeof x !== 'object') return;
  see(x);
  if (Array.isArray(x)) for (const y of x) look(y, see); else if (!isPart(x)) for (const y of Object.values(x)) look(y, see);
}
/** One part as text, the others in it by what `named` calls them. */
const written = (x, named) => {
  const go = (y) => (y === null || typeof y !== 'object' ? y : isPart(y) ? { $n: named(y.$n) } : Array.isArray(y) ? y.map(go) : Object.fromEntries(Object.entries(y).map(([k, z]) => [k, go(z)])));
  return JSON.stringify(go(x));
};

/** A text that is kept whole when it is short, else its beginning, how much more there is, and the mark of the whole. */
export const shortText = (text, most = TEXT) => (text.length <= most ? text : { $: 'more', v: text.slice(0, most), n: text.length - most, mark: markOf(text) });

/**
 * Gives the mark of something written with parts in it: it says all that can be reached from there. Each part is marked
 * from the ones at the ends towards the first, so a thing that stands in several places counts by what it is. Parts that
 * lead round in a circle have no end to begin at: those are numbered in the order one meets them.
 */
function marker(parts) {
  const inside = parts.map((p) => { const all = []; look(p, (x) => { if (isPart(x)) all.push(x.$n); }); return all; });
  const open = inside.map((all) => all.length), above = parts.map(() => []), known = [], ready = [];
  inside.forEach((all, i) => { for (const n of all) above[n].push(i); if (!all.length) ready.push(i); });
  for (const i of ready) { known[i] = markOf(written(parts[i], (n) => known[n])); for (const up of above[i]) if (--open[up] === 0) ready.push(up); }
  return (x) => {
    const met = new Map(), named = (n) => { if (known[n]) return known[n]; if (!met.has(n)) met.set(n, met.size); return met.get(n); };
    const all = [written(x, named)];
    for (const n of met.keys()) all.push(written(parts[n], named));
    return markOf(all.join('\n'));
  };
}

/** The name of a function that cannot be read is there to be shown, and no part of what is compared. `to`: where it is written. */
export const nameAside = (x, to = x) => (x.$ === 'function' && (x.unread === true || !Object.keys(x).includes('name')) ? Object.defineProperty(to, 'name', { value: x.name, enumerable: false }) : to);

/** What is kept of a value a guest wrote down. `unread` (a set) is told what in it could not be read. */
export function told(wire, unread = new Set()) {
  if (wire === null || typeof wire !== 'object') return typeof wire === 'string' ? shortText(wire) : wire;
  const parts = wire.$all;
  for (const p of parts) look(p, (x) => nameAside(x));
  let count = 0, letters = 0, marked = null;
  const rest = (left, n = left.length) => ({ $: 'more', n, mark: (marked ??= marker(parts))(left) });
  const text = (x) => { const s = shortText(x, letters < LETTERS ? TEXT : 100); letters += Math.min(x.length, TEXT); return s; };
  // (`above`: the parts one is inside of, the nearest first.)
  const whole = { v: null }, later = [{ into: whole, key: 'v', part: 0, above: { deep: 0 } }];
  const write = (x, above, into, key) => {
    if (isPart(x)) { later.push({ into, key, part: x.$n, above }); return null; }
    if (typeof x === 'string') return text(x);
    if (x === null || typeof x !== 'object') return x;
    if (Array.isArray(x)) {
      count += x.length;
      const out = [];
      x.slice(0, WIDE).forEach((y, i) => { out.push(null); out[i] = write(y, above, out, i); });
      if (x.length > WIDE) out.push(rest(x.slice(WIDE)));
      return out;
    }
    const entries = Object.entries(x).filter(([k]) => k !== 'unread' || typeof x.$ !== 'string'), out = Object.fromEntries(entries.slice(0, WIDE).map(([k]) => [k, null]));
    count += entries.length;
    for (const [k, y] of entries.slice(0, WIDE)) out[k] = write(y, above, out, k);
    if (entries.length > WIDE) out['\u2026'] = rest(entries.slice(WIDE));
    return nameAside(x, out);
  };
  let at = 0;
  for (; at < later.length && count <= PARTS && later[at].above.deep < DEEP; at++) {
    const { into, key, part, above } = later[at];
    let up = 1, a = above;
    while (a && a.part !== part) { a = a.above; up++; }
    into[key] = a ? { $: 'circular', up } : write(parts[part], { part, above, deep: above.deep + 1 }, into, key);
  }
  // Enough to look at: the first place that is left out has the mark of all that are.
  const left = later.slice(at);
  left.forEach(({ into, key }, i) => { into[key] = i ? { $: 'more' } : rest(left.map(({ part }) => ({ $n: part }))); });
  // (Also what stands in the parts that are not kept.)
  for (const p of parts) look(p, (x) => { if (x.unread === true && typeof x.$ === 'string') unread.add(x.why ?? x.$); });
  return whole.v;
}

/** The marks of what stands aside in a value a guest wrote down: [[kind, mark]]. `unread` as above. */
export const asideOf = (wire, unread = new Set()) => Object.entries(wire.aside ?? {}).map(([kind, x]) => [kind, typeof x === 'string' ? x : markOf(JSON.stringify([told(x, unread), asideOf(x, unread)]))]);
