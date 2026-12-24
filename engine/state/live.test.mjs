// Live sessions (WRKR_RENDERER=session) on a small local app, no network:
//   node engine/state/live.test.mjs
// A history-routed app served on every path. It asks for /api/user once,
// when it boots, and shows the name in its header; /items asks for
// /api/items and /api/stats each time it mounts and shows a busy region
// until both arrive; /cached asks for /api/items once and keeps it.
//   - a second world on /items is a swap (no new boot), and equals a cold load;
//   - its loading state (both answers held) and a partial one (one answered)
//     are measured, settled is the full page;
//   - a world with another /api/user (boot data) boots the session again;
//   - /cached with other items is loaded cold, with the reason.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.WRKR_RENDERER = 'session';
process.env.WRKR_SESSION_VERIFY = '0';
const { Renderer } = await import('./render.js');
const { differs } = await import('./live.js');

const app = () => {
  let user = null;
  let cached = null;
  const json = (u) => fetch(u).then((r) => r.json());
  const main = () => document.querySelector('main');
  const head = () => `<header>Signed in as ${user ? user.name : '...'}</header>`;
  function items() {
    const m = main();
    m.setAttribute('aria-busy', 'true');
    m.innerHTML = '<p role="status">Loading</p>';
    let list = null, stats = null;
    const draw = () => {
      m.innerHTML = (list ? `<ul>${list.map((i) => `<li>${i.name}</li>`).join('')}</ul>` : '<p role="status">Loading items</p>') + (stats ? `<p>${stats.count} in all</p>` : '');
      if (list && stats) m.removeAttribute('aria-busy');
    };
    json('/api/items').then((x) => { list = x; draw(); });
    json('/api/stats').then((x) => { stats = x; draw(); });
  }
  function cachedPage() {
    const show = (x) => { main().innerHTML = `<ul>${x.map((i) => `<li>${i.name}</li>`).join('')}</ul>`; };
    if (cached) return show(cached);
    json('/api/items').then((x) => { cached = x; show(x); });
  }
  function route() {
    document.body.innerHTML = `${head()}<main></main>`;
    if (location.pathname === '/items') items();
    else if (location.pathname === '/cached') cachedPage();
    else main().innerHTML = '<h1>Home</h1>';
  }
  addEventListener('popstate', route);
  json('/api/user').then((u) => { user = u; route(); });
  route();
};

const server = createServer((req, res) => {
  if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(`(${app})();`);
  res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/`;
const ep = (p) => `GET 127.0.0.1:${port}${p}`;
const world = (items, user = { name: 'Ann' }) => ({ bodies: { [ep('/api/user')]: user, [ep('/api/items')]: items.map((name) => ({ name })), [ep('/api/stats')]: { count: items.length } }, storage: null, override: null });
const logs = [];
const r = await new Renderer(url, { log: (s) => logs.push(s) }).start();
try {
  const stats = r.live.stats;
  const a = await r.live.render('/items', world(['a']), false);
  assert.equal(stats.boots, 1);
  assert.match(a.screen, /Signed in as Ann a 1 in all/);
  const b = await r.live.render('/items', world(['b', 'c']), false);
  assert.equal(stats.boots, 1, 'a second world on the route is a swap, not a boot');
  assert.equal(stats.swaps, 1);
  assert.match(b.screen, /b c 2 in all/);
  assert.equal(differs(b, await r._cold('/items', world(['b', 'c']), false)), null, 'the swap equals a cold load of the same world');
  // Loading: both answers held; partial: one in, the page still busy.
  assert.equal(b.phases[0].phase, 'loading');
  assert.match(b.phases[0].screen, /^Signed in as Ann Loading$/);
  assert.ok(b.phases.some((p) => p.phase.startsWith('partial')), `a partial state is measured (${b.phases.map((p) => p.phase)})`);
  assert.ok(b.phases.every((p) => p.signature !== b.signature), 'loading and partial states differ from the settled page');
  // Boot data changed: booted again.
  const c = await r.live.render('/items', world(['b'], { name: 'Bo' }), false);
  assert.equal(stats.boots, 2, 'another /api/user boots the session again');
  assert.match(c.screen, /Signed in as Bo/);
  // A page that keeps what it loaded once: other items are loaded cold.
  await r.live.render('/cached', world(['x']), false);
  const d = await r.live.render('/cached', world(['y']), false);
  assert.match(d.screen, /\by\b/, 'the stale page is loaded cold');
  assert.ok(stats.fallbacks.some((f) => f.route === '/cached' && /did not ask for again/.test(f.why)), JSON.stringify(stats.fallbacks));
  console.log('live sessions: ok');
} finally {
  await r.close();
  server.close();
}
