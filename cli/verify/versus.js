// What is different between two versions, each of them seen once or more after the same steps.
//
// A page shows things that are another each time by themselves: a number its server gives, a list in the order in which its
// answers came. That is no difference between two versions, and it must not hide one. So nothing is ever taken out: the runs
// of the one are laid beside the runs of the other, and what is held against each other are whole pieces (a line, a control,
// a request), wherever they stand:
//
//   there in every run of the one, in no run of the other    a difference, however often something beside it changes
//   there the same number of times in every run of each,
//   and another number in the other                          a difference
//   the same pieces in another order, and each version
//   keeps to its own order in every run                      a difference
//   another each time in ONE of them                         open: said with what was seen each time, never as "the same"
//   another each time in BOTH                                open as well (`varies`): the clock and the dice of a page are the
//                                                            same in every run, so this comes from elsewhere, and whether
//                                                            `1000, 1001` and `undefined-1, undefined-2` are the same thing
//                                                            nobody can know from here
//   another each time, and in each run the same in both      no difference: it came from what both were given
//
// And what was once seen to be another by itself after the same steps, in either version, in whatever round, is never held
// against the change at that place again: a few rounds in which it happened to stand still say nothing (Known).
//
// But where only one version was seen to do that, and the other shows one thing there each time that the first never showed,
// that can be a break: the number of an order is another one each time, and now it is `undefined` each time. If both only
// went on as they please, it would be luck that this one thing fell to every look at the one version and to none at the
// other: of all the ways to deal so many looks to two sides, it is one. How rare that has to be says what was looked at: as
// long as such luck is to be expected once among all pieces compared so far, both are looked at once more.
//
// That there is nothing is as good as a thing: where the one shows something each time, whatever it is, and the other never
// anything (a board without tiles). It has to be a whole box of the page, beside which nothing was seen to come and go.
//
// What does not stand still lies between two pieces that do. That is its place, and one place is one entry. Where it is one
// line in every run, its words are the pieces, and the same is asked of them.
//
// Nothing here knows what a number, a date or an error is.

/** Stands in the way of a request for the part of it that is another. */
export const VARIES = '(varies)';

export const count = (arr) => { const m = new Map(); for (const x of arr) m.set(x, (m.get(x) ?? 0) + 1); return m; };
const steady = (l) => l.every((x) => x === l[0]), least = (l) => Math.min(...l), most = (l) => Math.max(...l);

/** How often a piece is there in each run, of everything that is there in any: Map piece -> [times]. */
function times(runs) {
  const all = new Map();
  for (const [n, l] of runs.entries()) for (const t of l) (all.get(t) ?? all.set(t, runs.map(() => 0)).get(t))[n]++;
  return all;
}
/** The pieces of a run that `keep` lets through, each by what it is and the how manieth of its kind. */
function named(run, keep) { const n = new Map(), out = []; for (const [i, t] of run.entries()) if (keep(t)) { const k = (n.get(t) ?? 0) + 1; n.set(t, k); out.push({ t, i, id: `${k} ${t}` }); } return out; }
/** Of runs that hold the same pieces: those that do not stand to all the others as in the first run. */
function crossing(runs) {
  const out = new Set(), at = new Map(runs[0].map((x, i) => [x.id, i]));
  for (const r of runs.slice(1)) {
    const p = r.map((x) => at.get(x.id)), after = [...p, Infinity];
    for (let i = p.length - 1; i >= 0; i--) after[i] = Math.min(p[i], after[i + 1]);
    for (let i = 0, top = -1; i < p.length; top = Math.max(top, p[i++])) if (p[i] < top || p[i] > after[i + 1]) out.add(r[i].id);
  }
  return out;
}

/**
 * Two versions, each as its runs, each run a list of pieces: { base, head: what only one of them has, as its first run had it;
 * order: null, or { base, head }, the same pieces in the order each has them; open: [{ was, now }], what was seen in each run;
 * varies: the same, of what is another each time in both, and of what differs where something was seen to be another by
 * itself before; `one` when only one version was seen to do that }. Each piece is { t, i }, i being which one of the first run
 * it is; `loosely` when it is another each time. moves(side, i, order): how many of the versions were seen to do that
 * by themselves at that place (Known), order: to change places? moves.never(side, i, n, m): was this there in each of n
 * looks at that version and in none of m at the other, too often for luck? `near`: it was, and not yet often enough.
 * moves.bare(side, i): does piece i stand in a box in which the other version never shows anything, and this one always? As `never`.
 * words: the pieces are the words of one line.
 */
