import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GcpSharedHostBudget } from '../dist/service/gcp-shared-host-budget.js';
import { GcpResourceFence } from '../dist/service/gcp-resource-fence.js';
import { fundingFiles } from './gcp-host-funding-fixture.mjs';

const identity={projectId:'project',zone:'asia-south1-b',name:'vm',instanceId:'12345',diskName:'disk',diskId:'67890'};
const pinned={projectId:'project',zone:identity.zone,name:identity.name,instanceId:identity.instanceId,machineType:'n4-standard-2',vcpuCount:2,diskType:'hyperdisk-balanced',diskSizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140,maxRunDurationSeconds:5400};
const user='projects/project/zones/asia-south1-b/instances/vm';
const planned=(pin= pinned,diskName='disk')=>({projectId:pin.projectId,zone:pin.zone,name:pin.name,diskName,machineType:pin.machineType,vcpuCount:pin.vcpuCount,diskType:pin.diskType,diskSizeGiB:pin.diskSizeGiB,provisionedIops:pin.provisionedIops,provisionedThroughputMb:pin.provisionedThroughputMb,maxRunDurationSeconds:pin.maxRunDurationSeconds});
const scope=(leaseId,now,durationMs=60_000)=>({tenantId:'tenant',repositoryId:'repo',revision:'revision',sourceAccessRef:'source',grantGeneration:1,attemptId:`attempt-${leaseId}`,leaseId,maxQuanta:2,expiresAt:new Date(now+durationMs).toISOString()});

