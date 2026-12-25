// A revealed state that goes while it is checked (a hover card) is opened again
// for the checks that leave the pointer and the window alone, and what only that
// second pass can see is reported (cli/check-state.js stillPass).
//   node --test cli/second-pass.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { checkState } from './check-state.js';

// The card holds a button without a name. In the first pass it is gone before
// any check looks, as when a check moved the pointer; in the second it stays.
const PAGE = `<!doctype html><html lang="en"><title>Shop</title><body><main><h1>Shop</h1><p>Lamp</p>
<div id="card"><button style="width:40px;height:40px"></button></div></main></body></html>`;

test('the second pass runs, with the options of the check, and brings what it found', async () => {
  const browser = await chromium.launch(launchOptions());
  let opened = 0;
  const state = {
    async open(context) {
      const page = await context.newPage();
      await page.setContent(PAGE);
      if (++opened === 1) await page.evaluate(() => document.getElementById('card').remove());
      return { page, replay: { idle: true }, held: () => page.evaluate(() => !!document.getElementById('card')) };
    },
  };
  try {
    const r = await checkState(state, () => browser.newContext({ viewport: { width: 1280, height: 800 } }));
    assert.equal(r.status, 'ok', r.error);
    assert.deepEqual(r.checkErrors.filter((e) => /second pass/.test(e.check)), []);
    assert.equal(r.replay.held, false);
    assert.equal(r.replay.heldStill, true);
    const unnamed = (raw) => raw.findings.filter((f) => f.rule === 'axe/button-name').length;
    assert.deepEqual([unnamed(r.raw), unnamed(r.extra[0])], [0, 1]);
  } finally { await browser.close(); }
});
