// Interaction reach on every route of a benchmark app (RESULTS-reach.md): the
// scan's own path (cli/interactions.js withInteractions over the exploration's
// states) reveals each route's base states, signed out and signed in, at the
// scan's defaults (10-min ceiling per page state), with the run's seen set
// shared as in a scan. No checks run: this measures reach only.
//
//   node engine/flows/reach-app.mjs --states <states.json> --out <dir> [--minutes 10] [--stop-after N] [--routes <regex>] [--starts N]
//
// Writes <out>/interactions.json after each start state (a later run with the
// same --out resumes where it stopped: --stop-after N stops starting new ones
// after N minutes, to fit a lock slot) and <out>/reach-app.json: reach per
// start state, the app's totals, every control not acted on with its reason,
// how each open settled, and where the time went.
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { explored } from '../../cli/states.js';
import { withInteractions, reachOf, REOPEN } from '../../cli/interactions.js';
import { REVEAL } from './reveal.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const out = resolve(arg('out')), minutes = Number(arg('minutes', 10)), stopAfter = Number(arg('stop-after', Infinity));
const only = arg('routes') ? new RegExp(arg('routes')) : null;
mkdirSync(out, { recursive: true });
const file = join(out, 'interactions.json');

// How each open settled (cli/states.js settle), counted per rule.
const replays = { opened: 0, explored: 0, 'earlier open': 0, words: 0, mismatch: 0, 'in-page navigation': 0, warm: 0 };
const base = explored(resolve(arg('states')));
const counted = {
  ...base,
  async states(url) {
    const count = (r) => {
      replays.opened++; replays[r.replay?.rule ?? 'explored']++;
      if (r.replay?.via) replays['in-page navigation']++;
      if (r.replay?.warm) replays.warm++;
      return r;
    };
    return (await base.states(url)).map((s) => ({
      ...s,
      open: async (context) => count(await s.open(context)),
      reopen: s.reopen && (async (context) => count(await s.reopen(context))),
    }));
  },
};

const t0 = Date.now();
const provider = withInteractions(counted, { file, budget: { ...REVEAL, ...(minutes ? { minutes } : {}) }, log: (m) => console.log(m) });
let stopped = null;
for (const url of base.urls()) {
  if (only && !only.test(new URL(url).pathname + new URL(url).hash)) continue;
  if ((Date.now() - t0) / 60000 >= stopAfter) { stopped = `stopped after ${stopAfter} min (resume with the same --out)`; break; }
  // --starts N: the first N start states only (comparing runs on the same ones).
  if (arg('starts') && existsSync(file) && Object.keys(JSON.parse(readFileSync(file, 'utf8')).starts).length >= Number(arg('starts'))) break;
  await provider.states(url);
}
await provider.close();

const data = JSON.parse(readFileSync(file, 'utf8'));
const starts = Object.values(data.starts);
const sum = (k) => Math.round(starts.reduce((n, s) => n + (s.time?.[k] ?? 0), 0) * 10) / 10;
const reasons = {};
for (const s of starts) for (const c of s.controls.filter((c) => c.result === 'not acted')) {
  const k = (c.reason ?? '').replace(/:.*$/, '').replace(/ \(.*$/, '');
  reasons[k] = (reasons[k] ?? 0) + 1;
}
const prior = existsSync(join(out, 'reach-app.json')) ? JSON.parse(readFileSync(join(out, 'reach-app.json'), 'utf8')) : null;
const result = {
  app: base.report.app, routes: base.urls().length, stopped, reopen: REOPEN,
  // Sampled warm reopens against two cold opens (WRKR_REOPEN_CHECK).
  checks: (() => {
    const all = starts.flatMap((s) => s.checks ?? []);
    return all.length ? { sampled: all.length, warmEqualsCold: all.filter((c) => c.warmEqualsCold).length, coldEqualsCold: all.filter((c) => c.coldEqualsCold).length, differing: all.filter((c) => !c.warmEqualsCold) } : null;
  })(),
  reach: reachOf(data),
  notActed: reasons,
  // (Replays are counted per run; a resumed run adds to the earlier runs'.)
  replays: prior?.replays ? Object.fromEntries(Object.keys(replays).map((k) => [k, replays[k] + (prior.replays[k] ?? 0)])) : replays,
  time: { opens: sum('opens'), open: sum('open'), settle: sum('settle'), prelude: sum('prelude'), act: sum('act'), seconds: Math.round(starts.reduce((n, s) => n + (s.seconds ?? 0), 0)) },
  starts: starts.map((s) => ({
    start: s.label, error: s.error, skipped: s.skipped,
    found: s.reach?.found ?? 0, acted: s.reach?.acted ?? 0, revealing: s.reach?.revealing ?? 0, states: s.states.length,
    seconds: Math.round(s.seconds ?? 0), time: s.time,
    notActed: s.controls.filter((c) => c.result === 'not acted').reduce((m, c) => { const k = (c.reason ?? '').replace(/:.*$/, '').replace(/ \(.*$/, ''); m[k] = (m[k] ?? 0) + 1; return m; }, {}),
  })),
};
writeFileSync(join(out, 'reach-app.json'), JSON.stringify(result, null, 1));
const r = result.reach;
console.log(`${result.app}: ${starts.length} start states; ${r.found} controls found, ${r.acted} acted on, ${r.states} states opened; not acted: ${JSON.stringify(reasons)}`);
console.log(`opens: ${JSON.stringify(result.replays)}; time (s): ${JSON.stringify(result.time)}${stopped ? `; ${stopped}` : ''}`);
