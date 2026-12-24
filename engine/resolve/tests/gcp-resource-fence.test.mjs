import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GcpResourceFence, createGcloudResourceControl, enrollPinnedGcpResourceFence, readGcloudPhysicalInstance } from '../dist/service/gcp-resource-fence.js';
import { GcpSharedHostBudget } from '../dist/service/gcp-shared-host-budget.js';
import { fundingFiles } from './gcp-host-funding-fixture.mjs';

const identity = { projectId:'project', zone:'asia-south1-b', name:'vm', instanceId:'12345', diskName:'disk', diskId:'67890' };
const user = 'https://www.googleapis.com/compute/v1/projects/project/zones/asia-south1-b/instances/vm';
const input = { leaseId:'lease', expiresAt:new Date(1900).toISOString(), identity, enrolledAtMs:1000, vmDeletionAtMs:2000, diskReclaimAtMs:3000 };
const temporary = async fn => { const dir=await mkdtemp(join(tmpdir(),'gcp-fence-')); try { await fn(dir); } finally { await rm(dir,{recursive:true,force:true}); } };
const exec=promisify(execFile);
function fakeControl() {
  const state = { instance:{id:identity.instanceId,status:'RUNNING'}, disk:{id:identity.diskId,users:[user]}, calls:[], ambiguous:false };
  return { state, control:{
    async observe() { if(state.ambiguous) throw Error('provider describe timed out'); return structuredClone({instance:state.instance,disk:state.disk}); },
    async deleteInstance() { state.calls.push('vm'); state.instance=null; state.disk.users=[]; },
    async deleteDisk() { state.calls.push('disk'); state.disk=null; },
  } };
}

test('durable exact-lease fence survives restart and verifies both resource removals', async () => temporary(async dir => {
  const {state,control}=fakeControl();
  let fence=await GcpResourceFence.open(dir,control);
  const receipt=await fence.enroll(input);
  assert.match(receipt.digest,/^sha256:[a-f0-9]{64}$/);
  assert.throws(()=>fence.requireAdmission('lease',identity,1000,input.expiresAt,1500),/heartbeat is stale/);
  assert.deepEqual(await fence.sweep(1999),[{leaseId:'lease',state:'pending'}]);
  const admission=fence.requireAdmission('lease',identity,1000,input.expiresAt,2000);
  assert.equal(admission.vmDeletionDeadlineMs,1000);
  assert.equal(admission.heartbeatAtMs,1999);
  assert.throws(()=>fence.requireAdmission('lease',identity,1000,input.expiresAt,17_001),/heartbeat is stale/);
  fence.close();
  fence=await GcpResourceFence.open(dir,control);
  assert.equal(fence.status('lease').receipt.digest,receipt.digest);
  assert.deepEqual(await fence.sweep(2000),[{leaseId:'lease',state:'pending'}]);
  assert.deepEqual(state.calls,['vm']);
  assert.deepEqual(await fence.sweep(3000),[{leaseId:'lease',state:'complete'}]);
  assert.deepEqual(state.calls,['vm','disk']);
  assert.deepEqual(await fence.sweep(4000),[]);
  assert.deepEqual({vmGone:fence.status('lease').vmGone,diskGone:fence.status('lease').diskGone},{vmGone:true,diskGone:true});
  fence.close();
}));

test('ambiguous reads, name reuse and foreign disk attachments stay pending without deletion', async () => temporary(async dir => {
  const {state,control}=fakeControl();
  const fence=await GcpResourceFence.open(dir,control);
  await fence.enroll(input);
  state.ambiguous=true;
  assert.equal((await fence.sweep(4000))[0].state,'uncertain');
  state.ambiguous=false;
  state.instance.id='replacement';
  assert.match((await fence.sweep(4000))[0].reason,/name was reused/);
  assert.deepEqual(state.calls,[]);
  state.instance={id:identity.instanceId,status:'RUNNING'};
  state.disk.users=['projects/project/zones/asia-south1-b/instances/other'];
  assert.equal((await fence.sweep(4000))[0].state,'uncertain');
  assert.deepEqual(state.calls,[]);
  assert.equal(fence.status('lease').diskGone,false);
  fence.close();
}));

