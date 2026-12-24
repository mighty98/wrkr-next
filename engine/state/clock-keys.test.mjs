// A read at a key that is the app's clock is not data, on a local app (no
// network):
//   node --test engine/state/clock-keys.test.mjs
// SvelteKit keeps its scroll positions and snapshots in sessionStorage
// (sveltekit:scroll, sveltekit:snapshot) keyed by Date.now(): every render
// reads a key no render read before. Recorded as a new field each time, the
// world never settled: each settle spent its whole budget (25 renders), and a
// searched field cost 167 renders signed in on realworld.svelte.dev's /editor.
// Here a page reads its stored history at Date.now() on every load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { explore } = await import('./explore.js');

const APP = `const history = JSON.parse(sessionStorage.getItem('app:scroll') || '{}');
const here = history[Date.now()];
sessionStorage.setItem('app:scroll', JSON.stringify({ ...history, [Date.now()]: { x: 0, y: 0 } }));
fetch('/api/item').then((r) => r.json()).then((d) => {
  const main = document.createElement('main');
  main.innerHTML = '<h1>Item</h1><p>' + d.name + '</p>' + (here ? '<p>back</p>' : '');
  document.body.append(main);
});`;

test('a key that is the app\'s clock (Date.now()) is not learned as a field: the world settles', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-clock-'));
  try {
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: () => {} });
    const run = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    const clockKeys = Object.keys(run.types).filter((k) => /\b1\d{9}(\d{3})?\b/.test(k));
    assert.deepEqual(clockKeys, [], 'no field at a clock key');
    assert.ok(run.renders.renders < 80, `renders: ${run.renders.renders}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});
