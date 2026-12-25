// Does the keyboard get to a control, or to one that does the same (browser test, one small page):
//   node fix/keys.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { stillLost } from './keys.js';
import { pressed } from './press.js';

// A toolbar that is one stop and is walked inside with the arrow keys; a card that listens to Enter, with a button for the pointer
// in it; a button that nothing the keyboard gets to stands in for; and a sign nobody made a control for the keyboard.
const page = (tab) => `<!doctype html><html lang="en"><head><title>Shop</title></head><body>
<div role="toolbar" aria-label="Text"><button id="bold" tabindex="0" onclick="said.textContent = 'Bold'">Bold</button><button id="italic" tabindex="-1" onclick="said.textContent = 'Italic'">Italic</button></div>
<div id="card" tabindex="0" aria-label="Cup"><button id="cup" tabindex="-1" onclick="add()">Add a cup</button></div>
<div><button id="plate" ${tab} onclick="said.textContent = 'A plate'">Add a plate</button></div>
<div id="idle" role="button" tabindex="-1">Nothing yet</div>
<p id="n">0 in the cart</p><p id="said">Nothing said</p>
<script>const id = (x) => document.getElementById(x); let k = 0; const add = () => { id('n').textContent = ++k + ' in the cart'; };
id('card').onkeyup = (e) => { if (e.key === 'Enter') add(); };
document.querySelector('[role=toolbar]').onkeydown = (e) => { if (/^Arrow(Left|Right)$/.test(e.key)) (document.activeElement === id('bold') ? id('italic') : id('bold')).focus(); };</script></body></html>`;
const serve = (tab) => new Promise((ok) => { const s = createServer((_, rs) => { rs.writeHead(200, { 'content-type': 'text/html' }); rs.end(page(tab)); }); s.listen(0, '127.0.0.1', () => ok(s)); });
const servers = [await serve('tabindex="-1"'), await serve('')], [before, after] = servers.map((s) => `http://127.0.0.1:${s.address().port}`);
const browser = await chromium.launch(launchOptions());
try {
  const open = async (route) => { const p = await browser.newPage(); await p.goto(before + route); return { page: p, close: () => p.close() }; };
  const finding = (id, path, excerpt, tag = 'button') => ({ rule: 'ibm/widget_tabbable_exists', fingerprint: id, tag, evidence: { excerpt }, occurrences: [{ page: '/', path }] });
  const report = { findings: [
    finding('italic', [1, 0, 1], `<button id="italic" tabindex="-1" onclick="said.textContent = 'Italic'">Italic</button>`),
    finding('cup', [1, 1, 0], '<button id="cup" tabindex="-1" onclick="add()">Add a cup</button>'),
    finding('plate', [1, 2, 0], `<button id="plate" tabindex="-1" onclick="said.textContent = 'A plate'">Add a plate</button>`),
    finding('idle', [1, 3], '<div id="idle" role="button" tabindex="-1">Nothing yet</div>', 'div'),
  ] };
  const { reach } = await pressed(report, { browser, url: before, open, log: console.log }), is = (id) => reach.get(id);
  console.log([...reach].map(([id, r]) => `${id}: ${r.fault} (${r.why})`).join('\n'));
  assert.deepEqual(['italic', 'cup', 'plate', 'idle'].map((id) => is(id).fault), [false, false, true, null]);
  assert.match(is('italic').why, /the arrow keys get to it from "Bold"/);
  assert.match(is('cup').why, /gets to "Cup", which does the same with Enter: it changes the text "0 in the cart" to "1 in the cart"/);
  assert.match(is('plate').why, /nothing they get to does what it does: it changes the text "Nothing said" to "A plate"/);
  assert.match(is('idle').why, /nothing was seen to happen/);

  const wanted = [{ id: 'plate', spots: is('plate').spots }];
  assert.deepEqual([...(await stillLost(wanted, { browser, url: after })).keys()], [], 'repaired: walked again, the keyboard gets there');
  assert.match((await stillLost(wanted, { browser, url: before })).get('plate'), /neither Tab nor the arrow keys get to it/);
  assert.match((await stillLost(wanted, { browser, url: after, end: 1 })).get('plate'), /was not seen on \/: the time for it was over/);
} finally { await browser.close(); for (const s of servers) s.close(); }
console.log('keys: one in a toolbar, one that a card stands in for, one that is lost and found again after the repair, and one that does nothing');
