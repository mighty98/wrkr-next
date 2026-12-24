// The ways through a function. A guest that can answer both ways where the code decides (is it there, is it more than
// 10, is it a dictionary) is told which answers to give; here is decided which: first the first answer everywhere, then
// one decision turned at a time, the shortest changes first. Each run gives the shape of one way.

const MOST = 64;       // ways of one function
const DEEP = 60;       // decisions of one way that are turned
const LONG = 15_000;   // ms for one function

/** All ways: { ways: [shape], arity }. `ask(turns)` runs the function once: { shape, trace: [[answer, of how many]], arity }, or null. */
async function everyWay(ask, first) {
  const todo = [], seen = new Set(), ways = [], end = Date.now() + LONG;
  let arity = 0;
  const take = (turns, r) => {
    arity = Math.max(arity, r.arity);
    const key = JSON.stringify(r.shape);
    if (!seen.has(key)) { seen.add(key); ways.push(r.shape); }
    const took = r.trace.map(([answer]) => answer);
    for (let i = turns.length; i < Math.min(took.length, DEEP); i++) for (let other = 0; other < r.trace[i][1]; other++) if (other !== took[i]) todo.push([...took.slice(0, i), other]);
  };
  take([], first);
  while (todo.length && ways.length < MOST && Date.now() < end) {
    const some = todo.splice(0, 8), all = await Promise.all(some.map(ask));
    all.forEach((r, i) => { if (r?.trace) take(some[i], r); });
  }
  return { ways: ways.slice(0, MOST), arity };
}

/** Watch a function: what the guest (guests.js keep) says of it, with every way through it where it can. */
export async function watch(guest, question) {
  const said = async (q) => (await guest.ask(q, 30_000)).results[0] ?? null;
  const first = await said(question);
  return first?.trace ? everyWay((turns) => said({ ...question, turns }), first) : first;
}
