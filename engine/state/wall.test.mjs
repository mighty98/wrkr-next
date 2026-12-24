// Login wall and server data: the sign-in screen by structure, a guarded
// page reached by client navigation with its server data mocked (no sign-in,
// no backend), and coverage that counts a route showing the sign-in screen as
// needing sign-in.
//   node --test engine/state/wall.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { formKind, showsSignIn } from './wall.js';
import { channelRequest, svelteKitNodes, bootFor } from './serverdata.js';
import { openInWorld } from './render.js';
import { coverageFromRun } from '../static/coverage-from-run.mjs';

// A miniature of SvelteKit's client: a server-rendered page that, on a
// click of a link, fetches <route>/__data.json (ndjson), decodes each node's
// data with devalue's rule (index 0 is the root; a value that isn't an
// object is returned as it is), spreads the nodes into one data object and
// draws. The server guards /private: its data answers a redirect to /signin.
const SIGN_IN = '<h1>Sign in</h1><form method="post"><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="pass"></label><button>Go</button></form>';
const CLIENT = `<script>
  const unflatten = (values) => { const v = values[0]; if (!v || typeof v !== 'object') return v; const o = {}; for (const k in v) o[k] = values[v[k]]; return o; };
  addEventListener('click', async (e) => {
    const a = e.target.closest('a'); if (!a) return; e.preventDefault();
    const url = new URL(a.href);
    const res = await fetch(url.pathname.replace(/\\/$/, '') + '/__data.json?x-sveltekit-invalidated=11');
    const node = JSON.parse((await res.text()).split('\\n')[0]);
    if (node.type === 'redirect') { location.href = node.location; return; }
    let data = {};
    for (const n of node.nodes) data = { ...data, ...unflatten(n.data) };
    history.pushState({}, '', url);
    document.querySelector('main').innerHTML = data.user ? '<h1>Private</h1><p>Hello ' + data.user.name + '</p>' : ${JSON.stringify(SIGN_IN)};
  });
</script>`;
let server, app;
before(async () => {
  server = createServer((req, res) => {
    const html = (body) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><html lang="en"><head><title>t</title><script>window.__sveltekit_x = 1</script></head><body><main>${body}</main>${CLIENT}</body></html>`); };
    if (req.url.startsWith('/private/__data.json')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"type":"redirect","location":"/signin"}\n'); }
    if (req.url === '/private' || req.url === '/signin') return html(SIGN_IN);
    return html('<h1>Home</h1>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  app = `http://127.0.0.1:${server.address().port}/`;
});
after(() => server.close());

test('forms by structure: one password and one account field signs in; more fields sign up', () => {
  assert.equal(formKind([{ type: 'email' }, { type: 'password' }]), 'sign-in');
  assert.equal(formKind([{ type: 'text' }, { type: 'password' }, { type: 'checkbox' }]), 'sign-in');
  assert.equal(formKind([{ type: 'text' }, { type: 'email' }, { type: 'password' }]), 'sign-up');
  assert.equal(formKind([{ type: 'email' }, { type: 'password' }, { type: 'password' }]), 'sign-up');
  assert.equal(formKind([{ type: 'password' }, { type: 'password' }]), null);
  assert.equal(formKind([{ type: 'search' }]), null);
});

test('server-data channels and SvelteKit nodes', () => {
  assert.equal(channelRequest('http://h/editor/__data.json?x-sveltekit-invalidated=01', 'sveltekit'), 'sveltekit');
  assert.equal(channelRequest('http://h/_next/data/b1/editor.json', 'next-pages'), 'json');
  assert.equal(channelRequest('http://h/editor/_payload.json', 'nuxt'), 'devalue');
  assert.equal(channelRequest('http://h/api/editor', 'sveltekit'), null);
  assert.deepEqual(svelteKitNodes('http://h/a/b/__data.json?x-sveltekit-invalidated=011', 'GET h/a/b/__data.json'), ['SVELTEKIT h #layout0', 'SVELTEKIT h #layout1', 'GET h/a/b/__data.json']);
  assert.equal(bootFor('/editor', '/'), '/');
  assert.equal(bootFor('/', '/'), '/__wrkr-boot');
});

test('a guarded page is reached by client navigation with its server data mocked, and what it reads is recorded', async () => {
  const browser = await chromium.launch();
  const origin = app.slice(0, -1);
  const serverData = { channel: 'sveltekit', keys: ['user'], boot: '/' };
  try {
    // Cold, the guarded page is the sign-in screen.
    const out = await openInWorld(await browser.newContext(), origin, '/private', { bodies: {}, storage: null, override: null });
    assert.equal(await showsSignIn(out.page), true);
    // Mocked: the page node's body as learned, the layout's `user` seeded from the code's reads.
    const world = { bodies: { [`GET 127.0.0.1:${new URL(app).port}/private/__data.json`]: { user: { name: 'zq1x' } } }, storage: null, override: null, serverData };
    const inn = await openInWorld(await browser.newContext(), origin, '/private', world);
    assert.equal(new URL(inn.page.url()).pathname, '/private');
    assert.equal(await showsSignIn(inn.page), false);
    assert.match(await inn.page.textContent('main'), /Hello zq1x/);
    // An unknown session object: its fields are read through the recorder.
    const unknown = await openInWorld(await browser.newContext(), origin, '/private', { bodies: {}, storage: null, override: null, serverData });
    const missing = await unknown.page.evaluate(() => [...window.__wrkrState.missing.keys()]);
    assert.ok(missing.some((m) => m.endsWith('|user|name')), missing.join(', '));
  } finally { await browser.close(); }
});

test('coverage: a route showing the sign-in screen needs sign-in; reached signed in, it counts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-wall-'));
  const st = (id, route, auth, signIn, text) => ({ id, route, at: route, auth, ...(signIn && { signIn }), text, errors: [] });
  const wall = 'Home Sign in Email Password Go';
  const states = [st('0', '/', false, false, 'Home Private link and some text'), st('1', '/signin', false, true, wall), st('2', '/private', false, true, wall)];
  const denominator = ['/', '/signin', '/private'];
  writeFileSync(join(dir, 'out.json'), JSON.stringify({ app, states }));
  const out = await coverageFromRun(join(dir, 'out.json'), { denominator });
  assert.deepEqual(out.needsSignIn, [{ at: '/private', signedIn: false }]);
  assert.equal(out.signedIn.reachedCount, 0);
  writeFileSync(join(dir, 'in.json'), JSON.stringify({ app, states: [...states, st('3', '/private', true, false, 'Home Private Hello, here is your page')] }));
  const inn = await coverageFromRun(join(dir, 'in.json'), { denominator });
  assert.deepEqual(inn.needsSignIn, []);
  assert.deepEqual(inn.signedIn.reachedRoutes, ['/private']);
  assert.equal(inn.all.reachedCount, 3);
  // Still the sign-in screen signed in: not reached, and said so.
  writeFileSync(join(dir, 'bounce.json'), JSON.stringify({ app, states: [...states, st('3', '/private', true, true, wall)] }));
  const bounce = await coverageFromRun(join(dir, 'bounce.json'), { denominator });
  assert.deepEqual(bounce.needsSignIn, [{ at: '/private', signedIn: true }]);
  // Its server data answering an error draws the framework's error page: not reached either.
  writeFileSync(join(dir, 'error.json'), JSON.stringify({ app, states: [...states, { ...st('3', '/private', true, false, 'Home 400 400'), endpoint: 'SVELTEKIT h #layout0', data: { status: 400 } }] }));
  const error = await coverageFromRun(join(dir, 'error.json'), { denominator });
  assert.deepEqual(error.signedIn.reachedRoutes, []);
});
