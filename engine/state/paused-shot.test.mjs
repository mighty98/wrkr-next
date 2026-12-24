// A session's pictures don't wait on its paused clock: a page that animates
// on requestAnimationFrame for good, its loading state and its settled state
// pictured, comes back with both pictures in seconds (Session.shot takes them
// from the compositor; page.screenshot() waits for a frame, and a Mealie
// render hung after its partial state's structure until the ceiling):
//   node engine/state/paused-shot.test.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.WRKR_RENDERER = 'session';
process.env.WRKR_SESSION_VERIFY = '0';
process.env.WRKR_RENDER_CEILING_MS = '20000';
const { Renderer } = await import('./render.js');
const src = `
  const spin = () => { document.title = 't' + (performance.now() | 0); requestAnimationFrame(spin); };
  requestAnimationFrame(spin);
  function route() {
    // (Loading on the route only: a loading state the same as the waiting page is left over, not measured.)
    if (location.pathname !== '/list') { document.body.innerHTML = '<main></main>'; return; }
    document.body.innerHTML = '<main><p role="status">Loading</p></main>';
    fetch('/api/items').then((r) => r.json()).then((x) => { document.querySelector('main').innerHTML = '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'; });
  }
  addEventListener('popstate', route); route();`;
const server = createServer((req, res) => req.url === '/app.js' ? res.writeHead(200, { 'content-type': 'text/javascript' }).end(src) : res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>')).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const port = server.address().port;
const r = await new Renderer(`http://127.0.0.1:${port}/`, { log: () => {} }).start();
try {
  const world = (n) => ({ bodies: { [`GET 127.0.0.1:${port}/api/items`]: n.map((name) => ({ name })) }, storage: null, override: null });
  const first = await r.render('/list', world(['a']));
  const t = Date.now();
  const m = await r.render('/list', world(['b', 'c']), { screenshot: true });
  const ms = Date.now() - t;
  assert.ok(!m.crashed, m.errors?.[0]);
  assert.ok(m.screenshot?.length > 1000, 'the settled state pictured');
  // (A loading state is pictured the first time its structure is seen: in the first render.)
  const phases = [...(first.phases ?? []), ...(m.phases ?? [])];
  assert.ok(phases.some((p) => p.phase === 'loading' && p.screenshot?.length > 1000), `a loading state pictured (${phases.map((p) => `${p.phase}${p.screenshot ? ' pictured' : ''}`).join(', ')})`);
  assert.ok(ms < 15000, `in ${ms} ms`);
  console.log(`pictured on a paused clock in ${ms} ms`);
} finally {
  await r.close();
  server.close();
}
console.log('paused shot: ok');
