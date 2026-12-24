// Data the app clones goes as plain data (a browser: run it under the
// heavy-job lock):
//   node --test engine/state/clone.test.mjs
// The app broadcasts what it fetched to its other tabs (BroadcastChannel, as
// Twenty does its metadata store) and keeps a structuredClone of it. The
// probe hands the app recorders, Proxies, and the browser clones no Proxy:
// "DataCloneError: #<Object> could not be cloned" on every render (Twenty
// signed in, slot 44). Cloned, the data is plain; the page renders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WRKR_ROUTE_BUDGET_MS ??= '60000';

const APP = `fetch('/api/items').then((r) => r.json()).then((data) => {
  new BroadcastChannel('store').postMessage(data);
  const kept = structuredClone(data);
  document.body.innerHTML = '<main><h1>Items</h1><ul>' + kept.items.map((i) => '<li>' + i.title + '</li>').join('') + '</ul></main>';
});`;

test('data the app broadcasts and clones renders, with no DataCloneError', { timeout: 600_000 }, async () => {
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(APP);
    if (path.startsWith('/api/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>c</title></head><body><script src="/app.js"></script></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const out = mkdtempSync(join(tmpdir(), 'wrkr-clone-'));
  const { explore } = await import('./explore.js');
  try {
    const lines = [];
    await explore(`http://127.0.0.1:${server.address().port}/`, { maxRoutes: 1, outDir: out, log: (l) => { lines.push(l); if (process.env.SHOW) console.log(l); } });
    const r = JSON.parse(readFileSync(join(out, 'states.json'), 'utf8'));
    if (process.env.SHOW) for (const s of r.states) console.log(`  ${s.variant ?? 'base'} ${JSON.stringify(s.errors)} | ${(s.text ?? '').slice(0, 60)}`);
    assert.ok(!r.states.some((s) => s.errors?.some((e) => /DataCloneError|could not be cloned/.test(e))), 'no DataCloneError');
    assert.ok(r.states.some((s) => !s.errors?.length && /Items/.test(s.text ?? '') && s.text.length > 'Items'.length + 2), 'the items render, clean');
    // (Not silent: each sink the copies went through is logged.)
    for (const sink of ['BroadcastChannel.postMessage', 'structuredClone']) assert.ok(lines.some((l) => l.includes(`cloned at ${sink}`)), `logged: cloned at ${sink}`);
  } finally {
    server.close();
    rmSync(out, { recursive: true, force: true });
  }
});
