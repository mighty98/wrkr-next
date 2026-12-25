// What can be done on a page, as the steps a person takes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stepsOf } from './goals.js';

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