test('lease cannot be rebound to another deadline or exact disk', async () => temporary(async dir => {
  const {control}=fakeControl();
  const fence=await GcpResourceFence.open(dir,control);
  const receipt=await fence.enroll(input);
  assert.deepEqual(await fence.enroll(input),receipt);
  await assert.rejects(()=>fence.enroll({...input,leaseId:'other'}),/previously owned/);
  await assert.rejects(()=>fence.enroll({...input,diskReclaimAtMs:3500}),/rebound/);
  await assert.rejects(()=>fence.enroll({...input,identity:{...identity,diskId:'99999'}}),/rebound/);
  fence.close();
}));

test('operator gcloud reader takes VM, machine and disk values from exact live JSON', async () => temporary(async dir => {
  const cli=join(dir,'gcloud'), createdAtMs=Date.now()-1000;
  const createdAt=new Date(createdAtMs).toISOString(), terminationTime=new Date(createdAtMs+5_400_000).toISOString();
  await writeFile(cli,`#!/usr/bin/env node
const args=process.argv.slice(2);
const key=args.slice(1,4).join(' ');
const values={
 'compute instances describe':{id:'12345',name:'vm',zone:'projects/project/zones/asia-south1-b',creationTimestamp:${JSON.stringify(createdAt)},status:'RUNNING',machineType:'zones/asia-south1-b/machineTypes/n4-standard-2',metadata:{items:[{key:'serial-port-logging-enable',value:'false'},{key:'serial-port-enable',value:'false'}]},scheduling:{terminationTime:${JSON.stringify(terminationTime)},instanceTerminationAction:'DELETE',automaticRestart:false},disks:[{boot:true,autoDelete:true,source:'zones/asia-south1-b/disks/disk'}]},
 'compute machine-types describe':{name:'n4-standard-2',guestCpus:2},
 'compute disks describe':{id:'67890',name:'disk',zone:'projects/project/zones/asia-south1-b',type:'zones/asia-south1-b/diskTypes/hyperdisk-balanced',sizeGb:'120',provisionedIops:'3000',provisionedThroughput:'140',users:['${user}']}
};
if(!args.includes('--project=project')||!args.includes('--zone=asia-south1-b')||!values[key])process.exit(7);
process.stdout.write(JSON.stringify(values[key]));
`);
  await chmod(cli,0o700);
  const pinned={projectId:'project',zone:'asia-south1-b',name:'vm',instanceId:'12345',machineType:'n4-standard-2',vcpuCount:2,diskType:'hyperdisk-balanced',diskSizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140,maxRunDurationSeconds:5400};
  const actual=await readGcloudPhysicalInstance(pinned,cli);
  assert.equal(actual.vcpuCount,2);
  assert.equal(actual.disks[0].provisionedThroughputMb,140);
  assert.equal(actual.instanceTerminationAction,'DELETE');
  assert.equal(actual.terminationAtMs,createdAtMs+5_400_000);
  await assert.rejects(()=>readGcloudPhysicalInstance({...pinned,instanceId:'wrong'},cli),/identity changed/);
}));

test('gcloud absence requires both an empty list and exact not-found; other errors remain uncertain', async () => temporary(async dir => {
  const cli=join(dir,'gcloud'), mode=join(dir,'mode');
  await writeFile(mode,'not-found');
  await writeFile(cli,`#!/usr/bin/env node
const fs=require('node:fs');
const args=process.argv.slice(2), kind=args[2], action=args[3];
if(!args.includes('--project=project') || !args.includes('--zones=asia-south1-b') && !args.includes('--zone=asia-south1-b'))process.exit(7);
if(action==='list'){process.stdout.write('[]');process.exit(0)}
const mode=fs.readFileSync(${JSON.stringify(mode)},'utf8');
if(mode==='not-found'){process.stderr.write("The resource 'projects/project/zones/asia-south1-b/"+(kind==='instances'?'instances/vm':'disks/disk')+"' was not found");process.exit(1)}
process.stderr.write('permission denied');process.exit(1);
`);
  await chmod(cli,0o700);
  const control=createGcloudResourceControl(cli);
  assert.deepEqual(await control.observe(identity),{instance:null,disk:null});
  await writeFile(mode,'denied');
  await assert.rejects(()=>control.observe(identity),/permission denied/);
}));

