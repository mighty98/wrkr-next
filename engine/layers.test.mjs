// Controls in a layer that opens (2.1.1): every control in it must take focus by Tab. A
// disabled control is meant to be skipped, so it is not owed focus; an item that acts on click
// but cannot take focus is the failure. Pages are served (the check reloads its probe copy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { check } from './check.js';

const menu = (items) => `<!doctype html><html lang="en"><head><title>Menu</title></head><body>
  <a href="#top">Top</a>
  <button id="t" aria-haspopup="true" aria-expanded="false" onclick="const m = document.getElementById('m'); m.hidden = !m.hidden; this.setAttribute('aria-expanded', String(!m.hidden)); if (!m.hidden) m.querySelector('button:not(:disabled), a')?.focus()">Chat options</button>
  <div id="m" role="menu" hidden>${items}</div>
  <p id="out"></p>
  <a href="#end">End</a></body></html>`;

const CASES = [
  ['disabled items in a menu', menu(`<button type="button" onclick="out.textContent = 'a'">Rename chat</button>
    <button type="button" disabled>Clone chat</button><button type="button" disabled>Delete chat</button>`), 0],
  ['an item that acts on click but takes no focus', menu(`<button type="button" onclick="out.textContent = 'a'">Rename chat</button>
    <span onclick="document.getElementById('out').textContent = 'deleted'">Delete chat</span>`), 1],
];

test('layer controls: disabled items are not owed focus; a click-only item is', async () => {
  let html = '';
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(html); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch();
  const wrong = [];
  try {
    for (const [name, page, want] of CASES) {
      html = page;
      const ctx = await browser.newContext(); // the probe opens its copy in the same context
      const p = await ctx.newPage();
      await p.goto(`http://127.0.0.1:${server.address().port}/`);
      await check(p, { only: ['layers'] });
      const got = await p.evaluate(() => window.__wrkr.findings.filter((f) => f.rule === 'wrkr/layer-control-unreachable').length);
      if (got !== want) wrong.push(`${name}: ${got} (want ${want})`);
      await ctx.close();
    }
  } finally { await browser.close(); server.close(); }
  assert.deepEqual(wrong, []);
});
