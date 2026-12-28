// What is another each time by itself, and what the change made: from the runs of two versions, without a browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Known, against, wrongs } from './versus.js';

const t = (l) => l.map((x) => x.t);
const of = (B, H) => { const r = against(B, H); return { base: t(r.base), head: t(r.head), order: r.order && [t(r.order.base), t(r.order.head)], open: r.open.map((x) => [x.was, x.now]), varies: r.varies.map((x) => [x.was, x.now]) }; };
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

test('versus: a list that both versions write to grows under both: that is no difference, a word none of the runs of the old one had is', () => {
  // (who came first had one entry less; the second time they went the other way round)
  const list = (n, like) => ['Articles', `${n} articles`, ...Array.from({ length: n }, (_, i) => (i % 3 ? `Sample ${like}` : `Best ${like}`)), 'End'], were = [list(3, '0 likes'), list(6, '0 likes')];
  const same = of(were, [list(4, '0 likes'), list(5, '0 likes')]);
  assert.deepEqual([same.base, same.head, same.order, same.open, same.varies.length], [[], [], null, [], 1]);
  const other = of(were, [list(4, '0 like'), list(5, '0 like')]);
  assert.deepEqual([[...new Set(other.head)], [...new Set(other.base)]], [['Best 0 like', 'Sample 0 like'], ['Best 0 likes', 'Sample 0 likes']]);
  // the same in each run, whatever it is: both were given it
  assert.deepEqual(of([['Order 1'], ['Order 2']], [['Order 1'], ['Order 2']]), none);
  assert.deepEqual(of([['a', 'b', 'c'], ['c', 'a', 'b']], [['a', 'b', 'c'], ['c', 'a', 'b']]), none);
});

test('versus: one more of what varies is a difference, and the words of a line that varies are held against each other', () => {
  const r = of([['Top', '10:01', 'End'], ['Top', '10:02', 'End']], [['Top', '10:03', 'Seen 7', 'End'], ['Top', '10:04', 'Seen 8', 'End']]);
  assert.deepEqual(r.head, ['10:03', 'Seen 7']);
  assert.deepEqual(of([['Top', 'End'], ['Top', 'End']], [['Top', 'Seen 7', 'End'], ['Top', 'Seen 8', 'End']]).head, ['Seen 7']);
  assert.deepEqual(of([['It is 1 of 5'], ['It is 2 of 5']], [['It is 3 of 5'], ['It is 4 of 5']]).varies.length, 1);
  assert.deepEqual(of([['It is 1 of 5'], ['It is 2 of 5']], [['It is 3 of 6'], ['It is 4 of 6']]).head, ['It is 3 of 6']);
});

test('versus: what went wrong counts when it does each time, whatever word in it is another; and never without a word', () => {
  assert.deepEqual(wrongs([[], []], [['Error: a'], ['Error: a']]), { sure: ['Error: a'], open: [] });
  assert.deepEqual(wrongs([['Error: a'], []], [['Error: a'], ['Error: a']]), { sure: [], open: [] });
  assert.deepEqual(wrongs([[], []], [['no order 7'], ['no order 8']]).sure, ['no order 7']);
  assert.deepEqual(wrongs([['no order 5'], ['no order 6']], [['no order 7'], ['no order 8']]), { sure: [], open: [{ was: ['no order 5', 'no order 6'], now: ['no order 7', 'no order 8'] }] });
  // something else that went wrong before, each time the same, explains nothing
  const icon = 'GET /favicon.ico 404', orders = [['GET /api/orders?t=1 404'], ['GET /api/orders?t=2 404']];
  assert.deepEqual(wrongs([[icon], [icon]], orders), { sure: ['GET /api/orders?t=1 404'], open: [] });
  assert.deepEqual(wrongs([[icon], [icon]], orders.map((l) => [icon, ...l])), { sure: ['GET /api/orders?t=1 404'], open: [] });
  assert.deepEqual(wrongs([['Cannot read a'], ['Cannot read a']], [['Cannot read b1'], ['Cannot read b2']]).sure, ['Cannot read b1']);
  assert.deepEqual(wrongs([[], []], [[], ['Error: a']]), { sure: [], open: [{ was: ['never'], now: ['Error: a (1 of 2 times)'] }] });
  assert.deepEqual(wrongs([['x']], [['x', 'x']], true).sure, ['x']); assert.deepEqual(wrongs([['x']], [['x', 'x']]).sure, []);
});

test('versus: what was seen to be another by itself at a place, in either version, is never a difference there again, and is said; beside it nothing is hidden', () => {
  const k = new Known(), where = ['#top', '#clock'], at = (_, i) => where[i], one = (b, h) => against([b], [h], (side, i) => k.has(where[i], (side ? h : b)[i])), moved = (r) => r.varies.map((x) => [x.was, x.now, !!x.one]);
  k.learn(0, [['Hi', 'It is 1'], ['Hi', 'It is 2']], at);
  const only = one(['Hi', 'It is 3'], ['Hi', 'It is 4']);
  assert.deepEqual([only.base, only.head, moved(only)], [[], [], [[['It is 3'], ['It is 4'], true]]]);   // (only the old version was seen to do it)
  k.learn(1, [['Hi', 'It is 5'], ['Hi', 'It is 6']], at);
  const both = one(['Hi', 'It is 3'], ['Hi', 'It is NaN']);
  assert.deepEqual([both.base, both.head, moved(both)], [[], [], [[['It is 3'], ['It is NaN'], false]]]);
  const beside = one(['Hi', 'It is 3'], ['Ho', 'It is 4']);
  assert.deepEqual([t(beside.base), t(beside.head), moved(beside)], [['Hi'], ['Ho'], [[['It is 3'], ['It is 4'], false]]]);
  const line = one(['Hi'], ['Hi', 'It is 4']); assert.deepEqual([line.head, moved(line)], [[], [[[], ['It is 4'], false]]]);
  // a few rounds in which it stood still say nothing
  const still = against([['Hi', 'It is 3'], ['Hi', 'It is 3']], [['Hi', 'It is 4'], ['Hi', 'It is 4']], (side, i) => k.has(where[i], '')); assert.deepEqual([still.base, still.head, still.varies.length], [[], [], 1]);
  // where nothing was seen to vary it is what it is
  assert.deepEqual(of([['Hi', 'Total 9'], ['Hi', 'Total 9']], [['Hi', 'Total NaN'], ['Hi', 'Total NaN']]).head, ['Total NaN']);
  // a list that changes its order
  const l = new Known(), rows = ['#a', '#b', '#c']; for (const side of [0, 1]) l.learn(side, [['Ann', 'Bob', 'Cid'], ['Cid', 'Bob', 'Ann']], (_, i) => rows[i]);
  const r = against([['Ann', 'Cid', 'Bob']], [['Bob', 'Ann', 'Cid']], (side, i, order) => l.has(rows[i], '', order)); assert.deepEqual([r.order, r.varies.length], [null, 1]);
  // where one came and went the others move up: then the way through the page does not tell which is which, and what it says does
  const m = new Known(), way = (_, i) => `main > p:nth(${i})`, asks = (b, h) => against([b], [h], (side, i) => m.has(way(0, i), (side ? h : b)[i])); m.learn(0, [['Late', 'Total 9'], ['Total 9']], way);
  const sum = asks(['Total 9'], ['Total 8']); assert.deepEqual([t(sum.base), t(sum.head)], [['Total 9'], ['Total 8']]);
  const lost = asks(['Late', 'Total 9'], ['Total 9']); assert.deepEqual([lost.base, lost.varies.map((x) => x.was)], [[], [['Late']]]);
});
