// Where a page threw names the field to repair (no browser):
//   node --test engine/state/throw-site.test.mjs
// Mealie's sidebar, one line of a bundle: it reads the cookbooks' length,
// then spreads them, and throws "Z.value is not iterable" a few columns on.
// Among 30 fields the page read on that line, the one read just before the
// throw comes first, as the value it was read from (items, not items.length),
// and the kind asked for is a list.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.WRKR_ROUTE_BUDGET_MS = '60000';
const { fieldsReadBefore, throwKinds } = await import('./explore.js');

const JS = 'https://demo.mealie.io/_nuxt/RkuuVjyT.js';
const EP = 'GET demo.mealie.io/api/households/cookbooks';
const sites = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`GET demo.mealie.io/api/app/about|f${i}`, [`${JS}|1|${1000 + i * 300}`]]));
// (The cookbooks' length, read at column 9,410; the throw at 9,431.)
sites[`${EP}|items|length`] = [`${JS}|1|9410`];
// (A read on another line, nearer by column, isn't the place.)
sites[`${EP}|total`] = [`${JS}|2|9420`];

test('the field read just before the throw comes first, as the value read from', () => {
  const got = fieldsReadBefore([{ message: 'TypeError: Z.value is not iterable', at: `${JS}|1|9431` }], sites);
  assert.deepEqual(got[0], { endpoint: EP, path: 'items' });
  assert.ok(!got.some((f) => f.path === 'total'), JSON.stringify(got));
  // (Fields read after the throw, or beyond the reach, aren't named.)
  assert.ok(!got.some((f) => f.path === 'f29'), JSON.stringify(got.slice(0, 5)));
});

test('the kind a throw asks for', () => {
  assert.deepEqual(throwKinds('TypeError: Z.value is not iterable'), [[]]);
  assert.deepEqual(throwKinds('TypeError: e.items.map is not a function'), [[]]);
  assert.deepEqual(throwKinds("TypeError: Cannot read properties of undefined (reading 'name')"), ['object']);
  assert.deepEqual(throwKinds('TypeError: t.format is not a function'), ['object', []]);
});

// (A browser's refusal is no data fault: repair skips it. Mealie's wake lock
// was "repaired" by setting allowPasswordLogin to 0 after 80 tries.)
test('a permission or feature refusal is not a throw repair works on', async () => {
  const { dataThrows } = await import('./explore.js');
  const m = { thrown: ['NotAllowedError: Wake Lock permission request denied', 'TypeError: Z.value is not iterable', "NotAllowedError: play() failed because the user didn't interact with the document first."] };
  assert.deepEqual(dataThrows(m), ['TypeError: Z.value is not iterable']);
  assert.deepEqual(dataThrows({ thrown: ["TypeError: Cannot read properties of undefined (reading 'permissions')"] }).length, 1);
});

test('a length read before the throw names the value read from, never its length', () => {
  const got = fieldsReadBefore([{ message: 'TypeError: x', at: `${JS}|1|100` }], { [`${EP}|items.length`]: [`${JS}|1|90`], [`${EP}|items|length`]: [`${JS}|1|95`] });
  assert.ok(got.some((f) => f.path === 'items'), JSON.stringify(got));
  assert.ok(!got.some((f) => /length/.test(f.path)), JSON.stringify(got));
});
