// Dev: run visualStructure on one benchmark page and print findings.
//   node engine/visual/tools/dev.mjs w3c-bad WAI/demos/bad/before/home.html [evidenceDir]
import { chromium } from 'playwright';
import { visualStructure } from '../index.js';
import { routeBench } from '../serve.js';
const [bench, pg, ev] = process.argv.slice(2);
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1280, height: 800 } });
const cfg = await routeBench(ctx, bench);
const page = await ctx.newPage();
await page.goto(cfg.base + pg, { waitUntil: 'load' });
const { findings, metrics } = await visualStructure(page, { evidenceDir: ev });

console.log(JSON.stringify({ ...metrics, scale: { body: metrics.scale.body, tiers: metrics.scale.tiers.slice(0, 6) } }));
for (const f of findings) console.log(f.kind, f.rule, '|', f.message);
await b.close();
