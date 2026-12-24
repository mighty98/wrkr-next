// A replayed state is checked only once it is the state the explorer saw
// (cli/states.js settle): a page that goes idle on its loading screen and
// renders later is waited for; one that stays on it is a replay mismatch.
//   node cli/replay-settle.test.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { settle } from './states.js';
import { structureOf } from '../engine/state/render.js';

const APP = '<header><nav><a href="#">Dashboard</a> <a href="#">Orders</a> <a href="#">Customers</a></nav></header><main><h1>Orders</h1><table><tr><th>Date</th><th>Total</th></tr><tr><td>1 Nov</td><td>12</td></tr></table></main>';
// The app renders `after` ms after load (null: never), its loading screen until then.
const page = (after) => `<!doctype html><html lang="en"><body><p>Loading...</p><script>${after === null ? '' : `setTimeout(() => { document.body.innerHTML = ${JSON.stringify(APP)}; }, ${after});`}</script></body></html>`;

const browser = await chromium.launch();
try {
  const open = async (after) => { const p = await browser.newPage(); await p.setContent(page(after)); return p; };
  const ref = await open(0);
  await ref.waitForSelector('main');
  const explored = { route: '/orders', signature: (await structureOf(ref, '/orders')).signature, text: 'Dashboard Orders Customers Orders Date Total' };

  // Renders late: waited for, on the explored structure.
  let r = await settle(await open(1500), explored, new Set());
  assert.equal(r.mismatch, undefined, JSON.stringify(r));
  assert.equal(r.sameStructure, true);
  assert.ok(r.settleMs >= 1000, `waited for the app (${r.settleMs} ms)`);

  // Never leaves its loading screen: a mismatch, saying what it showed.
  r = await settle(await open(null), explored, new Set());
  assert.equal(r.mismatch, true, JSON.stringify(r));
  assert.match(r.why, /settled on another structure showing 0% of the explored words and a loading indicator \("loading"\): loading/);

  // Another structure with the explored words (new rows each session): the state,
  // and later opens that settle to it are taken at once.
  const settled = new Set();
  const other = { ...explored, signature: 'recorded by an earlier exploration' };
  r = await settle(await open(0), other, settled);
  assert.equal(r.mismatch, undefined, JSON.stringify(r));
  assert.match(r.settled, /another structure, 100% of the explored words/);
  assert.equal(r.rule, 'words');
  r = await settle(await open(500), other, settled);
  assert.equal(r.rule, 'earlier open');
  assert.ok(r.settleMs < 2500, `taken once it rendered (${r.settleMs} ms)`);

  // The same chrome and words, still loading its content: not the state.
  const busy = await browser.newPage();
  await busy.setContent(`<!doctype html><html lang="en"><body>${APP.replace('<table>', '<div role="progressbar" aria-label="Orders">…</div><table hidden>')}</body></html>`);
  r = await settle(busy, other, new Set());
  assert.equal(r.mismatch, true, JSON.stringify(r));
  assert.match(r.why, /a loading indicator \(progress bar\)/);
  console.log('ok   replay settle: late render waited for, loading screen and a page still loading refused, another session\'s structure taken');
} finally {
  await browser.close();
}
