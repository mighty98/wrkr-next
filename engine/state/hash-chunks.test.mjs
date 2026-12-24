// A route is the app's when it runs any of the files the start page ran,
// app code or library: a hash-routed app whose entry the engine counts as
// library code (here served under /vite/, as a build that bundles the
// framework's runtime into its entry is), each route its own lazy chunk,
// no source maps, on 127.0.0.1. By app code alone, the start page's files
// were its own chunk only, and every other route "ran none of the app's
// scripts" (a local Vue RealWorld lost 6 of 12 routes so):
// And a page of the host's own, not the app's, that runs a library the
// start page runs too (an analytics script, a cookie banner) isn't the app's:
//   node --test engine/state/hash-chunks.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS = '30000';
const { explore } = await import('./explore.js');

const FILES = {
  '/assets/vite/entry.js': `const main = document.createElement('main'); document.body.append(main);
    const pages = { '': () => import('/assets/Home.js'), login: () => import('/assets/Login.js') };
    function route() { const page = location.hash.replace(/^#\\/?/, ''); (pages[page] ?? pages[''])().then((m) => m.render(main)); }
    addEventListener('hashchange', route); route();`,
  '/assets/Home.js': `export function render(main) { fetch('/api/feed').then((r) => r.json()).then((d) => { main.innerHTML = '<h1>' + d.title + '</h1><a href="#/login">Sign in</a> <a href="/about.html">About</a>'; }); }`,
  '/assets/Login.js': `export function render(main) { main.innerHTML = '<h1>Sign in</h1><form><label>Email <input type="email"></label><button>Go</button></form>'; }`,
  '/assets/analytics.js': `(function banner() { const p = document.createElement('p'); p.textContent = 'We count visits.'; document.body.append(p); })();`,
};
const APP_DOC = '<!doctype html><html lang="en"><head><title>t</title><script src="/assets/analytics.js"></script></head><body><script type="module" src="/assets/vite/entry.js"></script></body></html>';
// (The host's own pages, and its 404: no SPA fallback.)
const HOST_DOC = '<!doctype html><html lang="en"><head><title>About</title></head><body><h1>About us</h1><script src="/assets/analytics.js"></script></body></html>';

test('a route whose only own file is its lazy chunk is the app\'s: it runs the entry the start page ran', { timeout: 300_000 }, async () => {
  const server = createServer((req, res) => {
    const f = FILES[req.url];
    if (f) return res.writeHead(200, { 'content-type': 'text/javascript' }).end(f);
    if (req.url.startsWith('/api/')) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ title: 'Feed' }));
    const app = req.url === '/' || req.url.startsWith('/#');
    res.writeHead(app ? 200 : 404, { 'content-type': 'text/html' }).end(app ? APP_DOC : HOST_DOC);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-hashchunks-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 3, outDir: out, log: (l) => lines.push(String(l)) });
    const routes = lines.filter((l) => /^route|runs none|host's own/.test(l)).join('\n');
    assert.ok(!lines.some((l) => /#\/login.*runs none of the app's scripts/.test(l)), routes);
    assert.ok(lines.some((l) => /about\.html: runs none of the app's scripts/.test(l)), `the host's page is turned away:\n${routes}`);
    const run = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    assert.ok(run.states.some((s) => /login/.test(s.route)), `a state of /#/login: ${run.states.map((s) => s.route).join(' ')}`);
    assert.ok(!run.states.some((s) => /about/.test(s.route)), `no state of /about.html: ${run.states.map((s) => s.route).join(' ')}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});
