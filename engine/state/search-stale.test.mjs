// A search stops once it stops finding anything, on a local page (no network):
//   node --test engine/state/search-stale.test.mjs
// A search whose renders reach no new app code and no new structure,
// SEARCH_STALE_RENDERS of them in a row, stops (here 3): its time budget is
// a ceiling. A render that reaches something new starts the count again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.WRKR_SEARCH_STALE_RENDERS = '3';
const { Renderer, Stalled } = await import('./render.js');

// The page shows a section only when the data asks for it: a world with
// { more: true } reaches code (and structure) the others don't.
const PAGE = `<!doctype html><html lang="en"><head><title>t</title></head><body><main></main><script>
  fetch('/api/page').then((r) => r.json()).then((d) => {
    const main = document.querySelector('main');
    main.textContent = 'Page ' + d.n;
    if (d.more) { const h = document.createElement('h2'); h.textContent = 'More'; main.append(h); }
  });
</script></body></html>`;

test('a search stops after SEARCH_STALE_RENDERS renders in a row reach nothing new; something new resets the count', async () => {
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const renderer = await new Renderer(`http://127.0.0.1:${port}/`, { concurrency: 1, log: () => {} }).start();
  const world = (body) => ({ bodies: { [`GET 127.0.0.1:${port}/api/page`]: body }, storage: null });
  try {
    renderer.seen = new Set();
    renderer.seenSignatures = new Set();
    renderer.routeRenders = 0;
    renderer.searching = true;
    // (One at a time, in order: the first reaches the page's code, then two that add nothing.)
    for (const n of [1, 2, 3]) await renderer.render('/', world({ n }));
    // Something new: the count starts again.
    await renderer.render('/', world({ n: 4, more: true }));
    for (const n of [5, 6, 7]) await renderer.render('/', world({ n }));
    await assert.rejects(renderer.render('/', world({ n: 8 })), (e) => e instanceof Stalled && /3 renders in a row/.test(e.message));
    // A new search counts from its own start.
    renderer.searching = false;
    renderer.searching = true;
    assert.match((await renderer.render('/', world({ n: 9 }))).screen, /Page 9/);
    renderer.searching = false;
  } finally {
    await renderer.close();
    server.close();
  }
});
