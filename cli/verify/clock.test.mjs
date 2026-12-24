// Time and chance: after the same steps both versions are at the same moment, to the millisecond, and have been given the
// same random numbers, however long each of them had to wait for its server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { side } from './drive.js';
import { each, enter, go, look } from './walk.js';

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
  const browser = await chromium.launch(launchOptions({ headless: true, args: ['--disable-frame-rate-limit'] }));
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
