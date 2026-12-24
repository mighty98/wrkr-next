// Build an app's contract and write it as JSON:
//   node engine/contract/build.mjs <app-url> [--repo <dir>] [--minified] [--out contract.json]
// Source maps are read when the app ships them; --repo adds a checkout of
// its source; --minified reads only the served bundle (the fallback).
import { writeFileSync } from 'node:fs';
import { buildContract, Contract } from './contract.mjs';

const url = process.argv[2];
const arg = (k, d = null) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d);
const out = arg('--out', 'contract.json');
const json = await buildContract({ url, repo: arg('--repo'), minified: process.argv.includes('--minified'), log: console.log });
writeFileSync(out, JSON.stringify(json));
const plan = new Contract(json).plan();
console.log(`  plan: ${plan.counts.components} components branch on data (${plan.counts.branchStates} branch states); ${plan.records.length} typed endpoints (${plan.counts.recordStates} empty/missing/error/loading states)`);
if (json.failed.length) console.log(`  not parsed: ${json.failed.length} (${json.failed.slice(0, 3).join('; ')})`);
console.log(`  written to ${out}`);
