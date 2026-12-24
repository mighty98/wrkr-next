// Which variants are rendered, on a local app (no network):
//   node --test engine/state/variant-cuts.test.mjs
// Mealie planned ~500 variants a pass: every page requests the same app-wide
// payloads, each with 8 error statuses and every field's empty, null and
// long. Now:
// - error statuses: 400, 401, 404, 500, and the others only when the app's
//   own code compares a status with them (here 403);
// - a field the page never read gets no variant.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');
const { variants } = await import('./shape.js');

const APP = `const main = document.createElement('main');
document.body.append(main);
const page = location.pathname.slice(1) || 'a';
Promise.all([fetch('/api/layout'), fetch('/api/' + page)]).then(async ([l, p]) => {
  if (p.status === 403) { main.innerHTML = '<h1>Not allowed</h1>'; return; }
  const layout = await l.json(), own = await p.json();
  main.innerHTML = '<nav>' + layout.title + '</nav><h1>' + page + '</h1><ul>' + own.items.map((i) => '<li>' + i.name + '</li>').join('') + '</ul>'
    + (page === 'a' ? '<a href="/b">b</a>' : '');
});`;

test('error statuses: the default classes and those the app\'s code compares', { timeout: 900_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-cuts-'));
  const lines = [];
  try {
    await explore(`http://127.0.0.1:${server.address().port}/a`, { maxRoutes: 2, outDir: out, log: (l) => lines.push(String(l)) });
    const log = lines.join('\n');
    assert.match(log, /error statuses rendered: 400 401 403 404 500 \(403 found compared in the app's code\)/, log.slice(0, 600));
    const { states } = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const names = states.map((s) => s.variant ?? '');
    assert.ok(names.includes('error 403'), names.join(' | '));
    assert.ok(!names.some((n) => /error (409|422|429)/.test(n)), names.join(' | '));
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});

// (Fields exist in a world once a read recorded them: one read in another
// render, or a contract's declared field, can be in a payload the page didn't
// read this time. Its variants can't change the page.)
test('a leaf the page did not read gets no variant; one it read keeps its variants', () => {
  const body = { title: 'Lorem ipsum dolor 1', items: [{ name: 'Lorem ipsum dolor 1', secret: 'Lorem ipsum dolor 1' }] };
  const skipped = [];
  const names = [...variants(body, 'GET h/api/x', { errors: false, read: new Set(['title', 'items', 'items[].name']), onSkip: (p) => skipped.push(p) })].map((v) => v.name);
  assert.ok(names.some((n) => /items\[0\]\.name long/.test(n)), names.join(' | '));
  assert.ok(!names.some((n) => /secret/.test(n)), names.join(' | '));
  assert.deepEqual(skipped, ['items[0].secret']);
  // (Reads unknown, null: every leaf varied, as before.)
  const all = [...variants(body, 'GET h/api/x', { errors: false })].map((v) => v.name);
  assert.ok(all.some((n) => /secret/.test(n)));
});
