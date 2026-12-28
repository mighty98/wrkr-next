// What can be done on a page, as the steps a person takes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { openGraph } from '../../engine/graph/index.mjs';
import { openReaches } from '../../engine/graph/reaches/index.mjs';
import { found, pursue, stepsOf } from './goals.js';
import { Empty, Trial, WRITTEN, wholeOf } from './trial.js';
import { answerText } from './answers.js';
import { forkOf } from './forks.js';
import { keyOf } from './wish.js';

// (a window without the app: here one of node's)
const blank = Object.assign(new Empty(null), { run: async (fn, arg, ms) => JSON.parse(JSON.stringify(await vm.runInNewContext(`(${fn})(${JSON.stringify(arg)})`, { performance, setTimeout }, { timeout: ms }))) });

/** Everything is counted, and can be proven. */
const COUNTS = { watch() {}, tells: () => ({ ways: [true, false] }) };
const ear = (event, from, to = from) => ({ event, at: `src/a.js:${from}:4`, to });

test('a form is its fields and its button: what stands in it stays, what is empty is filled in when it is sent', () => {
  const form = { path: 'form', submit: { path: 'form > button', text: 'Send' }, fields: [{ path: '#a', id: 'a', name: 'amount', label: 'Amount', type: 'number', value: '40' }, { path: '#n', id: 'n', name: 'note', label: 'Note', type: 'text', value: '' }, { path: '#ok', name: 'ok', type: 'checkbox', checked: true }] };
  const steps = stepsOf([{ kind: 'form', id: 'form|first', path: 'form', form, text: 'Send', values: { '#a': '7', '#n': 'Sample note', '#ok': true }, ears: [ear('submit', 5, 9)] }, { kind: 'form', id: 'form left empty', about: 'left empty', form, values: {}, ears: [] }], () => ['x']);
  assert.deepEqual(steps.map((s) => [s.id, s.kind]), [['send form', 'press'], ['fill #a', 'type'], ['fill #n', 'type'], ['click #ok', 'toggle']]);
  const [send, amount] = steps;
  assert.deepEqual(send.at, [{ path: 'src/a.js', from: 5, to: 9 }]); assert.deepEqual(send.fills, [['fill #n', 'Sample note']]);
  assert.deepEqual(send.act().values, { '#a': undefined, '#n': 'Sample note', '#ok': undefined });
  assert.deepEqual([amount.at, amount.reads, amount.names, amount.now], [[], send.at, ['a', 'amount', 'Amount'], '40']);
  const a = amount.act(12); assert.deepEqual([a.kind, a.path, a.value, a.enter], ['fill', '#a', '12', undefined]);
});

test('a field that hears keys is typed in, and Enter is a step of its own', () => {
  const steps = stepsOf([{ kind: 'type', id: 't', path: '#q', text: 'Search', meta: { type: 'text' }, now: '', value: 'Sample', ears: [ear('input', 3), ear('keydown', 8, 10)] }, { kind: 'type', id: 'u', path: '#q', text: 'Search', about: 'again', value: 'again', ears: [] }, { kind: 'back', id: 'back' }], () => ['x']);
  assert.deepEqual(steps.map((s) => [s.id, s.at.length]), [['fill #q', 2], ['enter #q', 1]]);
  assert.equal(steps[1].act().enter, true);
});

