import assert from 'node:assert/strict';
import test from 'node:test';
import { createGcpPhysicalBoundsProvider } from '../dist/service/gcp-physical-bounds.js';

const sha = `sha256:${'a'.repeat(64)}`;
const expiresAt = new Date(Date.now()+60_000).toISOString();
const scope = { tenantId:'tenant',repositoryId:'repo',revision:'revision',sourceAccessRef:'source',grantGeneration:1,attemptId:'attempt',leaseId:'lease',maxQuanta:2,expiresAt };
const pinned = { projectId:'project',zone:'asia-south1-b',name:'vm',instanceId:'12345',machineType:'n4-standard-2',vcpuCount:2,diskType:'hyperdisk-balanced',diskSizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140,maxRunDurationSeconds:5400 };
const extraAxes = ['image-build','network-ingress','egress','provider-logs'];
function live() {
  return {
    instance:{ projectId:pinned.projectId,zone:pinned.zone,name:pinned.name,id:pinned.instanceId,createdAtMs:Date.now()-1000,terminationAtMs:Date.now()-1000+5_400_000,status:'RUNNING',machineType:pinned.machineType,vcpuCount:2,maxRunDurationSeconds:5400,instanceTerminationAction:'DELETE',automaticRestart:false,disks:[{id:'67890',name:'disk',boot:true,autoDelete:true,type:'hyperdisk-balanced',sizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140}] },
    host:{leaseId:'lease',placementId:'placement',incarnation:'incarnation-1',evidenceDigest:sha,expiresAt,guestVcpuCount:1,guestMaxLifetimeMs:3_600_000,maxShutdownMs:30_000,guestNetworkMode:'public-build-egress',guestEgressQuotaBytes:33_554_432,hostIngressQuotaBytes:67_108_864,hostEgressQuotaBytes:33_554_432,networkEvidenceDigest:sha},
    additional:Object.fromEntries(extraAxes.map(axis=>[axis,{leaseId:'lease',maximumUnits:axis==='egress'?33_554_432:2,enforcement:`independent-${axis}`,evidenceDigest:sha,expiresAt}])),
  };
}
const riskCollateralMicros = 50_000;
const budget = {reserveAttempt:({scope,riskCollateralMicros})=>({host:{digest:sha},attempt:{version:2,maximumComputeUnits:180_000,maximumStorageDurationMs:90_000,riskCollateralMicros,digest:sha,scope},heartbeatAtMs:Date.now()})};
const provider = (value,reservations=budget,collateral=riskCollateralMicros) => createGcpPhysicalBoundsProvider({pinned,readLive:async()=>value,budget:reservations,riskCollateralMicros:collateral});

test('pinned GCP and independent fences derive a complete synthetic cost envelope', async () => {
  const envelope=await provider(live())(scope);
  assert.equal(envelope.controls.analysis.maximumUnits,2);
  assert.equal(envelope.controls['guest-compute'].maximumUnits,180_000);
  assert.equal(envelope.controls['storage-duration'].maximumUnits,90_000);
  assert.equal(envelope.controls.egress.maximumUnits,33_554_432);
  assert.equal(envelope.controls.retry.maximumUnits,0);
  assert.equal(envelope.controls.cleanup,undefined);
  assert.equal(envelope.controls.tax,undefined);
  assert.deepEqual(envelope.operatorRisk,{axes:['cleanup','tax'],collateralMicros:riskCollateralMicros,receiptDigest:sha,providerHardCap:false});
});

test('GCP adapter refuses shape drift and absent independent caps', async () => {
  const wrongDisk=live(); wrongDisk.instance.disks[0].autoDelete=false;
  await assert.rejects(()=>provider(wrongDisk)(scope),/auto-delete disk/);
  await assert.rejects(()=>provider(live(),null)(scope),/shared host resource budget/);
  const noHostEgress=live(); delete noHostEgress.additional.egress;
  await assert.rejects(()=>provider(noHostEgress)(scope),/egress have no independent hard-cap receipts/);
  const stopped=live(); stopped.instance.instanceTerminationAction='STOP';
  await assert.rejects(()=>provider(stopped)(scope),/pinned billable shape differs/);
  const wrongLease=live(); wrongLease.additional['provider-logs'].leaseId='another';
  await assert.rejects(()=>provider(wrongLease)(scope),/provider-logs control is unbounded/);
  const callerOwnedTax=live(); callerOwnedTax.additional.tax={...callerOwnedTax.additional.egress,maximumUnits:2};
  await assert.rejects(()=>provider(callerOwnedTax)(scope),/unknown or internally owned cost axis/);
  await assert.rejects(()=>provider(live(),budget,0)(scope),/per-attempt risk collateral is unavailable/);
  const lateTermination=live(); lateTermination.instance.terminationAtMs=lateTermination.instance.createdAtMs+5_700_000;
  await assert.rejects(()=>provider(lateTermination)(scope),/provider shape exceeds bounded arithmetic/);
});
