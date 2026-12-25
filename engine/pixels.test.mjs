// What axe cannot tell about a contrast is measured on the pixels (browser test, one small page):
//   node --test engine/pixels.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { check } from './check.js';

const page = `<!doctype html><html lang="en"><head><title>Pages</title><style>body { font: 16px sans-serif; background: #fff } button { font: inherit; border: 0; background: #fff; padding: 8px }
.pale { color: #aaa } .dark { color: #222 } .box { position: relative; width: 200px; height: 30px } .lid { position: absolute; inset: 0; background: #fff }</style></head><body>
<button id="low" class="pale">1</button><button id="good" class="dark">2</button>
<p><span id="sign" class="pale">\u25cf</span></p><p><span id="clear" class="dark">\u25cf</span></p>
<button id="cross" class="pale" aria-label="Close">X</button><button id="count" class="pale" aria-label="Favorite article">2</button><button id="grade" class="pale" aria-label="Grade A">A</button>
<div class="box"><span id="under" class="dark">25 minutes</span><div class="lid"></div></div></body></html>`;

test('one character and a sign are measured, and what cannot be measured says why and has no number', async () => {
  const browser = await chromium.launch();
  try {
    const p = await (await browser.newContext()).newPage();
    await p.setContent(page);
    await check(p);
    const got = await p.evaluate(() => Object.fromEntries(['low', 'good', 'sign', 'clear', 'under', 'cross', 'count', 'grade'].map((id) => [id, window.__wrkr.findings.filter((f) => f.el?.id === id && /^(axe\/color-contrast|wrkr\/contrast-on-pixels)$/.test(f.rule)).map((f) => ({ rule: f.rule, kind: f.kind, detail: f.detail ?? null, measure: f.measure ?? null }))])));
    console.log(JSON.stringify(got, null, 1));
    assert.deepEqual(got.low.map((f) => [f.rule, f.kind]), [['wrkr/contrast-on-pixels', 'fail']], 'one pale digit: a fault, told once');
    assert.deepEqual(got.good, [], 'one dark digit: measured as enough');
    assert.deepEqual(got.clear, [], 'a dark sign needs nobody to look at it');
    // (Whether axe asks about a sign is axe's: where it does, the measured contrast is with the question, and it is no fault by itself.)
    for (const f of got.sign) { assert.equal(f.kind, 'review'); assert.match(f.detail, /a sign, and no text: \d/); assert.ok(f.measure.is > 1 && f.measure.is < f.measure.needs); }
    for (const f of got.under) { assert.equal(f.kind, 'review'); assert.equal(f.measure, null, 'nothing was measured, so there is no number'); assert.match(f.detail, /could not be measured either: /); }
    assert.deepEqual(got.cross.map((f) => f.kind), ['review'], 'an X that is read out as "Close" is a sign: somebody looks at it');
    assert.equal(got.cross[0].measure.sign, true);
    for (const id of ['count', 'grade']) assert.deepEqual(got[id].map((f) => [f.rule, f.kind]), [['wrkr/contrast-on-pixels', 'fail']], `${id}: a digit, or a letter that is in the name, is a text`);
    assert.ok(got.under.length, 'axe cannot tell what lies under something, and that is still asked');
    assert.ok(Object.values(got).flat().every((f) => f.measure?.is !== 0), 'a contrast of 0 is no measurement');
  } finally { await browser.close(); }
});

test('a colour that takes its time to change is measured the same every time, and the page gets its style back', async () => {
  const browser = await chromium.launch();
  try {
    const seen = [];
    for (let i = 0; i < 5; i++) {
      const p = await (await browser.newContext()).newPage();
      await p.setContent(`<!doctype html><html lang="en"><head><title>Likes</title><style>button { font: 16px sans-serif; background: #fff; color: #aaa; transition: all 0.4s }</style></head><body>
        <button id="own" style="color: rgb(160, 160, 160); margin: 1px">1</button><button id="none">2</button></body></html>`);
      await check(p, { only: ['axe', 'contrast-pixels'] });
      seen.push(await p.evaluate(() => JSON.stringify([window.__wrkr.findings.filter((f) => /contrast/.test(f.rule) && !/enhanced/.test(f.rule)).map((f) => [f.rule, f.el.id]).sort(), ...['own', 'none'].map((id) => document.getElementById(id).getAttribute('style'))])));
    }
    assert.deepEqual([...new Set(seen)], [JSON.stringify([[['wrkr/contrast-on-pixels', 'none'], ['wrkr/contrast-on-pixels', 'own']], 'color: rgb(160, 160, 160); margin: 1px', null])]);
  } finally { await browser.close(); }
});

test('what is measured by changing a style leaves no trace: the author\'s own text comes back, and no attribute where there was none', async () => {
  const browser = await chromium.launch();
  try {
    const p = await (await browser.newContext()).newPage();
    await p.setContent(`<!doctype html><html lang="en"><head><title>Likes</title><style>[style] { outline: 1px solid red }</style></head><body>
      <button id="none">1</button><button id="empty" style="">2</button><button id="odd" style="COLOR:#aaa;; margin : 1px;font-size:14PX">3</button><p id="p">Some words</p><svg id="svg" width="9" height="9"><path d="M0 0h9"/></svg></body></html>`);
    const now = () => p.evaluate(() => [document.body, ...document.body.querySelectorAll('*')].map((e) => [e.id || e.localName, e.getAttribute('style')]));
    const before = await now();
    for (const only of ['contrast-pixels', 'text-resize', 'text-spacing']) {
      await check(p, { only: ['axe', only] });
      assert.deepEqual(await now(), before, only);
    }
  } finally { await browser.close(); }
});
