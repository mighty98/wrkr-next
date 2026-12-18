// Dev: collector coverage on a real-site snapshot: visible text nodes vs collected runs.
//   node engine/visual/tools/debug-real.mjs govuk-home
import { chromium } from 'playwright';
import { replay, replayContextOptions, loadPages } from '../../../bench/realsites/lib.js';
import { collect } from '../collect.js';
const id = process.argv[2];
const b = await chromium.launch();
const ctx = await b.newContext(replayContextOptions);
const { manifest } = await replay(ctx, id);
const page = await ctx.newPage();
await page.goto(manifest.url, { waitUntil: 'load', timeout: 60000 }).catch(() => {});
await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
const vis = await page.evaluate(collect);
const got = new Set(vis.runs.map((r) => r.text.trim()));
const missing = await page.evaluate((got) => {
  const out = [];
  const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = tw.nextNode(); n; n = tw.nextNode()) {
    const t = n.data.replace(/\s+/g, ' ').trim();
    if (!t || got.includes(t)) continue;
    const p = n.parentElement;
    if (!p || ['SCRIPT', 'STYLE', 'NOSCRIPT'].includes(p.tagName)) continue;
    const r = document.createRange(); r.selectNodeContents(n);
    const rr = r.getBoundingClientRect();
    if (rr.width < 1 || !p.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    out.push(`${p.tagName} ${Math.round(rr.x)},${Math.round(rr.y + scrollY)} ${rr.width.toFixed(0)}x${rr.height.toFixed(0)} ${JSON.stringify(t.slice(0, 50))}`);
  }
  return out;
}, [...got]);
console.log('runs', vis.runs.length, 'visible-but-missing', missing.length);
console.log(missing.slice(0, 40).join('\n'));
await b.close();
