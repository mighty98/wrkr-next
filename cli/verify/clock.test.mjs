// Time and chance: after the same steps both versions are at the same moment, to the millisecond, and have been given the
// same random numbers, however long each of them had to wait for its server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { side } from './drive.js';
import { each, enter, go, level, look } from './walk.js';

const PAGE = `<!doctype html><button id="start">Start</button><button id="deal">Deal</button><button id="find">Find</button><button id="both">Both</button><button id="post">Post</button>
<p id="left"></p><p id="cards"></p><p id="found"></p><p id="either"></p><p id="polls"></p><p id="told"></p><p id="sent"></p><canvas></canvas><script>
const $ = (id) => document.getElementById(id), t0 = Date.now(), at = () => Date.now() - t0, ask = () => fetch('/data').then((r) => r.json());
// a countdown that says its time, and how often it ticked
$('start').onclick = () => { const end = Date.now() + 1500000; let n = 0; setInterval(() => { $('left').textContent = 'left ' + (end - Date.now()) + ' after ' + ++n; }, 250); };
// an animation that rolls the dice in every frame, for good
let dust = 0; const drift = () => { dust += Math.random(); requestAnimationFrame(drift); }; drift();
const roll = () => Math.floor(Math.random() * 1e6);
$('deal').onclick = () => { $('cards').textContent = 'cards ' + [roll(), roll(), roll()] + ' ' + crypto.randomUUID().slice(0, 8); };
// asks once typing has stopped, and shows the answer a little later
$('find').onclick = () => setTimeout(async () => { const x = await ask(); setTimeout(() => { $('found').textContent = 'found ' + x.length + ' at ' + at() + ' ' + roll(); }, 500); }, 300);
// something waits for the server and something for the time, at once
$('both').onclick = () => { ask().then(() => { $('either').textContent += ' answer ' + at(); setTimeout(() => { $('either').textContent += ' then ' + at(); }, 400); }); setTimeout(() => { $('either').textContent += ' time ' + at() + ' ' + roll(); }, 200); };
// a request a second
let polls = 0; setInterval(async () => { await ask(); $('polls').textContent = 'polls ' + ++polls + ' ' + roll(); }, 1000);
// gone again after three seconds
$('post').onclick = async () => { await fetch('/data', { method: 'POST' }); $('told').textContent = 'Saved at ' + at(); setTimeout(() => { $('told').textContent = 'gone ' + at(); }, 3000); };
</script>`;

test('clock: the same steps end at the same moment with the same chance, whatever the server takes', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 240_000 }, async () => {
  const waits = [0, 45, 230], servers = waits.map((ms) => createServer((q, r) => { if (q.url === '/data') setTimeout(() => r.setHeader('content-type', 'application/json').end('[1,2,3]'), ms * (0.6 + Math.random())); else r.setHeader('content-type', 'text/html').end(PAGE); }).listen(0, '127.0.0.1'));
  await each(servers, (s) => new Promise((ok) => (s.listening ? ok() : s.once('listening', ok))));
  const browser = await chromium.launch(launchOptions({ headless: true }));
  try {
    const sides = servers.map((s, i) => side(browser, { name: `after ${waits[i]} ms`, url: `http://127.0.0.1:${s.address().port}/`, ours: true })), vs = await each(sides, (s) => s.window());
    const seen = await each(vs, async (v) => {
      const out = [];
      for (let n = 0; n < 2; n++) {
        await enter(v, '/');
        for (const path of ['#deal', '#start', '#find', '#deal', '#both', '#post', '#deal', '#both', '#find']) { await go(v, { kind: 'click', path }); out.push(`${n} ${path}: ${(await look([v]))[0].snap.lines.filter((l) => /\d/.test(l)).join(' | ')}`); }
      }
      return out;
    });
    assert.match(seen[0].at(-1), /left \d+ after \d+ \| cards .* \| found 3 at \d+ \d+ \| .*answer \d+.* \| polls \d+/);
    assert.deepEqual(seen[0].slice(0, 9).map((l) => l.slice(2)), seen[0].slice(9).map((l) => l.slice(2)), 'a second visit is as the first');
    for (const x of seen.slice(1)) assert.deepEqual(x, seen[0]);
  } finally { await browser.close(); for (const s of servers) { s.closeAllConnections(); s.close(); } }
});

