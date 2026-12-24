// Score flows findings on the GOV.UK audit pages against the encoded defects
// (bench/independent/govuk-audit/defects.json), page level, per criterion.
//   node engine/flows/score.mjs [engine/flows/results/govuk.json]
// A finding on page P with criterion c is a true positive if P has an encoded
// defect (status fail) with c; a false positive otherwise (a "disputed" or
// "advisory" defect with c is counted apart). Recall is over the encoded
// defects whose criteria flows address.
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, '../..');
const results = JSON.parse(readFileSync(process.argv[2] ?? resolve(here, 'results/govuk.json'), 'utf8'));
const defects = JSON.parse(readFileSync(resolve(ROOT, 'bench/independent/govuk-audit/defects.json'), 'utf8'));
// Criteria flows address (a finding can only be one of these).
const FLOW_SC = ['1.4.1', '1.4.10', '1.4.13', '2.1.1', '2.1.2', '2.2.1', '2.2.2', '2.4.3', '2.5.3', '3.3.1', '4.1.2', '4.1.3'];

const gold = new Map(defects.pages.map((p) => [p.page, p.defects]));
const pageOf = (url) => new URL(url).pathname.slice(1);
const rows = {};
const row = (sc) => (rows[sc] ??= { sc, tp: 0, fp: 0, disputed: 0, fn: 0, defects: 0, tpFail: 0, fpFail: 0, fps: [], fns: [] });
const scored = new Set();
for (const r of results) {
  if (r.error) continue;
  const page = pageOf(r.url);
  const ds = gold.get(page) ?? [];
  scored.add(page);
  const found = new Map(); // sc -> claim fail?
  for (const f of r.findings) for (const sc of f.sc) found.set(sc, (found.get(sc) ?? false) || f.claim === 'fail');
  for (const [sc, claimFail] of found) {
    const x = row(sc);
    const d = ds.filter((d) => d.sc.includes(sc));
    if (d.some((d) => d.status === 'fail')) { x.tp++; if (claimFail) x.tpFail++; }
    else if (d.length) x.disputed++;
    else { x.fp++; if (claimFail) x.fpFail++; x.fps.push(page); }
  }
  for (const d of ds) if (d.status === 'fail') for (const sc of d.sc) {
    if (!FLOW_SC.includes(sc)) continue;
    const x = row(sc);
    x.defects++;
    if (!found.has(sc)) { x.fn++; x.fns.push(page); }
  }
}
const list = Object.values(rows).sort((a, b) => a.sc.localeCompare(b.sc, undefined, { numeric: true }));
console.log(`pages scored: ${scored.size}`);
console.log('| SC | Defects (pages) | Found | Missed | False alarms | Disputed | Precision | Of which claimed fail: TP / FP |');
console.log('|---|---|---|---|---|---|---|---|');
for (const x of list) console.log(`| ${x.sc} | ${x.defects} | ${x.tp} | ${x.fn} | ${x.fp} | ${x.disputed} | ${x.tp + x.fp ? (x.tp / (x.tp + x.fp)).toFixed(2) : '–'} | ${x.tpFail} / ${x.fpFail} |`);
const t = list.reduce((a, x) => ({ tp: a.tp + x.tp, fp: a.fp + x.fp, fn: a.fn + x.fn, d: a.d + x.defects, tpF: a.tpF + x.tpFail, fpF: a.fpF + x.fpFail }), { tp: 0, fp: 0, fn: 0, d: 0, tpF: 0, fpF: 0 });
console.log(`| **All** | ${t.d} | ${t.tp} | ${t.fn} | ${t.fp} | | ${(t.tp / Math.max(1, t.tp + t.fp)).toFixed(2)} | ${t.tpF} / ${t.fpF} |`);
console.log('\nFalse alarms:');
for (const x of list) for (const p of x.fps) console.log(`  ${x.sc} ${p}`);
console.log('\nMissed:');
for (const x of list) for (const p of x.fns) console.log(`  ${x.sc} ${p}`);
