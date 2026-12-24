// An empty typed object the app iterates is a list (no browser):
//   node --test engine/state/shape-list.test.mjs
// How the app uses a value is the truth for rendering, over a declaration:
// Twenty's objectRecordsPermissions, declared any and typed {}, is mapped
// ("r.map is not a function" on every signed-in page, slot 52).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Shapes } from './shape.js';

test('an empty object the app iterates becomes a list of unknowns; one with fields stays an object', () => {
  const e = 'GET h/api/me';
  const shapes = new Shapes();
  shapes.setAt(e, '', { perms: {}, team: { id: 1, name: 'zq1x' }, tags: ['a'], name: 'zq2x' });
  assert.equal(shapes.record(`${e}|perms|@array`), true, 'an empty object iterated');
  assert.ok(Array.isArray(shapes.at(e, 'perms')) && shapes.at(e, 'perms').length === 1, 'a list of one unknown');
  assert.equal(shapes.record(`${e}|team|@array`), false, 'an object with fields: a library probing it, not a list');
  assert.equal(shapes.record(`${e}|tags|@array`), false, 'a list stays as it is');
  assert.equal(shapes.record(`${e}|name|@array`), false, 'text is not made a list');
});

test('an object whose only fields are indexes becomes a list when iterated, keeping element 0', () => {
  // (Vikunja: items[0].comment read before items was known recorded a field "0";
  // the page then mapped items and threw on { "0": {...} }, 35 of 59 routes.)
  const e = 'GET h/api/time-entries';
  const shapes = new Shapes();
  shapes.setAt(e, '', { items: { 0: { comment: 'zq1x', id: 1 } }, initials: { 0: 'zq2x' } });
  assert.equal(shapes.record(`${e}|items|@array`), true, 'iterated: a list');
  const items = shapes.at(e, 'items');
  assert.ok(Array.isArray(items) && items.length === 1, 'a list of one');
  assert.deepEqual(items[0], { comment: 'zq1x', id: 1 }, 'its element is what index 0 was learned to be');
  // (Read by index and never iterated, a value stays as it was: a name read for its first letter.)
  assert.deepEqual(shapes.at(e, 'initials'), { 0: 'zq2x' });
});