test('resource fence accepts only the exact registered lease after watchdog observes it', async () => temporary(async dir => {
  const {control}=fakeControl();
  const fence=await GcpResourceFence.open(dir,control);
  const now=Date.now(), createdAtMs=now-1000;
  const receipt={leaseId:'lease',expiresAt:new Date(now+60_000).toISOString(),identity,enrolledAtMs:now,vmDeletionAtMs:now+5_400_000,diskReclaimAtMs:now+5_400_000};
  await fence.enroll(receipt);
  const expiresAt=new Date(now+60_000).toISOString(), sha='sha256:'+'a'.repeat(64);
  const pinned={projectId:'project',zone:identity.zone,name:'vm',instanceId:identity.instanceId,machineType:'n4-standard-2',vcpuCount:2,diskType:'hyperdisk-balanced',diskSizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140,maxRunDurationSeconds:5400};
  const scope={tenantId:'tenant',repositoryId:'repo',revision:'revision',sourceAccessRef:'source',grantGeneration:1,attemptId:'attempt',leaseId:'lease',maxQuanta:2,expiresAt};
  const axes=['image-build','network-ingress','egress','provider-logs','retry','cleanup','tax'];
  const live={instance:{projectId:'project',zone:identity.zone,name:'vm',id:identity.instanceId,createdAtMs,status:'RUNNING',machineType:'n4-standard-2',vcpuCount:2,maxRunDurationSeconds:5400,instanceTerminationAction:'DELETE',automaticRestart:false,disks:[{id:identity.diskId,name:identity.diskName,boot:true,autoDelete:true,type:'hyperdisk-balanced',sizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140}]},host:{leaseId:'lease',placementId:'placement',evidenceDigest:sha,expiresAt,guestVcpuCount:1,guestMaxLifetimeMs:3_600_000,guestNetworkMode:'closed',guestEgressQuotaBytes:0},additional:Object.fromEntries(axes.map(axis=>[axis,{leaseId:'lease',maximumUnits:2,enforcement:`independent-${axis}`,evidenceDigest:sha,expiresAt}]))};
  const admit=()=>fence.requireAdmission('lease',identity,createdAtMs,expiresAt);
  assert.throws(admit,/watchdog heartbeat is stale/);
  await fence.sweep(now);
  assert.equal(admit().receipt.leaseId,'lease');
  assert.throws(()=>fence.requireAdmission('lease',{...identity,diskId:'99999'},createdAtMs,expiresAt),/exact lease fence is unavailable/);
  fence.close();
}));

test('operator enrollment derives exact IDs and deadlines from live pinned GCP state',async()=>temporary(async dir=>{
  const {control}=fakeControl();
  const fence=await GcpResourceFence.open(dir,control);
  const now=Date.now(), pinned={projectId:'project',zone:identity.zone,name:'vm',instanceId:identity.instanceId,machineType:'n4-standard-2',vcpuCount:2,diskType:'hyperdisk-balanced',diskSizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140,maxRunDurationSeconds:5400};
  const vm={projectId:'project',zone:identity.zone,name:'vm',id:identity.instanceId,createdAtMs:now-1000,terminationAtMs:now-1000+5_400_000,status:'RUNNING',machineType:'n4-standard-2',vcpuCount:2,maxRunDurationSeconds:5400,instanceTerminationAction:'DELETE',automaticRestart:false,disks:[{id:identity.diskId,name:identity.diskName,boot:true,autoDelete:true,type:'hyperdisk-balanced',sizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140}]};
  const expiresAt=new Date(now+60_000).toISOString();
  const enroll=override=>enrollPinnedGcpResourceFence({fence,pinned,leaseId:'lease',expiresAt,readInstance:async()=>({...vm,...override}),now});
  const receipt=await enroll();
  assert.deepEqual(receipt.identity,identity);
  assert.equal(receipt.vmDeletionAtMs,vm.createdAtMs+5_280_000);
  assert.equal(receipt.diskReclaimAtMs,vm.createdAtMs+5_370_000);
  assert.deepEqual(await enrollPinnedGcpResourceFence({fence,pinned,leaseId:'lease',expiresAt,readInstance:async()=>vm,now:now+1000}),receipt);
  await assert.rejects(()=>enrollPinnedGcpResourceFence({fence,pinned,leaseId:'lease',expiresAt:new Date(now+61_000).toISOString(),readInstance:async()=>vm,now:now+1000}),/cannot rebind/);
  await assert.rejects(()=>enroll({automaticRestart:true}),/differs from operator pin/);
  await assert.rejects(()=>enroll({terminationAtMs:vm.createdAtMs+5_700_000}),/provider termination exceeds funded host lifetime/);
  await assert.rejects(()=>enrollPinnedGcpResourceFence({fence,pinned,leaseId:'other',expiresAt:new Date(now+5_300_000).toISOString(),readInstance:async()=>vm,now}),/cannot cover proposed lease/);
  fence.close();
}));

