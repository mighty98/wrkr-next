// A session's clock run forward comes back, or the page is given up as
// stuck, well inside the render ceiling: a page whose timers set each other
// with no delay, for good (running the clock runs them in the page, and a
// Mealie render hung "after release", in the drain, until the ceiling):
//   node engine/state/clock-loop.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.WRKR_RENDERER = 'session';
process.env.WRKR_SESSION_VERIFY = '0';
const { Renderer } = await import('./render.js');
const src = `
  function route() {
    document.body.innerHTML = '<main><p>ok</p></main>';
    if (location.pathname === '/spin') { const again = () => setTimeout(again, 0); again(); setTimeout(() => {}, 200); }
  }
  addEventListener('popstate', route); route();`;
const server = createServer((req, res) => req.url === '/app.js' ? res.writeHead(200, { 'content-type': 'text/javascript' }).end(src) : res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>')).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const r = await new Renderer(`http://127.0.0.1:${server.address().port}/`, { log: () => {} }).start();
try {
  const world = { bodies: {}, storage: null, override: null };
  const t = Date.now();
  const m = await r.render('/spin', world);
  const ms = Date.now() - t;
  assert.ok(ms < 90000, `back in ${ms} ms, not at the 180 s ceiling (${m.crashed ? m.errors[0] : 'rendered'})`);
  const ok = await r.render('/', world);
  assert.ok(!ok.crashed && /ok/.test(ok.screen), `the next render runs (${ok.errors?.[0] ?? ok.screen})`);
  console.log(`a page whose timers set each other for good: back in ${ms} ms (${m.crashed ? m.errors[0] : 'rendered'})`);
} finally {
  await Promise.race([r.close(), new Promise((res) => setTimeout(res, 10000))]);
  server.close();
}
console.log('clock loop: ok');
process.exit(0);
