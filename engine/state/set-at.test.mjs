// Setting a field under a parent the body doesn't have changes nothing (no browser):
//   node --test engine/state/set-at.test.mjs
// Vikunja's run on 7ee5ed2 died mid pass 0 on "Cannot set properties of
// undefined (setting 'email')": a field typed under a value the endpoint's
// body didn't have.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Shapes } from './shape.js';

test('setAt through a missing parent is no change; through a present one it sets', () => {
  const shapes = new Shapes();
  shapes.byEndpoint.set('GET h/api/user', { name: 'Ann' });
  assert.doesNotThrow(() => shapes.setAt('GET h/api/user', 'owner.email', 'a@b.c'));
  assert.doesNotThrow(() => shapes.setAt('GET h/api/user', 'teams[].email', 'a@b.c'));
  assert.deepEqual(shapes.byEndpoint.get('GET h/api/user'), { name: 'Ann' });
  shapes.byEndpoint.set('GET h/api/user', { name: 'Ann', owner: { id: 1 } });
  shapes.setAt('GET h/api/user', 'owner.email', 'a@b.c');
  assert.equal(shapes.byEndpoint.get('GET h/api/user').owner.email, 'a@b.c');
});

// Mealie's sidebar reads a list's length, then spreads it: the value its
// length was read on (an object with only a length field) is the list once
// iterated. (It was {"length": marker} and threw "Z.value is not iterable".)
test('an object whose only field is length becomes a list when iterated', () => {
  const shapes = new Shapes();
  shapes.byEndpoint.set('GET h/api/cookbooks', { items: { length: 'zq1x' }, total: 1 });
  assert.equal(shapes.record('GET h/api/cookbooks|items|@array'), true);
  assert.ok(Array.isArray(shapes.byEndpoint.get('GET h/api/cookbooks').items));
  // (An object with fields of its own stays an object.)
  shapes.byEndpoint.set('GET h/api/x', { owner: { length: 'zq2x', name: 'zq3x' } });
  assert.equal(shapes.record('GET h/api/x|owner|@array'), false);
});

// (A list's length is no field: setting it would size the list, "Invalid
// array length" in main's metadata-explore suite, from repair naming
// items.length read just before a throw.)
test('setAt leaves a list\'s own properties alone', () => {
  const shapes = new Shapes();
  shapes.byEndpoint.set('GET h/api/x', { items: [{ id: 1 }] });
  assert.doesNotThrow(() => shapes.setAt('GET h/api/x', 'items.length', []));
  assert.equal(shapes.byEndpoint.get('GET h/api/x').items.length, 1);
});
