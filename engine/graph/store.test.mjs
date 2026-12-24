import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store, placeOf } from './store.mjs';

const bytes = (s) => Buffer.from(s), text = (m) => [...m].map(([k, b]) => `${k}=${b}`);

test('pieces are kept one by one: a later run adds its own and reads what it asks for', () => {
  const top = mkdtempSync(join(tmpdir(), 'store-'));
  try {
    const dir = placeOf(top, 'facts', 'one');
    new Store(dir).put(new Map([['a', bytes('first')], ['b', bytes('second')], ['c', bytes('third')]]));
    new Store(dir).put(new Map([['d', bytes('fourth')]]), ['a']);
    const s = new Store(dir);
    assert.deepEqual(text(s.get(['d', 'b', 'nothing'])).sort(), ['b=second', 'd=fourth']);
    assert.equal(readdirSync(dir).length, 3, 'two parts and the list');
    // the same key again and again: what is not used any more does not stay
    for (let i = 0; i < 20; i++) new Store(dir).put(new Map([['a', bytes('x'.repeat(100) + i)]]));
    assert.ok(readdirSync(dir).length < 6, readdirSync(dir).join());
    assert.deepEqual(text(new Store(dir).get(['a', 'c'])).map((x) => x.slice(-3)).sort(), ['ird', 'x19']);
  } finally { rmSync(top, { recursive: true, force: true }); }
});

test('a part that is gone, a list that is broken and another version only cost time', () => {
  const top = mkdtempSync(join(tmpdir(), 'store-'));
  try {
    const dir = placeOf(top, 'facts', 'one');
    new Store(dir).put(new Map([['a', bytes('first')]]));
    for (const f of readdirSync(dir)) if (!f.startsWith('list')) rmSync(join(dir, f));
    assert.equal(new Store(dir).get(['a']).size, 0);
    writeFileSync(join(dir, 'list'), 'no');
    const s = new Store(dir);
    s.put(new Map([['a', bytes('again')]]));
    assert.deepEqual(text(new Store(dir).get(['a'])), ['a=again']);
    placeOf(top, 'facts', 'two');
    assert.deepEqual(readdirSync(top), []);
    new Store(null).put(new Map([['a', bytes('x')]]));
  } finally { rmSync(top, { recursive: true, force: true }); }
});
