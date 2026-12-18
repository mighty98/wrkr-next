// Live sessions against cold loads, on the same worlds: every settled state
// an exploration kept (its states.json) is rendered as a swap in a live
// session and as a cold load, one render at a time, and twice cold (what
// two cold loads differ by is the noise floor).
//   node engine/state/live-check.mjs <app-url> <states.json> [--out result.json] [--limit n]
// Reports ms per state each way, and for each world whether the swap's
// place, structure, text, errors and throws equal the cold load's, and the
// app functions each ran that the other didn't.
import { readFileSync, writeFileSync } from 'node:fs';

process.env.WRKR_RENDERER = 'session';
process.env.WRKR_SESSION_VERIFY = '0';
const { Renderer } = await import('./render.js');
const { differs } = await import('./live.js');
const { worldOfState } = await import('./explore.js');

const [appUrl, statesPath] = process.argv.slice(2);
const arg = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const prior = JSON.parse(readFileSync(statesPath, 'utf8'));
const states = prior.states.filter((s) => !s.phase).slice(0, Number(arg('--limit', Infinity)));
const r = await new Renderer(appUrl, { log: (s) => console.log(s) }).start();
const minus = (a, b) => [...a].filter((x) => !b.has(x)).length;
const rows = [];
// (Grouped by route and login, as an exploration renders them.)
states.sort((a, b) => `${a.route}|${!!a.auth}`.localeCompare(`${b.route}|${!!b.auth}`));
for (const s of states) {
  const world = worldOfState(prior, s);
  let t = Date.now();
  const swap = await r.live.render(s.route, world, false).catch((e) => ({ crashed: true, errors: [String(e.message)] }));
  const swapMs = Date.now() - t;
  t = Date.now();
  const cold = await r._cold(s.route, world, false);
  const coldMs = Date.now() - t;
  const cold2 = await r._cold(s.route, world, false);
  const row = {
    id: s.id, route: s.route, auth: !!s.auth, variant: s.variant ?? 'base', swapMs, coldMs,
    swapVsCold: differs(swap, cold), coldVsCold: differs(cold2, cold),
    fnSwapOnly: swap.functions ? minus(swap.functions, cold.functions) : null, fnColdOnly: swap.functions ? minus(cold.functions, swap.functions) : null,
    fnNoise: minus(cold2.functions, cold.functions) + minus(cold.functions, cold2.functions),
    phases: (swap.phases ?? []).map((p) => p.phase), live: swap.live ?? null,
  };
  rows.push(row);
  console.log(`${s.id} ${s.route}${s.auth ? ' [auth]' : ''} ${row.variant}: swap ${swapMs} ms, cold ${coldMs} ms; swap vs cold: ${row.swapVsCold ?? 'equal'} (cold vs cold: ${row.coldVsCold ?? 'equal'}); functions swap-only ${row.fnSwapOnly}, cold-only ${row.fnColdOnly}, cold noise ${row.fnNoise}; phases ${row.phases.join(' ') || '-'}`);
}
const sum = (f) => rows.reduce((a, x) => a + f(x), 0);
const result = {
  app: appUrl, states: rows.length,
  swapMsPerState: Math.round(sum((x) => x.swapMs) / rows.length), coldMsPerState: Math.round(sum((x) => x.coldMs) / rows.length),
  equal: rows.filter((x) => !x.swapVsCold).length, coldNoise: rows.filter((x) => x.coldVsCold).length,
  differing: rows.filter((x) => x.swapVsCold).map((x) => ({ id: x.id, why: x.swapVsCold, coldVsCold: x.coldVsCold })),
  loading: rows.filter((x) => x.phases.includes('loading')).length, partial: sum((x) => x.phases.filter((p) => p.startsWith('partial')).length),
  live: { ...r.live.stats, fallbacks: r.live.stats.fallbacks },
  rows,
};
console.log(JSON.stringify({ ...result, rows: undefined }, null, 1));
if (arg('--out')) writeFileSync(arg('--out'), JSON.stringify(result, null, 1));
await r.close();
