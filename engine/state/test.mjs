// State engine self-test on two small local apps (no network):
//   node engine/state/test.mjs
// 1. "store": a hash-routed app signed in by localStorage `token`; its list
//    page reads a column setting (`cols`) only once signed in and maps over
//    it, as react-admin does. The signed-in world must hold the token only
//    (a planted `cols` crashes the list), a page that throws must be labelled,
//    and a second run on the unchanged app must replay instead of learning;
//    changing the list page's code must relearn that route only.
// 2. "mock": an app whose data comes from its own service worker, which it
//    talks to over a MessageChannel the way MSW does. Renders must go idle
//    (no retries), and the report must say the data was answered in the
//    browser, not synthesized.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { explore } from './explore.js';

const serve = (files) => new Promise((resolve) => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    const f = files[path === '/' ? '/index.html' : path];
    if (!f) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': f.type, 'cache-control': 'no-store' }).end(f.body());
  }).listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/` }));
});
const html = (script) => ({ type: 'text/html', body: () => `<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/${script}"></script></body></html>` });
const js = (src) => ({ type: 'text/javascript', body: src });
const quiet = process.env.TEST_LOG ? console.log : () => {};

// ---- 1. store ----
let listTitle = 'Items';
const store = {
  '/index.html': html('app.js'),
  '/app.js': js(() => `
    // (One function per page, as a component per route would be.)
    function list() {
      // (Column settings: absent for anyone who just signed in.)
      var cols = JSON.parse(localStorage.getItem('cols') || '["name"]');
      fetch('/api/items').then(function (r) { return r.json(); }).then(function (items) {
        try {
          document.body.innerHTML = '<main><h1>${listTitle}</h1><table><tr>' + cols.map(function (c) { return '<th>' + c + '</th>'; }).join('') + '</tr>'
            + items.map(function (it) { return '<tr><td>' + it.name + '</td><td>' + it.tags.map(function (t) { return '<span>' + t + '</span>'; }).join('') + '</td></tr>'; }).join('') + '</table><a href="#/">Home</a></main>';
        } catch (e) { console.error(e); document.body.innerHTML = '<main><h1>Something went wrong</h1></main>'; }
      });
    }
    function show() {
      var token = localStorage.getItem('token');
      var route = location.hash.slice(1) || '/';
      if (!token) { document.body.innerHTML = '<main><h1>Sign in</h1><label>Name <input></label><button>Sign in</button></main>'; return; }
      if (route === '/list') return list();
      document.body.innerHTML = '<main><h1>Dashboard</h1><nav><a href="#/list">List</a></nav></main>';
    }
    addEventListener('hashchange', show);
    show();
  `),
};
{
  const { server, url } = await serve(store);
  const out = mkdtempSync(join(tmpdir(), 'wrkr-state-'));
  try {
    const first = await explore(url, { maxRoutes: 2, outDir: out, log: quiet });
    assert.deepEqual(first.session, ['localStorage:token'], 'the signed-in world holds the key the sign-in check reads, and no other');
    const list = first.states.filter((s) => s.route === '/#/list' && s.auth);
    assert.ok(list.length, 'the signed-in list page is reached');
    const base = list.find((s) => !s.variant);
    assert.ok(base && !base.threw, 'the signed-in list base renders without throwing');
    assert.ok(!base.world.storage.includes('localStorage:cols'), 'the column setting is left unset');
    // (tags is mapped over: whatever it was learned as, the base renders it as a list.)
    assert.ok(Array.isArray(first.endpoints['GET 127.0.0.1/api/items']?.[0]?.tags ?? first.endpoints[Object.keys(first.endpoints).find((k) => k.endsWith('/api/items'))]?.[0]?.tags), 'a field the page maps over is a list');
    assert.ok(!first.basesThrew, `no base throws (${JSON.stringify(first.basesThrew)})`);
    assert.equal(first.renders.retried, 0, 'every render went idle the first time');
    assert.equal(first.format, 3);
    assert.ok(first.states.every((s) => s.fingerprint?.functions?.length), 'every state has a fingerprint');
    // Every state where the page threw is labelled, never a base of the page as people see it.
    for (const s of first.states) if (s.errors.some((e) => /is not a function|Cannot read prop/.test(e))) assert.ok(s.threw?.length, `state ${s.id} threw and is labelled`);

    // Unchanged app: replayed, nothing learned again.
    const second = await explore(url, { maxRoutes: 2, outDir: out, log: quiet });
    assert.equal(second.incremental.relearned.length, 0, `unchanged app: nothing relearned (${JSON.stringify(second.incremental.relearned)})`);
    assert.equal(second.states.length, first.states.length, 'every state kept');
    assert.ok(second.renders.renders < first.renders.renders / 3, `replay is cheap: ${second.renders.renders} renders vs ${first.renders.renders}`);

    // The list page's code changes: that route is learned again, the dashboard isn't.
    listTitle = 'All items';
    const third = await explore(url, { maxRoutes: 2, outDir: out, log: quiet });
    assert.deepEqual(third.incremental.relearned.map((r) => r.route), ['/#/list'], `only the changed route relearned (${JSON.stringify(third.incremental.relearned)})`);
    assert.match(third.incremental.relearned[0].why, /code it covered changed/);
    assert.ok(third.states.some((s) => s.route === '/#/list' && s.auth && /All items/.test(s.text)), 'the relearned route shows the new code');

    // relearn: everything again.
    const fourth = await explore(url, { maxRoutes: 2, outDir: out, log: quiet, relearn: true });
    assert.equal(fourth.incremental, undefined);
    assert.ok(JSON.parse(readFileSync(join(out, 'states.json'), 'utf8')).states.length);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
}

// ---- 2. mock ----
{
  const mock = {
    '/index.html': html('main.js'),
    '/main.js': js(() => `
      (async function () {
        await navigator.serviceWorker.register('/sw.js');
        await navigator.serviceWorker.ready;
        if (!navigator.serviceWorker.controller) await new Promise(function (r) { navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }); });
        // (MSW's handshake: a channel whose other port goes to the worker.)
        var ch = new MessageChannel();
        ch.port1.onmessage = function () {};
        navigator.serviceWorker.controller.postMessage('hello', [ch.port2]);
        ch.port1.postMessage('ping');
        var items = await (await fetch('/api/orders')).json();
        document.body.innerHTML = '<main><h1>Orders</h1><ul>' + items.map(function (o) { return '<li>' + o.ref + '</li>'; }).join('') + '</ul></main>';
      })();
    `),
    '/sw.js': js(() => `
      self.addEventListener('install', function () { self.skipWaiting(); });
      self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
      self.addEventListener('message', function () {});
      self.addEventListener('fetch', function (e) {
        if (new URL(e.request.url).pathname === '/api/orders') e.respondWith(new Response(JSON.stringify([{ ref: 'A-1' }, { ref: 'A-2' }]), { headers: { 'content-type': 'application/json' } }));
      });
    `),
  };
  const { server, url } = await serve(mock);
  const out = mkdtempSync(join(tmpdir(), 'wrkr-state-'));
  try {
    const r = await explore(url, { maxRoutes: 1, outDir: out, log: quiet });
    assert.equal(r.renders.retried, 0, 'a page talking to its service worker goes idle');
    assert.ok(r.data.serviceWorkers?.[0]?.endsWith('/sw.js'), 'the service worker is named');
    assert.ok(r.data.answeredInBrowser?.some((e) => e.endsWith('/api/orders')), 'the mocked request is reported as answered in the browser');
    assert.ok(!r.data.synthesized.some((e) => e.endsWith('/api/orders')), 'and not as synthesized');
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
}
// ---- 3. jwt ----
// Signed in as Vikunja is: the stored token is itself a JWT, its payload
// decoded in the page, valid only while `exp` (seconds) is not past and
// only for a user token; then the user is fetched. The token's type is
// seen compared with one member of an enum (`!== AUTH.LINK_SHARE`); the
// check that signs in (`=== AUTH.USER`) reads a copy the probe can't see.
{
  const jwt = {
    '/index.html': html('app.js'),
    '/app.js': js(() => `
      var AUTH = { UNKNOWN: 0, USER: 1, LINK_SHARE: 2 };
      function signedOut() { document.body.innerHTML = '<main><h1>Sign in</h1><label>Name <input></label><button>Sign in</button></main>'; }
      (async function () {
        var token = localStorage.getItem('token');
        if (!token) return signedOut();
        var claims;
        try { claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch (e) { return signedOut(); }
        if (!(claims.exp >= Math.floor(Date.now() / 1000))) return signedOut();
        if (claims.type !== AUTH.LINK_SHARE) var user = await (await fetch('/api/v2/user')).json();
        var session = JSON.parse(JSON.stringify({ type: claims.type }));
        if (session.type !== AUTH.USER) return signedOut();
        dashboard(user);
      })();
      // (Signed in runs more of the app than the sign-in screen, as in any app.)
      function dashboard(user) {
        document.body.innerHTML = '<main><h1>Projects</h1><p>' + greeting(user) + '</p>' + menu() + '</main>';
      }
      function greeting(user) {
        var name = user.name ? user.name : user.username;
        return name ? 'Signed in as ' + name : 'Signed in';
      }
      function menu() {
        return '<nav>' + ['Overview', 'Upcoming', 'Labels'].map(function (x) { return '<a href="#/' + x.toLowerCase() + '">' + x + '</a>'; }).join('') + '</nav>';
      }
    `),
  };
  const { server, url } = await serve(jwt);
  const out = mkdtempSync(join(tmpdir(), 'wrkr-state-'));
  try {
    const r = await explore(url, { maxRoutes: 1, outDir: out, log: quiet });
    assert.deepEqual(r.session, ['localStorage:token'], 'the stored JWT is the session');
    const claims = r.endpoints['storage:localStorage:token'];
    assert.ok(claims.exp > Date.now() / 1000, `a stored JWT's exp is a time in the future (${JSON.stringify(claims.exp)})`);
    assert.ok(r.states.some((s) => s.auth && /Projects/.test(s.text)), 'the signed-in page is reached');
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
}
// ---- 4. seed ----
// A hash-routed app whose route table has routes no page links to: #/help
// (unlinked), #/user/:name/posts (linked only as #/user/ann) and #/go, which
// only sends you on to #/help. Seeded with the table, the run reaches the
// unlinked page, fills :name from the app's own link, and records where #/go
// lands; coverage names #/go as a redirect.
{
  const seedApp = {
    '/index.html': html('app.js'),
    '/app.js': js(() => `
      function show() {
        var r = location.hash.slice(1) || '/';
        var m = r.match(/^\\/user\\/([^/]+)(\\/posts)?$/);
        if (r === '/go') { location.replace('#/help'); return; }
        if (r === '/help') document.body.innerHTML = '<main><h1>Help</h1><p>How to use this app, step by step.</p></main>';
        else if (m && m[1] !== 'ann') document.body.innerHTML = '<main><h1>Not found!</h1></main>';
        else if (m && m[2]) document.body.innerHTML = '<main><h1>Posts by ' + m[1] + '</h1><p>First post, second post.</p></main>';
        else if (m) document.body.innerHTML = '<main><h1>' + m[1] + '</h1><p>A profile with a bio.</p></main>';
        else if (/^\\/num\\/\\d+$/.test(r)) document.body.innerHTML = '<main><h1>Number ' + r.slice(5) + '</h1><p>A page for one number.</p></main>';
        else if (r !== '/') document.body.innerHTML = '<main><h1>Not found</h1><p>The page you requested does not exist.</p></main>';
        else document.body.innerHTML = '<main><h1>Home</h1><p>Welcome to the app.</p><a href="#/user/ann">Ann</a></main>';
      }
      addEventListener('hashchange', show);
      show();
    `),
  };
  const { server, url } = await serve(seedApp);
  const out = mkdtempSync(join(tmpdir(), 'wrkr-state-'));
  try {
    // (#/num/:n(\d+): filled with a value its regex takes, not a placeholder;
    // #/:rest(.*): the catch-all, seeded at an address no other route takes.)
    const table = ['/', '/help', '/go', '/user/:name', '/user/:name/posts', '/num/:n(\\d+)', '/:rest(.*)'];
    const r = await explore(url, { maxRoutes: 12, outDir: out, log: quiet, seedRoutes: table });
    for (const route of ['/#/help', '/#/go', '/#/user/ann', '/#/user/ann/posts', '/#/num/1', '/#/rest-1']) assert.ok(r.routes.includes(route), `${route} visited (${r.routes.join(' ')})`);
    assert.ok(r.landings.some((l) => l.route === '/#/go' && l.at === '/#/help'), `#/go lands on #/help (${JSON.stringify(r.landings)})`);
    const { coverageFromRun } = await import('../static/coverage-from-run.mjs');
    const c = await coverageFromRun(join(out, 'states.json'), { denominator: table });
    assert.deepEqual(c.redirects, [{ route: '/go', to: ['/help'] }]);
    assert.deepEqual(c.all.reachedRoutes, ['/', '/:rest(.*)', '/help', '/num/:n(\\d+)', '/user/:name', '/user/:name/posts']);
    assert.equal(c.all.total, 6);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
}
console.log('state engine self-test: ok');