test('a changed line that gave the same: on to a value where old and new part, or it is said that none was found', async () => {
  const go = async (was, now, ask = null, late = false) => {
    const code = `const s = { n: 2 };\nexport function count(v) {\n  s.n = Number(v);\n}\nexport function pay() {\n  s.price = ${was};\n}\ndocument.getElementById('count').addEventListener('input', count);\ndocument.getElementById('pay').addEventListener('click', pay);\n`;
    const reach = await openReaches(await openGraph([{ path: 'a.js', text: code }])), s = { n: 2 }, done = [], asks = [new Map(), new Map()], had = new Map(); let ran = 0, just = false;
    const value = (n) => new Function('s', `return (${n.code})`)(s), questions = asks.map((m) => ({ ...COUNTS, add: (l) => { for (const n of l) m.set(n.whole ? wholeOf(n) : keyOf(n), n); } }));   // eslint-disable-line no-new-func
    const told = (m) => [...m].filter(([k]) => !k.startsWith('whole ')).map(([k, n]) => [k, value(n), true]);
    const list = [{ kind: 'type', id: 't', path: '#n', text: 'Count', meta: { type: 'number' }, now: '', value: '7', ears: [ear('input', 2, 4)].map((e) => ({ ...e, at: 'a.js:2:1' })) }, { kind: 'click', id: 'p', path: '#pay', text: 'Pay', ears: [{ event: 'click', at: 'a.js:5:1', to: 7 }] }];
    const run = await pursue([{ path: 'a.js', line: 6 }], { reach, questions: questions[0], samples: () => ['7'], changed: { questions: questions[1], ask, at: ({ path, line }) => reach.changed(path, line, code.replace(was, now)), empty: blank }, walker: {
      list: () => list, told: () => told(asks[0]), toldNow: () => told(asks[1]), left: () => !late && done.length < 50, most: 50, other: async () => null, near: () => [], loaded: () => true, met: () => null, shown: () => false,
      ran: () => ran, just: () => just, whole: (k) => [...had.get(k) ?? []],
      perform: async (a) => { done.push(a.value ?? a.text); just = a.kind === 'click'; if (a.value !== undefined) s.n = Number(a.value); else { ran++; for (const [k, n] of asks[0]) if (k.startsWith('whole ')) (had.get(k) ?? had.set(k, new Set()).get(k)).add(WRITTEN(value(n), 50)); } return true; },
    } });
    const first = [...await run()];
    if (late) { ran++; for (const v of late) for (const [k, n] of asks[0]) if (k.startsWith('whole ')) { s.n = v; (had.get(k) ?? had.set(k, new Set()).get(k)).add(WRITTEN(value(n), 50)); } }
    return { out: late ? [...await run(true)] : first, first, done };
  };
  const { out, done } = await go('s.n < 9 ? 10 : 8', 's.n <= 9 ? 10 : 8');
  assert.deepEqual([out.at(-1).apart, done], [true, ['Pay', '9', 'Pay']]);
  const same = await go('s.n * 2', 's.n + s.n');
  assert.deepEqual([same.out.at(-1).apart, same.out.at(-1).parts.none > 1, same.done], [false, true, ['Pay']]);
  // a line that something else had run in the end is judged then, by what the page had there
  const late = await go('s.n * 2', 's.n + s.n', null, [3, 4]);
  assert.deepEqual([late.first.map((x) => x.ran), late.out.length, late.out[0].ran, late.out[0].parts.settled], [[false], 1, true, true]);
  // something of the program is called: that is not worked out alone, but the function around it is run, old and new
  const whole = await go('s.n > 3 ? log(s.n) : 0', '!(s.n > 3) ? 0 : log(s.n)'), other = await go('s.n > 3 ? log(s.n) : 0', '!(s.n > 3) ? 0 : log(1)'), none = await go('s.n > 3 ? log(s.n) : 0', 's.n <= 3 ? 0 : log(s.n)');
  // (it puts the price into what it was given, and calls `log`: that both do it alike is named, and settles nothing)
  assert.deepEqual([whole.out.at(-1).parts.whole, whole.out.at(-1).parts.settled, whole.out.at(-1).parts.lacks, other.out.at(-1).parts.at], [true, undefined, 'nobody knows who else has what it changes', '`s` is {"n":4}']);
  // the two part only where there is no number: that is named, and settles nothing
  assert.deepEqual([none.out.at(-1).parts, none.out.at(-1).span], [{ at: '`s` is {"n":NaN}', whole: true }, undefined]);
  // an input somebody names is run, and the page is taken to it: that they part is seen there, and nowhere else
  const asked = [], far = (more) => go('s.n * 2', "String(s.n).endsWith('77') ? 0 : s.n * 2", async (l) => { asked.push(l); return l.map(() => more); });
  const [there, wrong] = [await far([{ 's.n': '177' }]), await far([{ 's.n': '5' }])];
  assert.deepEqual([there.out.at(-1).apart, there.done], [true, ['Pay', '177', 'Pay']]); assert.deepEqual([wrong.out.at(-1).apart, wrong.done], [false, ['Pay']]);
  assert.deepEqual(asked[0], [{ was: 's.n * 2', now: "String(s.n).endsWith('77') ? 0 : s.n * 2", reads: [{ code: 's.n', seen: ['2'] }] }]);
  const word = async (l) => found(await Trial.of((await openReaches(await openGraph([{ path: 'a.js', text: 'export function f(a, b) {\n  return Math.max(a, b);\n}\n' }]))).changed('a.js', 2, 'export function f(a, b) {\n  return a + b;\n}\n').formula).run(blank, (r) => l[r.code]));
  assert.deepEqual(await word({ a: ['0'], b: ['2'] }), { at: '`a` is 2 while `b` is 2' });
  // what was tried is enough to go by, or it is said what is missing; and each value with where it is from
  const said = async (was, now, met) => { const text = (c) => `export function f(p, a, b) {\n  return ${c};\n}\n`; return found(await Trial.of((await openReaches(await openGraph([{ path: 'a.js', text: text(was) }]))).changed('a.js', 2, text(now)).formula).run(blank, (r) => met[r.code])); };
  const enough = await said('a > 3 ? 1 : 0', '!(a > 3) ? 0 : 1', { a: ['7'] });
  assert.deepEqual([enough.settled, enough.lacks], [true, undefined]); assert.equal(enough.with, '`a` as 7 (met), 3, 4, 2, 3.5 and 7 more (from the code), 8, 6, 7.5, 6.5 and 1 more (next to these)');
  assert.deepEqual((({ settled, lacks }) => [settled, lacks])(await said('p.day.getTime() + 1', '1 + p.day.getTime()', { 'p.day': ['new Date(5)'] })), [undefined, 'only one value is known for `p.day`']);
  assert.deepEqual((await said('typeof a === "object" ? 1 : a', 'typeof a !== "object" ? a : 1', { a: ['5'] })).lacks, '`typeof a === "object"` never came out true and `typeof a !== "object"` never came out false');
  // a part that is another shows nothing of the whole: that is said
  const part = await go('Math.random() * (s.n * 2)', 'Math.random() * (s.n * 3)');
  assert.deepEqual([part.out.at(-1).apart, part.out.at(-1).parts, part.done], [false, { at: '`s` is {"n":2}', whole: true }, ['Pay']]);
});

