// The statemap (engine/statemap): static code facts, and the in-page record
// proxies that learn what an app asks of its server data.
//   node --test engine/state/statemap.test.mjs
// (It lives under engine/state so the gate's suite list runs it.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { copyReadFacts, compareFacts, nullFacts } from '../statemap/code.mjs';

test('nullFacts: fields compared with null outright, either side', () => {
  const got = nullFacts(['i.currentUser.tfa_secret!==null?a:b; if (null === e.parent) x(); y.count == null; z.f(null)']);
  assert.ok(got.has('tfa_secret') && got.has('parent'));
  assert.ok(!got.has('count'), 'a loose == null is "absent or null", not a branch of null');
  assert.ok(!got.has('f'));
});
import { INPAGE } from '../statemap/inpage.js';
import { kindErr, textAnswer, selfId, SELF_ID_PATH, inValues, shapeWanted, pathKey, mostUsedSets, candNames } from '../statemap/answer.mjs';

test('candNames: no prototype getters unless asked for (they make `in` true on every object)', () => {
  assert.deepEqual(candNames(['root', 'schema'], {}), []);
  assert.deepEqual(candNames(['root', 'schema'], { SM_CAND: '1' }), ['root', 'schema']);
  assert.deepEqual(candNames(['root'], { SM_CAND: '1', SM_NOCAND: '1' }), []);
});

test('mostUsedSets: what landed the most routes first, a few at most', () => {
  const a = new Map([['GET /e|Type', 6]]), b = new Map([['GET /x|y', true]]), c = new Map([['GET /z|w', 1]]);
  const held = [new Map(a), new Map(b), new Map(a), new Map(), new Map(a), new Map(c), new Map(c)];
  assert.deepEqual(mostUsedSets([b, c, a], 2, held), [a, c]);
  assert.deepEqual(mostUsedSets([b, c], 5, []), [b, c], 'ties keep the order found');
});

test('pathKey: a record named by a number or by a value the engine made is one endpoint', () => {
  assert.equal(pathKey('/api/endpoints/1/docker/info'), '/api/endpoints/:n/docker/info');
  assert.equal(pathKey('/api/endpoints/Sample/docker/info'), '/api/endpoints/:n/docker/info', 'a recording value printed');
  assert.equal(pathKey('/api/endpoints/Sample%20Id/docker/info'), '/api/endpoints/:n/docker/info', 'a built sample');
  assert.equal(pathKey('/items/00000000-0000-4000-8000-000000000001'), '/items/:n', 'the sample uuid');
  assert.equal(pathKey('/api/users/me'), '/api/users/me');
  assert.equal(pathKey('/api/Samples/x'), '/api/Samples/x', 'a word that only begins so is the app\'s');
});

test('shapeWanted: a $resource check names the shape the whole answer must have', () => {
  assert.equal(shapeWanted('[$resource:badcfg] Error in resource configuration for action `checkAdminUser`. Expected response to contain an array but got an object (Request: GET api/users/admin/check)'), 'list');
  assert.equal(shapeWanted('[$resource:badcfg] Error in resource configuration for action `get`. Expected response to contain an object but got an array (Request: GET api/settings/public)'), 'object');
  assert.equal(shapeWanted('Cannot read properties of undefined'), null);
});

test('kindErr: React names the object it could not print; its keys say which value was text', () => {
  const min = 'Minified React error #31; visit https://reactjs.org/docs/error-decoder.html?invariant=31&args[]=object%20with%20keys%20%7Blink%2C%20linkParams%2C%20label%7D for the full message';
  const a = kindErr([min]);
  assert.equal(a.want, 'text');
  assert.deepEqual(a.keys, ['link', 'linkParams', 'label']);
  assert.ok(min.includes(a.msg), 'the message is found again in the same error');
  const b = kindErr(['Objects are not valid as a React child (found: object with keys {name, id}). If you meant to render a collection of children, use an array instead.']);
  assert.deepEqual([b.want, b.keys], ['text', ['name', 'id']]);
});

test('kindErr: a spread of what is no list wants a list', () => {
  const k = kindErr(['Invalid attempt to spread non-iterable instance.\nIn order to be iterable, non-array objects must have a [Symbol.iterator]() method.']);
  assert.equal(k.want, 'list');
  assert.equal(kindErr(['x.map is not a function']).want, 'list', 'the rules before stand');
});

test('textAnswer: text of another kind asked for is answered as that text, JSON never', () => {
  assert.deepEqual(textAnswer('application/yaml'), { type: 'application/yaml', body: 'name: Sample\n' });
  assert.equal(textAnswer('text/plain, */*').type, 'text/plain');
  assert.equal(textAnswer('application/json, text/plain, */*'), null, 'axios default asks JSON first');
  assert.equal(textAnswer('text/plain, application/json'), null, 'JSON accepted: JSON');
  assert.equal(textAnswer(undefined), null);
  assert.equal(textAnswer('*/*'), null);
});