export function against(B, H, moves = null, words = false) {
  const two = [B, H], n = two.map(times), of = (side, t) => n[side].get(t) ?? two[side].map(() => 0), kind = new Map();
  for (const t of new Set([...n[0].keys(), ...n[1].keys()])) {
    const b = of(0, t), h = of(1, t), still = steady(b) && steady(h);
    kind.set(t, still && b[0] === h[0] ? 'both' : still || !most(b) || !most(h) ? (least(b) > most(h) ? 0 : least(h) > most(b) ? 1 : 'loose') : 'loose');
  }
  const ids = two.map((runs) => runs.map((r) => named(r, (t) => kind.get(t) === 'both'))), loose = new Set(ids.flatMap((l) => [...crossing(l)]));
  const line = two.map((runs, side) => ids[side][0].filter((x) => !loose.has(x.id))), firm = new Set(line[0].map((x) => x.id));
  // What stands still holds the rest in its place.
  const gaps = new Map();
  for (const [side, runs] of two.entries()) for (const [k, r] of runs.entries()) {
    const id = new Map(ids[side][k].map((x) => [x.i, x.id]));
    let at = '';
    for (const [i, t] of r.entries()) {
      if (firm.has(id.get(i))) { at = id.get(i); continue; }
      (gaps.get(at) ?? gaps.set(at, two.map((l) => l.map(() => []))).get(at))[side][k].push({ t, i });
    }
  }
  const only = [[], []], open = [], varies = [];
  const aside = (l, order) => { if (l[0].length || l[1].length) varies.push({ was: l[0].length ? [l[0].map((x) => x.t).join(' / ')] : [], now: l[1].length ? [l[1].map((x) => x.t).join(' / ')] : [], i: l[0][0]?.i ?? null, j: l[1][0]?.i ?? null, ...(l.some((x, side) => x.some((y) => moves(side, y.i, order) < 2)) ? { one: true } : {}), ...(l.some((x, side) => x.some((y) => luck.has(y))) ? { near: true } : {}) }); }, luck = new Set();
  const more = [0, 1].map((side) => new Map([...kind].filter(([, k]) => k === side).map(([t]) => [t, least(of(side, t)) - most(of(1 - side, t))])));
  for (const g of gaps.values()) {
    const here = [[], []];
    for (const side of [0, 1]) for (const x of g[side][0]) {
      const left = more[side].get(x.t), its = g[1 - side][0].filter((y) => y.t === x.t).length;
      if (left > 0 && g[side][0].filter((y) => y.t === x.t).indexOf(x) >= its) { more[side].set(x.t, left - 1); here[side].push(x); }
    }
    // What is loose in here, run by run: pieces that are not there each time, and those that change their place.
    const some = g.map((runs) => runs.map((r) => r.filter((x) => kind.get(x.t) === 'loose'))), all = g.map((runs) => runs.map((r) => r.filter((x) => ['loose', 'both'].includes(kind.get(x.t))).map((x) => x.t)));
    const [b, h] = all.map((runs) => runs.map((r) => r.join('\n'))), size = some.map((runs) => runs.map((r) => r.length)), own = (side) => some[side][0].filter((x) => !most(of(1 - side, x.t))).map((x) => ({ ...x, loosely: true }));
    let told = false, near = false;
    if (!(steady(b) && steady(h)) && !(b.length === h.length && b.every((x, k) => x === h[k]))) {
      // As many of them each time, and in the other version as many each time as well, but not as many: one of them is new, or gone.
      if (words) told = false;
      else if (size.every(steady) && size[0][0] !== size[1][0]) told = true;
      else if (size.every((l) => l.every((x) => x === 1))) { const w = against(...some.map((runs) => runs.map((r) => r[0].t.split(' '))), null, true); told = w.base.length + w.head.length > 0; }
      if (told && !own(0).length && !own(1).length) told = false;
      if (moves?.bare && !told) for (const side of [0, 1]) for (const x of own(side)) { const is = moves.bare(side, x.i); if (is) told = true; else if (is === false) near = true; }
      if (told) for (const side of [0, 1]) here[side].push(...own(side));
      else {   // (near: it may be told when it was looked at more often)
        const say = (runs) => [...new Set(runs.map((r) => r.join(' / ')))];
        (steady(b) || steady(h) ? open : varies).push({ was: say(all[0]), now: say(all[1]), i: g[0][0].find((x) => all[0][0].includes(x.t))?.i ?? null, j: g[1][0].find((x) => all[1][0].includes(x.t))?.i ?? null, ...(near ? { near } : {}) });
      }
    }
    // (What the other version showed in its place goes with it.)
    const shaky = here.map((l, side) => l.filter((x) => moves?.(side, x.i))), firmly = shaky.map((l, side) => l.filter((x) => moves.never)
      .filter((x) => { const is = [moves.bare?.(side, x.i) ?? null, x.loosely ? null : moves.never(side, x.i, two[side].length, two[1 - side].length)]; if (!is.includes(true) && is.includes(false)) luck.add(x); return is.includes(true); }));
    const out = (side, x) => shaky[side].includes(x) && !firmly[side].includes(x) && !firmly[1 - side].length;
    for (const side of [0, 1]) only[side].push(...here[side].filter((x) => !out(side, x)));
    if (moves) aside(here.map((l, side) => l.filter((x) => out(side, x)).sort((x, y) => x.i - y.i)));
  }
  for (const l of only) l.sort((x, y) => x.i - y.i);
  let order = null;
  if (line[0].some((x, k) => x.id !== line[1][k].id)) {
    let from = 0, to = line[0].length;
    while (line[0][from].id === line[1][from].id) from++;
    while (line[0][to - 1].id === line[1][to - 1].id) to--;
    const [base, head] = line.map((l) => l.slice(from, to).map(({ t, i }) => ({ t, i }))), is = { base, head };
    if (moves && [base, head].some((l, side) => l.some((x) => moves(side, x.i, true)))) aside([base, head], true); else order = is;
  }
  return { base: only[0], head: only[1], order, open, varies };
}

