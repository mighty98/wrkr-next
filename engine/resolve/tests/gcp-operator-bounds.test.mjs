import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GcpSharedHostBudget } from '../dist/service/gcp-shared-host-budget.js';
import { GcpResourceFence } from '../dist/service/gcp-resource-fence.js';
import { createGcpOperatorBoundsProvider, readWorldsHostCap } from '../dist/service/gcp-operator-bounds.js';
import { fundingFiles } from './gcp-host-funding-fixture.mjs';

const sha=value=>`sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const identity={projectId:'project',zone:'asia-south1-b',name:'vm',instanceId:'12345',diskName:'disk',diskId:'67890'};
const pinned={projectId:'project',zone:identity.zone,name:'vm',instanceId:identity.instanceId,machineType:'n4-standard-2',vcpuCount:2,diskType:'hyperdisk-balanced',diskSizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140,maxRunDurationSeconds:5400};
const now=Date.now(), expiresAt=new Date(now+60_000).toISOString();
const scope={tenantId:'tenant',repositoryId:'repo',revision:'revision',sourceAccessRef:'source',grantGeneration:1,attemptId:'attempt',leaseId:'lease',maxQuanta:2,expiresAt};
const instance={projectId:'project',zone:identity.zone,name:'vm',id:identity.instanceId,createdAtMs:now-1000,terminationAtMs:now-1000+5_400_000,status:'RUNNING',machineType:'n4-standard-2',vcpuCount:2,maxRunDurationSeconds:5400,instanceTerminationAction:'DELETE',automaticRestart:false,disks:[{id:identity.diskId,name:identity.diskName,boot:true,autoDelete:true,type:'hyperdisk-balanced',sizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140}]};
function hostCap() {
  const placement={placementId:'placement',incarnation:'incarnation',tenantId:scope.tenantId,repositoryId:scope.repositoryId,sourceAccessRef:scope.sourceAccessRef,grantGeneration:scope.grantGeneration};
  const quoteBinding={attemptId:scope.attemptId,leaseId:scope.leaseId,expiresAt:scope.expiresAt};
  const limits={vcpuCount:1,memoryMiB:1024,maxLifetimeMs:3_600_000,maxShutdownMs:30_000,maxRootfsBytes:10*1024**3,maxConsoleLogBytes:1024*1024,guestNetworkMode:'public-build-egress',guestPublicNetworkBytes:33_554_432,hostIngressBytes:100_000_000,hostEgressBytes:100_000_000};
  const available={remainingLifetimeMs:3_500_000,guestPublicNetworkBytes:33_554_432,hostIngressBytes:100_000_000,hostEgressBytes:100_000_000};
  return {kind:'WorldsPhysicalHostCapReadiness',version:1,ready:true,placement,quoteBinding,limits,available,capDigest:sha({placement,quoteBinding,limits}),observedAt:new Date().toISOString(),validUntil:new Date(Date.now()+9000).toISOString(),scope:'live-jailed-host-kernel-caps-not-provider-billed-parity'};
}
const watchdogSweep=async dir=>{const fence=await GcpResourceFence.open(dir,control);try{await fence.sweep()}finally{fence.close()}};
const control={observe:async()=>({instance:{id:identity.instanceId,status:'RUNNING'},disk:{id:identity.diskId,users:['projects/project/zones/asia-south1-b/instances/vm']}}),deleteInstance:async()=>{throw Error('unexpected delete')},deleteDisk:async()=>{throw Error('unexpected delete')}};

const basePins={manifestSha256:`sha256:${'b'.repeat(64)}`,rootfsSparseDigest:`sha256:${'c'.repeat(64)}`};
const loggingScope={network:'proof-network',subnet:'proof-subnet'};
function baseReadiness(overrides={}) {
  return {kind:'WorldsReusableBaseReadiness',version:1,ready:true,hostileCodeCertified:true,scope:'operator-prepared-reusable-base-no-attempt-network-acquisition',
    placement:{placementId:'placement',incarnation:'incarnation',tenantId:scope.tenantId,repositoryId:scope.repositoryId,sourceAccessRef:scope.sourceAccessRef,grantGeneration:scope.grantGeneration},
    artifact:{...basePins,logicalBytes:10*1024**3},...overrides};
}
const loggingFence=(overrides={})=>({projectId:pinned.projectId,zone:pinned.zone,...loggingScope,observedAtMs:Date.now(),evidenceDigest:`sha256:${'d'.repeat(64)}`,chargeableLoggingDisabled:true,...overrides});

test('operator wiring reads exact cloud, authenticated host cap, certified base and logging fence before any host hold',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'gcp-operator-'));
  try {
    const budget=await GcpSharedHostBudget.open(dir,control,await fundingFiles(dir,now));
    const shape={projectId:pinned.projectId,zone:pinned.zone,name:pinned.name,diskName:identity.diskName,machineType:pinned.machineType,vcpuCount:pinned.vcpuCount,diskType:pinned.diskType,diskSizeGiB:pinned.diskSizeGiB,provisionedIops:pinned.provisionedIops,provisionedThroughputMb:pinned.provisionedThroughputMb,maxRunDurationSeconds:pinned.maxRunDurationSeconds};
    await budget.planPinnedHost(shape,now);
    budget.markCreationAttempt(shape);
    await budget.enrollPinnedHost({pinned,readInstance:async()=>instance});
    const hostId=GcpSharedHostBudget.hostId(identity);
    let reads=0;
    const provider=(overrides={})=>createGcpOperatorBoundsProvider({pinned,budget,riskCollateralMicros:10_000,basePins,loggingScope,
      readInstance:async()=>{reads++;return instance},
      readHostCap:async requested=>{assert.deepEqual(requested,scope);reads++;return hostCap()},
      readBaseReadiness:async()=>{reads++;return baseReadiness()},
      readLoggingFence:async()=>{reads++;return loggingFence()},...overrides});
    await assert.rejects(()=>provider({readBaseReadiness:async()=>baseReadiness({hostileCodeCertified:false})})(scope),/reusable base differs/);
    await assert.rejects(()=>provider({basePins:{...basePins,rootfsSparseDigest:`sha256:${'e'.repeat(64)}`}})(scope),/reusable base differs/);
    await assert.rejects(()=>provider({readLoggingFence:async()=>loggingFence({observedAtMs:Date.now()-60_000})})(scope),/logging inventory is missing, stale/);
    await assert.rejects(()=>provider({readLoggingFence:async()=>loggingFence({network:'other-network'})})(scope),/logging inventory is missing, stale/);
    await assert.rejects(()=>provider({readLoggingFence:async()=>loggingFence({chargeableLoggingDisabled:false})})(scope),/logging inventory is missing, stale/);
    assert.equal(budget.hostStatus(hostId).attempts.length,0);
    reads=0;
    await watchdogSweep(dir);
    const envelope=await provider()(scope);
    assert.equal(reads,4);
    assert.equal(envelope.controls['image-build'].maximumUnits,0);
    assert.equal(envelope.controls['provider-logs'].maximumUnits,0);
    assert.equal(envelope.controls['network-ingress'].maximumUnits,100_000_000);
    assert.equal(envelope.controls.egress.maximumUnits,100_000_000);
    assert.equal(envelope.controls.cleanup,undefined);
    assert.deepEqual(envelope.operatorRisk.axes,['cleanup','tax']);
    assert.equal(envelope.operatorRisk.collateralMicros,10_000);
    assert.equal(envelope.operatorRisk.providerHardCap,false);
    assert.equal(budget.hostStatus(hostId).attempts.length,1);
    assert.equal(budget.hostStatus(hostId).usedRiskCollateralMicros,10_000);
    budget.close();
  } finally {await rm(dir,{recursive:true,force:true})}
});

test('host-cap parsing rejects a forged lease, altered cap digest, and stale readiness',()=>{
  const valid=hostCap();
  assert.equal(readWorldsHostCap(valid,scope).leaseId,'lease');
  assert.throws(()=>readWorldsHostCap({...valid,quoteBinding:{...valid.quoteBinding,leaseId:'other'}},scope),/not bound/);
  assert.throws(()=>readWorldsHostCap({...valid,limits:{...valid.limits,vcpuCount:64}},scope),/not bound/);
  assert.throws(()=>readWorldsHostCap({...valid,validUntil:new Date(now-1).toISOString()},scope),/not bound/);
  const tooLong={...scope,expiresAt:new Date(Date.now()+3_500_000).toISOString()};
  const quoteBinding={...valid.quoteBinding,expiresAt:tooLong.expiresAt};
  assert.throws(()=>readWorldsHostCap({...valid,quoteBinding,capDigest:sha({placement:valid.placement,quoteBinding,limits:valid.limits})},tooLong),/no bounded guest lifetime/);
});
