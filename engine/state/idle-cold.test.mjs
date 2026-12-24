// A cold load of a page that asks for idle callbacks for good (a new one
// every frame, none chained) settles: on the real clock they run when the
// page is idle, and counting them as pending work there made every cold
// render of Mealie wait out its settle ceiling (sessions count them: their
// fake clock only runs them when it moves on):
//   node engine/state/idle-cold.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.WRKR_RENDERER = 'cold';
const { Renderer } = await import('./render.js');
const src = `setInterval(() => requestIdleCallback(() => {}), 16); fetch('/api/items').then((r) => r.json()).then((x) => { document.body.innerHTML = '<main><ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul></main>'; });`;
const server = createServer((req, res) => req.url === '/app.js' ? res.writeHead(200, { 'content-type': 'text/javascript' }).end(src) : res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>')).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const port = server.address().port;
const r = await new Renderer(`http://127.0.0.1:${port}/`, { log: () => {} }).start();
try {
  const t = Date.now();
  const m = await r.render('/', { bodies: { [`GET 127.0.0.1:${port}/api/items`]: [{ name: 'a' }] }, storage: null, override: null });
  const ms = Date.now() - t;
  assert.ok(m.complete, 'settled, not at the ceiling');
  assert.match(m.screen, /a/);
  assert.ok(ms < 8000, `in ${ms} ms`);
  console.log(`idle callbacks on a cold load: settled in ${ms} ms`);
} finally {
  await r.close();
  server.close();
}
console.log('idle cold: ok');
