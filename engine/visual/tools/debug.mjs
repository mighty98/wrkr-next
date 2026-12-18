// Dev: dump blocks (text units) of a benchmark page in a region.
//   node engine/visual/tools/debug.mjs w3c-bad WAI/demos/bad/before/survey.html [y0 y1]
import { chromium } from 'playwright';
import { collect } from '../collect.js';
import { axJoin } from '../ax.js';
import { buildBlocks, typeScale } from '../analyze.js';
import { routeBench } from '../serve.js';
const [bench, pg, ya = 0, yb = 1e9] = process.argv.slice(2);
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1280, height: 800 } });
const cfg = await routeBench(ctx, bench);
const page = await ctx.newPage();
await page.goto(cfg.base + pg, { waitUntil: 'load' });
const vis = await page.evaluate(collect);
await axJoin(page, vis);
const sc = typeScale(vis);
console.log('body', sc.body);
const { blocks, imageUnits } = buildBlocks(vis);
for (const u of [...blocks, ...imageUnits].sort((a, c) => a.y0 - c.y0 || a.x0 - c.x0)) {
  if (u.y1 < +ya || u.y0 > +yb) continue;
  const st = u.style !== undefined ? vis.styles[u.style] : null;
  console.log(u.kind, u.id, vis.facts[u.id]?.tag, 'at' + u.at, [u.x0, u.y0, u.x1, u.y1].map(Math.round).join(','), st ? `${st.size}/${st.weight}` : (u.img?.key ?? '').slice(0, 30), JSON.stringify((u.text || '').slice(0, 40)), (u.chain ?? []).map((c) => c.role).filter((r) => !['generic', 'RootWebArea', 'none'].includes(r)).join('>'));
}
await b.close();
