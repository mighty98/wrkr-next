// verify on the small apps: does it catch each break, and stay quiet on each harmless rewrite?
// usage: node cli/verify/bench/small.mjs [app,...]
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APPS, makeApp } from '../fixtures/small-apps.mjs';
import { verifyLocal } from '../index.js';

const only = process.argv[2]?.split(',');
let right = 0, all = 0;
for (const name of Object.keys(APPS).filter((n) => !only || only.includes(n))) for (const kind of ['broken', 'same']) {
  const dir = mkdtempSync(join(tmpdir(), `wrkr-small-${name}-`)), t0 = Date.now();
  try {
    const { start } = makeApp(dir, name, kind), r = await verifyLocal({ root: dir, base: 'base0', start, world: false, log: process.env.SAY ? console.log : () => {} });
    const ok = kind === 'broken' ? r.findings.length > 0 : r.findings.length === 0;
    all++; right += ok;
    console.log(`${ok ? 'right' : 'WRONG'}  ${name.padEnd(8)} ${kind.padEnd(7)} ${((Date.now() - t0) / 1000).toFixed(0).padStart(4)} s  ${r.findings.length} found${r.exercised ? `, change ${r.exercised.state}` : ''}  ${r.findings[0]?.title?.slice(0, 110) ?? ''}`);
  } catch (e) { all++; console.log(`WRONG  ${name} ${kind}: ${e.message.split('\n')[0]}`); } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* a file still open */ } }
}
console.log(`${right} of ${all} right`);