/**
 * What went wrong, a list for each run of each version: { sure: what the new version has each time and the old one never
 * had, open: [{ was, now }], what the new one has only sometimes, or what is another each time in both }. often: what came once
 * and comes twice now is new as well.
 */
export function wrongs(base, head, often = false) {
  const [b, h] = [base, head].map((runs) => times(runs.map((l) => (often ? l : [...new Set(l)])))), of = (m, t, runs) => m.get(t) ?? runs.map(() => 0), sure = [], own = [];
  for (const [t, n] of h) { const had = most(of(b, t, base)); if (least(n) > had) for (let i = had; i < least(n); i++) sure.push(t); else if (!had) own.push(t); }
  // (What is another each time: new when the old version had nothing of that kind. When it had, nobody knows whether it is the same.)
  const each = head.map((l) => l.filter((t) => own.includes(t))), were = base.map((l) => l.filter((t) => !h.has(t) && !steady(b.get(t))));
  if (each.every((l) => l.length) && were.every((l) => !l.length)) return { sure: [...sure, ...new Set(each[0])], open: [] };
  if (each.every((l) => l.length) && were.every((l) => l.length)) return { sure, open: [{ was: [...new Set(were.map((l) => l.join(' / ')))], now: [...new Set(each.map((l) => l.join(' / ')))] }] };
  return { sure, open: own.map((t) => ({ was: ['never'], now: [`${t} (${head.filter((l) => l.includes(t)).length} of ${head.length} times)`] })) };
}

/**
 * Where something was seen to be another by itself: from pages that were seen more than once after the same steps. The one
 * place that knows it, for all that is looked at: lines, controls, pictures, the title, the address, requests, errors. What
 * stands there is told to nobody as the change's doing from then on, however still it stood in a few rounds; it is open.
 *
 * A place is a way through the page ("main > div:nth-of-type(2) > svg"). Where things were seen to move up because something
 * beside them came or went, such a way leads to one thing now and to another then. In there it is the thing itself that is
 * known, by what it says, and what stood still beside it stays what it is.
 */
