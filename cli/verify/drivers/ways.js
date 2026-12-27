// The ways through a function. A guest that can answer both ways where the code decides (is it there, is it more than
// 10, is it a dictionary) is told which answers to give; here is decided which: first the first answer everywhere, then
// one decision turned at a time, the shortest changes first. Each run gives the shape of one way.

/** How long one function is followed. When it was not enough, the one who asked is told. */
export const LONG = 15_000;

/**
 * All ways: { ways: [shape], arity, tried, left }, how often it was run and how many turns there was no time for.
 * `ask(turns)` runs the function once: { shape, trace: [[answer, of how many]], arity }, or null.
 */
export async function everyWay(ask, first, long = LONG) {
  const todo = [], seen = new Set(), ways = [], end = Date.now() + long;
  let arity = 0, tried = 1;
  const take = (turns, r) => {
    arity = Math.max(arity, r.arity);
    const key = JSON.stringify(r.shape);
    if (!seen.has(key)) { seen.add(key); ways.push(r.shape); }
    const took = r.trace.map(([answer]) => answer);
    for (let i = turns.length; i < took.length; i++) for (let other = 0; other < r.trace[i][1]; other++) if (other !== took[i]) todo.push({ took, i, other });
  };
  take([], first);
  let at = 0;
  for (; at < todo.length && Date.now() < end; at += 8) {
    const some = todo.slice(at, at + 8).map(({ took, i, other }) => [...took.slice(0, i), other]), all = await Promise.all(some.map(ask));
    tried += some.length;
    all.forEach((r, i) => { if (r?.trace) take(some[i], r); });
  }
  return { ways, arity, tried, left: Math.max(0, todo.length - at) };
}

/** Watch a function: what the guest (guests.js keep) says of it, with every way through it where it can. */
export async function watch(guest, question) {
  const said = async (q) => (await guest.ask(q, 30_000)).results[0] ?? null;
  const first = await said(question);
  return first?.trace ? everyWay((turns) => said({ ...question, turns }), first) : first;
}
