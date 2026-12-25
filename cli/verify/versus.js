// What is different between two versions, each of them seen once or more after the same steps.
//
// A page shows things that are another each time by themselves: a number its server gives, a list in the order in which its
// answers came. That is no difference between two versions, and it must not hide one. So each version is first laid beside
// itself, run by run, line by line in their order; then the two are laid beside each other:
//
//   another each time in BOTH, at that very place        not compared there, and nothing beside it is left out. It is said,
//                                                         with what was seen in each (`varies`): the clock and the dice of a
//                                                         page are the same in every run, so this comes from elsewhere, and
//                                                         whether `1000, 1001` and `undefined-1, undefined-2` are the same
//                                                         thing nobody can know from here
//   what the one shows there the other never showed      a difference, however often something beside it changes
//   what the one shows there the other showed as well,
//   but not every time                                    open: said with what was seen each time, never as "the same"
//
// Nothing here knows what a number, a date or an error is.

/** Stands in a line for what is another each time there. */
export const VARIES = '(varies)';
const HOLE = '\u0001', LOOSE = '\u0002', words = (t) => t.split(' ');

export const count = (arr) => { const m = new Map(); for (const x of arr) m.set(x, (m.get(x) ?? 0) + 1); return m; };
/** What a list has more of than another, each as often as it does. */
export function minus(a, b, as = (x) => x) { const n = count(b.map(as)), out = []; for (const x of a) { const k = n.get(as(x)) ?? 0; if (k > 0) n.set(as(x), k - 1); else out.push(x); } return out; }

// ---- one version beside itself ----
// A row: { mask, by, at }. mask: the line, with a hole for each word that was another; by: the line in each run; at: which
// line of the run it was. Lines that were not there each time, or not in this order, are one row together (`loose`), with
// a list of lines for each run.
const holed = (r) => r.mask.includes(HOLE);
const plain = (t, i) => ({ mask: t, by: [t], at: [i] });
/** Can this line stand in that row and change nothing about it? */
const fits = (r, t) => { if (r.loose || r.mask === HOLE) return false; if (!holed(r)) return r.mask === t; const a = words(r.mask), b = words(t); return a.length === b.length && a.every((w, i) => w === HOLE || w === b[i]); };
/** The row with one line more: a hole for each word that is another now; where the words are not as many, all of it is one. */
const joined = (r, t, i) => { const a = words(r.mask), b = words(t); return { ...r, mask: r.mask === HOLE || a.length !== b.length ? HOLE : a.map((w, k) => (w === b[k] ? w : HOLE)).join(' '), by: [...r.by, t], at: [...r.at, i] }; };
const loose = (rows, lines, from, runs) => { const of = (k) => Array.from({ length: runs }, (_, n) => rows.flatMap((r) => r[k][n] ?? [])); return { mask: LOOSE, loose: true, by: [...of('by'), lines], at: [...of('at'), lines.map((_, i) => from + i)] }; };

/** The rows of `runs` runs, and the lines of one run more. */
function further(rows, lines, runs) {
  const out = [];
  const go = (a0, a1, b0, b1) => {
    const tail = [];
    while (a0 < a1 && b0 < b1 && fits(rows[a0], lines[b0])) out.push(joined(rows[a0++], lines[b0], b0++));
    while (a0 < a1 && b0 < b1 && fits(rows[a1 - 1], lines[b1 - 1])) tail.unshift(joined(rows[--a1], lines[--b1], b1));
    if (a0 < a1 || b0 < b1) gap(a0, a1, b0, b1);
    out.push(...tail);
  };
  const gap = (a0, a1, b0, b1) => {
    // What stands there once in both holds the rest in its place. What crosses is one piece, with all between it.
    const mine = count(rows.slice(a0, a1).map((r) => r.mask)), its = count(lines.slice(b0, b1)), where = new Map(), knots = [];
    for (let i = b0; i < b1; i++) if (its.get(lines[i]) === 1) where.set(lines[i], i);
    for (let i = a0; i < a1; i++) if (!holed(rows[i]) && !rows[i].loose && mine.get(rows[i].mask) === 1 && where.has(rows[i].mask)) knots.push([i, where.get(rows[i].mask)]);
    if (!knots.length) {
      const some = rows.slice(a0, a1);
      if (some.length === b1 - b0 && !some.some((r) => r.loose)) some.forEach((r, i) => out.push(joined(r, lines[b0 + i], b0 + i)));
      else out.push(loose(some, lines.slice(b0, b1), b0, runs));
      return;
    }
    const least = [...knots.map(([, j]) => j), b1];
    for (let k = knots.length - 1; k >= 0; k--) least[k] = Math.min(least[k], least[k + 1]);
    let first = 0, top = -1;
    knots.forEach(([i, j], k) => {
      top = Math.max(top, j);
      if (top > least[k + 1]) return;
      const from = knots[first][0], low = least[first];
      go(a0, from, b0, low);
      if (first === k) out.push(joined(rows[i], lines[j], j)); else out.push(loose(rows.slice(from, i + 1), lines.slice(low, top + 1), low, runs));
      a0 = i + 1; b0 = top + 1; first = k + 1;
    });
    go(a0, a1, b0, b1);
  };
  go(0, rows.length, 0, lines.length);
  return out;
}
/** One version: its runs, each a list of lines, as rows. know(i): what was seen before to vary where line i of the first run stands (Known). */
export function itself(runs, know = null) {
  let rows = runs[0].map(plain);
  for (let n = 1; n < runs.length; n++) rows = further(rows, runs[n], n);
  if (!know) return rows;
  const out = [];
  for (const r of rows) {
    const k = r.loose || r.mask === HOLE ? null : know(r.at[0]), w = words(r.mask), last = out.at(-1);
    if (!k) out.push(r);
    else if (k.loose && last?.known) r.by.forEach((t, n) => { last.by[n].push(t); last.at[n].push(r.at[n]); });
    else if (k.loose) out.push({ mask: LOOSE, loose: true, by: r.by.map((t) => [t]), at: r.at.map((i) => [i]), known: true });
    else if (k.whole) out.push({ ...r, mask: HOLE, seen: k.seen });
    else out.push(k.words === w.length ? { ...r, mask: w.map((x, i) => (k.seen.has(i) ? HOLE : x)).join(' '), seen: k.seen } : r);
  }
  return out;
}

