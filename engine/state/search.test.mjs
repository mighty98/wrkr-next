// A search's renders end with it, on a local page (no network):
//   node --test engine/state/search.test.mjs
// A search asks for many renders at once (every candidate of every field).
// When it stops, those still queued aren't started: they would hold every
// slot while the route goes on without them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Renderer, Stalled } from './render.js';

const PAGE = '<!doctype html><html lang="en"><head><title>t</title></head><body><main>A page</main></body></html>';

test('renders a search queued are not started once the search has ended; later renders are', async () => {
  let pages = 0;
  const server = createServer((req, res) => { pages++; res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const renderer = await new Renderer(`http://127.0.0.1:${server.address().port}/`, { concurrency: 1, log: () => {} }).start();
  try {
    pages = 0;
    renderer.searching = true;
    // (Distinct worlds: none is served from the render cache.)
    const asked = Array.from({ length: 6 }, (_, i) => renderer.render('/', { bodies: { [`GET example.test/${i}`]: { i } }, storage: null }));
    renderer.searching = false;
    const got = await Promise.allSettled(asked);
    const skipped = got.filter((g) => g.status === 'rejected');
    assert.ok(skipped.length >= 5, `${skipped.length} of 6 skipped`);
    assert.ok(skipped.every((g) => g.reason instanceof Stalled), 'skipped as the search stopping, not as a failure');
    assert.ok(pages <= 1, `${pages} pages loaded for the ended search`);
    // A new search, and renders outside any search, still render.
    renderer.searching = true;
    const m = await renderer.render('/', { bodies: { 'GET example.test/next': {} }, storage: null });
    renderer.searching = false;
    assert.match(m.screen, /A page/);
    assert.match((await renderer.render('/', { bodies: {}, storage: null })).screen, /A page/);
  } finally {
    await renderer.close();
    server.close();
  }
});

test('a browser process that died is started again: renders after it still render', async () => {
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const renderer = await new Renderer(`http://127.0.0.1:${server.address().port}/`, { concurrency: 2, log: () => {} }).start();
  try {
    // (A browser killed under the renderer, as an out-of-memory crash would.)
    await renderer.browsers[0].close();
    const got = await Promise.all(Array.from({ length: 8 }, (_, i) => renderer.render('/', { bodies: { [`GET example.test/after-${i}`]: { i } }, storage: null })));
    assert.ok(got.every((m) => !m.crashed && /A page/.test(m.screen)), got.map((m) => m.errors?.[0]).join(' / '));
    assert.equal(renderer.stats.relaunched, 1, 'the dead browser was started again once');
  } finally {
    await renderer.close();
    server.close();
  }
});

test('after renders of a run crash, fewer render at once: one after two crashes', async () => {
  let open = 0, most = 0;
  const server = createServer((req, res) => {
    open++; most = Math.max(most, open);
    setTimeout(() => { open--; res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE); }, 300);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const renderer = await new Renderer(`http://127.0.0.1:${server.address().port}/`, { concurrency: 4, log: () => {} }).start();
  try {
    most = 0;
    renderer.stats.crashes = 2;
    await Promise.all(Array.from({ length: 4 }, (_, i) => renderer.render('/', { bodies: { [`GET example.test/c-${i}`]: { i } }, storage: null })));
    assert.equal(most, 1, `${most} pages loaded at once`);
  } finally {
    await renderer.close();
    server.close();
  }
});
