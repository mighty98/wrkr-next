// Started by one that runs the project (wrkr verify, over the channel between the two processes): the tests of the
// suspicions go there and come back with what they showed. When it is gone, they come back as they were.
export function askStarter() {
  if (process.env.WRKR_PROVE !== '1' || !process.send) return undefined;
  const waiting = new Map();
  let asked = 0;
  process.on('message', ({ n, list }) => { waiting.get(n)?.ok(list); waiting.delete(n); });
  process.on('disconnect', () => { for (const w of waiting.values()) w.ok(w.list); waiting.clear(); });
  return (list) => new Promise((ok) => { const n = ++asked; waiting.set(n, { ok, list }); if (process.connected) process.send({ n, prove: list }); else ok(list); });
}
