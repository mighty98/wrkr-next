// What is another each time by itself, and what the change made: from the runs of two versions, without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Known, against, itself, wrongs } from './versus.js';

const t = (l) => l.map((x) => x.t);
const of = (B, H) => { const r = against(itself(B), itself(H)); return { base: t(r.base), head: t(r.head), order: r.order && [t(r.order.base), t(r.order.head)], open: r.open.map((x) => [x.was, x.now]), varies: r.varies.map((x) => [x.was, x.now]) }; };
const none = { base: [], head: [], order: null, open: [], varies: [] };

test('versus: the order of what is said is part of it', () => {
  assert.deepEqual(of([['Ann', 'Bob', 'Cid']], [['Ann', 'Bob', 'Cid']]), none);
  assert.deepEqual(of([['Top', 'Ann', 'Bob', 'Cid', 'End']], [['Top', 'Cid', 'Bob', 'Ann', 'End']]), { ...none, order: [['Ann', 'Bob', 'Cid'], ['Cid', 'Bob', 'Ann']] });
  assert.deepEqual(of([['Price', '10', 'Tax', '2']], [['Price', '2', 'Tax', '10']]).order, [['10', 'Tax', '2'], ['2', 'Tax', '10']]);
  // one more in between moves nothing
  assert.deepEqual(of([['x', 'y', 'x']], [['x', 'y']]), { ...none, base: ['x'] });
  assert.deepEqual(of([['x', 'y', 'x']], [['y', 'x']]), { ...none, base: ['x'] });
  assert.deepEqual(of([['a', 'b', 'c']], [['c', 'n', 'a', 'b']]), { ...none, head: ['n'], order: [['a', 'b', 'c'], ['c', 'a', 'b']] });
});

test('versus: a list that comes in another order each time by itself is no difference, and what is new in it is one', () => {
  const some = [['Top', 'Ann', 'Bob', 'Cid', 'End'], ['Top', 'Cid', 'Ann', 'Bob', 'End']], other = [['Top', 'Bob', 'Cid', 'Ann', 'End'], ['Top', 'Ann', 'Cid', 'Bob', 'End']];
  const r = of(some, other);
  assert.deepEqual([r.base, r.head, r.order, r.open], [[], [], null, []]); assert.equal(r.varies.length, 1);
  assert.deepEqual(of(some, other.map((l) => l.map((x) => (x === 'Bob' ? 'Rob' : x)))).head, ['Rob']);
  // only the old version does it: the new one may be the same or not
  const o = of(some, [some[0], some[0]]);
  assert.deepEqual([o.base, o.head, o.order, o.open.length], [[], [], null, 1]);
  assert.deepEqual(of(some, [['Top', 'Zoe', 'End'], ['Top', 'Zoe', 'End']]).head, ['Zoe']);
});

test('versus: what varies in both explains only what lies there', () => {
  // a clock of the server: another one each time in both
  const clock = of([['It is 10:01'], ['It is 10:02']], [['It is 10:03'], ['It is 10:04']]);
  assert.deepEqual(clock, { ...none, varies: [[['It is 10:01', 'It is 10:02'], ['It is 10:03', 'It is 10:04']]] });
  // from here that is the same case: it is no alarm, and what each showed is said
  assert.deepEqual(of([['Order 1000'], ['Order 1001']], [['Order undefined-1'], ['Order undefined-2']]).varies, [[['Order 1000', 'Order 1001'], ['Order undefined-1', 'Order undefined-2']]]);
  // the same word every time, that never came before
  for (const x of ['NaN', 'undefined', '0']) assert.deepEqual(of([['Order 1000'], ['Order 1001']], [[`Order ${x}`], [`Order ${x}`]]), { ...none, base: ['Order 1000'], head: [`Order ${x}`] });
  assert.deepEqual(of([['Order NaN'], ['Order NaN']], [['Order 1000'], ['Order 1001']]).head, ['Order 1000']);
  // beside what varies
  assert.deepEqual(of([['Order 1000 of 5'], ['Order 1001 of 5']], [['Order 1002 of 6'], ['Order 1003 of 6']]).head, ['Order 1002 of 6']);
  assert.deepEqual(of([['Order 1000', '1 thing'], ['Order 1001', '1 thing']], [['Order 1002', '2 things'], ['Order 1003', '2 things']]).head, ['2 things']);
});

test('versus: what lies between is open, with what was seen each time', () => {
  assert.deepEqual(of([['2 left'], ['2 left']], [['2 left'], ['3 left']]).open, [[['2 left'], ['2 left', '3 left']]]);
  assert.deepEqual(of([['a', 'b'], ['a', 'b']], [['a', 'late', 'b'], ['a', 'b']]).open, [[[''], ['late', '']]]);
  assert.deepEqual(of([['1', 'b'], ['2', 'b'], ['1', 'b']], [['1', 'b'], ['1', 'b'], ['1', 'b']]).open, [[['1', '2'], ['1']]]);
});

test('versus: what went wrong counts when it does each time, whatever word in it is another; and never without a word', () => {
  assert.deepEqual(wrongs([[], []], [['Error: a'], ['Error: a']]), { sure: ['Error: a'], open: [] });
  assert.deepEqual(wrongs([['Error: a'], []], [['Error: a'], ['Error: a']]), { sure: [], open: [] });
  assert.deepEqual(wrongs([[], []], [['no order 7'], ['no order 8']]).sure, ['no order 7']);
  assert.deepEqual(wrongs([['no order 5'], ['no order 6']], [['no order 7'], ['no order 8']]).sure, []);
  assert.deepEqual(wrongs([[], []], [[], ['Error: a']]), { sure: [], open: [{ was: ['never'], now: ['Error: a (1 of 2 times)'] }] });
  assert.deepEqual(wrongs([['x']], [['x', 'x']], true).sure, ['x']); assert.deepEqual(wrongs([['x']], [['x', 'x']]).sure, []);
});

test('versus: what was seen to vary at a place is known there the next time, in both versions, and nowhere else', () => {
  const k = new Known(), at = (l) => (run, i) => (typeof run === 'number' && i !== undefined ? l[i] : l[run]), where = ['#top', '#clock'], one = (side, lines, place = where) => itself([lines], k.of(side, (i) => place[i]));
  k.learn(0, itself([['Hi', 'It is 1'], ['Hi', 'It is 2']]), at(where));
  const only = against(one(0, ['Hi', 'It is 3']), one(1, ['Hi', 'It is 4']));
  assert.deepEqual([t(only.base), t(only.head)], [['It is 3'], ['It is 4']]);   // (the new version was not seen to do it)
  k.learn(1, itself([['Hi', 'It is 5'], ['Hi', 'It is 6']]), at(where));
  const both = against(one(0, ['Hi', 'It is 3']), one(1, ['Hi', 'It is 4']));
  assert.deepEqual([both.base, both.head, both.varies.length], [[], [], 1]);
  const beside = against(one(0, ['It is 3', 'It is 3']), one(1, ['It is 4', 'It is 4']));
  assert.deepEqual([t(beside.base), t(beside.head)], [['It is 3'], ['It is 4']]);
});
