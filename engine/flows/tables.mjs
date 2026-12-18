// Markdown tables for RESULTS.md from engine/flows/results/<name>.json.
//   node engine/flows/tables.mjs <name> [--states]
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parityTable } from './report.js';

const here = dirname(fileURLToPath(import.meta.url));
const name = process.argv[2];
const results = JSON.parse(readFileSync(resolve(here, 'results', `${name}.json`), 'utf8')).filter((r) => !r.error);
const PERSONAS = ['baseline', 'keyboard', 'lowVision', 'screenReader'];
const NAMES = { baseline: 'Baseline (pointer)', keyboard: 'Keyboard only', lowVision: 'Low vision 400%', screenReader: 'Screen reader (Orca)' };

// Per persona: tasks the baseline completed, how many this persona completed, breaks by reason.
const by = {};
let tasks = 0, baseFail = 0;
for (const r of results) for (const p of r.parity) {
  tasks++;
  if (!p.personas.baseline?.success) { baseFail++; continue; }
  for (const persona of PERSONAS) {
    const c = p.personas[persona];
    if (!c || c.na) continue;
    const x = (by[persona] ??= { ran: 0, ok: 0, actions: 0, reasons: {}, unconfirmed: 0 });
    x.ran++;
    if (c.notReproduced) x.unconfirmed++;
    if (c.success) { x.ok++; x.actions += c.actions ?? 0; }
    else { const k = c.broke?.reason ?? (c.error ? 'error' : '?'); x.reasons[k] = (x.reasons[k] ?? 0) + 1; }
  }
}
console.log(`${results.length} page states, ${tasks} tasks discovered, ${tasks - baseFail} completed by the baseline (${baseFail} not reproducible by the baseline itself).\n`);
console.log('| Persona | Tasks run | Reached the goal | Parity | Mean actions when reached | Where it broke (confirmed on a fresh page) | Breaks not reproduced |');
console.log('|---|---|---|---|---|---|---|');
for (const p of PERSONAS) {
  const x = by[p];
  if (!x) continue;
  console.log(`| ${NAMES[p]} | ${x.ran} | ${x.ok} | ${(x.ok / x.ran * 100).toFixed(0)}% | ${(x.actions / Math.max(1, x.ok)).toFixed(1)} | ${Object.entries(x.reasons).map(([k, v]) => `${k} ${v}`).join(', ') || '–'} | ${x.unconfirmed ?? 0} |`);
}
const findings = results.flatMap((r) => r.findings);
const rules = {};
for (const f of findings) { const k = `${f.rule} (${f.sc.join(', ')})`; (rules[k] ??= { claimFail: 0, review: 0 }); f.claim === 'fail' ? rules[k].claimFail++ : rules[k].review++; }
console.log('\n| Rule (SC) | Measured fail | Review |');
console.log('|---|---|---|');
for (const [k, v] of Object.entries(rules).sort()) console.log(`| ${k} | ${v.claimFail} | ${v.review} |`);
if (process.argv.includes('--states')) for (const r of results) console.log(`\n${parityTable(r)}`);
