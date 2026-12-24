// A swap that stands on its route where a cold load is sent elsewhere by the
// app's own boot is checked the way a link reaches it (live.js, clientNav):
//   node engine/state/link-nav.test.mjs
// A history-routed app served on every path. Loaded cold at /deep or /odd it
// sends itself to / (Vikunja signed in: two user fetches at boot, the second
// cancels the first, the guard sends the page to /login and on to /).
// Navigated in the page after booting, /deep renders; /odd renders only in a
// page that booted somewhere other than / (the session's away page), so
// booting at the entry and navigating sends it to / as well.
//   - /deep: the swap is kept, the route marked clientNav, the log says so;
//   - /odd: the swap is not kept, the cold load stands, not marked;
//   - /modal/7: a modal whose backdrop is the page navigated from: the page
//     reached from the entry is the state, though the swap's differs.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.WRKR_RENDERER = 'session';
const { Renderer } = await import('./render.js');

const app = () => {
  const bootPath = location.pathname;
  const json = (u) => fetch(u).then((r) => r.json());
  const main = () => document.querySelector('main');
  async function route() {
    document.body.innerHTML = '<main></main>';
    const p = location.pathname;
    if (p === '/odd' && (bootPath === '/' || bootPath === '/odd')) { history.replaceState({}, '', '/'); return route(); }
    // (A modal over the page navigated from: its backdrop is the page the session booted on.)
    if (p.startsWith('/modal/')) { main().innerHTML = `<p>Backdrop of ${bootPath === '/' ? 'Home' : 'elsewhere'}</p><dialog open><h2>Edit item ${p.split('/')[2]}</h2></dialog>`; return; }
    if (p === '/deep' || p === '/odd') {
      const items = await json('/api/items');
      main().innerHTML = `<h1>${p === '/deep' ? 'Deep' : 'Odd'} page</h1><ul>${items.map((i) => `<li>${i.name}</li>`).join('')}</ul>`;
    } else main().innerHTML = '<h1>Home</h1>';
  }
  addEventListener('popstate', route);
  if (location.pathname === '/deep' || location.pathname === '/odd' || location.pathname.startsWith('/modal/')) history.replaceState({}, '', '/');
  route();
};

const server = createServer((req, res) => {
  if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(`(${app})();`);
  res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/`;
const world = (items) => ({ bodies: { [`GET 127.0.0.1:${port}/api/items`]: items.map((name) => ({ name })) }, storage: null, override: null });
const logs = [];
const r = await new Renderer(url, { log: (s) => logs.push(s) }).start();
try {
  // (A cold load of either is sent to /: what the swaps are checked against.)
  assert.equal((await r._cold('/deep', world(['a']), false)).at, '/');
  // /deep: booted, then a second world swapped in and checked.
  await r.live.render('/deep', world(['a']), false);
  const deep = await r.live.render('/deep', world(['b', 'c']), false);
  assert.equal(deep.at, '/deep', `the swap is kept (${logs.join(' | ')})`);
  assert.match(deep.screen, /Deep page b c/);
  assert.ok(r.clientNav.has('/deep'), 'reached by navigating in the page from now on');
  assert.ok(logs.some((l) => /\/deep is sent to \/ when loaded cold, and reached from the entry by navigating in the page/.test(l)), logs.join(' | '));
  assert.equal((await r._cold('/deep', world(['d']), false)).at, '/deep', 'its cold renders boot at the entry and navigate');
  // /odd: the swap reaches it, the entry does not: the cold load stands.
  await r.live.render('/odd', world(['a']), false);
  const odd = await r.live.render('/odd', world(['b']), false);
  assert.equal(odd.at, '/', 'the swap is not kept: the cold load is the state');
  assert.ok(!r.clientNav.has('/odd'), 'not marked');
  assert.ok(r.live.stats.fallbacks.some((f) => f.route === '/odd' && /differs from a cold load: at /.test(f.why)), JSON.stringify(r.live.stats.fallbacks));
  // /modal/7: a modal over the page navigated from. The swap's backdrop is
  // the session's away page, the entry's is Home: the page reached from the
  // entry is the state (its address the engine's, /modal/:param).
  await r.live.render('/modal/7', world(['a']), false);
  const modal = await r.live.render('/modal/7', world(['b']), false);
  assert.equal(modal.at, '/modal/:param', `kept on the route (${logs.join(' | ')})`);
  assert.match(modal.screen, /Backdrop of Home Edit item 7/);
  assert.ok(r.clientNav.has('/modal/7'));
  assert.ok(logs.some((l) => /\/modal\/7 is sent to \/ when loaded cold, .* \(its page from the entry, not the swap\)/.test(l)), logs.join(' | '));
  console.log('link navigation: ok');
} finally {
  await r.close();
  server.close();
}