test('shipped enrollment command registers the exact live resource using fake gcloud',async()=>temporary(async dir=>{
  const cli=join(dir,'gcloud'), configFile=join(dir,'config.json'), state=join(dir,'state');
  const createdAtMs=Date.now()-1000, createdAt=new Date(createdAtMs).toISOString(), terminationTime=new Date(createdAtMs+5_400_000).toISOString();
  await writeFile(cli,`#!/usr/bin/env node
const args=process.argv.slice(2), resource=args[2], action=args[3];
if(!args.includes('--project=project')||!args.some(value=>value==='--zone=asia-south1-b'||value==='--zones=asia-south1-b'))process.exit(7);
if(action==='list'){process.stdout.write(JSON.stringify([{name:resource==='instances'?'vm':'disk',id:resource==='instances'?'12345':'67890'}]));process.exit(0)}
const values={
 instances:{id:'12345',name:'vm',zone:'projects/project/zones/asia-south1-b',creationTimestamp:${JSON.stringify(createdAt)},status:'RUNNING',machineType:'zones/asia-south1-b/machineTypes/n4-standard-2',metadata:{items:[{key:'serial-port-logging-enable',value:'false'},{key:'serial-port-enable',value:'false'}]},scheduling:{terminationTime:${JSON.stringify(terminationTime)},instanceTerminationAction:'DELETE',automaticRestart:false},disks:[{boot:true,autoDelete:true,source:'zones/asia-south1-b/disks/disk'}]},
 'machine-types':{name:'n4-standard-2',guestCpus:2},
 disks:{id:'67890',name:'disk',zone:'projects/project/zones/asia-south1-b',type:'zones/asia-south1-b/diskTypes/hyperdisk-balanced',sizeGb:'120',provisionedIops:'3000',provisionedThroughput:'140',users:['${user}']}
};
if(action!=='describe'||!values[resource])process.exit(8);
process.stdout.write(JSON.stringify(values[resource]));
`);
  await chmod(cli,0o700);
  const pinned={projectId:'project',zone:identity.zone,name:'vm',instanceId:identity.instanceId,machineType:'n4-standard-2',vcpuCount:2,diskType:'hyperdisk-balanced',diskSizeGiB:120,provisionedIops:3000,provisionedThroughputMb:140,maxRunDurationSeconds:5400};
  const funding=await fundingFiles(dir,Date.now());
  await writeFile(configFile,JSON.stringify({physicalCost:{tariffsFile:funding.tariffsFile,gcp:{pinned,fenceDirectory:state,hostFundingFile:funding.fundingFile}}}),{mode:0o600});
  const planScript=new URL('../scripts/gcp-host-budget-plan.mjs',import.meta.url).pathname;
  const {stdout:plannedOutput}=await exec(process.execPath,[planScript,'plan',configFile,'project',identity.zone,'vm','disk'],{env:{...process.env,PATH:`${dir}:${process.env.PATH}`},timeout:15000});
  assert.equal(JSON.parse(plannedOutput).kind,'GcpPlannedHostFunding');
  const {stdout:attemptOutput}=await exec(process.execPath,[planScript,'attempt',configFile,'project',identity.zone,'vm','disk'],{env:{...process.env,PATH:`${dir}:${process.env.PATH}`},timeout:15000});
  assert.equal(JSON.parse(attemptOutput).kind,'GcpHostCreationAttemptFunded');
  const expiresAt=new Date(Date.now()+60_000).toISOString();
  const script=new URL('../scripts/gcp-resource-fence-enroll.mjs',import.meta.url).pathname;
  const {stdout}=await exec(process.execPath,[script,configFile],{env:{...process.env,PATH:`${dir}:${process.env.PATH}`},timeout:15000});
  const result=JSON.parse(stdout);
  assert.equal(result.identity.diskId,'67890');
  const {control}=fakeControl();
  const fence=await GcpResourceFence.open(state,control);
  assert.equal(fence.status(result.hostId).receipt.identity.diskId,'67890');
  const budget=await GcpSharedHostBudget.open(state,control,funding);
  assert.equal(budget.hostStatus(result.hostId).receipt.digest,result.digest);
  budget.close();
  fence.close();
}));
