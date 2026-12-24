// Live sessions equal cold loads, on small local apps that each keep data
// another way (no network):
//   node engine/state/live-equiv.test.mjs
// Every world of every app is rendered as a swap (WRKR_RENDERER=session)
// and as a cold load; the settled pages must match (place, structure, text,
// errors, throws), whether the session swapped, booted again or loaded cold.
// Each app also says how its worlds must be served: all swaps, or how many
// boots and cold loads it takes at least.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.WRKR_RENDERER = 'session';
process.env.WRKR_SESSION_VERIFY = '0';
const { Renderer } = await import('./render.js');
const { differs } = await import('./live.js');

const json = 'const json = (u) => fetch(u).then((r) => r.json());';
const APPS = [
  {
    name: 'delayed spinner (a timer before it shows)',
    route: '/list',
    src: `${json}
      function route() {
        document.body.innerHTML = '<main></main>';
        if (location.pathname !== '/list') return;
        const m = document.querySelector('main');
        let done = false;
        setTimeout(() => { if (!done) m.innerHTML = '<p role="status" aria-live="polite">Loading</p>'; }, 300);
        json('/api/items').then((x) => { done = true; m.innerHTML = '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'; });
      }
      addEventListener('popstate', route); route();`,
    worlds: [['a'], ['b', 'c'], []].map((n) => ({ '/api/items': n.map((name) => ({ name })) })),
    swaps: 2,
    loading: /Loading/,
  },
  {
    name: 'stale-while-revalidate cache (cached first, then fetched again)',
    route: '/list',
    src: `${json}
      const cache = new Map();
      function draw(m, x) { m.innerHTML = '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'; }
      function route() {
        document.body.innerHTML = '<main></main>';
        if (location.pathname !== '/list') return;
        const m = document.querySelector('main');
        if (cache.has('items')) draw(m, cache.get('items')); else m.textContent = 'Loading';
        json('/api/items').then((x) => { cache.set('items', x); draw(m, x); });
      }
      addEventListener('popstate', route); route();`,
    worlds: [['a'], ['b', 'c'], ['d']].map((n) => ({ '/api/items': n.map((name) => ({ name })) })),
    swaps: 2,
  },
  {
    name: 'setting read from storage once, at boot',
    route: '/list',
    storage: true,
    src: `${json}
      const dense = localStorage.getItem('dense');
      function route() {
        document.body.innerHTML = '<main></main>';
        if (location.pathname !== '/list') return;
        const m = document.querySelector('main');
        json('/api/items').then((x) => { m.innerHTML = (dense ? '<table>' + x.map((i) => '<tr><td>' + i.name + '</td></tr>').join('') + '</table>' : '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'); });
      }
      addEventListener('popstate', route); route();`,
    worlds: [{ '/api/items': [{ name: 'a' }] }, { '/api/items': [{ name: 'a' }], storage: ['localStorage:dense'] }, { '/api/items': [{ name: 'b' }], storage: ['localStorage:dense'] }],
    boots: 2,
  },
  {
    // (Booted again in place: what the app wrote must be gone, as in a
    // fresh browser.)
    name: 'app writes its own storage and IndexedDB at boot',
    route: '/list',
    storage: true,
    src: `${json}
      const visits = Number(localStorage.getItem('visits') ?? 0) + 1;
      localStorage.setItem('visits', String(visits));
      const dense = localStorage.getItem('dense');
      const idb = new Promise((ok) => { const q = indexedDB.open('app', 1); q.onupgradeneeded = () => q.result.createObjectStore('s'); q.onsuccess = () => { const db = q.result; const t = db.transaction('s', 'readwrite'); const st = t.objectStore('s'); const g = st.get('n'); g.onsuccess = () => { const n = (g.result ?? 0) + 1; st.put(n, 'n'); t.oncomplete = () => ok(n); }; }; q.onerror = () => ok(-1); });
      function route() {
        document.body.innerHTML = '<main></main>';
        if (location.pathname !== '/list') return;
        Promise.all([json('/api/items'), idb]).then(([x, n]) => { document.querySelector('main').innerHTML = '<p>visit ' + visits + ', opened ' + n + (dense ? ', dense' : '') + '</p><ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'; });
      }
      addEventListener('popstate', route); route();`,
    worlds: [{ '/api/items': [{ name: 'a' }] }, { '/api/items': [{ name: 'a' }], storage: ['localStorage:dense'] }, { '/api/items': [{ name: 'b' }] }, { '/api/items': [{ name: 'c' }], storage: ['localStorage:dense'] }],
    boots: 3,
  },
  {
    name: 'hash router',
    route: '/#/list',
    src: `${json}
      function route() {
        document.body.innerHTML = '<main></main>';
        if (location.hash !== '#/list') return;
        json('/api/items').then((x) => { document.querySelector('main').innerHTML = '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'; });
      }
      addEventListener('hashchange', route); route();`,
    worlds: [['a'], ['b', 'c']].map((n) => ({ '/api/items': n.map((name) => ({ name })) })),
    swaps: 1,
  },
  {
    name: 'guarded route (redirects without a user)',
    route: '/account',
    src: `${json}
      function route() {
        document.body.innerHTML = '<main></main>';
        const m = document.querySelector('main');
        if (location.pathname === '/login') { m.innerHTML = '<h1>Sign in</h1>'; return; }
        if (location.pathname !== '/account') return;
        json('/api/me').then((u) => {
          if (!u || !u.name) { history.replaceState({}, '', '/login'); route(); return; }
          m.innerHTML = '<h1>' + u.name + '</h1>';
        });
      }
      addEventListener('popstate', route); route();`,
    worlds: [{ '/api/me': { name: 'Ann' } }, { '/api/me': {} }, { '/api/me': { name: 'Bo' } }],
    swaps: 2,
  },
  {
    name: 'error status and an answer that never comes',
    route: '/list',
    src: `${json}
      function route() {
        document.body.innerHTML = '<main><p role="status">Loading</p></main>';
        if (location.pathname !== '/list') return;
        fetch('/api/items').then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status))))
          .then((x) => { document.querySelector('main').innerHTML = '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'; })
          .catch(() => { document.querySelector('main').innerHTML = '<p role="alert">Could not load</p>'; });
      }
      addEventListener('popstate', route); route();`,
    worlds: [{ '/api/items': [{ name: 'a' }] }, { '/api/items': [], override: { path: '/api/items', status: 500 } }, { '/api/items': [], override: { path: '/api/items', pending: true } }, { '/api/items': [{ name: 'z' }] }],
    swaps: 3,
  },
  {
    // (Asks again on every answer, as Mealie's /login did: a swap releasing
    // held answers one at a time must not hold each new ask, or it never
    // settles.)
    name: 'asks the same endpoint again on every answer',
    route: '/list',
    src: `${json}
      let asks = 0;
      function route() {
        document.body.innerHTML = '<main><p role="status">Loading</p></main>';
        if (location.pathname !== '/list') return;
        const again = () => json('/api/items').then((x) => { document.querySelector('main').innerHTML = '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'; if (++asks < 40) again(); });
        again();
      }
      addEventListener('popstate', route); route();`,
    worlds: [['a'], ['b', 'c'], []].map((n) => ({ '/api/items': n.map((name) => ({ name })) })),
    swaps: 2,
  },
  {
    // (As Twenty's scheduler does: an idle callback cancelled with
    // clearTimeout, a timeout with cancelIdleCallback. A browser lets both
    // pass; a fake clock that throws on them would be a page error a cold
    // load never has.)
    name: 'idle callbacks cancelled as timeouts',
    route: '/list',
    src: `${json}
      function route() {
        document.body.innerHTML = '<main></main>';
        if (location.pathname !== '/list') return;
        const idle = window.requestIdleCallback ? requestIdleCallback(() => {}) : 0;
        clearTimeout(idle);
        const t = setTimeout(() => {}, 50);
        if (window.cancelIdleCallback) cancelIdleCallback(t);
        clearTimeout(t);
        requestIdleCallback(() => json('/api/items').then((x) => { document.querySelector('main').innerHTML = '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'; }));
      }
      addEventListener('popstate', route); route();`,
    worlds: [['a'], ['b', 'c'], []].map((n) => ({ '/api/items': n.map((name) => ({ name })) })),
    swaps: 2,
  },
  {
    // (Waits on the time after each answer, as a scheduler's time slice does:
    // on a clock that doesn't move, the loop would never end and the page
    // stop answering.)
    name: 'busy-waits on the time after an answer',
    route: '/list',
    src: `${json}
      function route() {
        document.body.innerHTML = '<main></main>';
        if (location.pathname !== '/list') return;
        json('/api/items').then((x) => {
          const t = performance.now(); while (performance.now() - t < 50) {}
          const d = Date.now(); while (Date.now() - d < 50) {}
          document.querySelector('main').innerHTML = '<ul>' + x.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>';
        });
      }
      addEventListener('popstate', route); route();`,
    worlds: [['a'], ['b', 'c'], []].map((n) => ({ '/api/items': n.map((name) => ({ name })) })),
    swaps: 2,
  },
];