/**
 * The lines gone for on a made-up page: `buttons` are functions of the code, `s` is what it holds. does(name) says what a
 * press gives: { ran: [line], came: { code: [which way it went] } }, as the browser counts it. dark: { code: { ways, why } }, what that cannot prove.
 */
async function gone(code, s, lines, { buttons, further = false, most = 60, does = () => ({}), dark = {} }) {
  const reach = await openReaches(await openGraph([{ path: 'a.js', text: code }])), asked = new Map(), forks = new Map(), came = new Map(), ran = new Set(), done = [], rows = code.split('\n');
  const at = (name) => { const from = rows.findIndex((l) => l.includes(`function ${name}(`)); return { at: `a.js:${from + 1}:1`, to: rows.indexOf('}', from) + 1 }; };
  const list = buttons.map((name) => ({ kind: 'click', id: `b ${name}`, path: `#${name}`, text: name, ears: [{ event: 'click', ...at(name) }] })), value = (n) => new Function('s', `return (${n.code})`)(s);   // eslint-disable-line no-new-func
  const run = await pursue(lines.map((line) => ({ path: 'a.js', line })), { reach, questions: { add: (l) => { for (const n of l) asked.set(keyOf(n), n); }, watch: (l) => { for (const n of l) forks.set(forkOf(n), n.test.code); }, tells: (k) => dark[forks.get(k)] ?? COUNTS.tells() }, samples: () => ['7'], further, walker: {
    list: () => list, told: () => [...asked].map(([k, n]) => [k, value(n), true]), left: () => done.length < most, most, other: async () => null, near: () => [], loaded: () => true, met: (k) => came.get(k), shown: () => false, just: () => false, whole: () => [], ran: (p) => (ran.has(p.line) ? 1 : 0),
    perform: async (a) => { done.push(a.text); const x = does(a.text); for (const l of x.ran ?? []) ran.add(l); for (const [k, code] of forks) for (const how of x.came?.[code] ?? []) (came.get(k) ?? came.set(k, new Set()).get(k)).add(how); return true; },
  } });
  return { out: await run(), done };
}