// ---- the two beside each other ----
/** All that was seen in a row: as word i of it, or whole. */
const shown = (r, i = null) => new Set([...r.by.map((t) => (i === null ? t : words(t)[i])), ...r.seen?.get(i) ?? []]);
const meet = (a, b) => [...a].some((x) => b.has(x));
/** Did the one ever show what the other did? */
function met(x, y) {
  const a = words(x.mask), b = words(y.mask);
  if (x.mask === HOLE || y.mask === HOLE || a.length !== b.length) return meet(shown(x), shown(y));
  return a.every((w, i) => (w === HOLE && b[i] === HOLE) || meet(shown(x, i), shown(y, i)));
}
const every = (r) => r.by.reduce((a, b) => minus(a, minus(a, b))), told = (r) => (r.loose ? r.by.map((l) => l.join(' / ')) : [...shown(r)]);

/** The longest row of rows that both have in the same order, as pairs of places. */
function inOrder(x, y) {
  const out = [];
  let a = 0, b = 0, c = x.length, d = y.length;
  const end = [];
  while (a < c && b < d && x[a] === y[b]) out.push([a++, b++]);
  while (a < c && b < d && x[c - 1] === y[d - 1]) end.unshift([--c, --d]);
  const at = new Map(), piles = [];
  for (let j = b; j < d; j++) (at.get(y[j]) ?? at.set(y[j], []).get(y[j])).unshift(j);
  for (let i = a; i < c; i++) for (const j of at.get(x[i]) ?? []) {
    let lo = 0, hi = piles.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (piles[m].j < j) lo = m + 1; else hi = m; }
    piles[lo] = { i, j, up: lo ? piles[lo - 1] : null };
  }
  const mid = [];
  for (let p = piles.at(-1); p; p = p.up) mid.unshift([p.i, p.j]);
  return [...out, ...mid, ...end];
}

/**
 * Two versions, each as rows: { base, head: the lines only one of them has, as its first run had them; order: null, or
 * { base, head }, the same lines in the order each has them; open: [{ was, now }], what was seen in each run; varies: the
 * same, of what is another each time in both; loosely: those lines of base and head in which something varies }. Each line
 * is { t, i }, i being which line of the first run it is.
 */
