// Compare explore runs without and with a contract (states.json each):
//   node engine/contract/measure.mjs <without/states.json> <with/states.json>
// Renders and seconds; app code blocks; distinct structures, and clean ones
// (states that show data: not blank, no errors, no "[object Object]" or
// "Invalid Date" a wrong type printed); routes visited; and how the API
// payload fields were typed: by the contract, by a marker landing on the
// page, or by search (every other kind of evidence).
import { readFileSync } from 'node:fs';
import { GARBAGE } from '../state/infer.js';

const load = (p) => JSON.parse(readFileSync(p, 'utf8'));
const clean = (s) => s.text?.trim() && !GARBAGE.some((g) => s.text.includes(g)) && !s.errors?.length;
function summary(r) {
  const api = Object.entries(r.types).filter(([k]) => !k.startsWith('storage:') && !k.startsWith('decoded:'));
  const by = (f) => api.filter(([, t]) => f(t.evidence)).length;
  const routesClean = new Set(r.states.filter(clean).map((s) => s.route)).size;
  return {
    renders: r.renders.renders, seconds: Math.round(r.seconds), retried: r.renders.retried,
    blocks: r.coveredBlocks, states: r.states.length,
    structures: new Set(r.states.map((s) => s.signature)).size,
    cleanStructures: new Set(r.states.filter(clean).map((s) => s.signature)).size,
    routes: r.routes.length, routesWithCleanState: routesClean,
    fields: api.length, byContract: by((e) => e.startsWith('contract:')), byMarker: by((e) => e.startsWith('marker in')),
    bySearch: by((e) => !e.startsWith('contract:') && !e.startsWith('marker in') && e !== 'none'), untyped: by((e) => e === 'none'),
  };
}
const [a, b] = process.argv.slice(2).map(load);
const sa = summary(a), sb = summary(b);
const blocksA = new Set(a.blocks ?? []), blocksB = new Set(b.blocks ?? []);
console.log(`| | without contract | with contract |\n|---|---|---|`);
for (const k of Object.keys(sa)) console.log(`| ${k} | ${sa[k]} | ${sb[k]} |`);
if (blocksA.size && blocksB.size) console.log(`\nblocks only without: ${[...blocksA].filter((x) => !blocksB.has(x)).length}; only with: ${[...blocksB].filter((x) => !blocksA.has(x)).length}`);
const sigA = new Set(a.states.filter(clean).map((s) => s.signature)), sigB = new Set(b.states.filter(clean).map((s) => s.signature));
console.log(`clean structures only without: ${[...sigA].filter((x) => !sigB.has(x)).length}; only with: ${[...sigB].filter((x) => !sigA.has(x)).length}`);
const routes = (r) => new Map(r.routes.map((x) => [x, r.states.filter((s) => s.route === x && clean(s)).length]));
const ra = routes(a), rb = routes(b);
for (const x of new Set([...ra.keys(), ...rb.keys()])) if ((ra.get(x) ?? 0) !== (rb.get(x) ?? 0)) console.log(`  ${x}: clean states ${ra.get(x) ?? '-'} without, ${rb.get(x) ?? '-'} with`);
// (Two runs of the same code: the same learned types are a reproducible run.)
const typeOf = (r, k) => (r.types[k] ? `${r.types[k].type}${r.types[k].alternatives?.length ? ` ${JSON.stringify(r.types[k].alternatives)}` : ''}` : '-');
const differ = [...new Set([...Object.keys(a.types), ...Object.keys(b.types)])].filter((k) => typeOf(a, k) !== typeOf(b, k));
console.log(`learned types that differ: ${differ.length}; structures only in one run: ${new Set(a.states.map((s) => s.signature)).symmetricDifference(new Set(b.states.map((s) => s.signature))).size}`);
for (const k of differ) console.log(`  ${k}: ${typeOf(a, k)} | ${typeOf(b, k)}`);
