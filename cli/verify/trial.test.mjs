// Where the old and the new code of a line give something else, worked out in a window that has nothing of the app in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { openGraph } from '../../engine/graph/index.mjs';
import { openReaches } from '../../engine/graph/reaches/index.mjs';
import { HOLD_SCRIPT } from './held.js';
import { found } from './goals.js';
import { Empty, SEARCH, Trial, VALUES, WRITTEN } from './trial.js';

// (a window without the app: here one of node's)
const empty = Object.assign(new Empty(null), { run: async (fn, arg, ms) => { try { return JSON.parse(JSON.stringify(await vm.runInNewContext(`(${fn})(${JSON.stringify(arg)})`, { performance }, { timeout: ms }))); } catch { return null; } } });
const trial = async (was, now, around = (c) => `const out = ${c};`) => { const text = (c) => `export function f(p, list, n, a, b) {\n  ${around(c)}\n}\n`; return Trial.of((await openReaches(await openGraph([{ path: 'a.js', text: text(was) }]))).changed('a.js', 2, text(now)).formula); };
/** The first place where they part, as text; how many were tried when none was found; null when nobody can say. */
const parts = async (was, now, met, around) => { const t = await trial(was, now, around), r = t && await t.run(empty, (x) => met[x.code] ?? []); return r && (r.ways.length ? r.ways[0].map((w) => `${w.node.code} is ${w.code}`).join(', ') || 'there now' : r.all ? 'nowhere' : 'none found'); };

test('two versions of an expression: the values for which they give something else', async () => {
  // the border itself is the one place where < and <= part
  assert.equal(await parts('n < 9', 'n <= 9', { n: ['0'] }), 'n is 9');
  assert.equal(await parts('n < 9', 'n <= 9', { n: ['0', '9'] }), 'there now');
  // two values that have to be others together
  assert.equal(await parts("a === 'in' && n > 5", "a === 'in' && n > 50", { a: ['"out"'], n: ['0'] }), 'a is "in", n is 6');
  // what is calculated, a text that is put together, a function of the language, a list and what is in it
  assert.equal(await parts('a * 3 + b', 'a * 2 + b', { a: ['0'], b: ['4'] }), 'a is 3');
  assert.equal(await parts("`${n} ${n === 1 ? 'note' : 'notes'}`", "`${n} ${n <= 1 ? 'note' : 'notes'}`", { n: ['3'] }), 'n is 0');
  assert.equal(await parts('Math.ceil(p.pieces / 25)', 'Math.floor(p.pieces / 25)', { 'p.pieces': ['25'] }), 'p.pieces is 26');
  assert.equal(await parts('list[0].length', '(list.length > 3 ? 0 : list[0].length)', { list: ['[[1],[2]]'] }), 'list is [[1],[2],[1],[2]]');
  // of a condition only whether it holds counts
  assert.equal(await parts('a && b', 'b && a', { a: ['1'], b: ['"x"'] }, (c) => `if (${c}) go();`), 'none found');
});

test('the same for everything tried is not the same for everything there is', async () => {
  assert.equal(await parts('n * 2', 'n + n', { n: ['0', '7'] }), 'none found');
  assert.equal(await parts('a && b', 'b && a', { a: ['true'], b: ['false'] }), 'nowhere');
  // no difference is made of what cannot be told apart: NaN, two lists of the same
  assert.equal(await parts('[n, Number(a)]', '[n, parseFloat(a)]', { n: ['1'], a: ['"x"'] }), 'a is ""');
  assert.equal(await parts('list.slice(0)', 'list.concat()', { list: ['[1,{a:NaN}]'] }), 'none found');
});

