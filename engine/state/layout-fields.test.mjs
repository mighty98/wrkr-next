// A field only the layout reads is varied once, on a local app (no network):
//   node --test engine/state/layout-fields.test.mjs
// WRKR_LAYOUT_FIELDS: a field read only at sites that read on every route
// passed so far (the app bar's user name: one component on every page) gets
// its variants (long, empty, null) on the first route, not again. A field the
// route's own content reads is varied on every route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_LAYOUT_FIELDS = '1';
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const APP = `const main = document.createElement('main');
document.body.append(main);
const page = location.pathname.slice(1) || 'a';
function nav(layout) { return '<nav>' + layout.title + '</nav>'; }
function pageA(own) { return '<h1>A</h1><ul>' + own.items.map((i) => '<li>' + i.name + '</li>').join('') + '</ul><a href="/b">b</a>'; }
function pageB(own) { return '<h1>B</h1><p>' + own.headline + '</p>'; }
Promise.all([fetch('/api/layout'), fetch('/api/' + page)]).then(async ([l, p]) => {
  const layout = await l.json(), own = await p.json();
  main.innerHTML = nav(layout) + (page === 'a' ? pageA(own) : pageB(own));
});`;

test('a field only the layout reads is varied on the first route only; the route\'s own fields on every route', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-layoutfields-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/a`, { maxRoutes: 2, outDir: out, log: (l) => lines.push(String(l)) });
    const log = lines.join('\n');
    assert.match(log, /1 layout fields \(read only where every route reads\) varied on an earlier route: not again \([^)]*\/api\/layout\|title/, log);
    const { states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const onB = states.filter((s) => s.route === '/b' && s.variant).map((s) => s.variant);
    assert.ok(!onB.some((n) => /^title /.test(n)), onB.join(' | '));
    // (/b's own field is still varied.)
    assert.ok(states.some((s) => s.route === '/b' && /headline/.test(s.variant ?? '')), onB.join(' | '));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});
