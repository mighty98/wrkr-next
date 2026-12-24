// The kind of value a read site uses a field as (compare.js usageAt):
//   node --test engine/state/usage.test.mjs
// Minified sources as apps ship them; the read is the property after `r.`
// (or the local it is assigned to).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageAt } from './compare.js';

const kinds = (src, prop) => usageAt(src, src.indexOf(`.${prop}`) + 1, prop).sort();

test('an ordering or arithmetic: a number', () => {
  // (Vikunja's fetchAllPages, as served.)
  assert.deepEqual(kinds('async function X(e){let t=[];for(let n=1;;n++){let r=await e(n);if(t.push(...r.items??[]),n>=(r.total_pages??1))return t}}', 'total_pages'), ['number', 'present']);
  assert.deepEqual(kinds('const w=r.width*2;', 'width'), ['number']);
  assert.deepEqual(kinds('if(r.count>10)x()', 'count'), ['number']);
  assert.deepEqual(kinds('const left=r.total-1', 'total'), ['number']);
  assert.deepEqual(kinds('o(r.price.toFixed(2))', 'price'), ['number']);
  assert.deepEqual(kinds('a=()=>r.n;', 'n'), [], 'an arrow function returning it is no ordering');
});

test('an array method, spread or for...of: a list', () => {
  assert.deepEqual(kinds('return r.items.map(e=>e.id)', 'items'), ['list']);
  assert.deepEqual(kinds('return r.items?.filter(Boolean)', 'items'), ['list']);
  assert.deepEqual(kinds('t.push(...r.items)', 'items'), ['list']);
  assert.deepEqual(kinds('for(const e of r.items)f(e)', 'items'), ['list']);
  assert.deepEqual(kinds('n=r.items.length', 'items'), [], '.length is a string\'s too');
});

test('a string method or a template: text', () => {
  assert.deepEqual(kinds('const p=r.name.split(" ")', 'name'), ['text']);
  assert.deepEqual(kinds('if(r.email.toLowerCase()===e)ok()', 'email'), ['text']);
  assert.deepEqual(kinds('h=`Hello ${r.name}`', 'name'), ['text']);
});

test('new Date(), Date.parse(), dayjs(): a date', () => {
  assert.deepEqual(kinds('const d=new Date(r.created)', 'created'), ['date']);
  assert.deepEqual(kinds('Date.parse(r.updated)<now', 'updated'), ['date']);
  assert.deepEqual(kinds('s=dayjs(r.due).fromNow()', 'due'), ['date']);
});

test('JSON.parse(): an encoded value', () => {
  assert.deepEqual(kinds('const s=JSON.parse(r.settings)', 'settings'), ['encoded']);
});

test('a condition: a flag (present or absent)', () => {
  assert.deepEqual(kinds('if(r.archived)hide()', 'archived'), ['flag']);
  assert.deepEqual(kinds('return!r.done', 'done'), ['flag']);
  assert.deepEqual(kinds('r.admin&&show()', 'admin'), ['flag']);
  assert.deepEqual(kinds('x=r.admin?a:b', 'admin'), ['flag']);
});

test('a default for when it is absent: read for presence', () => {
  // (Vikunja's router, as served: the token's sid, any value.)
  assert.deepEqual(kinds('if(a=t.type,i=t.exp>=et(),c.value=t.sid??null,i)y(t)', 'sid'), ['present']);
  assert.deepEqual(kinds("n=r.label||''", 'label'), ['flag', 'present']);
});

test('a local the read is assigned to is followed to its uses', () => {
  assert.deepEqual(kinds('const n=r.total_pages;for(let i=1;i<n;i++)load(i)', 'total_pages'), ['number']);
});
