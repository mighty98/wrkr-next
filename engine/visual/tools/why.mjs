// Dev: why heading candidates are rejected on a real-site snapshot (counts per reason, examples).
//   node engine/visual/tools/why.mjs mailchimp-home
import { chromium } from 'playwright';
import { replay, replayContextOptions } from '../../../bench/realsites/lib.js';
import { collect } from '../collect.js';
import { axJoin } from '../ax.js';
import { typeScale, buildBlocks, prominence } from '../analyze.js';
const id = process.argv[2];
const b = await chromium.launch();
const ctx = await b.newContext(replayContextOptions);
const { manifest } = await replay(ctx, id);
const page = await ctx.newPage();
await page.goto(manifest.url, { waitUntil: 'load', timeout: 60000 }).catch(() => {});
await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
const vis = await page.evaluate(collect);
await axJoin(page, vis);
const scale = typeScale(vis);
const { blocks } = buildBlocks(vis);
const st = (s) => vis.styles[s];
const body = scale.body;
console.log('body', body, scale.tiers.slice(0, 8));
const roles = (ch) => (ch ?? []).map((c) => c.role).filter((r) => !['generic', 'RootWebArea', 'none', 'paragraph'].includes(r)).join('>');
let n = 0;
for (const c of blocks) {
  if (!c.runs.every((r) => prominence(st(r.s), body) === 1)) continue;
  n++;
  const s = st(c.style);
  console.log(`${s.size}/${s.weight}`, JSON.stringify(c.text.slice(0, 50)), '|', roles(c.chain).slice(-60), c.floating ? 'FLOATING' : '');
}
console.log('prominent blocks', n, 'of', blocks.length);
await b.close();
