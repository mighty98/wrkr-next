// lockstep: the same order of learning whichever render finishes first:
//   node --test engine/state/lockstep.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lockstep } from './lockstep.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Three items, two asks each; each "render" takes a random time. What the
// items learn, and what each round's renders were started with, is logged.
async function run(seed) {
  let x = seed;
  const rand = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const known = [];
  const log = [];
  await lockstep(['a', 'b', 'c'], async (item, ask) => {
    for (const step of [1, 2]) {
      const v = await ask(() => { log.push(`start ${item}${step} knowing ${known.join(',')}`); return sleep(rand() * 30).then(() => `${item}${step}`); });
      known.push(v);
      if (item === 'b' && step === 1) await sleep(rand() * 20); // (work an item does alone)
    }
  });
  return { known, log };
}

test('what items learn and the worlds they render are the same whichever render finishes first', async () => {
  const runs = await Promise.all([1, 2, 3, 4, 5].map(run));
  for (const r of runs.slice(1)) assert.deepEqual(r, runs[0]);
  assert.deepEqual(runs[0].known, ['a1', 'b1', 'c1', 'a2', 'b2', 'c2']);
  assert.deepEqual(runs[0].log, ['start a1 knowing ', 'start b1 knowing ', 'start c1 knowing ', 'start a2 knowing a1,b1,c1', 'start b2 knowing a1,b1,c1', 'start c2 knowing a1,b1,c1']);
});

test('a round starts its renders together, and an item that ends early or throws leaves the rest going', async () => {
  let running = 0, most = 0;
  const seen = [];
  await assert.rejects(lockstep([3, 1, 2], async (n, ask) => {
    for (let i = 0; i < n; i++) {
      await ask(async () => { running++; most = Math.max(most, running); await sleep(5); running--; });
      seen.push(n);
    }
    if (n === 1) throw new Error('one');
  }), /one/);
  assert.equal(most, 3);
  assert.deepEqual(seen, [3, 1, 2, 3, 2, 3]);
});

test('a render that fails is the asking item\'s error, in its turn', async () => {
  const got = [];
  await lockstep(['ok', 'bad'], async (item, ask) => {
    try { got.push(await ask(() => (item === 'bad' ? Promise.reject(new Error('render failed')) : 'fine'))); } catch (e) { got.push(e.message); }
  });
  assert.deepEqual(got, ['fine', 'render failed']);
});