test('shared pinned host makes atomic immutable holds for concurrent and sequential proof attempts across restart', async()=>{
  const dir=await mkdtemp(join(tmpdir(),'gcp-shared-'));
  const now=Date.now(),createdAtMs=now-1000;
  let instance={id:identity.instanceId,status:'RUNNING'},disk={id:identity.diskId,users:[user]};
  const control={observe:async()=>({instance,disk}),deleteInstance:async()=>{instance=null;disk={...disk,users:[]}},deleteDisk:async()=>{disk=null}};
  const vm={projectId:pinned.projectId,zone:pinned.zone,name:pinned.name,id:pinned.instanceId,createdAtMs,terminationAtMs:createdAtMs+5_400_000,status:'RUNNING',machineType:pinned.machineType,vcpuCount:2,maxRunDurationSeconds:5400,instanceTerminationAction:'DELETE',automaticRestart:false,disks:[{id:identity.diskId,name:identity.diskName,boot:true,autoDelete:true,type:pinned.diskType,sizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140}]};
  let budget,peer,watchdog,restarted;
  try {
    const funding=await fundingFiles(dir,now);
    budget=await GcpSharedHostBudget.open(dir,control,funding);
    peer=await GcpSharedHostBudget.open(dir,control,funding);
    const precreate=await budget.planPinnedHost(planned(),now-1000);
    assert.equal((await peer.planPinnedHost(planned(),now)).digest,precreate.digest);
    budget.markCreationAttempt(planned());
    const host=await budget.enrollPinnedHost({pinned,readInstance:async()=>vm,now});
    assert.equal(host.hostId,GcpSharedHostBudget.hostId(identity));
    assert.equal(host.computeBudgetUnits,2*(host.vmDeletionAtMs-createdAtMs));
    assert.equal(host.storageBudgetMs,host.diskReclaimAtMs-createdAtMs);
    const poolAtStartup=budget.poolStatus('pool');
    assert.equal(poolAtStartup.hosts.length,1);
    assert.equal(poolAtStartup.heldMicros,budget.hostStatus(host.hostId).funding.maximumMicros);
    watchdog=await GcpResourceFence.open(dir,control);
    const a=scope('lease-a',now),b=scope('lease-b',now);
    const req=s=>({scope:s,identity,startedAtMs:createdAtMs,vcpuCount:2,maxShutdownMs:30_000,riskCollateralMicros:10_000,now});
    assert.throws(()=>budget.reserveAttempt(req(a)),/watchdog heartbeat is stale/);
    await watchdog.sweep(now);
    const [holdA,holdB]=await Promise.all([Promise.resolve().then(()=>budget.reserveAttempt(req(a))),Promise.resolve().then(()=>peer.reserveAttempt(req(b)))]);
    assert.equal(holdA.attempt.maximumComputeUnits,180_000);
    assert.equal(holdB.attempt.maximumStorageDurationMs,90_000);
    assert.equal(budget.hostStatus(host.hostId).attempts.length,2);
    assert.deepEqual(budget.reserveAttempt(req(a)).attempt,holdA.attempt);
    assert.throws(()=>budget.reserveAttempt(req({...a,revision:'rebound'})),/rebound/);
    budget.close();budget=undefined;
    restarted=await GcpSharedHostBudget.open(dir,control,funding);
    const c=scope('lease-c',now+10_000);
    await watchdog.sweep(now+10_000);
    restarted.reserveAttempt({...req(c),now:now+10_000});
    assert.equal(restarted.hostStatus(host.hostId).attempts.length,3);
    assert.equal(restarted.hostStatus(host.hostId).usedComputeUnits,540_000);
    assert.equal(restarted.hostStatus(host.hostId).usedRiskCollateralMicros,30_000);
    assert.throws(()=>restarted.reserveAttempt({...req(scope('lease-risk',now+10_000)),riskCollateralMicros:80_000,now:now+10_000}),/operator risk budget is exhausted/);
    assert.throws(()=>restarted.reserveAttempt({...req(c),riskCollateralMicros:20_000,now:now+10_000}),/rebound/);
    assert.deepEqual(restarted.poolStatus('pool'),poolAtStartup);
    const oversized=scope('lease-large',now+10_000,5_000_000);
    assert.throws(()=>restarted.reserveAttempt({...req(oversized),now:now+10_000}),/shared host resource or operator risk budget is exhausted|attempt exceeds host deletion deadline/);
    const cleaned=await watchdog.sweep(host.diskReclaimAtMs);
    assert.equal(cleaned[0].state,'complete');
    await assert.rejects(()=>restarted.releaseUncreatedPlan(planned()),/converted host expense cannot be released/);
    assert.equal(restarted.poolStatus('pool').heldMicros,poolAtStartup.heldMicros);
    assert.throws(()=>restarted.reserveAttempt({...req(scope('lease-after',now+20_000)),now:now+20_000}),/exact lease fence is unavailable/);
  } finally { restarted?.close();peer?.close();budget?.close();watchdog?.close();await rm(dir,{recursive:true,force:true}) }
});

test('uncreated host plan releases only after provider verifies both names absent',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'gcp-plan-release-'));
  let present=false,budget;
  try{
    const files=await fundingFiles(dir);
    const control={observe:async()=>present?{instance:{id:'999',status:'RUNNING'},disk:null}:{instance:null,disk:null},deleteInstance:async()=>{},deleteDisk:async()=>{}};
    budget=await GcpSharedHostBudget.open(dir,control,files);
    const shape=planned();
    const first=await budget.planPinnedHost(shape);
    const held=budget.poolStatus('pool').heldMicros;
    assert(held>0);
    assert.equal((await budget.planPinnedHost(shape)).digest,first.digest);
    present=true;
    await assert.rejects(()=>budget.releaseUncreatedPlan(shape),/funding stays held/);
    assert.equal(budget.poolStatus('pool').heldMicros,held);
    present=false;
    await budget.releaseUncreatedPlan(shape);
    await budget.releaseUncreatedPlan(shape);
    assert.equal(budget.poolStatus('pool').heldMicros,0);
    await assert.rejects(()=>budget.planPinnedHost(shape),/planned host name or funding was rebound/);
    const other={...shape,name:'vm-attempted',diskName:'disk-attempted'};
    await budget.planPinnedHost(other);
    budget.markCreationAttempt(other);
    budget.markCreationAttempt(other);
    await assert.rejects(()=>budget.releaseUncreatedPlan(other),/attempted or converted host expense cannot be released/);
  }finally{budget?.close();await rm(dir,{recursive:true,force:true})}
});

