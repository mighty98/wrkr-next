// When a render is idle, on a local page (no network):
//   node --test engine/state/idle.test.mjs
// A timer chain that re-arms itself forever (a progress bar ticking, a
// poll) is a loop, not pending work: the render goes idle while it ticks.
// Work a short chain of timers does (a timer set inside a timer, as a
// debounce does) is still waited for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Renderer } from './render.js';

const PAGE = `<!doctype html><html lang="en"><head><title>t</title></head><body><main></main><script>
  // A ticker: each tick sets the next, for as long as the page is open.
  (function tick() { document.title = 't' + Date.now(); setTimeout(tick, 200); })();
  // Real work behind two timer links, then data.
  setTimeout(() => setTimeout(() => fetch('/api/items').then((r) => r.json()).then((d) => {
    document.querySelector('main').textContent = 'Items: ' + d.items.join(', ');
  }), 100), 100);
</script></body></html>`;

test('a self re-arming timer is a loop: the render goes idle, after the work a short timer chain does', async () => {
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const renderer = await new Renderer(url, { concurrency: 1, log: () => {} }).start();
  try {
    const t = Date.now();
    const m = await renderer.render('/', { bodies: { [`GET 127.0.0.1:${server.address().port}/api/items`]: { items: ['one', 'two'] } }, storage: null });
    assert.equal(m.complete, true, 'went idle');
    assert.equal(renderer.stats.retried, 0, 'went idle the first time');
    assert.match(m.screen, /Items: one, two/, 'the data the timer chain fetched is shown');
    // (Counted as pending, the ticker keeps the page busy until the idle timeout, 10 s, three times.)
    assert.ok(Date.now() - t < 8000, `rendered in ${Date.now() - t} ms`);
  } finally {
    await renderer.close();
    server.close();
  }
});

// An app that loads every page of a list until the page number reaches the
// response's page count (Vikunja's fetchAllPages): with the count not yet
// learned (an unknown), the loop must still end.
const PAGES = `<!doctype html><html lang="en"><head><title>t</title></head><body><main></main><script>
  (async () => {
    const items = [];
    for (let n = 1; ; n++) {
      const r = await fetch('/api/items?page=' + n).then((x) => x.json());
      items.push(...(r.items ?? []));
      if (n >= (r.total_pages ?? 1)) break;
    }
    document.querySelector('main').textContent = 'Loaded ' + items.length + ' items';
  })();
</script></body></html>`;

test('an unknown compared as a number is a small count: a load-every-page loop ends', async () => {

  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGES));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const renderer = await new Renderer(`http://127.0.0.1:${server.address().port}/`, { concurrency: 1, log: () => {} }).start();
  try {
    const m = await renderer.render('/', { bodies: { [`GET 127.0.0.1:${server.address().port}/api/items`]: { items: [{ name: 'one' }], total_pages: { __wrkrp: 1 } } }, storage: null });
    assert.equal(m.complete, true, 'went idle');
    assert.match(m.screen, /Loaded 1 items/, 'one page loaded, then the loop ended');
  } finally {
    await renderer.close();
    server.close();
  }
});

test('a load-every-page loop that never ends (its page count is text) stops at the page cap: the render goes idle', async () => {
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(PAGES.replace("'Loaded '", "'Stopped after ' + n + ' pages; loaded '").replace('const items = [];', 'const items = []; let n = 0;').replace('for (let n = 1; ; n++)', 'try { for (n = 1; ; n++)').replace("if (n >= (r.total_pages ?? 1)) break;\n    }", "if (n >= (r.total_pages ?? 1)) break;\n    } } catch {}")));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const renderer = await new Renderer(`http://127.0.0.1:${server.address().port}/`, { concurrency: 1, log: () => {} }).start();
  try {
    const m = await renderer.render('/', { bodies: { [`GET 127.0.0.1:${server.address().port}/api/items`]: { items: [{ name: 'one' }], total_pages: 'zq1x' } }, storage: null });
    assert.equal(m.complete, true, 'went idle');
    assert.match(m.screen, /Stopped after 21 pages/, `the 21st page failed: ${m.screen}`);
  } finally {
    await renderer.close();
    server.close();
  }
});

// An animation that asks for the next frame in every frame (refine's banner)
// is a loop, not pending work; work two frames deep is still waited for.
const FRAMES = `<!doctype html><html lang="en"><head><title>t</title></head><body><main></main><script>
  (function spin(t) { document.title = 'f' + Math.round(t || 0); requestAnimationFrame(spin); })();
  requestAnimationFrame(() => requestAnimationFrame(() => fetch('/api/items').then((r) => r.json()).then((d) => {
    document.querySelector('main').textContent = 'Items: ' + d.items.join(', ');
  })));
</script></body></html>`;

test('an animation that re-arms every frame is a loop: the render goes idle, after work two frames deep', async () => {
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(FRAMES));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const renderer = await new Renderer(`http://127.0.0.1:${port}/`, { concurrency: 1, log: () => {} }).start();
  try {
    const t = Date.now();
    const m = await renderer.render('/', { bodies: { [`GET 127.0.0.1:${port}/api/items`]: { items: ['one', 'two'] } }, storage: null });
    assert.equal(m.complete, true, 'went idle');
    assert.equal(renderer.stats.retried, 0, 'went idle the first time');
    assert.match(m.screen, /Items: one, two/, 'the data two frames deep is shown');
    assert.ok(Date.now() - t < 8000, `rendered in ${Date.now() - t} ms`);
  } finally {
    await renderer.close();
    server.close();
  }
});

// Past its first links, an animation loop runs slowly: every page the engine
// renders at once animating at 60 frames a second starved a 2-core runner
// (refine's order page: 22% of a core each, its loads 20-27 s, 257 of 402
// renders incomplete). The loop still runs, as the app wrote it, a few
// frames a second.
test('an animation loop runs a few frames a second, not every frame: renders at once don\'t starve the machine', async () => {
  const { chromium } = await import('playwright');
  const { applyWorld, CONTEXT } = await import('./render.js');
  const page = `<!doctype html><html lang="en"><head><title>t</title></head><body><main>spin</main><script>
    window.frames_ = 0; (function spin() { window.frames_++; requestAnimationFrame(spin); })();
  </script></body></html>`;
  const server = createServer((req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(page));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext(CONTEXT);
    await applyWorld(ctx, origin, { bodies: {}, storage: null, override: null });
    const p = await ctx.newPage();
    await p.goto(origin + '/');
    const a = await p.evaluate(() => window.frames_);
    await p.waitForTimeout(2000);
    const n = (await p.evaluate(() => window.frames_)) - a;
    assert.ok(n > 2, `the loop still runs (${n} frames in 2 s)`);
    assert.ok(n <= 12, `${n} frames in 2 s`);
  } finally {
    await browser.close();
    server.close();
  }
});
