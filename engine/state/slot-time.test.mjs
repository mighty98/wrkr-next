// Where a render's slot time goes: the time each render holds its slot
// (stats.phases.held), the part spent in the session renderer
// (stats.phases.live), and how many renders run at once on average
// (Renderer.occupancy()), on a local page that never goes quiet:
//   node engine/state/slot-time.test.mjs
// (A run's per-render line named 0.6 s of work and 28 s of queue: the time
// renders held their slots doing what no phase named.)
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.WRKR_RENDERER = 'session';
process.env.WRKR_SESSION_VERIFY = '0';
const { Renderer } = await import('./render.js');

const src = `
  const poll = () => fetch('/api/status').then((r) => r.json()).then(() => setTimeout(poll, 300));
  poll();
  function route() {
    document.body.innerHTML = '<main></main>';
    if (location.pathname !== '/list') return;
    fetch('/api/items').then((r) => r.json()).then((x) => { document.querySelector('main').innerHTML = '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'; });
  }
  addEventListener('popstate', route); route();`;
const server = createServer((req, res) => {
  if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(src);
  res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const port = server.address().port;
const r = await new Renderer(`http://127.0.0.1:${port}/`, { log: () => {} }).start();
try {
  const ep = (p) => `GET 127.0.0.1:${port}${p}`;
  const worlds = Array.from({ length: 8 }, (_, i) => ({ bodies: { [ep('/api/items')]: Array.from({ length: i }, (_, j) => ({ name: `n${j}` })), [ep('/api/status')]: { ok: true } }, storage: null, override: null }));
  const t0 = Date.now();
  await Promise.all(worlds.map((w) => r.render('/list', w)));
  const wall = Date.now() - t0;
  const p = r.stats.phases, n = r.stats.renders;
  const { atOnce, cap } = r.occupancy();
  const s = (k) => ((p[k] ?? 0) / n / 1000).toFixed(2);
  console.log(`${n} renders in ${(wall / 1000).toFixed(1)} s: queue ${s('queue')}, held ${s('held')}, live ${s('live')} s per render; ${atOnce.toFixed(2)} at once of ${cap}`);
  assert.ok(p.held > 0, 'each render\'s time in its slot is counted');
  assert.ok(p.live > 0 && p.live <= p.held, 'the session renderer\'s time is counted, inside the slot');
  // (Within the renderer's slots, not the memory cap: with FREE_MEMORY_RESERVE free, #admit starts renders past the cap.)
  assert.ok(atOnce > 0 && atOnce <= r.concurrency + 0.01, `renders at once on average (${atOnce}) within the renderer's ${r.concurrency} slots (memory cap ${cap})`);
  console.log('slot time: ok');
} finally {
  await r.close();
  server.close();
}
