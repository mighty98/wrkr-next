import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GcpSharedHostBudget } from '../dist/service/gcp-shared-host-budget.js';
import { GcpResourceFence } from '../dist/service/gcp-resource-fence.js';
import { ensureGcpN4Host, inspectGcpN4Host } from '../dist/service/gcp-n4-provisioner.js';
import { fundingFiles } from './gcp-host-funding-fixture.mjs';

const sha=value=>`sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const shape={projectId:'project',zone:'asia-south1-b',name:'proof-host',diskName:'proof-host',machineType:'n4-standard-2',vcpuCount:2,diskType:'hyperdisk-balanced',diskSizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140,maxRunDurationSeconds:5400};
const scope={tenantId:'tenant',repositoryId:'repo',revision:'revision',sourceAccessRef:'source',grantGeneration:1,attemptId:'attempt',leaseId:'lease',maxQuanta:2,expiresAt:new Date(Date.now()+60_000).toISOString()};
function cap(){
  const placement={placementId:'placement',incarnation:'incarnation',tenantId:scope.tenantId,repositoryId:scope.repositoryId,sourceAccessRef:scope.sourceAccessRef,grantGeneration:scope.grantGeneration};
  const quoteBinding={attemptId:scope.attemptId,leaseId:scope.leaseId,expiresAt:scope.expiresAt};
  const limits={vcpuCount:1,memoryMiB:1024,maxLifetimeMs:3_600_000,maxShutdownMs:30_000,maxRootfsBytes:10*1024**3,maxConsoleLogBytes:1024*1024,guestNetworkMode:'public-build-egress',guestPublicNetworkBytes:33_554_432,hostIngressBytes:100_000_000,hostEgressBytes:100_000_000};
  const available={remainingLifetimeMs:3_500_000,guestPublicNetworkBytes:33_554_432,hostIngressBytes:100_000_000,hostEgressBytes:100_000_000};
  return {kind:'WorldsPhysicalHostCapReadiness',version:1,ready:true,placement,quoteBinding,limits,available,capDigest:sha({placement,quoteBinding,limits}),observedAt:new Date().toISOString(),validUntil:new Date(Date.now()+9000).toISOString(),scope:'live-jailed-host-kernel-caps-not-provider-billed-parity'};
}
function fake(dir,createdAtMs){
  let present=false,createCalls=0,watchdog,interval,uncertainWithVm=true,requestedTerminationAtMs;
  const resource={observe:async()=>present?{instance:{id:'12345',status:'RUNNING'},disk:{id:'67890',users:['projects/project/zones/asia-south1-b/instances/proof-host']}}:{instance:null,disk:null},deleteInstance:async()=>{present=false},deleteDisk:async()=>{present=false}};
  const vm={projectId:shape.projectId,zone:shape.zone,name:shape.name,id:'12345',createdAtMs,status:'RUNNING',machineType:shape.machineType,vcpuCount:2,maxRunDurationSeconds:5400,instanceTerminationAction:'DELETE',automaticRestart:false,disks:[{id:'67890',name:shape.diskName,boot:true,autoDelete:true,type:shape.diskType,sizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140}]};
  const cloud={describeInstance:async()=>present?'12345':null,createInstance:async(config,terminationAtMs)=>{createCalls++;requestedTerminationAtMs=terminationAtMs;if(uncertainWithVm)present=true;throw Error('provider response lost')},readInstance:async()=>({...vm,terminationAtMs:requestedTerminationAtMs}),verifyPrecreate:async()=>{},verifyLive:async()=>{},startWatchdog:async()=>{if(!watchdog){watchdog=await GcpResourceFence.open(dir,resource);interval=setInterval(()=>{void watchdog.sweep().catch(()=>{})},5)}}};
  return {resource,cloud,get createCalls(){return createCalls},get requestedTerminationAtMs(){return requestedTerminationAtMs},set uncertainWithVm(value){uncertainWithVm=value},async close(){clearInterval(interval);watchdog?.close()}};
}

test('operator provisioner funds before create, recovers ambiguous success, reuses exact host, and requires placement cap',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'n4-provision-'));
  const now=Date.now(),fakeHost=fake(dir,now),funding=await fundingFiles(dir,now);
  const config={version:1,controlProjectId:'control-project',shape,image:'projects/ubuntu-os-cloud/global/images/ubuntu-2404-exact',imageId:'34567',network:'existing-vpc',subnet:'existing-subnet',networkTag:'proof-n4',firewallRule:'proof-iap',pinFile:join(dir,'pin.json')};
  let budget;
  try{
    budget=await GcpSharedHostBudget.open(dir,fakeHost.resource,funding);
    await assert.rejects(()=>ensureGcpN4Host({config:{...config,controlProjectId:shape.projectId},budget,cloud:fakeHost.cloud}),/separate control\/guest projects/);
    assert.equal(fakeHost.createCalls,0);
    const first=await ensureGcpN4Host({config,budget,cloud:fakeHost.cloud,now});
    assert.equal(first.instanceId,'12345');
    assert.equal(fakeHost.createCalls,1);
    assert.equal(fakeHost.requestedTerminationAtMs,budget.plannedStatus(shape).receipt.reservedAtMs+(shape.maxRunDurationSeconds+300)*1000-30_000);
    assert.equal(budget.plannedStatus(shape).state,'converted');
    assert.equal(budget.poolStatus('pool').hosts.length,1);
    const second=await ensureGcpN4Host({config,budget,cloud:fakeHost.cloud});
    assert.equal(second.hostId,first.hostId);
    assert.equal(fakeHost.createCalls,1);
    await assert.rejects(()=>inspectGcpN4Host({config,budget,cloud:fakeHost.cloud,scope}),/placement reader is unavailable/);
    const ready=await inspectGcpN4Host({config,budget,cloud:fakeHost.cloud,scope,readHostCap:async()=>cap()});
    assert.equal(ready.placement.placementId,'placement');
    await assert.rejects(()=>inspectGcpN4Host({config,budget,cloud:fakeHost.cloud,scope,readHostCap:async()=>({...cap(),validUntil:new Date(Date.now()-1000).toISOString()})}),/stale or not bound/);
  }finally{budget?.close();await fakeHost.close();await rm(dir,{recursive:true,force:true})}
});

test('ambiguous absent create remains funded and cannot be blindly retried',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'n4-uncertain-'));
  const now=Date.now(),fakeHost=fake(dir,now-1000),funding=await fundingFiles(dir,now);
  fakeHost.uncertainWithVm=false;
  const config={version:1,controlProjectId:'control-project',shape,image:'projects/ubuntu-os-cloud/global/images/ubuntu-2404-exact',imageId:'34567',network:'existing-vpc',subnet:'existing-subnet',networkTag:'proof-n4',firewallRule:'proof-iap',pinFile:join(dir,'pin.json')};
  let budget;
  try{
    budget=await GcpSharedHostBudget.open(dir,fakeHost.resource,funding);
    await assert.rejects(()=>ensureGcpN4Host({config,budget,cloud:fakeHost.cloud}),/outcome is uncertain/);
    assert.equal(fakeHost.createCalls,1);
    assert.equal(budget.plannedStatus(shape).creationAttempted,true);
    await assert.rejects(()=>ensureGcpN4Host({config,budget,cloud:fakeHost.cloud}),/outcome is uncertain/);
    assert.equal(fakeHost.createCalls,1);
    assert.equal(budget.poolStatus('pool').plans.length,1);
  }finally{budget?.close();await fakeHost.close();await rm(dir,{recursive:true,force:true})}
});

test('shipped gcloud control pins image ID, IAP firewall, and private NIC without creating any cloud resource in test',async()=>{
  const { writeFile, chmod, readFile }=await import('node:fs/promises');
  const { createGcloudN4Control }=await import('../dist/service/gcp-n4-provisioner.js');
  const dir=await mkdtemp(join(tmpdir(),'n4-gcloud-'));
  try{
    const cli=join(dir,'gcloud'),systemctl=join(dir,'systemctl'),log=join(dir,'create-args.json');
    await writeFile(cli,`#!/usr/bin/env node
