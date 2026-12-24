// Work on several items at once whose result doesn't depend on which render
// finishes first. Each item's work runs alone, in item order, until it asks
// for renders it may run beside the others' (`ask(start)`); once every item
// has asked or ended, a round starts every render asked for, in item order,
// and when all of the round's renders are in, each item goes on, one at a
// time, in item order, until it asks again or ends.
//
// What an item learns (the field types a render taught, the states it kept,
// the code a state credits) is then learned in the same order every run, and
// the worlds a round renders are made from what the earlier rounds learned,
// whatever the machine's load. (Pass 0 rendered 16 routes at once and kept
// and learned in the order renders finished: at the same 1000 renders,
// Vikunja scored 43 and 37 in slot 190, its routes rendered in worlds typed
// from different renders and credited different code.)
//
// `start` is called when its round starts: what it reads (a world made from
// what is known) is read then, the same in every run. Work an item does
// directly while it runs alone (a render it awaits itself) runs alone too.
// The first error an item ends with is thrown once every item has ended.
export async function lockstep(items, work) {
  const asked = new Array(items.length).fill(null);
  let yielded = null;
  // (Run item i until it asks or ends: `go` hands it the turn.)
  const turn = (go) => new Promise((resolve) => { yielded = resolve; go(); });
  const errors = [];
  const asks = items.map((_, i) => (start) => new Promise((resolve, reject) => { asked[i] = { start, resolve, reject }; yielded(); }));
  for (let i = 0; i < items.length; i++) {
    await turn(() => { Promise.resolve().then(() => work(items[i], asks[i], i)).then(() => yielded(), (e) => { errors.push(e); yielded(); }); });
  }
  while (asked.some(Boolean)) {
    const round = [];
    for (let i = 0; i < asked.length; i++) {
      if (!asked[i]) continue;
      const a = asked[i];
      asked[i] = null;
      let started;
      try { started = Promise.resolve(a.start()); } catch (e) { started = Promise.reject(e); }
      round.push({ a, got: started.then((value) => ({ value }), (error) => ({ error })) });
    }
    const got = await Promise.all(round.map((r) => r.got));
    for (let k = 0; k < round.length; k++) {
      const { a } = round[k];
      await turn(() => (got[k].error !== undefined ? a.reject(got[k].error) : a.resolve(got[k].value)));
    }
  }
  if (errors.length) throw errors[0];
}