export class Known {
  #seen = [0, 1].map(() => ({ varied: new Set(), crossed: new Set(), loose: new Set(), moved: new Set(), comes: new Set() }));   // comes: boxes in which one whole part was there and was not
  #judged = new Set(); #compared = 0;
  static #in = (at) => at.slice(0, Math.max(at.lastIndexOf(' > '), 0) || at.lastIndexOf(' '));
  static #up = (at) => { const i = at.lastIndexOf(' > '); return i < 0 ? at : at.slice(0, i); };
  /** All boxes in which something stands: each place, and what is around it. */
  static #boxes(places) { const all = new Set(); for (let at of places) while (at && !all.has(at)) { all.add(at); at = Known.#up(at); } return all; }
  /** side: 0 or 1. runs: what one version showed after the same steps. placeOf(run, i): where piece i of that run stands, or null. */
  learn(side, runs, placeOf) {
    if (runs.length < 2) return;   // (one look says nothing about what changes by itself)
    const n = times(runs), same = (t) => steady(n.get(t)), ids = runs.map((r) => named(r, same)), cross = crossing(ids), { varied, crossed, loose, moved } = this.#seen[side], stood = new Map();
    for (const [k, r] of runs.entries()) {
      const id = new Map(ids[k].map((x) => [x.i, x.id]));
      for (const [i, t] of r.entries()) {
        const at = placeOf(k, i); if (!at) continue;
        if (!same(t)) { varied.add(at); loose.add(`${Known.#in(at)}\n${t}`); } else if (cross.has(id.get(i))) crossed.add(at);
        else if ((stood.get(id.get(i)) ?? stood.set(id.get(i), at).get(id.get(i))) !== at) for (const x of [at, stood.get(id.get(i))]) moved.add(Known.#in(x));
      }
    }
    const held = runs.map((r, k) => Known.#boxes(r.map((_, i) => placeOf(k, i))));
    for (const b of new Set(held.flatMap((h) => [...h]))) if (!held.every((h) => h.has(b)) && (Known.#up(b) === b || held.every((h) => h.has(Known.#up(b))))) this.#seen[side].comes.add(Known.#up(b));
  }
  /** So many pieces more were held against each other. */
  compared(n) { this.#compared += n; }
  /**
   * There in each of `n` looks at this version and in none of `m` at the other: true when that is too rare for luck, false when
   * more looks may tell, null when none can: this version changes there by itself, or the other showed it as well once.
   */
  never(side, at, text, n, m) {
    const box = Known.#in(at), key = `${side} ${at}\n${text}`, mine = this.#seen[side], its = this.#seen[1 - side];
    if (mine.varied.has(at) || [mine, its].some((s) => s.loose.has(`${box}\n${text}`))) return null;
    return this.#rare(key, n, m);
  }
  #rare(key, n, m) {
    if (this.#judged.has(key)) return true;   // (what is looked at later makes nothing seen before less rare)
    let ways = 1; for (let i = 1; i <= n; i++) ways = ways * (m + i) / i;
    if (ways <= this.#compared) return false;
    this.#judged.add(key); return true;
  }
  /**
   * The boxes in which one version shows something in every look and the other never anything; the largest there are, for what
   * is around them both have. two: for each version its looks, each as the places of its pieces. Gives, for a side and a place,
   * the same as `never`. (Nobody knows where parts of what is around were seen to come and go, or to move up.)
   */
  bare(two) {
    const held = two.map((l) => l.map((places) => Known.#boxes(places))), found = [0, 1].map((side) => {
      const its = new Set(held[1 - side].flatMap((h) => [...h])), all = new Map();
      for (const b of held[side][0]) if (!its.has(b) && held[side].every((h) => h.has(b))) { const up = Known.#up(b); if (up === b || its.has(up)) all.set(b, this.#seen.some((s) => s.comes.has(up) || s.moved.has(up)) ? null : this.#rare(`${side} nothing in ${b}`, two[side].length, two[1 - side].length)); }
      return all;
    });
    return (side, at) => { for (let b = at; b; b = Known.#up(b)) { if (found[side].has(b)) return found[side].get(b); if (Known.#up(b) === b) return null; } return null; };
  }
  /** For `against`: in how many of the two versions was that seen? order: that it changed its place among the others. */
  has(at, text, order = false) {
    if (!at) return 0;
    const box = Known.#in(at), shifts = this.#seen.some((s) => s.moved.has(box));
    return this.#seen.filter((s) => (order ? s.crossed.has(at) : (s.varied.has(at) && !shifts) || s.loose.has(`${box}\n${text}`))).length;
  }
}
