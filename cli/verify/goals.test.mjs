// What can be done on a page, as the steps a person takes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { openGraph } from '../../engine/graph/index.mjs';
import { openReaches } from '../../engine/graph/reaches/index.mjs';
import { found, pursue, stepsOf } from './goals.js';
import { Trial, WRITTEN, wholeOf } from './trial.js';
import { keyOf } from './wish.js';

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
  const go = async (was, now) => {
    const code = `const s = { n: 2 };\nexport function count(v) {\n  s.n = Number(v);\n}\nexport function pay() {\n  s.price = ${was};\n}\ndocument.getElementById('count').addEventListener('input', count);\ndocument.getElementById('pay').addEventListener('click', pay);\n`;
    const reach = await openReaches(await openGraph([{ path: 'a.js', text: code }])), s = { n: 2 }, done = [], asks = [new Map(), new Map()], had = new Map(); let ran = 0, just = false;
    const value = (n) => new Function('s', `return (${n.code})`)(s), questions = asks.map((m) => ({ add: (l) => { for (const n of l) m.set(n.whole ? wholeOf(n) : keyOf(n), n); } }));   // eslint-disable-line no-new-func
    const told = (m) => [...m].filter(([k]) => !k.startsWith('whole ')).map(([k, n]) => [k, value(n), true, []]);
    const list = [{ kind: 'type', id: 't', path: '#n', text: 'Count', meta: { type: 'number' }, now: '', value: '7', ears: [ear('input', 2, 4)].map((e) => ({ ...e, at: 'a.js:2:1' })) }, { kind: 'click', id: 'p', path: '#pay', text: 'Pay', ears: [{ event: 'click', at: 'a.js:5:1', to: 7 }] }];
    const run = await pursue([{ path: 'a.js', line: 6 }], { reach, questions: questions[0], samples: () => ['7'], changed: { questions: questions[1], at: ({ path, line }) => reach.changed(path, line, code.replace(was, now)), empty: { run: async (fn, arg, ms) => JSON.parse(JSON.stringify(vm.runInNewContext(`(${fn})(${JSON.stringify(arg)})`, { performance }, { timeout: ms }))) } }, walker: {
      list: () => list, told: () => told(asks[0]), toldNow: () => told(asks[1]), left: () => done.length < 50, most: 50, other: async () => null, near: () => [], loaded: () => true, met: () => null, shown: () => false,
      ran: () => ran, just: () => just, whole: (k) => [...had.get(k) ?? []],
      perform: async (a) => { done.push(a.value ?? a.text); just = a.kind === 'click'; if (a.value !== undefined) s.n = Number(a.value); else { ran++; for (const [k, n] of asks[0]) if (k.startsWith('whole ')) (had.get(k) ?? had.set(k, new Set()).get(k)).add(WRITTEN(value(n), 50)); } return true; },
    } });
    return { out: await run(), done };
  };
  const { out, done } = await go('s.n < 9 ? 10 : 8', 's.n <= 9 ? 10 : 8');
  assert.deepEqual([out.at(-1).apart, done], [true, ['Pay', '9', 'Pay']]);
  const same = await go('s.n * 2', 's.n + s.n');
  assert.deepEqual([same.out.at(-1).apart, same.out.at(-1).parts.none > 1, same.done], [false, true, ['Pay']]);
  const word = async (l) => found(await Trial.of((await openReaches(await openGraph([{ path: 'a.js', text: 'export function f(a, b) {\n  return Math.max(a, b);\n}\n' }]))).changed('a.js', 2, 'export function f(a, b) {\n  return a + b;\n}\n').formula).run({ run: async (fn, arg) => JSON.parse(JSON.stringify(vm.runInNewContext(`(${fn})(${JSON.stringify(arg)})`, { performance }))) }, (r) => l[r.code]));
  assert.deepEqual(await word({ a: ['0'], b: ['2'] }), { at: '`a` is 1 while `b` is 2' });
  // a part that is another shows nothing of the whole: that is said
  const part = await go('Math.random() * (s.n * 2)', 'Math.random() * (s.n * 3)');
  assert.deepEqual([part.out.at(-1).apart, part.out.at(-1).parts, part.done], [false, { unknown: 'whole' }, ['Pay']]);
});
