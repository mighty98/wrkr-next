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
