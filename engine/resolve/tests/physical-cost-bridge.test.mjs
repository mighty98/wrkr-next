import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PhysicalCostBridge, requireReservedPhysicalCostLease } from '../dist/service/physical-cost-bridge.js';
import { PhysicalCostLedger, physicalCostAxes } from '../dist/service/physical-cost-lease.js';

test('operator quote, whole-envelope hold, authenticated host observation and replay', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'physical-cost-bridge-'));
  const key = Buffer.alloc(32, 7);
  const tariffFile = join(directory, 'tariffs.json');
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const tariffs = Object.fromEntries(physicalCostAxes.map(axis => [axis, {
    id: `tariff-${axis}`, source: 'operator-review', effectiveAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString(), microsPerMillionUnits: 1_000_000,
  }]));
  await writeFile(tariffFile, JSON.stringify({version:1,tariffs}), {mode:0o600});
  const ledger = await PhysicalCostLedger.open(join(directory, 'ledger'), key);
  try {
    const authority = async () => ({sourceAccessRef:'source-1',grantGeneration:3});
    const controls = () => ({controls:Object.fromEntries(physicalCostAxes.map(axis=>[axis,{leaseId:'lease-1',maximumUnits:2,enforcement:`control-${axis}`,evidenceDigest:`sha256:${'a'.repeat(64)}`,expiresAt}]))});
    const request = {leaseId:'lease-1',attemptId:'attempt-1',tenantId:'tenant-1',repositoryId:'repo-1',revision:'revision-1',sourceAccessRef:'source-1',expiresAt,maxQuanta:2};
    await assert.rejects(() => new PhysicalCostBridge(ledger, tariffFile, key, authority).issue(request), /no trusted all-axis control provider/);
    await assert.rejects(() => new PhysicalCostBridge(ledger, tariffFile, key, authority, async () => { const value=controls(); delete value.controls.egress; return value; }).issue(request), /omit a spend-axis control/);
    await assert.rejects(() => new PhysicalCostBridge(ledger, tariffFile, key, authority, async () => ({controls:{...controls().controls,cleanup:{...controls().controls.cleanup,maximumUnits:Infinity}}})).issue(request), /cleanup control is unbounded/);
    await assert.rejects(() => new PhysicalCostBridge(ledger, tariffFile, key, authority, async () => ({controls:{...controls().controls,'provider-logs':{...controls().controls['provider-logs'],expiresAt:new Date(Date.now()-1000).toISOString()}}})).issue(request), /provider-logs control is unbounded/);
    await assert.rejects(() => new PhysicalCostBridge(ledger, tariffFile, key, authority, async () => ({controls:{...controls().controls,analysis:{...controls().controls.analysis,maximumUnits:1}}})).issue(request), /analysis bound differs/);
    await assert.rejects(() => new PhysicalCostBridge(ledger, tariffFile, key, authority, async () => ({controls:{...controls().controls,egress:{...controls().controls.egress,leaseId:'another-lease'}}})).issue(request), /egress control is unbounded/);
    await assert.rejects(() => new PhysicalCostBridge(ledger, tariffFile, key, authority, async () => ({controls:{...controls().controls,tax:{...controls().controls.tax,expiresAt:'2026-09-28'}}})).issue(request), /tax control is unbounded/);
    const bridge = new PhysicalCostBridge(ledger, tariffFile, key, authority, async () => controls());
    await assert.rejects(() => bridge.issue({...request,maximumUnits:Object.fromEntries(physicalCostAxes.map(axis=>[axis,0]))}), /invalid shape/);
    const issued = await bridge.issue(request);
    assert.equal(issued.attemptLease.quoteDigest, issued.quote.digest);
    requireReservedPhysicalCostLease(issued.attemptLease,ledger);
    assert.throws(()=>requireReservedPhysicalCostLease({...issued.attemptLease,quoteDigest:`sha256:${'0'.repeat(64)}`},ledger),/no matching/);
    assert.throws(()=>requireReservedPhysicalCostLease({...issued.attemptLease,sourceAuthority:{...issued.attemptLease.sourceAuthority,grantGeneration:4}},ledger),/no matching/);
    assert.equal(bridge.status('lease-1').heldMicros, 20);
    assert.deepEqual(await bridge.issue(request), issued);
    const identity = {tenantId:'tenant-1',repositoryId:'repo-1',requestId:'request-1',revision:'revision-1',sourceAccessRef:'source-1',grantGeneration:3,attemptLeaseId:'lease-1',quoteDigest:issued.quote.digest};
    const observation = {identity,observationId:'host-receipt-1',phase:'before-execution',units:{'guest-compute':1}};
    assert.equal(bridge.record(observation).observedMicros, 1);
    assert.deepEqual(bridge.status('lease-1').observedAxes,['guest-compute']);
    assert.deepEqual(bridge.status('lease-1').observationIds,['host-receipt-1']);
    assert.equal(bridge.record(observation).observedMicros, 1);
    assert.throws(()=>bridge.record({...observation,observationId:'host-receipt-2',units:{'guest-compute':1,egress:0}}),/incomplete/);
    assert.throws(()=>bridge.record({...observation,observationId:'host-receipt-2',identity:{...identity,grantGeneration:4}}),/differs/);
    assert.throws(()=>bridge.record({...observation,observationId:'host-receipt-2',units:{'guest-compute':2}}),/exceeds reserved allowance/);
    assert.equal(bridge.status('lease-1').observedMicros, 1);
  } finally { ledger.close(); await rm(directory,{recursive:true,force:true}); }
});
