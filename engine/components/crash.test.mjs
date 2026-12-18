// A page that crashes mid-route: the run records the route as crashed (with
// its step), reopens a page for the next route and finishes. Opens a browser
// (heavy: run under the shared lock).
//   node --test engine/components/crash.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const RUN = join(dirname(fileURLToPath(import.meta.url)), 'run.mjs');
// One page for every route: a list from a JSON answer.
const PAGE = `<!doctype html><html lang="en"><title>items</title><main><h1>Items</h1><ul id="list"></ul></main>
<script>fetch('/api/items').then((r) => r.json()).then((items) => {
  document.getElementById('list').innerHTML = items.map((i) => '<li><a href="/item/' + i.id + '">' + i.name + '</a></li>').join('');
});</script></html>`;
const ITEMS = JSON.stringify([{ id: 1, name: 'First poster' }, { id: 2, name: 'Second poster' }, { id: 3, name: 'Third poster' }]);

test('a renderer crash ends its route, the next route runs', { timeout: 6 * 60000 }, async () => {
  const server = createServer((req, res) => {
    if (req.url.startsWith('/api/items')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(ITEMS); return; }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const app = `http://127.0.0.1:${server.address().port}/`;
  const out = mkdtempSync(join(tmpdir(), 'wrkr-crash-'));
  const t0 = Date.now();
  const code = await new Promise((resolve) => {
    const p = spawn(process.execPath, [RUN, app, '--routes', '/a,/b', '--no-interactions', '--out', out], {
      env: { ...process.env, WRKR_TEST_CRASH: '/a|taint' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    p.stdout.on('data', (d) => { log += d; });
    p.stderr.on('data', (d) => { log += d; });
    p.on('close', (c) => { if (c) console.log(log); resolve(c); });
  });
  server.close();
  assert.equal(code, 0);
  const run = JSON.parse(readFileSync(join(out, 'components.json'), 'utf8'));
  const [a, b] = run.routes;
  assert.deepEqual(a.aborted, { kind: 'crashed', state: 'taint' });
  assert.match(a.error, /crashed during taint/);
  assert.ok(a.renders.some((r) => r.risk === 'base'), 'the base render before the crash is kept');
  assert.equal(b.error, undefined);
  assert.ok(b.renders.some((r) => r.risk === 'base') && b.renders.some((r) => r.risk === 'control'), 'the next route ran to its risks');
  // (No hang: well under one step's budget.)
  assert.ok(Date.now() - t0 < 4 * 60000);
});
