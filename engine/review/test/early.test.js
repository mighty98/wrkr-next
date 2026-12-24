// The first part of a first review: certain, and never more than the whole says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { makeRepo } from './helpers.js';
import { analyzeChange } from '../src/graph/analyze.js';
import { analyzeEarly } from '../src/graph/early.js';
import { parseDiff } from '../src/source/diff.js';
import { diffText } from '../src/source/git.js';
import { Repo } from '../src/source/repo.js';

const BEFORE = {
  'price.ts': 'export function price(sum: number) {\n  return sum;\n}\nexport function rate(sum: number) {\n  return sum > 100 ? 4 : 5;\n}\n',
  'cart.ts': "import { price, rate } from './price';\nexport function total(items: number[]) {\n  return items.map((x) => price(x) + rate(x));\n}\n",
  'index.ts': "export { price as cost } from './price';\n",
  'far.ts': "import { cost } from './index';\nexport const shown = cost(1);\n",
  'store.ts': 'export class Store {\n  save(id: string) { return id; }\n}\nexport class Disk extends Store {\n  load(id: string) { return id; }\n}\n',
  'use.ts': "import { Store } from './store';\nexport function keep(s: Store) { return s.save('1'); }\n",
  'pay.py': 'def pay(amount):\n    return amount\n',
  'shop.py': 'from pay import pay\n\ndef buy():\n    return pay(1)\n',
};
async function both(head) {
  const dir = makeRepo(BEFORE, head);
  try {
    const files = parseDiff(diffText(dir, 'main', 'HEAD')), open = () => new Repo({ root: dir, base: 'main', head: 'HEAD' }), said = (l) => l.map((x) => `${x.kind} ${x.file}:${x.line} ${x.symbol}`).sort();
    const early = await analyzeEarly(open(), files), repo = open(), whole = await analyzeChange(repo, files);
    assert.equal(repo.change.unseen, null);
    return { early: said(early.facts), whole: said(whole.facts), later: early.later };
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

test('what is removed and still used, and a call that does not fit any more', async () => {
  const { early, whole } = await both({ 'price.ts': 'export function price(sum: number, currency: string) {\n  return sum + currency;\n}\n', 'pay.py': 'def pay(amount, currency):\n    return amount\n' });
  assert.deepEqual(early, ['dangling-reference price.ts:1 rate', 'wrong-call cart.ts:3 price', 'wrong-call shop.py:4 pay']);
  // under another name it is only found when everybody has been asked
  assert.deepEqual(whole, ['dangling-reference price.ts:1 rate', 'wrong-call cart.ts:3 price', 'wrong-call far.ts:2 price', 'wrong-call shop.py:4 pay']);
});

test('a name that is taken from a file that does not have it', async () => {
  const { early, whole } = await both({ 'cart.ts': BEFORE['cart.ts'].replace('price, rate', 'price, rates as rate') });
  assert.deepEqual(early, whole);
  assert.equal(early.length, 1);
});

test('a method waits for the whole: a class that is not here yet may explain it', async () => {
  const { early, whole } = await both({ 'store.ts': BEFORE['store.ts'].replace('save(id: string)', 'save(id: string, force: boolean)') });
  assert.deepEqual(early, []);
  assert.deepEqual(whole, ['wrong-call use.ts:2 save']);
});
