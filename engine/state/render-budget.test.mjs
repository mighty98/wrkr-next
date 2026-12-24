// A run budgeted in renders (WRKR_RENDER_BUDGET): its clock counts renders, not seconds:
//   node --test engine/state/render-budget.test.mjs
// In seconds, the same build scored 11, 18, 37 and 43 of Vikunja's 60 routes
// on 11-18 as other work on the laptop came and went. Counted in renders, a
// route's time budget and the run's end fall at the same render under any load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

process.env.WRKR_RENDER_BUDGET = '3';
process.env.WRKR_RENDER_MS = '1000';
process.env.WRKR_RENDERER = 'cold';
const { Renderer, RunBudget, MemoryBudget, RouteBudget } = await import('./render.js');

test('the clock advances a render at a time, and the run stops at its budget', { timeout: 120_000 }, async () => {
  const server = createServer((req, res) => (req.url.startsWith('/api/') ? res.writeHead(200, { 'content-type': 'application/json' }).end('[]') : res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>t</title><main id=m></main><script>fetch("/api/x").then(r=>r.json()).then(x=>{m.textContent=location.pathname+":"+x.length})</script>'))).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const r = await new Renderer(`${origin}/`, { log: () => {} }).start();
  try {
    const t0 = r.now();
    const world = (n) => ({ bodies: { [`GET ${origin.replace('http://', '')}/api/x`]: Array.from({ length: n }, (_, i) => i) }, storage: null, override: null });
    // (A wall-clock pause moves no budget: the clock is the renders.)
    await new Promise((res) => setTimeout(res, 1500));
    assert.equal(r.now(), t0);
    // (A route deadline 2 renders out: the third render's search is past it.)
    r.searching = true; r.seen = new Set(); r.seenSignatures = new Set(); r.routeRenders = 0; r.deadline = t0 + 2000;
    for (const n of [1, 2]) await r.render('/a', world(n));
    assert.equal(r.now(), t0 + 2000);
    // (A cached render is no render.)
    await r.render('/a', world(1));
    assert.equal(r.now(), t0 + 2000);
    r.deadline = t0 + 1000;
    await assert.rejects(r.render('/a', world(3)), (e) => e instanceof RouteBudget);
    r.searching = false; r.seen = null; r.deadline = null;
    await r.render('/b', world(3));
    assert.equal(r.begun, 3);
    // (The run's budget spent: no render starts, budget or not, and the run stops as at its memory budget.)
    await assert.rejects(r.render('/c', world(4), { budget: false }), (e) => e instanceof RunBudget && e instanceof MemoryBudget);
    assert.equal(r.begun, 3);
  } finally { await r.close(); server.close(); }
});
