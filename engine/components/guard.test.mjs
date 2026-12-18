// The route guard without a browser: fake pages that crash, steps that hang.
//   node --test engine/components/guard.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { RouteGuard, RouteAbort } from './guard.js';

const fakeContext = () => {
  const c = new EventEmitter();
  c.closed = false;
  c.close = async () => { c.closed = true; c.emit('close'); };
  return c;
};
const never = () => new Promise(() => {});

test('a crashed page ends the route with the step it was in, and its pages are closed', async () => {
  const g = new RouteGuard();
  g.begin();
  const page = new EventEmitter(), ctx = fakeContext();
  await assert.rejects(g.run(async () => {
    g.at('base', 60000);
    g.watch(page, ctx);
    g.at('risk empty-list', 60000);
    setTimeout(() => page.emit('crash'), 10);
    await never(); // (a call on a crashed page that never answers)
  }), (e) => e instanceof RouteAbort && e.kind === 'crashed' && e.state === 'risk empty-list');
  await g.closeAll();
  assert.equal(ctx.closed, true);
});

test('a step past its budget ends the route; the next route runs normally', async () => {
  const g = new RouteGuard();
  g.begin();
  await assert.rejects(g.run(async () => { g.at('interactions', 30); await never(); }),
    (e) => e.kind === 'step timeout' && e.state === 'interactions' && /budget/.test(e.message));
  g.begin();
  assert.equal(await g.run(async () => { g.at('base', 1000); await new Promise((r) => setTimeout(r, 20)); g.at('taint', 1000); return 'done'; }), 'done');
});

test('steps within budget never trip, however many', async () => {
  const g = new RouteGuard();
  g.begin();
  const out = await g.run(async () => {
    let n = 0;
    for (let i = 0; i < 5; i++) { g.at(`step ${i}`, 50); await new Promise((r) => setTimeout(r, 30)); n++; }
    return n;
  });
  assert.equal(out, 5);
});

test("an ended route's body cannot touch the next route", async () => {
  const g = new RouteGuard();
  g.begin();
  let release, staleError = null;
  const gate = new Promise((r) => { release = r; });
  await assert.rejects(g.run(async () => {
    g.at('base', 20);
    await gate; // still running after the abort
    try { g.at('taint', 60000); } catch (e) { staleError = e; }
  }), (e) => e.kind === 'step timeout');
  g.begin();
  const next = g.run(async () => { g.at('next base', 200); await new Promise((r) => setTimeout(r, 50)); return 'ok'; });
  release();
  assert.equal(await next, 'ok');
  assert.equal(staleError?.kind, 'ended');
  // (A page opened by the old body is refused and closed, not counted for the new route.)
  const ctx = fakeContext();
  await g.store.run(1, async () => { assert.throws(() => g.watch(new EventEmitter(), ctx), (e) => e.kind === 'ended'); });
  assert.equal(ctx.closed, true);
  assert.equal(g.contexts.size, 0);
});

test("a crash on an ended route's page does not end the next route", async () => {
  const g = new RouteGuard();
  g.begin();
  const oldPage = new EventEmitter();
  await assert.rejects(g.run(async () => { g.watch(oldPage, fakeContext()); g.at('base', 20); await never(); }));
  g.begin();
  const next = g.run(async () => { g.at('base', 500); oldPage.emit('crash'); await new Promise((r) => setTimeout(r, 30)); return 'ok'; });
  assert.equal(await next, 'ok');
});
