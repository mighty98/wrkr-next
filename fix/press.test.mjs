// What a control does is seen by pressing it (browser test, one small page):
//   node fix/press.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { newByKeyboard, press } from './press.js';

const page = `<!doctype html><html lang="en"><head><title>Counter</title></head><body>
<button id="less" onclick="n.textContent--"><svg width="20" height="20"></svg></button> <span id="n">3</span>
<button id="menu" onclick="m.hidden = !m.hidden"><svg width="20" height="20"></svg></button><ul id="m" hidden><li>Profile</li><li>Sign out</li></ul>
<button id="find" onclick="q.focus()"><svg width="20" height="20"></svg></button><input id="q" placeholder="Search">
<button id="save" onclick="fetch('https://api.example.test/orders', { method: 'POST', body: '{&quot;id&quot;:7}' }).catch(() => {})"><svg width="20" height="20"></svg></button>
<button id="idle"><svg width="20" height="20"></svg></button>
<button id="luck" onclick="lot.textContent = 'You drew ' + crypto.randomUUID()"><svg width="20" height="20"></svg></button><p id="lot">Try your luck</p>
<a id="to" href="/about"><svg width="20" height="20"></svg></a>
<a id="away" href="https://example.test/docs"><svg width="20" height="20"></svg></a>
<div style="position: relative"><button id="under"><svg width="20" height="20"></svg></button><div style="position: absolute; inset: 0; background: #fff">On top</div></div>
</body></html>`;
let posts = 0;
const server = createServer((rq, rs) => { if (rq.method === 'POST') posts++; rs.writeHead(200, { 'content-type': 'text/html' }); rs.end(rq.url === '/about' ? '<!doctype html><title>About</title><h1>About us</h1>' : page); });
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const browser = await chromium.launch(launchOptions());
try {
  const ids = ['less', 'menu', 'find', 'save', 'idle', 'luck', 'to', 'away', 'under'];
  const got = Object.fromEntries((await press({ browser, url: `http://127.0.0.1:${server.address().port}/`, controls: ids.map((i) => `#${i}`) })).map((r, i) => [ids[i], r]));
  console.log(Object.entries(got).map(([k, r]) => `${k}: ${r.why ?? (r.effect.join('; ') || 'nothing')}`).join('\n'));
  assert.deepEqual(got.less.effect, ['changes the text "3" to "2"']);
  assert.match(got.menu.effect.join(), /shows "Profile", "Sign out"/);
  assert.match(got.find.effect.join(), /puts the cursor into the text field "Search"/);
  assert.match(got.save.effect.join(), /tries to send POST api\.example\.test\/orders \{"id":7\}/);
  assert.equal(posts, 0);
  assert.deepEqual(got.idle.effect, []);
  assert.match(got.luck.effect.join(), /changes the text "Try your luck"/);
  assert.match(got.to.effect.join(), /goes to \/about/);
  assert.deepEqual(got.away.effect, ['leads to https://example.test/docs']);
  assert.match(got.under.why, /something lies on it/);

  // Two cards with a button the keyboard did not get to. One card listens to Enter itself: now it is added twice.
  const cards = (repaired) => `<!doctype html><html lang="en"><head><title>Shop</title></head><body><p id="n">0 in the cart</p>
<script>let k = 0; const add = () => { n.textContent = ++k + ' in the cart'; };</script>
<div tabindex="0" onkeyup="if (event.key === 'Enter') add()"><button ${repaired ? '' : 'tabindex="-1"'} onclick="add()">Add a cup</button></div>
<div><button ${repaired ? '' : 'tabindex="-1"'} onclick="add()">Add a plate</button></div></body></html>`;
  const shops = await Promise.all([false, true].map((r) => new Promise((ok) => { const x = createServer((_, rs) => { rs.writeHead(200, { 'content-type': 'text/html' }); rs.end(cards(r)); }); x.listen(0, '127.0.0.1', () => ok(x)); })));
  try {
    const [before, after] = shops.map((x) => `http://127.0.0.1:${x.address().port}`);
    const open = async (url, route) => { const p = await browser.newPage(); await p.goto(url + route); return { page: p, close: () => p.close() }; };
    const wrong = await newByKeyboard([{ id: 'cup', page: '/', path: [1, 2, 0] }, { id: 'plate', page: '/', path: [1, 3, 0] }], { browser, before, after, open, log: console.log });
    assert.deepEqual([...wrong.keys()], ['cup']);
    assert.match(wrong.get('cup'), /Pointer: .*"1 in the cart"\. Enter: .*"2 in the cart"/);
  } finally { for (const x of shops) x.close(); }
} finally { await browser.close(); server.close(); }
console.log('press: what nine controls do, and one that nobody can press; a button that adds twice when the keyboard gets to it');
