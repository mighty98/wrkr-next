// Which candidate a session search keeps (explore.js pickSession):
//   node --test engine/state/session.test.mjs
// The same session must win every time: whatever order the renders
// finished in (tries are in candidate order), whatever a block or two of
// render noise says, and never one that lands on the sign-in page while
// another gets past it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickSession, pickValue } from './explore.js';

const render = (blocks, extra = {}) => ({ blocks: new Set(Array.from({ length: blocks }, (_, i) => `b${i}`)), crashed: false, signIn: false, ...extra });

test('a candidate past the sign-in wall beats one that runs more code on the sign-in page', () => {
  const tries = [
    { v: 3, m: render(380, { signIn: true }) }, // (Vikunja's sid = 3: more code, at /login)
    { v: '2026-01-16T10:30:00.000Z', m: render(300) },
  ];
  assert.equal(pickSession(tries).v, '2026-01-16T10:30:00.000Z');
});

test('within render noise of the most, the first candidate wins, whichever render noise favours', () => {
  const a = { v: 'a', m: render(500) };
  const b = { v: 'b', m: render(502) };
  const c = { v: 'c', m: render(400) };
  for (let i = 0; i < 20; i++) {
    // (The same candidates, their renders measuring a little differently each time.)
    const jitter = (t) => ({ ...t, m: render(t.m.blocks.size + Math.floor(Math.random() * 3) - 1) });
    assert.equal(pickSession([a, b, c].map(jitter)).v, 'a');
  }
});

test('the order renders finished in does not matter: tries are judged in candidate order', async () => {
  const candidates = ['x', 'y', 'z'];
  const blocks = { x: 600, y: 600, z: 610 };
  const wins = new Set();
  for (let i = 0; i < 10; i++) {
    // (Renders finishing in a random order, collected as Promise.all does: by candidate.)
    const tries = await Promise.all(candidates.map((v) => new Promise((r) => setTimeout(() => r({ v, m: render(blocks[v]) }), Math.random() * 20))));
    wins.add(pickSession(tries).v);
  }
  assert.deepEqual([...wins], ['x'], 'the same session every time');
});

test('crashed tries never win; all on the sign-in page: the most code among them; all crashed: none', () => {
  assert.equal(pickSession([{ v: 1, m: render(900, { crashed: true }) }, { v: 2, m: render(100) }]).v, 2);
  assert.equal(pickSession([{ v: 1, m: render(100, { signIn: true }) }, { v: 2, m: render(200, { signIn: true }) }]).v, 2);
  assert.equal(pickSession([{ v: 1, m: render(1, { crashed: true }) }]), null);
});

// A session field's value (climb): picked by rendering only while the page
// stands at the sign-in wall, and then the first candidate past it.
test('past the sign-in wall, no value is picked by rendering, however much code one runs', () => {
  const base = render(400);
  // (Vikunja's token username: 3 ran 107 more blocks in one run; how much
  // depends on what the search typed before.)
  const tries = [{ v: 'Lorem ipsum dolor 1', m: render(410) }, { v: 3, m: render(507) }];
  assert.equal(pickValue(tries, base), null);
});

test('at the sign-in wall, the first candidate in order that gets past it wins, whatever its code', () => {
  const wall = render(100, { signIn: true });
  for (const blocks of [[300, 900], [900, 300], [120, 5000]]) {
    const tries = [{ v: 'a', m: render(blocks[0]) }, { v: 'b', m: render(blocks[1]) }];
    assert.equal(pickValue(tries, wall).v, 'a', `blocks ${blocks}`);
  }
  assert.equal(pickValue([{ v: 'a', m: render(900, { crashed: true }) }, { v: 'b', m: render(200) }], wall).v, 'b', 'a crash never wins');
  assert.equal(pickValue([{ v: 'a', m: render(900, { signIn: true }) }, { v: 'b', m: render(200) }], wall).v, 'b', 'still at the wall: not past it');
  assert.equal(pickValue([{ v: 'a', m: render(900, { signIn: true }) }], wall), null, 'none past the wall');
});
