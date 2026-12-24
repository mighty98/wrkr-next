// End to end on a real Docker engine: the world-shop branch that divides by the exchange rate is verified in a world
// (postgres migrated by knex and seeded, the rates API answered by a stand-in, clock and randomness fixed), base and
// head each twice. A fixed plan stands in for the AI author, and differences are reported unjudged.
//
// Opt-in: WRKR_WORLD_E2E=1 (Docker must answer; WRKR_DOCKER picks the command). Pulls base images.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyLocal } from './index.js';
import { worldLines } from './world.js';
import { makeWorldShop } from './fixtures/world-shop-repo.mjs';

const enabled = process.env.WRKR_WORLD_E2E === '1';

export const WORLD_SHOP_PLAN = {
  env: {},
  outside: [{ authority: 'api.rates.example.com:443', responses: [{ method: 'GET', path: '/v1/rates', status: 200, body: { base: 'USD', quote: 'EUR', rate: 0.92 } }] }],
  data: [{ engine: 'postgres', tables: [{ name: 'products', rows: [{ sku: 'MUG-1', name: 'Mug', price_cents: 1250 }, { sku: 'TEE-2', name: 'T-shirt', price_cents: 2000 }] }] }],
  requests: [
    { method: 'GET', path: '/products/MUG-1', why: 'one product, the price the change formats' },
    { method: 'GET', path: '/products', why: 'the list uses the same conversion' },
    { method: 'GET', path: '/products/NOPE', why: 'an unknown product is still a 404' },
  ],
};

test('verify in a world: the rate regression is found in postgres + outside API world, base and head each agreeing twice', { skip: !enabled, timeout: 3_600_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-world-e2e-'));
  try {
    makeWorldShop(dir);
    const lines = [];
    const r = await verifyLocal({ root: dir, base: 'main', provider: null, worldAuthored: WORLD_SHOP_PLAN, log: (l) => { lines.push(l); process.stderr.write(`${l}\n`); } });
    assert.equal(r.mode, 'world', r.notes.join('\n'));
    assert.deepEqual([r.world.agreement.base, r.world.agreement.head], [true, true], JSON.stringify(r.world.agreement));
    assert.deepEqual(r.flows.map((f) => [f.name, f.base, f.head]), [['GET /products/MUG-1', '200', '200'], ['GET /products', '200', '200'], ['GET /products/NOPE', '404', '404']]);
    assert.deepEqual(r.findings.map((f) => f.title), ['GET /products/MUG-1 answers differently after the change', 'GET /products answers differently after the change']);
    assert.match(r.findings[0].message, /Base: 200 .*"eur":"11\.50".*\nHead: 200 .*"eur":"€13\.59"/);
    const tiers = new Set(r.world.cuts.map((c) => c.tier));
    assert.ok(tiers.has('process') && tiers.has('network') && tiers.has('storage'), JSON.stringify(r.world.cuts));
    assert.ok(r.world.cuts.some((c) => c.tier === 'network' && /api\.rates\.example\.com/.test(c.what) && c.calls > 0));
    process.stderr.write(`${worldLines(r.world).join('\n')}\n`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