// The number of timers that go off in one go bounds the work. It never decides where a page stands.
test('clock: a page that goes on for good is known by it and compared; one that never comes to rest is not, on either side, and that is told', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 240_000 }, async () => {
  const page = (code) => `<!doctype html><style>@keyframes turn { to { opacity: .5 } } .on { animation: turn 1s }</style><p id="n"></p><i id="i">i</i><button id="b">Say</button><p id="s"></p><script>let n = 0; const put = () => { document.getElementById('n').textContent = ++n; };
document.getElementById('b').onclick = () => setTimeout(() => { document.getElementById('s').textContent = 'said'; }, 300); ${code}</script>`;
  const pages = {
    '/loop': page('const tick = () => { put(); setTimeout(tick, 3); }; tick();'),
    '/turns': page("const i = document.getElementById('i'), again = () => { i.className = ''; void i.offsetWidth; i.className = 'on'; put(); }; i.onanimationend = again; again();"),
    // (each timer is set by other code than the one before)
    '/never': page("window.put = put; const step = (k) => new Function('put', 'step', 'k', 'put(); setTimeout(() => step(k + 1), 3); //# sourceURL=http://' + location.host + '/part' + k + '.js')(put, step, k); step(0);"),
  };
  const servers = [0, 1].map(() => createServer((q, r) => r.setHeader('content-type', 'text/html').end(pages[q.url] ?? '')).listen(0, '127.0.0.1'));
  await each(servers, (s) => new Promise((ok) => (s.listening ? ok() : s.once('listening', ok))));
  const browser = await chromium.launch(launchOptions({ headless: true })), known = { never: new Set(), loops: new Set() };
  try {
    const sides = servers.map((s, i) => Object.assign(side(browser, { name: String(i), url: `http://127.0.0.1:${s.address().port}/`, ours: true }), known)), vs = await each(sides, (s) => s.window()), seen = {};
    for (const path of Object.keys(pages)) for (let n = 0; n < 2; n++) {
      await each(vs, (v) => enter(v, path)); await level(vs); const opened = vs.map((v) => v.apart);
      await each(vs, (v) => go(v, { kind: 'click', path: '#b' })); await level(vs);
      const [a, b] = (await look(vs)).map((x) => x.snap.lines.join(' ')); assert.match(a, /said/); if (!vs[0].apart) assert.equal(a, b);
      (seen[path] ??= []).push([...opened, ...vs.map((v) => v.apart)]);
    }
    assert.deepEqual(seen, { '/loop': [Array(4).fill('endless'), Array(4).fill(null)], '/turns': [Array(4).fill(null), Array(4).fill(null)], '/never': [Array(4).fill('endless'), Array(4).fill('endless')] });
  } finally { await browser.close(); for (const s of servers) { s.closeAllConnections(); s.close(); } }
});

