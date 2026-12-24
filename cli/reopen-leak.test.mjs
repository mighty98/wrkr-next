// A warm reopen (cli/states.js reopen, WRKR_REOPEN=warm) must not show the
// next open what an action stored: an action writes local and session storage,
// IndexedDB, a cookie and Cache Storage; the reopened page reads none of them.
// (A plain new page in the same context reads them all: the test can see a leak.)
//   node cli/reopen-leak.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { explored } from './states.js';
import { structureOf } from '../engine/state/render.js';

const PAGE = `<!doctype html><html lang="en"><body><main><h1>Store</h1><p id="out">reading</p><button id="w">Write</button></main><script>
const idb = () => new Promise((ok) => { const q = indexedDB.open('leak', 1); q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onsuccess = () => ok(q.result); q.onerror = () => ok(null); });
const read = async () => {
  const found = [];
  if (localStorage.getItem('leak')) found.push('local');
  if (sessionStorage.getItem('leak')) found.push('session');
  if (document.cookie.includes('leak=')) found.push('cookie');
  const db = await idb();
  if (db) await new Promise((ok) => { const g = db.transaction('s').objectStore('s').get('leak'); g.onsuccess = () => { if (g.result) found.push('indexeddb'); ok(); }; g.onerror = ok; });
  if (await caches.has('leak')) found.push('cache');
  document.getElementById('out').textContent = found.length ? 'found ' + found.join(' ') : 'nothing stored';
};
document.getElementById('w').onclick = async () => {
  localStorage.setItem('leak', 1); sessionStorage.setItem('leak', 1); document.cookie = 'leak=1; path=/';
  const db = await idb(); await new Promise((ok) => { const t = db.transaction('s', 'readwrite'); t.objectStore('s').put(1, 'leak'); t.oncomplete = ok; });
  await (await caches.open('leak')).put('/x', new Response('1'));
  document.getElementById('out').textContent = 'written';
};
read();
</script></body></html>`;

const server = createServer((q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end(PAGE); });
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch();
try {
  // The explored state: the page as first loaded, nothing stored.
  const ref = await browser.newPage();
  await ref.goto(origin + '/');
  await ref.waitForFunction(() => document.getElementById('out').textContent === 'nothing stored');
  const signature = (await structureOf(ref, '/')).signature;
  await ref.close();
  const report = { app: origin + '/', bodies: {}, states: [{ id: '000', route: '/', auth: false, world: { bodies: {}, storage: null, override: null }, signature, text: 'Store nothing stored Write' }] };
  const [state] = explored(report).all;
  const shown = (page) => page.waitForFunction(() => document.getElementById('out').textContent !== 'reading').then(() => page.textContent('#out'));

  const context = await browser.newContext();
  const first = await state.open(context);
  assert.equal(await shown(first.page), 'nothing stored');
  await first.page.click('#w');
  await first.page.waitForFunction(() => document.getElementById('out').textContent === 'written');
  // (Without the clear, a new page of the context sees all of it.)
  const plain = await context.newPage();
  await plain.goto(origin + '/');
  assert.equal(await shown(plain), 'found local cookie indexeddb cache');
  await plain.close();
  await first.page.close();

  const again = await state.reopen(context);
  assert.equal(await shown(again.page), 'nothing stored');
  assert.equal(again.replay.warm, true);
  assert.equal(again.replay.mismatch, undefined, JSON.stringify(again.replay));
  console.log('ok   warm reopen: local and session storage, IndexedDB, cookies and Cache Storage an action wrote are not seen by the next open');
  await context.close();
} finally {
  await browser.close();
  server.close();
}
