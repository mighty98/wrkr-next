// Wall time of a PR gate in a world (wrkr verify: base and head, two fresh instances each), per stack, with fixed
// world plans in place of the AI author so only the engine is timed. Docker must answer (WRKR_DOCKER).
//
//   node cli/verify/bench/world-speed.mjs <label> [--cases shop,park,quote] [--runs 2] [--out file.jsonl]
//
// One JSON line per run: { label, case, stack, run, seconds, sides: { base, head }, agreed, found, expected, ok }.
// A subset for local before/after comparisons; it is not the 24-case eval.
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyLocal } from '../index.js';
import { CASES } from '../fixtures/world-cases.mjs';

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(`--${k}`); return i >= 0 ? args[i + 1] : d; };
const label = args[0] && !args[0].startsWith('--') ? args[0] : 'run';
const cases = opt('cases', 'shop,park,quote').split(',');
const runs = Number(opt('runs', '2'));
const out = opt('out', null);

for (const name of cases) {
  for (let run = 1; run <= runs; run++) {
    const c = CASES[name];
    const dir = mkdtempSync(join(tmpdir(), `wrkr-speed-${name}-`));
    const t0 = Date.now();
    let row;
    try {
      c.make(dir);
      const r = await verifyLocal({ root: dir, base: 'main', provider: null, worldAuthored: c.plan, log: (l) => process.stderr.write(`[${name}#${run}] ${l}\n`) });
      const found = r.findings.map((f) => f.title.replace(/ answers differently after the change$/, '')).sort();
      row = {
        label, case: name, stack: c.stack, run, seconds: Math.round((Date.now() - t0) / 1000), mode: r.mode,
        sides: r.world?.seconds ?? null, agreed: r.world ? [r.world.agreement.base, r.world.agreement.head] : null,
        found, expected: [...c.broken].sort(), ok: r.mode === 'world' && JSON.stringify(found) === JSON.stringify([...c.broken].sort()),
      };
    } catch (e) {
      row = { label, case: name, stack: c.stack, run, seconds: Math.round((Date.now() - t0) / 1000), error: String(e.message).split('\n').slice(0, 3).join(' | ') };
    } finally { rmSync(dir, { recursive: true, force: true }); }
    console.log(JSON.stringify(row));
    if (out) appendFileSync(out, `${JSON.stringify(row)}\n`);
  }
}