test('two ways to a line: either would do, and both are said so', async () => {
  const code = "const s = { admin: false, owner: false };\nexport function wipe() {\n  s.gone = true;\n}\nexport function one() {\n  if (s.admin) wipe();\n}\nexport function two() {\n  if (s.owner) wipe();\n}\ndocument.getElementById('one').addEventListener('click', one);\ndocument.getElementById('two').addEventListener('click', two);\n";
  const { out } = await gone(code, { admin: false, owner: false }, [3], { buttons: ['one', 'two'] });
  assert.deepEqual(out[0].needs, ['`s.admin` is true (`s.admin` was false), and nothing on the page made that so', '`s.owner` is true (`s.owner` was false), and nothing on the page made that so']);
});

test('a way that asks nothing and begins nowhere on the page is said beside the others; what was tried is said with how much of it', async () => {
  const code = "const s = { admin: false };\nexport function wipe() {\n  s.gone = true;\n}\nexport function one() {\n  if (s.admin) wipe();\n}\nexport function two() {\n  wipe();\n}\ndocument.getElementById('one').addEventListener('click', one);\ndocument.getElementById('two').addEventListener('click', two);\n";
  const { out } = await gone(code, { admin: false }, [3], { buttons: ['one'] });
  assert.deepEqual(out[0].needs, ['`s.admin` is true (`s.admin` was false), and nothing on the page made that so', 'it is begun by click (a.js:12), and nothing on the page that could be used does that']);
  const { Pursuit } = await import('./line.js'), at = { path: 'a.js', line: 1, col: 1, endLine: 1, endCol: 9 }, value = { ...at, code: 'x', plain: true, from: [] }, page = { asked: () => new Map([[keyOf(value), { value: 'a' }]]) };
  const p = new Pursuit({ at: () => ({ inside: [], ways: [] }) }, page), need = (rx) => ({ test: { ...at, col: 2, op: 'call', name: 'test', plain: true, code: 'rx.test(x)', of: [{ code: rx, from: [{ kind: 'constant' }] }, value] }, is: true });
  p.typed_.set(keyOf(value), new Set(['b', 'c']));
  assert.deepEqual([p.tried(need('/^z+$/')), p.tried(need('/^z(?!)$/'))], [{ typed: ['b', 'c'] }, { typed: ['b', 'c'], unmade: '/^z(?!)$/' }]);
});

test('a countdown: that waiting brings it nearer was seen when somebody waited for something else, and it goes on until the end', async () => {
  const code = "const s = { left: 0 };\nexport function start() {\n  s.left = 9;\n  const going = setInterval(() => {\n    s.left -= 1;\n    if (s.left > 0) return;\n    clearInterval(going);\n    s.over = true;\n  }, 1000);\n}\ndocument.getElementById('start').addEventListener('click', start);\n";
  const reach = await openReaches(await openGraph([{ path: 'a.js', text: code }])), s = { left: 0 }, asked = new Map(), done = [], tried = new Set();
  let going = false, ran = 0, now = [], stood = [];
  const start = { kind: 'click', id: 'b start', path: '#start', text: 'Start', ears: [{ event: 'click', at: 'a.js:2:1', to: 10 }] }, help = { kind: 'click', id: 'b help', path: '#help', text: 'Help', ears: [] }, wait = { kind: 'wait', id: 'wait a.js:4', path: 'wait a.js:4', text: '1 second', ms: 1000, ears: [{ event: 'timer', at: 'a.js:4:1', to: 9 }] };
  const running = [help, wait], still = [start, help], list = () => (going ? running : still), seen = (read) => [...asked].flatMap(([k, n]) => { const value = new Function('s', `return (${n.code})`)(s), was = now.find(([x]) => x === k); return read ? [[k, value, false, { was: value, ...(was ? { old: value } : {}) }]] : was ? [was.slice(0, 3)] : []; });   // eslint-disable-line no-new-func
  const perform = async (a) => { stood = now; tried.add(a.id); done.push(a.text); if (a === start) { going = true; s.left = 9; } if (a === wait) { s.left--; if (s.left <= 0) { ran++; going = false; } } now = seen(a === wait); return true; };
  const run = await pursue([{ path: 'a.js', line: 8 }], { reach, questions: { ...COUNTS, add: (l) => { for (const n of l) asked.set(keyOf(n), n); } }, samples: () => ['7'], walker: {
    list, told: () => now, stood: () => stood, left: () => done.length < 40, most: 40, other: async () => { const a = list().find((x) => !tried.has(x.id)); return a && await perform(a) ? a : null; }, near: () => [], loaded: () => true, met: () => null, shown: () => false, just: () => false, whole: () => [], ran: () => ran, perform,
  } });
  const [r] = await run();
  assert.ok(r.ran, done.join(', ')); assert.equal(done.filter((x) => x === '1 second').length, 9); assert.ok(done.length <= 11, done.join(', '));
});