let failures = 0;
for (const app of APPS) {
  const server = createServer((req, res) => {
    if (req.url === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(app.src);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const ep = (p) => `GET 127.0.0.1:${port}${p}`;
  const r = await new Renderer(`http://127.0.0.1:${port}/`, { log: () => {} }).start();
  try {
    for (const w of app.worlds) {
      const { storage, override, ...bodies } = w;
      const world = {
        bodies: { ...Object.fromEntries(Object.entries(bodies).map(([p, b]) => [ep(p), b])), ...(storage && { 'storage:localStorage:dense': true }) },
        storage: storage ?? null,
        override: override ? { endpoint: ep(override.path), ...(override.status && { status: override.status }), ...(override.pending && { pending: true }) } : null,
      };
      const live = await r.live.render(app.route, world, false);
      const cold = await r._cold(app.route, world, false);
      const diff = differs(live, cold);
      if (diff) { failures++; console.log(`  FAIL ${app.name} ${JSON.stringify(w)}: ${diff}\n    live: ${live.at} ${live.screen}\n    cold: ${cold.at} ${cold.screen}`); }
      if (app.loading && live.phases.length) assert.match(live.phases[0].screen, app.loading, `${app.name}: the loading state shows what the app shows while waiting (its timers run)`);
    }
    const s = r.live.stats;
    console.log(`${failures ? '' : 'ok  '}${app.name}: ${s.swaps} swaps, ${s.boots} boots (${s.inPlace} in place, ${s.inPlaceRefused} refused), ${s.fallbacks.length} cold (${s.fallbacks.map((f) => f.why).join('; ') || '-'}), ${s.loading} loading, ${s.partial} partial`);
    if (app.swaps !== undefined) assert.equal(s.swaps, app.swaps, `${app.name}: worlds after the first are swaps`);
    if (app.boots !== undefined) assert.ok(s.boots >= app.boots, `${app.name}: a world with other boot data boots again`);
  } finally {
    await r.close();
    server.close();
  }
}
assert.equal(failures, 0, `${failures} swapped worlds differ from their cold loads`);
console.log('live equivalence: ok');