export function against(B, H) {
  const base = [], head = [], open = [], varies = [], put = (list, r) => (r.loose ? r.by[0].forEach((t, n) => list.push({ t, i: r.at[0][n], loosely: true })) : list.push({ t: r.by[0], i: r.at[0], loosely: holed(r) }));
  const x = B.filter((r) => !r.loose), y = H.filter((r) => !r.loose), pairs = inOrder(x.map((r) => r.mask), y.map((r) => r.mask));
  const mine = new Set(pairs.map(([i]) => i)), its = new Set(pairs.map(([, j]) => j));
  // What both have, and one of them elsewhere.
  const moved = [];
  for (const [i, r] of x.entries()) if (!mine.has(i)) { const j = y.findIndex((s, k) => !its.has(k) && s.mask === r.mask); if (j >= 0) { mine.add(i); its.add(j); moved.push(r); } }
  for (const [i, j] of pairs) if (holed(x[i])) varies.push({ was: told(x[i]), now: told(y[j]), i: x[i].at[0] });
  const b = x.filter((_, i) => !mine.has(i)), h = y.filter((_, j) => !its.has(j));
  let order = null;
  if (moved.length) {
    const p = x.filter((_, i) => mine.has(i)), q = y.filter((_, j) => its.has(j));
    let from = 0, to = p.length;
    while (p[from].mask === q[from].mask) from++;
    while (p[to - 1].mask === q[to - 1].mask) to--;
    order = { base: p.slice(from, to), head: q.slice(from, to) };
    for (const k of ['base', 'head']) order[k] = order[k].map((r) => ({ t: r.by[0], i: r.at[0], loosely: holed(r) }));
  }
  const left = b.filter((r) => { const k = h.findIndex((s) => met(r, s)); if (k < 0) return true; open.push({ was: told(r), now: told(h[k]), i: r.at[0] }); h.splice(k, 1); return false; });
  // Loose pieces: the first beside the first. What came every time in the one and never in the other is a difference.
  const [p, q] = [B, H].map((l) => l.filter((r) => r.loose));
  for (let n = 0; n < Math.max(p.length, q.length); n++) {
    const [r, s] = [p[n], q[n]];
    if (r && s) {
      const never = (t, o) => !o.by.some((l) => l.includes(t)), only = [every(r).filter((t) => never(t, s)), every(s).filter((t) => never(t, r))];
      only.forEach((l, k) => l.forEach((t) => { const o = k ? s : r; (k ? head : base).push({ t, i: o.at[0][o.by[0].indexOf(t)] }); }));
      varies.push({ was: told(r), now: told(s), i: r.at[0][0] ?? null });
      continue;
    }
    // Only one of them is loose there: did it ever show what the other one always does?
    const o = r ?? s, rest = r ? h : left, as = o.known ? null : o.by.find((l) => !minus(l, rest.map((z) => z.by[0])).length);
    if (!as) { put(r ? base : head, o); continue; }
    const same = [as.map((t) => rest.splice(rest.findIndex((z) => z.by[0] === t), 1)[0].by[0]).join(' / ')];
    open.push({ was: r ? told(r) : same, now: r ? same : told(s), i: r?.at[0][0] ?? null });
  }
  for (const r of left) put(base, r);
  for (const r of h) put(head, r);
  return { base, head, order, open, varies };
}

/**
 * What went wrong, a list for each run of each version: { sure: what the new version has each time and the old one never
 * had, open: [{ was, now }], what the new one has only sometimes }. A word that is another each time does not make it another
 * one. often: what came once and comes twice now is new as well.
 */
export function wrongs(base, head, often = false) {
  const rows = itself(head), always = rows.flatMap((r) => (r.loose ? every(r).map((t) => plain(t, 0)) : [r])), had = base.reduce((a, b) => [...a, ...minus(b, a)], []);
  const known = (r) => { const i = had.findIndex((t) => t === r.by[0] || fits(r, t)); if (i < 0) return false; if (often) had.splice(i, 1); return true; };
  const sure = always.filter((r) => !known(r)), some = [...new Set(rows.filter((r) => r.loose).flatMap((r) => r.by.flat()))].filter((t) => !always.some((r) => r.mask === t) && !had.includes(t));
  return { sure: sure.map((r) => r.by[0]), open: some.map((t) => ({ was: ['never'], now: [`${t} (${head.filter((l) => l.includes(t)).length} of ${head.length} times)`] })) };
}

/** What was seen to be another each time, place by place, from pages that were seen more than once: for the next look at the same place. */
export class Known {
  #at = [new Map(), new Map()];
  size = 0;   // how much is known: does it grow?
  /** side: 0 or 1. rows: what `itself` made of more than one run. placeOf(run, i): where line i of that run stands, or null. */
  learn(side, rows, placeOf) {
    const m = this.#at[side], set = (k, x) => { if (!m.has(k)) this.size++; m.set(k, x); };
    for (const r of rows) {
      if (r.loose) { r.at.forEach((l, n) => l.forEach((i) => { const k = placeOf(n, i); if (k) set(k, { loose: true }); })); continue; }
      if (!holed(r)) continue;
      const w = words(r.mask), whole = r.mask === HOLE, seen = new Map(whole ? [[null, shown(r)]] : w.flatMap((x, i) => (x === HOLE ? [[i, shown(r, i)]] : [])));
      r.at.forEach((i, n) => {
        const k = placeOf(n, i), had = k && m.get(k);
        if (!k || had?.loose || had?.whole) return;
        if (!whole && had?.words === w.length) for (const [j, l] of had.seen) seen.set(j, new Set([...l, ...seen.get(j) ?? []]));
        set(k, { whole, words: w.length, seen });
      });
    }
  }
  /** For `itself`: what is known of the lines of a side, or null. */
  of(side, placeOf) { const m = this.#at[side]; return m.size ? (i) => m.get(placeOf(i)) : null; }
}
