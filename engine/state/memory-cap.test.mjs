// Renders at once by free memory (render.js rendersFor), no browser:
//   node --test engine/state/memory-cap.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rendersFor } from './render.js';

const MB = 1024 ** 2;
test('one render, and one more per session page at its most (370 MB) free above the 300 MB reserve; 3 at most', () => {
  assert.equal(rendersFor(4096 * MB), 3);
  assert.equal(rendersFor(1040 * MB), 3, '300 + 2 x 370');
  assert.equal(rendersFor(1039 * MB), 2);
  assert.equal(rendersFor(800 * MB), 2, 'where the laptop often is (0.7-1 GB): 2');
  assert.equal(rendersFor(670 * MB), 2, '300 + 370');
  assert.equal(rendersFor(669 * MB), 1);
  assert.equal(rendersFor(100 * MB), 1, 'never none: a run goes on');
});
test('a crash of this run takes one off, down to 1', () => {
  assert.equal(rendersFor(4096 * MB, 1), 2);
  assert.equal(rendersFor(4096 * MB, 5), 1);
});