const fs=require('node:fs');const a=process.argv.slice(2);const key=a.slice(1,4).join(' ');
if(key==='compute instances create'){fs.writeFileSync(${JSON.stringify(log)},JSON.stringify(a));process.stdout.write('{}');process.exit(0)}
const values={
 'compute images describe':{id:'34567',name:'ubuntu-2404-exact',status:'READY'},
 'compute networks subnets':{name:'existing-subnet',network:'projects/project/global/networks/existing-vpc'},
 'compute firewall-rules list':[{name:'proof-iap',network:'projects/project/global/networks/existing-vpc',direction:'INGRESS',targetTags:['proof-n4'],sourceRanges:['35.235.240.0/20'],allowed:[{IPProtocol:'tcp',ports:['22']}]}],
 'compute instances describe':{id:'12345',metadata:{items:[{key:'serial-port-logging-enable',value:'false'},{key:'serial-port-enable',value:'false'}]},networkInterfaces:[{network:'projects/project/global/networks/existing-vpc',subnetwork:'projects/project/regions/asia-south1/subnetworks/existing-subnet',accessConfigs:process.env.FAKE_PUBLIC?[{natIP:'1.2.3.4'}]:[]}],tags:{items:['proof-n4']}},
 'compute disks describe':{sourceImageId:'34567',sourceImage:'projects/ubuntu-os-cloud/global/images/ubuntu-2404-exact'}
};
if(!values[key])process.exit(7);process.stdout.write(JSON.stringify(values[key]));
`);
    await writeFile(systemctl,'#!/bin/sh\nexit 0\n');await chmod(cli,0o700);await chmod(systemctl,0o700);
    const cloud=createGcloudN4Control(cli,systemctl);
    const config={version:1,controlProjectId:'control-project',shape,image:'projects/ubuntu-os-cloud/global/images/ubuntu-2404-exact',imageId:'34567',network:'existing-vpc',subnet:'existing-subnet',networkTag:'proof-n4',firewallRule:'proof-iap',pinFile:join(dir,'pin.json')};
    await cloud.verifyPrecreate(config);
    await assert.rejects(()=>cloud.createInstance(config,Date.now()+shape.maxRunDurationSeconds*1000),/funded absolute termination is too near/);
    const terminationAtMs=Date.now()+(shape.maxRunDurationSeconds+300)*1000-30_000;
    await cloud.createInstance(config,terminationAtMs);
    await cloud.verifyLive(config,{...shape,instanceId:'12345'});
    const args=JSON.parse(await readFile(log,'utf8'));
    assert(args.includes('--no-address'));
    assert(args.includes('--no-service-account'));
    assert(args.includes('--no-scopes'));
    assert(args.includes(`--termination-time=${new Date(terminationAtMs).toISOString()}`));
    assert(args.includes('--instance-termination-action=DELETE'));
    assert(args.includes('--metadata=serial-port-logging-enable=false,serial-port-enable=false'));
    assert(args.includes('--image=ubuntu-2404-exact'));
    assert(!args.some(value=>value.startsWith('--image-family')));
    await assert.rejects(()=>cloud.verifyPrecreate({...config,imageId:'99999'}),/numeric identity/);
    process.env.FAKE_PUBLIC='1';
    await assert.rejects(()=>cloud.verifyLive(config,{...shape,instanceId:'12345'}),/public address differs/);
    delete process.env.FAKE_PUBLIC;
  }finally{delete process.env.FAKE_PUBLIC;await rm(dir,{recursive:true,force:true})}
});
