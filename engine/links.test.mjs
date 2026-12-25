// A link that is told from the words around it by its colour alone, and what is no such link (browser test, one small page):
//   node --test engine/links.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { check } from './check.js';

const page = `<!doctype html><html lang="en"><head><title>Links</title><style>body { font: 16px sans-serif; color: #333; background: #fff } a { color: #444; text-decoration: none } .date { display: block } h1, .text { margin: 0 }</style></head><body>
<p>Read what is new <a id="in" href="/a">in our guide</a></p>
<p>\u8bf7\u9605\u8bfb <a id="other" href="/b">\u8fd9\u91cc</a> \u7684\u8bf4\u660e</p>
<p><b>Written by</b> <span><a id="nested" href="/c">Anna</a></span></p>
<div><a id="card" href="/d"><h1>A title</h1><p class="text">What it is about</p><span>Read more</span></a> <span class="date">1 May</span></div>
<div><a id="above" href="/e">Anna</a><span class="date">1 May</span></div>
<p>\u770b <a id="one" href="/k">\u8fd9\u91cc</a></p>
<div>The guide<br><a id="after" href="/f">Read it</a></div>
<div>Links <a id="first" href="/g">Home</a> <a href="/h">About</a></div>
<div><a id="row" href="/i">Home</a> | <a href="/j">About</a></div></body></html>`;

test('only a link that runs on from other words is one of a line of text', async () => {
  const browser = await chromium.launch();
  try {
    const p = await (await browser.newContext()).newPage();
    await p.setContent(page);
    await check(p);
    const got = await p.evaluate(() => window.__wrkr.findings.filter((f) => f.rule === 'wrkr/link-distinguished-by-colour-only').map((f) => f.el.id).filter(Boolean).sort());
    assert.deepEqual(got, ['first', 'in', 'nested', 'one', 'other'], 'a card, a link on a line of its own and a row of links stand in no text');
  } finally { await browser.close(); }
});