test('whether what was tried is enough to go by: each thing had more than one value, and whatever is asked came out both ways', async () => {
  const of = async (was, now, met) => { const r = await (await trial(was, now)).run(empty, (x) => met[x.code] ?? []); return { apart: r.ways[0]?.map((w) => `${w.node.code} is ${w.code}`) ?? null, one: r.one.map((n) => n.code), asked: r.asked.map((x) => `${x.text} ${x.is}`), from: Object.fromEntries(r.values.map((v) => [v.node.code, Object.fromEntries(v.tried)])) }; };
  // a text that was always empty, and code that no longer reads it
  assert.deepEqual((await of("[p.q].concat('')", "[''].concat('')", { 'p.q': ['""'] })).apart, ['p.q is "  "']);
  // a border far off, written in one of the two; what is half; a number there is compared with; how long a list is
  assert.deepEqual((await of('n === 1000003 ? 1 : 0', '0', { n: ['5'] })).apart, ['n is 1000003']);
  assert.deepEqual((await of('Math.round(n)', 'Math.floor(n)', { n: ['5'] })).apart, ['n is 0.5']);
  assert.deepEqual((await of('a < b', 'a <= b', { a: ['5'], b: ['70'] })).apart, ['a is 70']);
  assert.deepEqual((await of('list.length > 9 ? list[0] : 0', 'list.length > 10 ? list[0] : 0', { list: ['[1]'] })).apart, ['list is [1,1,1,1,1,1,1,1,1,1]']);
  // an entry of a thing in a list
  assert.deepEqual((await of('list.filter((t) => t.done).length', 'list.length', { list: ['[{"id":1,"done":true}]'] })).apart, ['list is [{"id":1,"done":false}]']);
  const same = await of('n > 3 ? a : b', '!(n > 3) ? b : a', { n: ['5'], a: ['1'], b: ['2'] });
  assert.deepEqual([same.apart, same.one, same.asked, same.from.n['5'], same.from.n['3'], same.from.n['5.5']], [null, [], [], 'met', 'code', 'near']);
  // what is no number is neither above nor below: with it the two part, and with nothing else
  assert.deepEqual((await of('n > 3 ? 1 : 2', 'n <= 3 ? 2 : 1', { n: ['5'] })).apart, ['n is NaN']);
  // a day is only what it was seen to be; and what never comes out the other way is named
  assert.deepEqual((await of('p.day.getTime() + 1', '1 + p.day.getTime()', { 'p.day': ['new Date(5)'] })).one, ['p.day']);
  assert.deepEqual((await of('typeof n === "object" ? 1 : n', 'typeof n !== "object" ? n : 1', { n: ['5'] })).asked, ['typeof n === "object" true', 'typeof n !== "object" false']);
});

// Each of these was once taken for the same: a comparison of values threw away what is another there.
test('two expressions are settled as the same only when no more than their words differ', async () => {
  const met = { a: ['1', '2'], b: ['3', '4'], p: ['{x:1}', '{x:2}'], list: ['[1,2]', '[]'], n: ['new Date(5)', 'new Date(7)'], 'p.all': ['[{x:1}]', '[]'] };
  const of = async (was, now) => { const t = await trial(was, now), r = t && await t.run(empty, (x) => met[x.code] ?? []); assert.ok(r, `${was} | ${now} was not run`); const f = found(r); return f.at ? 'another' : f.settled ? 'settled' : f.lacks; };
  const copy = 'nobody knows whether it matters that one gives a thing itself and the other a copy of it', sign = 'nobody knows whether it matters that a 0 has a sign', here = 'nobody knows which language and time zone somebody has', own = 'nobody knows what a thing of a class of its own is';
  for (const [was, now, is] of [
    // the thing itself or a copy, alone and within another; empty places
    ['list', '[...list]', copy], ['[p, p]', '[p, { ...p }]', copy], ['[p, a]', '[{ ...p }, a]', copy], ['Array(a)', '[...Array(a)]', 'another'],
    // no number, the sign of a 0, nothing under a key, the order of keys, no prototype, what it fails with
    ['Number(b)', "Number(a > 1 ? 'x' : b)", 'another'], ['a - b', '-(b - a)', sign], ['({ a, b: undefined })', '({ a })', 'another'], ['({ a, b })', '({ b, a })', 'another'], ['({ ...p })', '({ __proto__: null, ...p })', 'another'], ["JSON.parse(a > 1 ? '1' : '')", "JSON.parse(a > 1 ? '1' : '(')", 'another'],
    // what is no plain data
    ['RegExp(a)', "RegExp(a, 'i')", 'another'], ['list.values()', 'list.entries()', own], ['new String(a)', 'new String(a + 0)', own],
    // the language and the zone of whoever looks
    ['a.toLocaleString()', "a.toLocaleString('en-US')", here], ['`${n}`', 'n.toString()', here], ['new Date(a, 1).getTime()', 'new Date(a, 1, 1).getTime()', here], ['n.getHours()', 'new Date(n.getTime()).getHours()', here],
    // which thing it is, where what was given stands there in copies
    ['[list.includes(p)]', '[list.indexOf(p) > 0]', 'nobody knows which of the things somebody has are one and the same'], ['p.all.map((x) => x)', '[...new Set(p.all)]', 'nobody knows which of the things somebody has are one and the same'],
  ]) { const got = await of(was, now); assert.ok(got.startsWith(is), `${was} | ${now}: ${got}`); }
  // A part that is read and gave nothing in every try: the tries say nothing of it. By a name the code says, for that name.
  for (const [was, now, is] of [
    ['p.all.map((x) => ({ x: x.x, note: x.note }))', 'p.all.map((x) => ({ x: x.x, note: x.notes }))', '`x.note` never gave anything and `x.notes` never gave anything'],
    ['JSON.parse(`{"n":${a}}`).note', 'JSON.parse(`{"n":${a}}`).notes', '`JSON.parse(`{"n":${a}}`).note` never gave anything'], ["p.all.map((x) => ['x', 'note'].map((k) => x[k]))", "p.all.map((x) => ['x', 'notes'].map((k) => x[k]))", '`x[k]` never gave anything for "note"'],
  ]) { const got = await of(was, now); assert.ok(got.startsWith(is), `${was} | ${now}: ${got}`); }
  // A value that was nothing in every try; and each key that is put together by itself, however it is asked for.
  Object.assign(met, { 'p.price': ['undefined', 'null'], 'p.all': ['[{btn_s:1}]', '[{btn_s:2}]'] });
  for (const [was, now, is] of [
    ['Math.ceil(p.price)', 'Math.floor(p.price)', '`p.price` never gave anything'],
    ...['x["btn_" + k]', 'x[`btn_${k}`]', 'x?.["btn_" + k]', '(x["btn_" + k] ? 1 : 0)', '(x["btn_" + k] ?? 0)', '(x["btn_" + k] || 0)'].map((x) => [`p.all.map((x) => ['s', 'm'].map((k) => ${x}))`, `p.all.map((x) => ['s', 'm'].map((k) => ${x.replace('+ k', "+ (k === 'm' ? 'md' : k)").replace('${k}', "${k === 'm' ? 'md' : k}")}))`, `\`${x.replace(/^\((.*?\]).*$/, '$1')}\` never gave anything for "btn_m"`]),
  ]) { const got = await of(was, now); assert.ok(got.startsWith(is), `${was} | ${now}: ${got}`); }
  met['p.all'] = ['[{x:1}]', '[]'];
  // Other words for the same: that stays settled.
  for (const [was, now] of [['a + b', 'b + a'], ['a > 1 ? p : b', '!(a > 1) ? b : p'], ['list.map((x) => x * 2)', 'list.map((y) => 2 * y)'], ['`${a} of ${b}`', "a + ' of ' + b"], ['({ ...p, a })', '({ x: p.x, a })'], ['list.slice(0)', '[...list]'], ['n.getTime() + 1', '1 + n.getTime()'], ['({ list, a })', '({ list: list, a: a * 1 })'], ['new Date(a)', 'new Date(a * 1)'], ['list.filter((x) => x === 1)', 'list.filter((x) => !(x !== 1))'], ['p.all.map((q) => q.x + a)', 'p.all.map((q) => a + q.x)']]) assert.equal(await of(was, now), 'settled', now);
});

