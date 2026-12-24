import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { issueOperatorPhysicalCostQuote, issuePhysicalCostQuote, physicalCostAxes, PhysicalCostLedger, validatePhysicalCostQuote } from '../dist/service/physical-cost-lease.js';

const now = Date.parse('2026-09-28T00:00:00.000Z');
const key = Buffer.alloc(32, 7);
const wrongKey = Buffer.alloc(32, 8);
const units = (quantity = 0) => Object.fromEntries(physicalCostAxes.map(axis => [axis, quantity]));
const tariffs = () => Object.fromEntries(physicalCostAxes.map(axis => [axis, {
  id: `provider/${axis}`, source: `https://provider.example/${axis}`,
  effectiveAt: '2026-09-01T00:00:00.000Z', expiresAt: '2026-09-29T00:00:00.000Z',
  microsPerMillionUnits: 1_000_000,
}]));
const input = () => ({ leaseId: 'lease-1', attemptId: 'attempt-1', tenantId: 'tenant-1', repositoryId: 'repo-1', revision: 'rev-1', sourceAccessRef: 'source-1', grantGeneration: 1, expiresAt: '2026-09-28T01:00:00.000Z', maximumUnits: units(2), controlDigest: `sha256:${'a'.repeat(64)}`, tariffs: tariffs() });

test('quote requires active tariffs for every physical spend axis and detects edits', () => {
  const missing = input(); delete missing.tariffs.egress;
  assert.throws(() => issuePhysicalCostQuote(missing, key, now), /unknown or missing provider tariff/);
  const expired = input(); expired.tariffs.cleanup.expiresAt = '2026-09-28T00:30:00.000Z';
  assert.throws(() => issuePhysicalCostQuote(expired, key, now), /inactive cleanup tariff/);
  const quote = issuePhysicalCostQuote(input(), key, now);
  assert.equal(quote.maximumMicros, 20);
  assert.deepEqual(validatePhysicalCostQuote(quote, key, now), quote);
  assert.throws(() => validatePhysicalCostQuote(quote, wrongKey, now), /trusted operator authorization/);
  assert.throws(() => validatePhysicalCostQuote({ ...quote, controlDigest: `sha256:${'b'.repeat(64)}` }, key, now), /quote terms or digest differ/);
  assert.throws(() => validatePhysicalCostQuote({ ...quote, maximumMicros: 15 }, key, now), /quote terms or digest differ/);
  assert.throws(() => validatePhysicalCostQuote({ ...quote, tariffs: { ...quote.tariffs, egress: undefined } }, key, now), /unknown or inactive egress tariff/);
});

test('operator tariff file controls issuance; caller cannot replace its rates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'operator-tariffs-'));
  try {
    const file = join(directory, 'tariffs.json');
    await writeFile(file, JSON.stringify({ version: 1, tariffs: tariffs() }), { mode: 0o600 });
    const { tariffs: _ignored, ...scope } = input();
    const quote = await issueOperatorPhysicalCostQuote(scope, file, key, now);
    assert.equal(quote.maximumMicros, 20);
    assert.throws(() => validatePhysicalCostQuote({ ...quote, tariffs: Object.fromEntries(physicalCostAxes.map(axis => [axis, { ...quote.tariffs[axis], microsPerMillionUnits: 1 }])) }, key, now), /quote terms or digest differ/);
    await writeFile(file, JSON.stringify({ version: 1, tariffs: { ...tariffs(), tax: undefined } }), { mode: 0o600 });
    await assert.rejects(() => issueOperatorPhysicalCostQuote(scope, file, key, now), /unknown or missing provider tariff/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('durable meter prevents retries and recovery from resetting the all-axis ceiling', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'physical-cost-'));
  try {
    const quote = issuePhysicalCostQuote(input(), key, now);
    const first = { ...units(), analysis: 1, 'image-build': 1, 'guest-compute': 1 };
    let ledger = await PhysicalCostLedger.open(directory, key);
    assert.deepEqual(ledger.reserve(quote, 'work-1', first, now), { maximumMicros: 20, heldMicros: 3 });
    ledger.observe('work-1', 'receipt-1', { ...units(), analysis: 1 });
    ledger.close();
    ledger = await PhysicalCostLedger.open(directory, key);
    assert.deepEqual(ledger.reserve(quote, 'work-1', first, now), { maximumMicros: 20, heldMicros: 3 });
    assert.deepEqual(ledger.status(quote.leaseId)?.operationIds, ['work-1']);
    assert.equal(ledger.status(quote.leaseId)?.observedMicros, 1);
    ledger.observe('work-1', 'receipt-1', { ...units(), analysis: 1 });
    assert.throws(() => ledger.observe('work-1', 'receipt-1', { ...units(), analysis: 0 }), /observation was rebound or changed/);
    assert.throws(() => ledger.observe('work-1', 'receipt-2', { ...units(), analysis: 1 }), /physical usage exceeds reserved allowance/);
    assert.throws(() => ledger.observe('missing-work', 'receipt-2', units()), /no authorized physical operation/);
    assert.throws(() => ledger.reserve(quote, 'work-1', { ...first, analysis: 2 }, now), /operation was rebound or changed/);
    assert.throws(() => ledger.reserve(quote, 'work-2', { ...units(), analysis: 2 }, now), /analysis allowance exhausted/);
    const second = { ...units(), analysis: 1, 'image-build': 1, 'guest-compute': 1, 'storage-duration': 2, egress: 2, retry: 2, cleanup: 2 };
    assert.deepEqual(ledger.reserve(quote, 'work-2', second, now), { maximumMicros: 20, heldMicros: 14 });
    assert.equal(ledger.status(quote.leaseId)?.heldMicros, 14);
    assert.deepEqual(ledger.status(quote.leaseId)?.operationIds, ['work-1', 'work-2']);
    assert.throws(() => ledger.reserve(quote, 'work-3', { ...units(), cleanup: 1 }, Date.parse(quote.expiresAt)), /invalid expiry/);
    assert.equal(ledger.status(quote.leaseId)?.heldMicros, 14);
    ledger.observe('work-2', 'late-receipt', { ...units(), cleanup: 1 });
    assert.equal(ledger.status(quote.leaseId)?.observedMicros, 2);
    assert.throws(() => ledger.reserve(quote, 'work-3', { ...units(), cleanup: 1 }, now), /cleanup allowance exhausted/);
    ledger.close();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('partial host observations retain measured-axis coverage across restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'physical-cost-partial-'));
  try {
    const quote = issuePhysicalCostQuote(input(), key, now);
    let ledger = await PhysicalCostLedger.open(directory, key);
    ledger.reserve(quote, 'host-work', units(2), now);
    ledger.observe('host-work', 'host-compute-1', {'guest-compute':1});
    assert.deepEqual(ledger.status(quote.leaseId)?.observedAxes, ['guest-compute']);
    assert.throws(() => ledger.observe('host-work', 'bad-axis', {egress:0,unknown:0}), /unknown or invalid measured units/);
    ledger.close();
    ledger = await PhysicalCostLedger.open(directory, key);
    assert.deepEqual(ledger.status(quote.leaseId)?.observedAxes, ['guest-compute']);
    assert.equal(ledger.status(quote.leaseId)?.observedUnits.egress, 0);
    ledger.observe('host-work', 'host-compute-1', {'guest-compute':1});
    assert.throws(() => ledger.observe('host-work', 'host-compute-1', {'guest-compute':2}), /rebound or changed/);
    ledger.close();
  } finally { await rm(directory,{recursive:true,force:true}); }
});
