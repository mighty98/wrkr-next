// A finding on a changed line, asked of both versions of the mug shop: its change writes the voucher into the SQL text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeMugShop } from './fixtures/mug-shop.mjs';
import { alone } from './alone.js';

const quote = { kind: 'request', method: 'GET', path: `/api/voucher?voucher=${encodeURIComponent("' OR '1'='1")}`, must: 'A voucher nobody has gives nothing.', holds: 'result.body.length === 0' };

for (const [change, verdict, rows] of [['broken', 'broken', 2], ['same', 'cleared', 0]]) test(`mug shop, ${change}: a request with a quote in the voucher`, { timeout: 120_000 }, async () => {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-alone-')), shop = alone(makeMugShop(join(top, 'shop'), change, { readsSql: true }), { base: 'main' });
  try {
    assert.equal(shop.why, undefined);
    const [{ proof }] = await shop.ask([{ test: quote }]);
    assert.deepEqual([proof.verdict, proof.base.value.body.length, proof.head.value.body.length], [verdict, 0, rows]);
  } finally {
    await shop.stop();
    rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
});

test('a folder that is no project, and a base that is not there, are told and not run', () => {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-alone-'));
  try {
    assert.match(alone(top).why, /does not say how/);
    assert.match(alone(top, { base: 'main' }).why, /not a git repository/);
  } finally { rmSync(top, { recursive: true, force: true }); }
});