test('unconverted trial host consumes operator budget and cannot be funded twice after restart',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'gcp-trial-host-'));
  const now=Date.now(),createdAtMs=now-60_000;
  let budget,restarted;
  try{
    const files=await fundingFiles(dir,now,18_000_000,'trial-pool');
    await writeFile(files.fundingFile,JSON.stringify({version:1,poolId:'trial-pool',budgetId:'trial-allocation-1',source:'trial',fundedMicros:18_000_000,contingencyPerHostMicros:100_000}),{mode:0o600});
    const control={observe:async requested=>({instance:{id:requested.instanceId,status:'RUNNING'},disk:{id:requested.diskId,users:[`projects/${requested.projectId}/zones/${requested.zone}/instances/${requested.name}`]}}),deleteInstance:async()=>{},deleteDisk:async()=>{}};
    const vm={projectId:pinned.projectId,zone:pinned.zone,name:pinned.name,id:pinned.instanceId,createdAtMs,terminationAtMs:createdAtMs+5_400_000,status:'RUNNING',machineType:pinned.machineType,vcpuCount:2,maxRunDurationSeconds:5400,instanceTerminationAction:'DELETE',automaticRestart:false,disks:[{id:identity.diskId,name:identity.diskName,boot:true,autoDelete:true,type:pinned.diskType,sizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140}]};
    budget=await GcpSharedHostBudget.open(dir,control,files);
    await budget.planPinnedHost(planned(),now);
    budget.markCreationAttempt(planned());
    const first=await budget.enrollPinnedHost({pinned,readInstance:async()=>vm,now});
    assert.equal(budget.hostStatus(first.hostId).attempts.length,0);
    const before=budget.poolStatus('trial-pool');
    assert.equal(before.hosts.length,1);
    assert(before.heldMicros>0);
    budget.close();budget=undefined;
    restarted=await GcpSharedHostBudget.open(dir,control,files);
    assert.deepEqual(restarted.poolStatus('trial-pool'),before);
    assert.deepEqual(await restarted.enrollPinnedHost({pinned,readInstance:async()=>vm,now:now+1000}),first);
    assert.deepEqual(restarted.poolStatus('trial-pool'),before);
    const secondIdentity={...identity,name:'vm-two',instanceId:'12346',diskName:'disk-two',diskId:'67891'};
    const secondPinned={...pinned,name:secondIdentity.name,instanceId:secondIdentity.instanceId};
    const secondVm={...vm,name:secondIdentity.name,id:secondIdentity.instanceId,disks:[{...vm.disks[0],name:secondIdentity.diskName,id:secondIdentity.diskId}]};
    await writeFile(files.fundingFile,JSON.stringify({version:1,poolId:'trial-pool',budgetId:'trial-allocation-1',source:'trial',fundedMicros:160_000_000,contingencyPerHostMicros:100_000}),{mode:0o600});
    await assert.rejects(()=>restarted.planPinnedHost(planned(secondPinned,secondIdentity.diskName),now+1000),/operator pool budget was rebound/);
    await writeFile(files.fundingFile,JSON.stringify({version:1,poolId:'trial-pool',budgetId:'trial-allocation-1',source:'trial',fundedMicros:18_000_000,contingencyPerHostMicros:100_000}),{mode:0o600});
    await assert.rejects(()=>restarted.planPinnedHost(planned(secondPinned,secondIdentity.diskName),now+1000),/operator subscription or trial host budget is exhausted/);
    assert.equal(restarted.poolStatus('trial-pool').hosts.length,1);
  }finally{restarted?.close();budget?.close();await rm(dir,{recursive:true,force:true})}
});
