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

// Focus that a layer takes late: after its effects ran, once it has slid in, when its text came from a server. Looked at in
// between, each of them is a fault that comes and goes. The one that never takes it is a fault, whenever one looks.
const dialog = (then, style = '') => `<!doctype html><html lang="en"><head><title>Boards</title><style>#d { position: fixed; top: 100px; left: 100px; ${style} }</style></head><body>
  <button id="t">New board</button><a href="#a">First</a><a href="#b">Second</a>
  <div id="d" role="dialog" aria-label="New board" hidden><input id="name" aria-label="Name"></div>
  <script>const d = document.getElementById('d'), name = document.getElementById('name'); document.getElementById('t').onclick = () => { d.hidden = false; ${then} };</script></body></html>`;
const SLIDES = 'animation: in 1.5s; } @keyframes in { from { transform: translateY(-300px) } to { transform: none }';
const LATE = [
  ['a frame and a timer later', dialog('requestAnimationFrame(() => setTimeout(() => name.focus(), 400))'), 0],
  ['once it has slid in', dialog("d.addEventListener('animationend', () => name.focus())", SLIDES), 0],
  ['when the server has answered', dialog("fetch('/slow').then((r) => r.text()).then(() => name.focus())"), 0],
  ['never', dialog(''), 1],
  ['never, and it slides in', dialog('', SLIDES), 1],
];

test('a layer is asked where the focus is when it has come to rest', async () => {
  let html = '';
  const server = createServer((req, res) => { if (req.url === '/slow') return void setTimeout(() => res.end('ready'), 600); res.writeHead(200, { 'content-type': 'text/html' }); res.end(html); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch(), wrong = [];
  try {
    for (const [name, page, want] of LATE) {
      html = page;
      const ctx = await browser.newContext(), p = await ctx.newPage();
      await p.goto(`http://127.0.0.1:${server.address().port}/`);
      await check(p, { only: ['layers'] });
      const got = await p.evaluate(() => window.__wrkr.findings.filter((f) => f.rule === 'wrkr/layer-opens-without-focus').length);
      if (got !== want) wrong.push(`${name}: ${got} (want ${want})`);
      await ctx.close();
    }
  } finally { await browser.close(); server.close(); }
  assert.deepEqual(wrong, []);
});

test('no number of controls ends it: the last one of a long page is tried as well', async () => {
  const many = `<!doctype html><html lang="en"><head><title>Keys</title></head><body>${Array.from({ length: 40 }, (_, i) => `<span onclick="0">Letter ${i}</span> <button type="button" onclick="0">Key ${i}</button>`).join(' ')}
    <button id="t" type="button" onclick="document.getElementById('d').hidden = false">Help</button><a href="#a">First</a><a href="#b">Second</a><div id="d" role="dialog" aria-label="Help" hidden style="position: fixed; top: 100px"><button type="button">Close</button></div></body></html>`;
  const server = createServer((_, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(many); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch();
  try {
    const p = await (await browser.newContext()).newPage();
    await p.goto(`http://127.0.0.1:${server.address().port}/`);
    await check(p, { only: ['layers'] });
    const got = await p.evaluate(() => ({ on: window.__wrkr.findings.filter((f) => f.rule === 'wrkr/layer-opens-without-focus').map((f) => f.el.id), tried: window.__wrkr.tried ?? [] }));
    assert.deepEqual(got.on, ['t']);
    const t = got.tried.find((x) => x.check === 'layers');
    assert.equal(t.why, '', 'nothing is left out');
    assert.match(t.aside, /^40 it takes no focus, so Enter does not start it$/, 'what cannot be tried is named, and takes the turn of none');
  } finally { await browser.close(); server.close(); }
});
