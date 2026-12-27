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
 * varies: the same, of what is another each time in both; doubt: null, or { base, head, order } of what lies where something
 * was seen to vary before }. Each piece is { t, i }, i being which one of the first run it is; `loosely` when it is another
 * each time. moves(side, i): was that place seen to vary in this version (Known)? words: the pieces are the words of one line.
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
  const only = [[], []], doubt = [[], []], open = [], varies = [];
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
    let told = false;
    if (!(steady(b) && steady(h)) && !(b.length === h.length && b.every((x, k) => x === h[k]))) {
      // As many of them each time, and in the other version as many each time as well, but not as many: one of them is new, or gone.
      if (words) told = false;
      else if (size.every(steady) && size[0][0] !== size[1][0]) told = true;
      else if (size.every((l) => l.every((x) => x === 1))) { const w = against(...some.map((runs) => runs.map((r) => r[0].t.split(' '))), null, true); told = w.base.length + w.head.length > 0; }
      if (told && !own(0).length && !own(1).length) told = false;
      if (told) for (const side of [0, 1]) here[side].push(...own(side));
      else {
        const say = (runs) => [...new Set(runs.map((r) => r.join(' / ')))];
        (steady(b) || steady(h) ? open : varies).push({ was: say(all[0]), now: say(all[1]), i: g[0][0].find((x) => all[0][0].includes(x.t))?.i ?? null, j: g[1][0].find((x) => all[1][0].includes(x.t))?.i ?? null });
      }
    }
    const again = moves && here[0].length && here[1].length && here.every((l, side) => l.every((x) => moves(side, x.i)));
    for (const side of [0, 1]) (again ? doubt : only)[side].push(...here[side].sort((x, y) => x.i - y.i));
  }
  for (const l of [...only, ...doubt]) l.sort((x, y) => x.i - y.i);
  let order = null, later = null;
  if (line[0].some((x, k) => x.id !== line[1][k].id)) {
    let from = 0, to = line[0].length;
    while (line[0][from].id === line[1][from].id) from++;
    while (line[0][to - 1].id === line[1][to - 1].id) to--;
    const [base, head] = line.map((l) => l.slice(from, to).map(({ t, i }) => ({ t, i }))), is = { base, head };
    if (moves && [base, head].every((l, side) => l.every((x) => moves(side, x.i)))) later = is; else order = is;
  }
  return { base: only[0], head: only[1], order, open, varies, doubt: doubt[0].length || doubt[1].length || later ? { base: doubt[0], head: doubt[1], order: later } : null };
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
 * Where something was seen to be another each time, from pages that were seen more than once. That says nothing about what
 * stands there now: it is looked at again before it is believed, and that is all this is for.
 */
export class Known {
  #at = [new Set(), new Set()];
  /** side: 0 or 1. runs: what one version showed after the same steps. placeOf(run, i): where piece i of that run stands, or null. */
  learn(side, runs, placeOf) {
    const n = times(runs), same = (t) => steady(n.get(t)), ids = runs.map((r) => named(r, same)), cross = crossing(ids);
    for (const [k, r] of runs.entries()) {
      const id = new Map(ids[k].map((x) => [x.i, x.id]));
      for (const [i, t] of r.entries()) if (!same(t) || cross.has(id.get(i))) { const at = placeOf(k, i); if (at) this.#at[side].add(at); }
    }
  }
  /** For `against`: did what stands there vary in that version? */
  has(side, at) { return !!at && this.#at[side].has(at); }
}