// A picture has a clock of its own, and the browser draws without a pause while anything in it goes.
test('clock: what moves in a picture has ended, also one that a click begins and one in a web component; what never ends stands still', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 120_000 }, async () => {
  const ball = (id, more) => `<svg width="40" height="20"><circle id="${id}" cx="10" cy="10" r="1"><animate attributeName="r" from="1" to="5" fill="freeze" ${more}/></circle></svg>`;
  const page = `<!doctype html><style>@keyframes turn { to { transform: rotate(1turn) } } .busy { animation: turn 1s linear infinite; display: inline-block }</style>
${ball('once', 'dur="2s"')}${ball('three', 'dur="1s" repeatCount="3"')}${ball('long', 'dur="1s" repeatDur="0:05"')}${ball('later', 'begin="3s" dur="1s"')}${ball('ever', 'dur="1s" repeatCount="indefinite"')}${ball('pressed', 'begin="b.click" dur="2s"')}
<svg width="40" height="20"><circle id="then" r="1"><animate id="one" attributeName="r" from="1" to="3" dur="1s" fill="freeze"/><animate attributeName="r" from="3" to="5" begin="one.end" dur="1s" fill="freeze"/></circle></svg>
<svg width="99" height="20"><rect id="b" width="99" height="20"/></svg><div id="host"></div><p id="n">0</p><button id="go">Go</button><script>
const root = document.getElementById('host').attachShadow({ mode: 'closed' }); root.innerHTML = ${JSON.stringify(`<style>@keyframes turn { to { transform: rotate(1turn) } } .busy { animation: turn 1s linear infinite; display: inline-block }</style><b class="busy">x</b>${ball('in', 'dur="1s" repeatCount="indefinite"')}`)};
window.at = () => ({ r: Object.fromEntries(['once', 'three', 'long', 'later', 'ever', 'pressed', 'then'].map((id) => [id, document.getElementById(id).r.animVal.value])), goes: [...document.querySelectorAll('svg'), root.querySelector('svg')].filter((s) => s.querySelector('animate') && !s.animationsPaused()).length + [...document.getAnimations(), ...root.getAnimations()].filter((a) => a.playState === 'running').length });
document.getElementById('go').onclick = () => { document.getElementById('n').textContent++; const e = document.getElementById('pressed').firstElementChild; e.beginElement(); };</script>`;
  const server = createServer((q, r) => r.setHeader('content-type', 'text/html').end(page)).listen(0, '127.0.0.1'), browser = await chromium.launch(launchOptions({ headless: true }));
  await new Promise((ok) => (server.listening ? ok() : server.once('listening', ok)));
  try {
    const v = await side(browser, { name: 'app', url: `http://127.0.0.1:${server.address().port}/`, ours: true }).window(), at = () => v.page.evaluate('window.at()');
    await enter(v, '/'); await level([v]); const ended = { once: 5, three: 5, long: 5, later: 5, ever: 1, pressed: 1, then: 5 };
    assert.deepEqual(await at(), { r: ended, goes: 0 });
    await go(v, { kind: 'click', path: '#go' }); await level([v]);
    assert.deepEqual(await at(), { r: { ...ended, pressed: 5 }, goes: 0 });
  } finally { await browser.close(); server.closeAllConnections(); server.close(); }
});

test('clock: an animation is over when a person sees it over, one for good is drawn seldom, and work given as text is done', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 120_000 }, async () => {
  const page = `<!doctype html><button id="b">Count</button><p id="n"></p><p id="t"></p><p id="g"></p><script>
let g = 0; const good = () => { document.getElementById('g').textContent = 'drawn ' + ++g; requestAnimationFrame(good); }; good();
document.getElementById('b').onclick = () => { let n = 0, t0 = Date.now(); const up = () => { document.getElementById('n').textContent = 'n ' + ++n + ' after ' + (Date.now() - t0); if (n < 100) requestAnimationFrame(up); }; up();
  setTimeout("document.getElementById('t').textContent = 'told'", 100); };</script>`;
  const server = createServer((q, r) => r.setHeader('content-type', 'text/html').end(page)).listen(0, '127.0.0.1'), browser = await chromium.launch(launchOptions({ headless: true }));
  await new Promise((ok) => (server.listening ? ok() : server.once('listening', ok)));
  try {
    const s = side(browser, { name: 'app', url: `http://127.0.0.1:${server.address().port}/`, ours: true }), v = await s.window();
    const drawn = async () => Number(/drawn (\d+)/.exec((await v.lines()).join('\n'))[1]);
    await enter(v, '/'); await level([v]); assert.ok(s.loops.size, 'it is seen to go on for good'); await enter(v, '/');
    const before = await drawn(); await go(v, { kind: 'click', path: '#b' });
    const l = (await v.lines()).join('\n'), [, n, ms] = /n (\d+) after (\d+)/.exec(l); assert.equal(Number(n), 100, l); assert.ok(ms < 2000, l); assert.match(l, /told/);
    assert.ok((await drawn()) - before < 20, `${before} and then ${await drawn()}`);
  } finally { await browser.close(); server.closeAllConnections(); server.close(); }
});