test('an input somebody named is run like every other: only what it shows counts, and data is all it can be', async () => {
  const { apart } = await import('./ai.js'), t = await trial("a.normalize('NFC') === b", 'a === b'), met = { a: ['"x"'], b: ['"y"'] }, run = (named) => t.run(empty, (x) => met[x.code], named);
  assert.deepEqual([(await run()).ways, t.said], [[], { was: "a.normalize('NFC') === b", now: 'a === b' }]);
  const asked = [], say = (inputs) => ({ name: 'fake', call: async (r) => { asked.push(r.user); return { data: { inputs } }; } }), of = (inputs) => apart(say(inputs), { change: { diff: 'D' }, places: [{ ...t.said, reads: [{ code: 'a', seen: ['"x"'] }, { code: 'b', seen: ['"y"'] }] }] });
  const [l] = await of([{ place: 1, values: [{ name: 'a', json: '"e\\u0301"' }, { name: 'b', json: '"\\u00e9"' }] }, { place: 1, values: [{ name: 'a', json: 'alert(1)' }, { name: 'zz', json: '1' }] }, { place: 7, values: [] }]);
  assert.deepEqual(l, [{ a: '"e\u0301"', b: '"\u00e9"' }]); assert.match(asked[0], /place 1\n {2}base: a\.normalize\('NFC'\) === b\n {2}head: a === b\n {2}reads a, seen as "x"/);
  assert.deepEqual((await run(l)).ways[0].map((w) => w.node.code), ['a', 'b']);
  // named, and no difference: the word of whoever named it is worth nothing
  const no = await run([{ a: '"q"' }]); assert.deepEqual([no.ways, Object.fromEntries(no.values[0].tried)['"q"']], [[], 'named']);
});

