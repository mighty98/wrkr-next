// What a control does is seen by pressing it (browser test, one small page):
//   node fix/press.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { newByKeyboard, press, pressed } from './press.js';

const page = `<!doctype html><html lang="en"><head><title>Counter</title></head><body>
<button id="less" onclick="n.textContent--"><svg width="20" height="20"></svg></button> <span id="n">3</span>
<button id="menu" onclick="m.hidden = !m.hidden"><svg width="20" height="20"></svg></button><ul id="m" hidden><li>Profile</li><li>Sign out</li></ul>
<button id="find" onclick="q.focus()"><svg width="20" height="20"></svg></button><input id="q" placeholder="Search">
<button id="save" onclick="fetch('https://api.example.test/orders', { method: 'POST', body: '{&quot;id&quot;:7}' }).catch(() => {})"><svg width="20" height="20"></svg></button>
<button id="idle"><svg width="20" height="20"></svg></button>
<button id="luck" onclick="lot.textContent = 'You drew ' + crypto.randomUUID()"><svg width="20" height="20"></svg></button><p id="lot">Try your luck</p>
<a id="to" href="/about"><svg width="20" height="20"></svg></a>
<button id="site" onclick="location.href = 'https://example.test/star'"><svg width="20" height="20"></svg></button><button id="tab" onclick="window.open('https://example.test/tab')"><svg width="20" height="20"></svg></button>
<button id="wipe" onclick="open('https://example.test/tab')"><svg width="20" height="20"></svg></button>
<button id="dark" onclick="document.body.style.background = '#111'"><svg width="20" height="20"></svg></button>
<button id="tint" onclick="veil.hidden = false"><svg width="20" height="20"></svg></button><div id="veil" hidden style="position: fixed; inset: 0; background: rgba(0, 0, 0, .05)"></div>
<button id="half" onclick="shade.hidden = false"><svg width="20" height="20"></svg></button><div id="shade" hidden style="position: fixed; inset: 0; opacity: .5"><div style="height: 100%; background: #000"></div></div>
<button id="fall" onclick="document.querySelectorAll = () => { throw new Error('our reader fell'); }"><svg width="20" height="20"></svg></button><a id="home" href="/"><svg width="20" height="20"></svg></a>
<button id="say" onclick="fetch('https://count.example.test/hit', { method: 'POST', body: 'press' }).catch(() => {}); said.textContent = 'Said'"><svg width="20" height="20"></svg></button><p id="said">Not said</p><script>fetch('https://count.example.test/hit', { method: 'POST', body: 'open' }).catch(() => {});</script>
<a id="away" href="https://example.test/docs"><svg width="20" height="20"></svg></a>
<div style="position: relative"><button id="under"><svg width="20" height="20"></svg></button><div style="position: absolute; inset: 0; background: #fff">On top</div></div>
</body></html>`;
let posts = 0;
const server = createServer((rq, rs) => { if (rq.method === 'POST') posts++; rs.writeHead(200, { 'content-type': 'text/html' }); rs.end(rq.url === '/about' ? '<!doctype html><title>About</title><h1>About us</h1>' : page); });
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const browser = await chromium.launch(launchOptions());
try {
  const ids = ['less', 'menu', 'find', 'save', 'idle', 'luck', 'to', 'away', 'under', 'site', 'tab', 'wipe', 'dark', 'tint', 'half', 'fall', 'home', 'say'];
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
  assert.deepEqual(got.site.effect, ['leads to https://example.test/star'], 'nobody goes there');
  assert.deepEqual(got.tab.effect, ['leads to https://example.test/tab']);
  assert.deepEqual(got.wipe.effect, ['takes away everything: the page is empty'], 'in an attribute, open is that of the document');
  assert.match(got.fall.why, /^it could not be looked at: .*our reader fell/, 'and never that nothing happened');
  assert.equal(got.fall.effect, null);
  assert.deepEqual(got.dark.effect, ['changes the colour that most of the screen has from #ffffff to #111111']);
  // What lies on the page and lets light through is told as it looks: white with a twentieth of black, and with half of it.
  assert.deepEqual(got.tint.effect, ['changes the colour that most of the screen has from #ffffff to #f2f2f2']);
  assert.match(got.half.effect.join(), /^changes the colour that most of the screen has from #ffffff to #(7f7f7f|808080)$/);
  assert.deepEqual(got.home.effect, ['goes to /'], 'a link to the page it stands on');
  assert.deepEqual(got.say.effect, ['changes the text "Not said" to "Said"'], 'the page counts visits by itself: not what the button does');

  // A word that changes by itself, by chance: the page is dealt the same chance whether somebody presses or not, so it is not what the button does.
  const chance = createServer((_, rs) => { rs.writeHead(200, { 'content-type': 'text/html' }); rs.end('<!doctype html><html lang="en"><head><title>Word</title></head><body><button id="none"><svg width="20" height="20"></svg></button><p id="w">A</p><script>setInterval(() => { w.textContent = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"[Math.floor(Math.random() * 26)]; }, 300);</script></body></html>'); });
  await new Promise((ok) => chance.listen(0, '127.0.0.1', ok));
  try {
    const [r] = await press({ browser, url: `http://127.0.0.1:${chance.address().port}/`, controls: ['#none'] });
    assert.deepEqual([r.effect, r.why], [[], undefined], JSON.stringify(r));
  } finally { chance.close(); }

  // A welcome lies on everything. Closing it is what makes the button under it one that can be pressed.
  const welcome = `<!doctype html><html lang="en"><head><title>Game</title></head><body style="margin: 0"><button id="stats" onclick="s.hidden = false"><svg width="20" height="20"></svg></button><p id="s" hidden>You won 3 games</p>
<div id="w" style="position: fixed; inset: 0; background: #fff"><p>How to play</p><button onclick="tip.textContent = 'Guess a word'">A tip</button><p id="tip"></p><button onclick="w.remove()">Close</button></div></body></html>`;
  const game = createServer((_, rs) => { rs.writeHead(200, { 'content-type': 'text/html' }); rs.end(welcome); });
  await new Promise((ok) => game.listen(0, '127.0.0.1', ok));
  try {
    const url = `http://127.0.0.1:${game.address().port}`, open = async (route) => { const p = await browser.newPage(); await p.goto(url + route); return { page: p, close: () => p.close() }; };
    const { of } = await pressed({ findings: [{ rule: 'axe/button-name', fingerprint: 'stats', tag: 'button', evidence: { excerpt: '<button id="stats" onclick="s.hidden = false"><svg width="20" height="20"></svg></button>' }, occurrences: [{ page: '/', path: [1, 0] }] }, { rule: 'axe/button-name', fingerprint: 'other', tag: 'button', evidence: { excerpt: '<button id="hint"><svg width="20" height="20"></svg></button>' }, occurrences: [{ page: '/', path: [1, 1] }] }] }, { browser, url, open, log: console.log });
    assert.deepEqual(of.get('stats').effect, ['shows "You won 3 games"']);
    assert.deepEqual([of.get('other').effect, /not found on a fresh load/.test(of.get('other').why)], [null, true], 'another element stands where it was: nobody presses that one for it');
    const late = await pressed({ findings: [{ rule: 'axe/button-name', fingerprint: 'stats', tag: 'button', evidence: { excerpt: '' }, occurrences: [{ page: '/', path: [1, 0] }] }] }, { browser, url, open, end: 1 });
    assert.equal(late.of.get('stats').why, 'not pressed: the time of the whole run was over');
  } finally { game.close(); }

  // One line of the source is drawn on two pages: each place is pressed, for a name is written for all of them.
  const part = (does) => `<!doctype html><html lang="en"><head><title>Cart</title></head><body><button onclick="m.hidden = false"><svg width="20" height="20"></svg></button><p id="m" hidden>Profile</p>
<button onclick="n.textContent = '${does}'"><svg width="20" height="20"></svg></button><p id="n">2 cups</p><button onclick="n.textContent = '7 cups'">Seven</button></body></html>`;
  const cart = createServer((rq, rs) => { rs.writeHead(200, { 'content-type': 'text/html' }); rs.end(part(rq.url === '/b' ? 'Empty' : '3 cups')); });
  await new Promise((ok) => cart.listen(0, '127.0.0.1', ok));
  try {
    const url = `http://127.0.0.1:${cart.address().port}`, open = async (route) => { const p = await browser.newPage(); await p.goto(url + route); return { page: p, close: () => p.close() }; };
    const button = (does) => `<button onclick="${does}"><svg width="20" height="20"></svg></button>`, does = (i, page) => button(i ? `n.textContent = '${page.startsWith('/b') ? 'Empty' : '3 cups'}'` : 'm.hidden = false');
    const finding = (fingerprint, i, pages) => ({ rule: 'axe/button-name', fingerprint, tag: 'button', evidence: { excerpt: does(i, pages[0]) }, occurrences: pages.map((page) => ({ page, path: [1, i], excerpt: does(i, page) })) });
    const { of, pages } = await pressed({ findings: [finding('menu', 0, ['/a', '/a @1', '/b']), finding('count', 2, ['/a', '/b']), finding('late', 2, ['/a', '/c @1'])] }, { browser, url, open, log: console.log });
    assert.deepEqual([...pages.keys()], ['/a'], 'all controls of a page are pressed where a name is tested');
    assert.deepEqual(of.get('menu').places.map((p) => [p.page, p.effect?.join()]), [['/a', 'shows "Profile"'], ['/b', 'shows "Profile"']]);
    assert.deepEqual(of.get('count').places.map((p) => p.effect.join()), ['changes the text "2 cups" to "3 cups"', 'changes the text "2 cups" to "Empty"']);
    assert.deepEqual([of.get('late').places[1].effect, /only there after something else was done/.test(of.get('late').places[1].why)], [null, true]);
  } finally { cart.close(); }

  // Two cards with a button the keyboard did not get to. One card listens to Enter itself: now it is added twice.
  const cards = (repaired) => `<!doctype html><html lang="en"><head><title>Shop</title></head><body><p id="n">0 in the cart</p>
<script>let k = 0; const add = () => { n.textContent = ++k + ' in the cart'; };</script>
<div tabindex="0" onkeyup="if (event.key === 'Enter') add()"><button ${repaired ? '' : 'tabindex="-1"'} onclick="add()">Add a cup</button></div>
<div><button ${repaired ? '' : 'tabindex="-1"'} onclick="add()">Add a plate</button></div>
<ul>${[1, 2, 3, 4, 5, 6].map((i) => `<li>Row ${i}</li>`).join('')}</ul></body></html>`;
  const shops = await Promise.all([false, true].map((r) => new Promise((ok) => { const x = createServer((_, rs) => { rs.writeHead(200, { 'content-type': 'text/html' }); rs.end(cards(r)); }); x.listen(0, '127.0.0.1', () => ok(x)); })));
  try {
    const [before, after] = shops.map((x) => `http://127.0.0.1:${x.address().port}`);
    const open = async (url, route) => { const p = await browser.newPage(); await p.goto(url + route); return { page: p, close: () => p.close() }; };
    const { wrong, unseen } = await newByKeyboard([['cup', 2], ['plate', 3]].map(([id, i]) => ({ id, page: '/', but: ['tabindex'], place: { path: [1, i, 0], tag: 'button', excerpt: `<button tabindex="-1" onclick="add()">Add a ${id}</button>` } })), { browser, before, after, open, log: console.log });
    assert.deepEqual([[...wrong.keys()], unseen.size], [['cup'], 0]);
    assert.match(wrong.get('cup'), /Pointer: .*"1 in the cart"\. Enter: .*"2 in the cart"/);
  } finally { for (const x of shops) x.close(); }
} finally { await browser.close(); server.close(); }
console.log('press: what eighteen controls do, one that nobody can press, and one that can be when a welcome is closed; a button that adds twice when the keyboard gets to it; one line of the source at two places');
