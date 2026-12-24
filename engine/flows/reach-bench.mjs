// Interaction reach on one page of a benchmark app (RESULTS-reach.md):
// explore the app's route (engine/state: mocked data and sessions, no real
// sign-in), take its base state (signed in where the explorer reached it),
// and reveal what acting on it opens, with the default budgets or with no caps.
//
//   node engine/flows/reach-bench.mjs --app <url> --route <path> --out <dir> [--budget default|uncapped] [--minutes N] [--states <states.json>] [--reveal <module>] [--start "signed in"|"signed out"] [--variant <text>]
//
// Writes <out>/reach-<budget>.json: reach (found, acted, revealing, states, by
// kind), every revealed state (via, signature) and every control not acted on
// with its reason. The exploration (<out>/explore/states.json) is reused.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { explore } from '../state/explore.js';
import { explored } from '../../cli/states.js';
import { observe } from './observe.js';
import { REVEAL } from './reveal.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const app = arg('app'), route = arg('route'), out = resolve(arg('out')), mode = arg('budget', 'default');
const mod = arg('reveal') ? pathToFileURL(resolve(arg('reveal'))).href : './reveal.js';
const { reveal } = await import(mod);
// No caps: the stop, the action, hover and state budgets lifted to a ceiling
// no page here reaches (depth stays: it is what a recipe is, not a cap).
const UNCAPPED = { ...REVEAL, probes: 1500, hovers: 300, states: 1000, stale: Infinity };
// --minutes: a time ceiling on the reveal (reported as "uncapped up to N min").
const budget = { ...(mode === 'uncapped' ? UNCAPPED : REVEAL), ...(arg('minutes') ? { minutes: Number(arg('minutes')) } : {}) };

mkdirSync(out, { recursive: true });
// --states: an exploration made elsewhere (a cloud reach run), so only the reveal runs here.
const statesFile = arg('states') ? resolve(arg('states')) : join(out, 'explore', 'states.json');
if (!existsSync(statesFile)) await explore(app, { maxRoutes: 2, outDir: join(out, 'explore'), seedRoutes: [route], log: (m) => console.log(m) });
const provider = explored(statesFile);
const url = new URL(new URL(app).origin + route).href;
const starts = await provider.states(url);
const want = arg('start');
// --variant: a kept state other than the base (its label holds the text), for a
// route whose base shows no data (Angular's signed-in feed is empty).
const start = (arg('variant') && starts.find((s) => s.label.includes(arg('variant'))))
  ?? starts.find((s) => s.label.endsWith('· base') && (!want || s.cls === want) && s.cls === 'signed in')
  ?? starts.find((s) => s.label.endsWith('· base') && (!want || s.cls === want));
if (!start) { console.log(`no base state for ${route}: ${starts.map((s) => s.label).join('; ') || 'route not explored'}`); process.exit(1); }
console.log(`reveal ${start.label} (${mode}, ${mod.split('/').at(-1)})`);

const browser = await chromium.launch();
// How each open settled (cli/states.js settle): on the explored structure, on
// another that is the same page, or a mismatch (reopened, then refused by reveal).
const replays = { opened: 0, explored: 0, 'earlier open': 0, words: 0, mismatch: 0 };
const open = async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await observe(context);
  const { page, replay } = await start.open(context);
  replays.opened++; replays[replay?.rule ?? 'explored']++;
  page.once('close', () => context.close().catch(() => {}));
  return { page, replay };
};
try {
  const r = await reveal(open, { submit: 'world', budget, log: (m) => console.log(m) });
  const result = {
    app, route, start: start.label, budget: mode, reveal: mod.split('/').at(-1), seconds: r.seconds,
    replays,
    time: r.time,
    budgets: Object.fromEntries(Object.entries(budget).map(([k, v]) => [k, Number.isFinite(v) ? v : null])),
    reach: r.reach,
    states: r.states.map((s) => ({ via: s.via, what: s.what, signature: s.signature })),
    notActed: r.controls.filter((c) => c.result === 'not acted').map(({ via, kind, action, text, path, reason }) => ({ via, kind, action, text, path, reason })),
    acted: r.controls.filter((c) => c.result !== 'not acted').map(({ via, kind, action, text, result, reason, state }) => ({ via, kind, action, text, result, reason, state })),
  };
  writeFileSync(join(out, `reach-${mode}${arg('reveal') ? '-before' : ''}.json`), JSON.stringify(result, null, 1));
  console.log(JSON.stringify(r.reach));
  console.log(`time (s): ${JSON.stringify(r.time)}`);
  console.log(`${r.seconds.toFixed(0)} s; opens: ${replays.explored} on the explored structure, ${replays['earlier open']} on an earlier open's, ${replays.words} by the explored words, ${replays.mismatch} mismatched`);
} finally {
  await browser.close();
}
