// The table of what the language's own things can do is made from the files of the standard, and still is what they say.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FIELDS, HOLDERS, MADE, METHODS, ONE, TYPES } from './ports/standard.mjs';
import { make, text } from './ports/standard.make.mjs';

const made = make();

test('the table is what the files of the standard say; run standard.make.mjs when this fails', () => {
  assert.equal(readFileSync(new URL('./ports/standard.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n'), text(made));
});

test('what it says, read as somebody would who knows the language', () => {
  const says = (kind, name) => METHODS[kind][name];
  assert.deepEqual(['map', 'filter', 'find', 'push', 'join', 'includes', 'reduce'].map((n) => says('list', n)), ['list', 'list', ONE, 'number', 'text', 'boolean', null]);
  assert.deepEqual([says('text', 'split'), says('text', 'trim'), says('map', 'get'), says('map', 'set'), says('set', 'add'), says('promise', 'then')], ['list', 'text', ONE, 'map', 'set', 'promise']);
  // a form can hold a file under a name: that is no text
  assert.equal(says('params', 'get'), null);
  assert.equal(says('list', 'set'), undefined);
  assert.deepEqual([FIELDS.element.textContent, FIELDS.element.classList, FIELDS.list.length, FIELDS.url.searchParams], ['text', 'tokens', 'number', 'params']);
  // `new Date()` is a date, `Date()` a text
  assert.deepEqual([MADE['Date.new()'], MADE['Date.()'], MADE['Map.new()'], MADE['Object.keys.()'], MADE['parseInt.()'], MADE['document.querySelectorAll.()'], MADE.location], ['date', 'text', 'map', 'list', 'number', 'nodes', 'url']);
  assert.deepEqual(['Math', 'JSON', 'Reflect'].map((n) => HOLDERS.has(n)), [true, true, true]);
  assert.deepEqual([TYPES.ReadonlyArray, TYPES.HTMLInputElement, TYPES.Set], ['list', 'element', 'set']);
});
