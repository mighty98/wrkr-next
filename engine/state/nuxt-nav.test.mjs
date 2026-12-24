// Nuxt's router is given a path, not a URL, on a local page (no network):
//   node --test engine/state/nuxt-nav.test.mjs
// The engine navigates a booted Nuxt app with its own router. Vue Router
// reads a string as a path: given origin + route it went to
// /https://movies.nuxt.space/genre/18/movie, and every Nuxt state reached that
// way was at a junk address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { clientNavigate } from './serverdata.js';

const PAGE = `<!doctype html><html lang="en"><head><title>t</title></head><body><div id="__nuxt"></div><script>
  window.pushed = [];
  document.querySelector('#__nuxt').__vue_app__ = { config: { globalProperties: { $router: { push: (to) => { window.pushed.push(to); } } } } };
</script></body></html>`;

test('a Nuxt app\'s router is pushed the route\'s path, not origin + path', { timeout: 60_000 }, async () => {
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(origin + '/');
    await clientNavigate(page, 'nuxt', `${origin}/genre/18/movie?page=2#top`);
    assert.deepEqual(await page.evaluate(() => window.pushed), ['/genre/18/movie?page=2#top']);
  } finally {
    await browser.close();
    server.close();
  }
});

// Signed out, a Nuxt app's pages are mocked too: booted, then navigated by
// its router, so a page's own data requests are answered by the engine, not
// hydrated from the real server's payload (movies.nuxt.space's genre pages:
// live data signed out). Nuxt Movies has no session: nothing is forced null.
test('a Nuxt app is mocked signed out too, with no session field forced null', { timeout: 60_000 }, async () => {
  const { serverDataOf } = await import('./serverdata.js');
  const nuxt = '<!doctype html><html lang="en"><head><title>t</title></head><body><div id="__nuxt"></div><script type="application/json" id="__NUXT_DATA__">[{}]</script><script type="module" src="/app.js"></script></body></html>';
  const server = createServer((req, res) => (req.url === '/app.js' ? res.writeHead(200, { 'content-type': 'text/javascript' }).end('const data = {}; console.log(data.value);') : res.writeHead(200, { 'content-type': 'text/html' }).end(nuxt)));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const sd = await serverDataOf(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(sd?.channel, 'nuxt');
    assert.deepEqual(sd.signedOut, []);
  } finally { server.close(); }
});