test('selfId: the record an address names by number', () => {
  assert.equal(selfId('/api/endpoints/1'), '1');
  assert.equal(selfId('/api/endpoints/12/'), '12');
  assert.equal(selfId('/api/endpoints/1/docker/info'), null);
  assert.equal(selfId('/api/endpoints'), null);
  assert.ok(SELF_ID_PATH.test('Id') && SELF_ID_PATH.test('data.id') && !SELF_ID_PATH.test('items[].id') && !SELF_ID_PATH.test('user.id'));
});

test('inValues: listed values, then numbers compared one at a time; never for a lone value', () => {
  assert.deepEqual(inValues(new Set(['read', 'in:[1,2,4]', 'in:[5,6,7]']), [7, 0, 3, 'x', 1.5, 500]), [1, 2, 4, 5, 6, 7, 0, 3]);
  assert.deepEqual(inValues(new Set(['in:["a","b"]']), [3]), ['a', 'b'], 'text lists take no numbers');
  assert.deepEqual(inValues(new Set(['in:[1]']), [3]), [1]);
});

test('copyReadFacts: names read with ?. after a dot, most used first', () => {
  const chunks = [
    'const a = n.schema?.is_primary_key; const b = n.schema?.[k]; x.meta?.hidden;',
    'y.meta?.width; z.$el?.focus; w._p?.x; q.id?.toString;',
  ];
  const got = copyReadFacts(chunks);
  assert.deepEqual(got.slice(0, 2), ['schema', 'meta']);
  assert.ok(!got.includes('$el'), 'a $-name is framework state');
  assert.ok(!got.includes('_p'), 'a _-name is private');
  assert.ok(!got.includes('id'), 'a name under 3 letters is skipped');
});

test('copyReadFacts: never a name the code tests with in (every object would hold it)', () => {
  const got = copyReadFacts(['r.errors?.length; r.errors?.[0]; if(!e.ok||`errors`in n)throw n; x.schema?.pk; "meta" in y; m.meta?.x']);
  assert.ok(!got.includes('errors') && !got.includes('meta'));
  assert.ok(got.includes('schema'));
});

test('copyReadFacts: the cap keeps the most used', () => {
  const chunks = ['a.abc?.x; a.abc?.y; a.def?.z;'];
  assert.deepEqual(copyReadFacts(chunks, 1), ['abc']);
});

test('compareFacts: returns something for a plain chunk without throwing', () => {
  assert.doesNotThrow(() => compareFacts(['if (n.collection === "directus_files") f();']));
});

test('a whole copy, {...x}, still teaches what is asked of it; plain objects are untouched', async () => {
  const b = await chromium.launch();
  try {
    const ctx = await b.newContext();
    await ctx.addInitScript(() => {
      window.__SM_MODE = 'record';
      window.__SM_KEYS = { 'GET /fields': { 'data[]': ['field', 'collection', 'meta'] } };
      window.__SM_CAND = ['schema', 'value', 'textContent', 'get', 'set', 'configurable', 'enumerable', 'writable'];
    });
    await ctx.addInitScript(INPAGE);
    const p = await ctx.newPage();
    await p.goto('data:text/html,<p>x</p>');
    const out = await p.evaluate(() => {
      const item = window.__SM_HOLE('GET /fields', 'data[]');
      const copy = { ...item, name: 'n' };
      const pk = copy.schema?.is_primary_key;
      const plain = { a: 1 };
      const plainRead = plain.schema;
      const inPlain = 'schema' in plain;
      plain.schema = 5;
      const ownAfter = Object.prototype.hasOwnProperty.call(plain, 'schema') && plain.schema === 5;
      return {
        reads: window.__SM_READS.filter((r) => /schema/.test(r.path)).map((r) => r.path),
        pkIsHole: pk !== undefined,
        plainRead: plainRead === undefined ? 'undefined' : String(plainRead),
        inPlain,
        ownAfter,
        textContentOnObject: !!Object.getOwnPropertyDescriptor(Object.prototype, 'textContent'),
        json: JSON.stringify(plain),
        descriptorOk: (() => { try { const o = {}; Object.defineProperty(o, 'k', { get() { return 7; } }); return o.k === 7; } catch (e) { return String(e); } })(),
      };
    });
    assert.ok(out.reads.some((r) => /data\[\]\.schema$/.test(r)), `reads: ${out.reads}`);
    assert.ok(out.reads.some((r) => /schema\.is_primary_key$/.test(r)), `reads: ${out.reads}`);
    assert.ok(out.pkIsHole, 'a read through the copy gives a hole');
    assert.equal(out.plainRead, 'undefined', 'a plain object reads nothing');
    assert.equal(out.ownAfter, true, 'a write makes an own property');
    assert.equal(out.textContentOnObject, false, 'a DOM name is never put on Object.prototype');
    assert.equal(out.json, '{"a":1,"schema":5}');
    assert.equal(out.descriptorOk, true, 'descriptor field names are never put on Object.prototype');
  } finally {
    await b.close();
  }
});