test('the code of the project is worked out with nothing in reach but the language', async () => {
  const pair = (was, now) => { const f = (c, name) => ({ code: ['', 0, c, 1], constants: [], reads: [name ? { name } : { code: 'n' }, { code: 'a' }] }); return { was: f(was[0], was[1]), now: f(now[0], now[1]) }; };
  // what a window has and the language has not is no formula at all, and stands for nothing should it get there all the same
  assert.equal(Trial.of(pair(['.max(', 'localStorage'], ['.min(', 'localStorage'])), null);
  const run = (was, now) => empty.run(SEARCH, { was, now, test: false, names: {}, met: [['1']], constants: [], language: ['undefined', 'Math'], values: String(VALUES), local: [], until: 1000 }, 2000);
  assert.deepEqual((await run('typeof performance + typeof globalThis + typeof Function', '"undefined".repeat(3)')).ways, []);
  assert.deepEqual((await run('typeof Math', '"object"')).ways, []);
});

test('what nobody can work out is not worked out', async () => {
  assert.equal(await parts('a + 1', 'a + 2', {}), null);          // never seen
  assert.equal(await parts('a + 1', 'a + 2', { a: [null] }), null);   // nothing that can be written down
  assert.equal(await parts('n * 2', 'a * 2', { n: ['1'], a: ['1'] }), null);   // each reads another thing: they may be one by two names
  assert.equal(await parts("'x'.repeat(n * 1e8).length > 1", "'x'.repeat(n * 1e8).length > 2", { n: ['0'] }) !== undefined, true);   // it ends
});

test('the page keeps every value of what is asked for as a whole, until somebody looks', () => {
  const page = vm.createContext({ Node: class {}, Event: class {} });
  vm.runInContext(`globalThis.window = globalThis; ${HOLD_SCRIPT({ cuts: [0, 1], words: [], values: [] })}; globalThis.rows = [{ n: 1 }, { n: 2, on: [3] }, { n: 1 }, { f: () => 1 }];`, page);
  vm.runInContext("for (const r of rows) if (__wrkrHold.ask('a.js 1', { 'whole r': () => r, r: () => r.n }, ['whole r'])) __wrkrHold.got(__wrkrHold.read())", page);
  const look = () => JSON.parse(vm.runInContext('JSON.stringify(__wrkrHold.look())', page));
  const { whole, told } = look();
  assert.deepEqual([whole, told.map(([k]) => k)], [[['whole r', ['{["n"]:1}', '{["n"]:2,["on"]:[3]}', null]]], ['r']]);
  assert.deepEqual(look().whole, []);
  // what the browser would not read where it stood is read when somebody looks, and goes on being so
  vm.runInContext("globalThis.box = { n: 1 }; if (__wrkrHold.ask('a.js 2', { 'whole n': () => box.n }, [], ['whole n'])) __wrkrHold.got([], ['whole n'])", page);
  const rest = () => { vm.runInContext('__wrkrHold.now(__wrkrHold.again())', page); return look().whole; };
  assert.deepEqual(rest(), [['whole n', ['1']]]);
  vm.runInContext('box.n = 2', page); assert.deepEqual(rest(), [['whole n', ['2']]]);
  vm.runInContext("__wrkrHold.now([], ['whole n'])", page); assert.deepEqual(rest(), []);
});

test('a value as code that makes the same one again, or none', () => {
  class Own { constructor() { this.a = 1; } }
  const of = (v, most = 50) => WRITTEN(v, most), back = (v) => (0, eval)(`(${of(v)})`);   // eslint-disable-line no-eval
  for (const v of [1, -0, NaN, 'a "b"\n', null, undefined, true, 12n, [1, , 3], [1, , ], [, ], { a: { 'b-c': [new Date(5)] }, ['__proto__']: 1 }, new Map([['a', new Set([1])]])]) assert.deepEqual(back(v), v);   // eslint-disable-line no-sparse-arrays
  // a copy that would not have all of it is no copy
  const one = { x: 1 }, bare = Object.create(null); bare.a = 1; assert.equal(Object.getPrototypeOf(back(bare)), null);
  for (const v of [/b/.exec('ab'), Object.defineProperty({ a: 1 }, 'max', { value: 1 }), { a: 1, [Symbol('s')]: 1 }, { get a() { return 1; } }, Object.create({ a: 1 }), class extends Array { get first() { return 1; } }.from([1]), [one, one], { a: one, b: [one] }, Object.assign(new Date(5), { a: 1 }), Object.assign(new Map(), { a: 1 })]) assert.equal(of(v), null);
  const round = {}; round.on = round;
  for (const v of [() => 1, new Own(), { a: new Own() }, round, Symbol('a')]) assert.equal(of(v), null);
  assert.equal(of([1, 2, 3, 4], 3), null);
});