test('lines behind one condition: each says why it did not run, and that the time was over', async () => {
  const code = "const s = { admin: false };\nexport function one() {\n  if (s.admin) {\n    s.a = 1;\n    s.b = 2;\n    s.c = 3;\n  }\n}\ndocument.getElementById('one').addEventListener('click', one);\n";
  const { out, done } = await gone(code, { admin: false }, [4, 5, 6], { buttons: ['one'] });
  assert.deepEqual(out.map((x) => [x.line, x.needs.length, x.over]), [[4, 1, false], [5, 1, false], [6, 1, false]]); assert.ok(done.length < 6);
  const late = await gone(code, { admin: false }, [4, 5, 6], { buttons: ['one'], most: 0 });
  assert.deepEqual(late.out.map((x) => [x.line, x.over]), [[4, true], [5, true], [6, true]]);
});

test('what decides behind a line: lists, loops, what is missing and what fails are named like any other condition', async () => {
  const code = "const s = { rows: [], left: 0, name: 'a' };\nexport function show() {\n  for (const r of s.rows) draw(r);\n  while (s.left > 0) s.left--;\n  s.say = s.name ?? 'nobody';\n  try { load(); } catch (e) { s.say = 'failed'; }\n}\nfunction draw(r) { s.sum = r; }\nfunction load() { s.at = 1; }\ndocument.getElementById('show').addEventListener('click', show);\n";
  const go = async (came, dark) => (await gone(code, { rows: [], left: 0, name: 'a' }, [3, 4, 5, 6], { buttons: ['show'], further: true, does: () => ({ ran: [3, 4, 5, 6], came }), dark })).out.filter((x) => x.unmet).flatMap((x) => x.unmet.map((u) => answerText({ file: 'a.js', from: x.line, to: x.line, answer: 'same', after: ['x'], values: {}, unmet: [u] }).replace(/^.* Not met: (.*)\. What happens then.*$/, '$1')));
  assert.deepEqual(await go({ 's.rows': [false], 's.left > 0': [false], 's.name': [false], 'load()': [false] }), ['`s.rows` never had anything in it', '`s.left > 0` was never true', '`s.name` was never missing', '`load()` never failed']);
  assert.deepEqual(await go({ 's.rows': [true], 's.left > 0': [true], 's.name': [true], 'load()': [true] }), ['`s.rows` was never empty', '`s.left > 0` was never false from the start', '`s.name` was never there', '`load()` never went well']);
  // what the browser's count cannot prove is named as not known, whatever the page says when it is asked; and what it proved counts
  assert.deepEqual(await go({ 's.rows': [true, false], 's.left > 0': [true, false], 's.name': [true] }, { 's.name': { ways: [], why: 'value' }, 'load()': { ways: [true], why: 'waits' } }), ['whether `s.name` was ever there is not known', '`load()` never failed', 'whether `load()` ever went well is not known']);
});