test('clock: a lock of the browser is waited for as an answer is, for the page goes on when it has it', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 120_000 }, async () => {
  const page = `<!doctype html><p id="t">waits</p><script>const t0 = Date.now();
if (location.pathname === '/has') navigator.locks.request('desk', () => new Promise(() => {})).catch(() => {});
else navigator.locks.request('desk', () => { document.getElementById('t').textContent = 'has it after ' + (Date.now() - t0); return new Promise(() => {}); });</script>`;
  const server = createServer((q, r) => r.setHeader('content-type', 'text/html').end(page)).listen(0, '127.0.0.1'), browser = await chromium.launch(launchOptions({ headless: true }));
  await new Promise((ok) => (server.listening ? ok() : server.once('listening', ok)));
  try {
    const url = `http://127.0.0.1:${server.address().port}/`, v = await side(browser, { name: 'app', url, ours: true }).window(), other = await v.context.newPage();
    await other.goto(`${url}has`); assert.equal(await other.evaluate(async () => { for (;;) { const { held } = await navigator.locks.query(); if (held.length) return held[0].name; } }), 'desk');
    const opened = enter(v, '/'); setTimeout(() => other.close(), 1500);   // (somebody else has it, and lets it go when the page has long stood there)
    await opened; assert.match((await v.lines()).join('\n'), /has it after 0/);
  } finally { await browser.close(); server.closeAllConnections(); server.close(); }
});

// The box of a chart is measured by the browser, whenever it next draws, and only then the chart begins to grow. Meanwhile
// other things move, so the page's clock would go on as far as the computer is slow.
test('clock: what the browser is asked to measure is waited for, and nobody looks at a chart that is still growing', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 180_000 }, async () => {
  const page = `<!doctype html><h1 id="h">Rain</h1><div id="d" style="width: 200px; height: 50px"></div><p id="m">Hello</p><script>
let shade = 0; (function come() { h.style.opacity = shade += 0.01; if (shade < 1) requestAnimationFrame(come); })();
setTimeout(() => m.remove(), 5000);
new ResizeObserver(() => { let from = null; const t0 = performance.now(); const next = (now) => { from ??= now; const t = Math.min(1, (now - from) / 1500); d.innerHTML = '<svg width="100" height="50"><rect width="' + 100 * t + '" height="9"/></svg><i>' + Math.round(t0) + '</i>'; if (t < 1) requestAnimationFrame(next); }; requestAnimationFrame(next); }).observe(d);</script>`;
  const server = createServer((q, r) => r.setHeader('content-type', 'text/html').end(page)).listen(0, '127.0.0.1'), browser = await chromium.launch(launchOptions({ headless: true }));
  await new Promise((ok) => (server.listening ? ok() : server.once('listening', ok)));
  try {
    const url = `http://127.0.0.1:${server.address().port}/`, seen = new Set();
    for (const rate of [1, 6, 1, 12]) {
      const v = await side(browser, { name: 'app', url, ours: true }).window(); await v.cdp.send('Emulation.setCPUThrottlingRate', { rate });
      await enter(v, '/'); await level([v]);
      assert.ok(v.soon.lines.includes('Hello'), 'it is looked at while the message is there'); const [then, now] = [v.soon, (await look([v]))[0].snap].map((s) => s.controls.filter((c) => /^svg/.test(c)));
      assert.deepEqual(then, now.slice(0, 1), 'what is seen meanwhile has grown'); seen.add(JSON.stringify([v.at, v.soon.at - (await v.now()), v.soon.lines, then]));
      await v.context.close();
    }
    assert.equal(seen.size, 1, [...seen].join('\n'));
  } finally { await browser.close(); server.closeAllConnections(); server.close(); }
});
