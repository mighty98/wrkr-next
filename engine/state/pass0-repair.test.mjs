// Breadth first: a learned page that throws is repaired once per throw, on a local app (no network):
//   node --test engine/state/pass0-repair.test.mjs
// Mealie's pass 0 (2026-11-05): every route threw the same "Z.value is not
// iterable" from one app-wide payload, and with no repair in pass 0 none was
// kept. Now the first route that throws is repaired; a route that throws the
// same thrown again isn't repaired again (they share the world repaired),
// so pass 0 costs one repair, not one a route. Here every page throws
// whatever its data holds: one repair, then none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_BREADTH = '1';
process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const APP = `const page = location.pathname;
fetch('/api/item').then((r) => r.json()).then((d) => {
  const main = document.createElement('main');
  main.innerHTML = '<h1>' + d.title + '</h1>' + (page === '/' ? '<a href="/a">a</a> <a href="/b">b</a>' : '<p>' + page + '</p>');
  document.body.append(main);
  setTimeout(() => { throw new Error('this page always throws'); });
});`;

test('pass 0 repairs a throwing page once per throw, not once a route', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path === '/api/item') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ title: 'Item' }));
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-pass0-repair-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 3, outDir: out, log: (l) => lines.push(String(l)) });
    // (Step 1's base renders throw; step 2 learns and repairs them.)
    const p0 = lines.filter((l) => /^  pass 0b \/[ab]\b/.test(l));
    assert.equal(p0.length, 2, lines.join('\n').slice(-2000));
    assert.equal(p0.filter((l) => /repair left it throwing/.test(l)).length, 1, p0.join('\n'));
    assert.ok(p0.every((l) => /the page throws \((Uncaught )?Error: this page always throws/.test(l)), p0.join('\n'));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});
