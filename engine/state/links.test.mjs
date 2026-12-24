// Which links are routes, on a local app (no network):
//   node --test engine/state/links.test.mjs
// A link the app builds from an empty value (/profile/@ from an empty user
// name) is data, not a page: no route of the app's table takes it, and one
// would with that parameter empty. It isn't followed; the real one is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { explore } from './explore.js';

const APP = `const main = document.createElement('main');
if (location.pathname === '/') main.innerHTML = '<h1>Home</h1><a href="/profile/@ann">Ann</a> <a href="/profile/@">No name</a>';
else main.innerHTML = '<h1>Profile</h1><p>' + location.pathname.slice(10) + '</p>';
document.body.append(main);`;

test('a link with a parameter left empty is not followed; the same route with a value is', async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-links-'));
  try {
    const r = await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 5, outDir: out, log: () => {}, seedRoutes: ['/', '/profile/@:user'] });
    assert.ok(r.routes.includes('/profile/@ann'), `the real profile is explored: ${r.routes.join(' ')}`);
    assert.ok(!r.routes.includes('/profile/@'), `the empty one isn't: ${r.routes.join(' ')}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

// A parameter with an empty constraint, as Nuxt writes one (/genre/:no()/tv),
// is filled from the app's own links: a link to /genre/28/movie fills its
// sibling /genre/:no()/tv with 28, not with a made-up value.
const NUXT = `const main = document.createElement('main');
if (location.pathname === '/') main.innerHTML = '<h1>Home</h1><a href="/genre/28/movie">Action</a>';
else main.innerHTML = '<h1>Genre</h1><p>' + location.pathname + '</p>';
document.body.append(main);`;

test('a parameter written :no() is filled from the app\'s own links for its sibling routes', async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(NUXT);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-params-'));
  try {
    const r = await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 6, outDir: out, log: () => {}, seedRoutes: ['/', '/genre/:no()/movie', '/genre/:no()/tv'] });
    assert.ok(r.routes.includes('/genre/28/tv'), `the sibling filled from the link: ${r.routes.join(' ')}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

// One search per pattern of the table: another link to a pattern already
// explored (/item/banana beside /item/apple) is the same page with other
// data, which the engine makes anyway. It gets a base render, kept if it
// runs new code or shows a new structure; no search, no variants.
// (realworld.svelte.dev searched /profile/@item-1, @user-1 and @Lorem ipsum
// dolor 1 each in full.)
const FRUIT = `const main = document.createElement('main');
if (location.pathname === '/') main.innerHTML = '<h1>Home</h1><a href="/item/apple">Apple</a> <a href="/item/banana">Banana</a> <a href="/item/cherry">Cherry</a>';
else fetch('/api' + location.pathname).then((r) => r.json()).then((d) => { main.innerHTML = '<h1>Item</h1><p>' + d.name + '</p><p>' + d.price + '</p>'; });
document.body.append(main);`;

test('one search per pattern of the table: more links to an explored pattern get a base render only', async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(FRUIT);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-pattern-'));
  const lines = [];
  try {
    const r = await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 6, outDir: out, log: (l) => lines.push(String(l)), seedRoutes: ['/', '/item/:id'] });
    const items = r.routes.filter((x) => x.startsWith('/item/'));
    assert.ok(items.length >= 3, `the instances are still visited: ${r.routes.join(' ')}`);
    const searched = lines.filter((l) => /^route \/item\//.test(l)).length;
    const baseOnly = lines.filter((l) => /an instance of \/item\/:id, explored already: base render only/.test(l)).length;
    assert.equal(searched - baseOnly, 1, `one full pass of /item/:id (passes ${searched}, base only ${baseOnly}):\n${lines.filter((l) => /item/.test(l)).join('\n')}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

// A route that only redirects (realworld's /profile, to the user's profile)
// shows the page it lands on: when that page was explored already, the route
// gets a base render, not a second search of the same page.
const LATEST = `const main = document.createElement('main');
if (location.pathname === '/latest') history.replaceState(null, '', '/item/apple');
if (location.pathname === '/') main.innerHTML = '<h1>Home</h1><a href="/item/apple">Apple</a>';
else fetch('/api' + location.pathname).then((r) => r.json()).then((d) => { main.innerHTML = '<h1>Item</h1><p>' + d.name + '</p><p>' + d.price + '</p>'; });
document.body.append(main);`;

test('a route that redirects to a page explored already gets a base render, not a search', async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(LATEST);
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-redirect-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 6, outDir: out, log: (l) => lines.push(String(l)), seedRoutes: ['/', '/item/:id', '/latest'] });
    assert.ok(lines.some((l) => /\/latest: redirects to \/item\/apple, explored already: base render only/.test(l)), lines.filter((l) => /latest|item/.test(l)).join('\n'));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});
