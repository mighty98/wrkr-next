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
<div class="box"><span id="under" class="dark">25 minutes</span><div class="lid"></div></div></body></html>`;

test('one character and a sign are measured, and what cannot be measured says why and has no number', async () => {
  const browser = await chromium.launch();
  try {
    const p = await (await browser.newContext()).newPage();
    await p.setContent(page);
    await check(p);
    const got = await p.evaluate(() => Object.fromEntries(['low', 'good', 'sign', 'clear', 'under'].map((id) => [id, window.__wrkr.findings.filter((f) => f.el?.id === id && /^(axe\/color-contrast|wrkr\/contrast-on-pixels)$/.test(f.rule)).map((f) => ({ rule: f.rule, kind: f.kind, detail: f.detail ?? null, measure: f.measure ?? null }))])));
    console.log(JSON.stringify(got, null, 1));
    assert.deepEqual(got.low.map((f) => [f.rule, f.kind]), [['wrkr/contrast-on-pixels', 'fail']], 'one pale digit: a fault, told once');
    assert.deepEqual(got.good, [], 'one dark digit: measured as enough');
    assert.deepEqual(got.clear, [], 'a dark sign needs nobody to look at it');
    // (Whether axe asks about a sign is axe's: where it does, the measured contrast is with the question, and it is no fault by itself.)
    for (const f of got.sign) { assert.equal(f.kind, 'review'); assert.match(f.detail, /a sign, not a letter or a digit: \d/); assert.ok(f.measure.is > 1 && f.measure.is < f.measure.needs); }
    for (const f of got.under) { assert.equal(f.kind, 'review'); assert.equal(f.measure, null, 'nothing was measured, so there is no number'); assert.match(f.detail, /could not be measured either: /); }
    assert.ok(got.under.length, 'axe cannot tell what lies under something, and that is still asked');
    assert.ok(Object.values(got).flat().every((f) => f.measure?.is !== 0), 'a contrast of 0 is no measurement');
  } finally { await browser.close(); }
});
