import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {compileBuildResources,runResourceBoundBuild} from '@thewrkr/worlds-worker/build/build-resources';
const resources={memoryMB:512,cpus:0.5,buildkitImage:'moby/buildkit@sha256:'+'a'.repeat(64)};
async function fixture(t,{wrongMemory=false,buildFails=false,residue=false}={}){
 const directory=await mkdtemp(join(tmpdir(),'worlds-builder-'));t.after(()=>rm(directory,{recursive:true,force:true}));const receiptFile=join(directory,'lease.json'),calls=[];let node;
 const backend={async run(args){calls.push(args);if(args[0]==='info')return 'owned-engine';if(args[0]==='buildx'&&args[1]==='create'){const intent=JSON.parse(await readFile(receiptFile));assert.equal(intent.status,'allocating');node=args[args.indexOf('--node')+1];return '';}
 if(args[0]==='inspect')return JSON.stringify([{Id:'owned',Name:'/buildx_buildkit_'+node,Image:'sha256:actual',HostConfig:{Memory:wrongMemory?0:512*1048576,MemorySwap:512*1048576,CpuPeriod:100000,CpuQuota:50000,RestartPolicy:{Name:'no'}},Mounts:[{Type:'volume',Name:'buildx_buildkit_'+node+'_state',Destination:'/var/lib/buildkit'}]}]);
 if(args[0]==='buildx'&&args[1]==='build'){assert.ok(args.includes('--load'));assert.equal(JSON.parse(await readFile(receiptFile)).status,'building');if(buildFails)throw new Error('compiler failed');return 'built';}
 if(args[0]==='ps')return residue?'owned':'';return '';}};
 return {directory,receiptFile,backend,calls};
}
test('bound source builder persists intent, verifies cgroup and independently checks removal',async t=>{
 const f=await fixture(t);const result=await runResourceBoundBuild({...f,resources,args:['build','--network','none','/owned/context']});assert.equal(result.output,'built');assert.equal(result.lease.cleanup.verified,true);assert.equal(result.lease.limits.maxParallelism,1);assert.equal(f.calls.filter(a=>a[0]==='buildx'&&a[1]==='build').length,1);
});
test('unenforced memory prevents build and failed builds still verify cleanup',async t=>{
 const invalid=await fixture(t,{wrongMemory:true});await assert.rejects(runResourceBoundBuild({...invalid,resources,args:['build','context']}),/not enforced/);assert.ok(!invalid.calls.some(a=>a[0]==='buildx'&&a[1]==='build'));assert.equal(JSON.parse(await readFile(invalid.receiptFile)).cleanup.verified,true);
 const failed=await fixture(t,{buildFails:true});await assert.rejects(runResourceBoundBuild({...failed,resources,args:['build','context']}),/compiler failed/);assert.equal(JSON.parse(await readFile(failed.receiptFile)).cleanup.verified,true);
});
test('builder residue remains a durable failed obligation',async t=>{
 const f=await fixture(t,{residue:true});await assert.rejects(runResourceBoundBuild({...f,resources,args:['build','context']}),/cleanup remains/);assert.equal(JSON.parse(await readFile(f.receiptFile)).cleanup.verified,false);
 assert.throws(()=>compileBuildResources({...resources,buildkitImage:'moby/buildkit:latest'}),/pinned/);assert.throws(()=>compileBuildResources({...resources,memoryMB:Infinity}),/limits/);
});
test('recovery refuses live owners and changed engines, then removes only recorded dead-owner builder',async t=>{
 const {recoverBuildLease}=await import('@thewrkr/worlds-worker/build/build-resources');const {atomicWrite}=await import('@thewrkr/worlds-store/core/persistence');
 const f=await fixture(t,{residue:true});await assert.rejects(runResourceBoundBuild({...f,resources,args:['build','context']}));
 await assert.rejects(recoverBuildLease({backend:f.backend,receiptFile:f.receiptFile}),/still alive/);
 const {spawn}=await import('node:child_process');const {once}=await import('node:events');const child=spawn(process.execPath,['-e','']);await once(child,'exit');
 const lease=JSON.parse(await readFile(f.receiptFile));lease.ownerPid=child.pid;atomicWrite(f.receiptFile,lease);
 const calls=[],backend={async run(args){calls.push(args);if(args[0]==='info')return 'wrong-engine';return '';}};
 await assert.rejects(recoverBuildLease({backend,receiptFile:f.receiptFile}),/another engine/);assert.ok(!calls.some(a=>a[0]==='buildx'));
 backend.run=async args=>{calls.push(args);return args[0]==='info'?'owned-engine':'';};
 const recovered=await recoverBuildLease({backend,receiptFile:f.receiptFile});assert.equal(recovered.status,'recovered');assert.equal(recovered.cleanup.verified,true);assert.deepEqual(calls.find(a=>a[0]==='buildx'),['buildx','rm','--force',lease.id]);
});

test('build shares scheduler capacity, persists its fence before allocation and releases only after verified cleanup',async t=>{
 const {LeaseScheduler}=await import('@thewrkr/worlds-core/core/scheduler');
 const f=await fixture(t),scheduler=new LeaseScheduler({directory:join(f.directory,'scheduler'),capacity:{cpu:1,memoryMb:768},autoTickMs:0});t.after(()=>scheduler.close());
 const world=await scheduler.reserve({id:'world-holder',owner:'runtime:test',cpu:0.5,memoryMb:512,resources:[{path:'/world/existing',mode:'write'}]});
 await assert.rejects(runResourceBoundBuild({...f,resources,args:['build','context'],scheduler,schedulerOwner:'build:test'}),error=>error.code==='BUSY');
 assert.ok(!f.calls.some(a=>a[0]==='buildx'&&a[1]==='create'));assert.equal(scheduler.usage().memoryMb,512);
 scheduler.release(world.id,{fence:world.fence,cleanupVerified:true});
 const original=f.backend.run;let observed=false;
 f.backend.run=async args=>{
  if(args[0]==='buildx'&&args[1]==='create'){
   const lease=JSON.parse(await readFile(f.receiptFile)),reservation=scheduler.get(lease.scheduling.id);
   assert.equal(lease.scheduling.fence,reservation.fence);assert.equal(reservation.memoryMb,512);assert.equal(reservation.cpu,0.5);
   await assert.rejects(scheduler.reserve({id:'competing-world',owner:'runtime:test',cpu:0.5,memoryMb:512,resources:[{path:'/world/other',mode:'write'}]}),error=>error.code==='BUSY');observed=true;
  }
  return original(args);
 };
 const result=await runResourceBoundBuild({...f,resources,args:['build','context'],scheduler,schedulerOwner:'build:test'});
 assert.equal(observed,true);assert.equal(result.lease.scheduling.released,true);assert.equal(scheduler.get(result.lease.scheduling.id).status,'released');assert.equal(scheduler.usage().leases,0);
});

test('scheduled residue survives restart and cannot recover without the original scheduler',async t=>{
 const {LeaseScheduler}=await import('@thewrkr/worlds-core/core/scheduler'),{recoverBuildLease}=await import('@thewrkr/worlds-worker/build/build-resources'),{atomicWrite}=await import('@thewrkr/worlds-store/core/persistence');
 const f=await fixture(t,{residue:true}),settings={directory:join(f.directory,'scheduler'),capacity:{cpu:1,memoryMb:768},autoTickMs:0};let scheduler=new LeaseScheduler(settings);t.after(()=>scheduler.close());
 await assert.rejects(runResourceBoundBuild({...f,resources,args:['build','context'],scheduler,schedulerOwner:'build:test'}),/cleanup remains/);
 assert.equal(scheduler.usage().memoryMb,512);scheduler.close();scheduler=new LeaseScheduler(settings);assert.equal(scheduler.usage().memoryMb,512);
 const {spawn}=await import('node:child_process'),{once}=await import('node:events');const child=spawn(process.execPath,['-e','']);await once(child,'exit');
 const lease=JSON.parse(await readFile(f.receiptFile));lease.ownerPid=child.pid;delete lease.scheduling.fence;atomicWrite(f.receiptFile,lease); // Simulate grant-before-receipt-fence window.
 await assert.rejects(recoverBuildLease({backend:f.backend,receiptFile:f.receiptFile}),/Original build scheduler/);
 const backend={async run(args){return args[0]==='info'?'owned-engine':'';}};
 const recovered=await recoverBuildLease({backend,receiptFile:f.receiptFile,scheduler});
 assert.equal(recovered.cleanup.verified,true);assert.equal(recovered.scheduling.released,true);assert.equal(scheduler.usage().leases,0);
});

test('a late successful build cannot become complete after scheduler expiry; cleanup still releases its held budget',async t=>{
 const {LeaseScheduler}=await import('@thewrkr/worlds-core/core/scheduler');let now=1000;
 const f=await fixture(t),scheduler=new LeaseScheduler({directory:join(f.directory,'scheduler'),capacity:{cpu:1,memoryMb:768},autoTickMs:0,now:()=>now});t.after(()=>scheduler.close());
 const original=f.backend.run;
 f.backend.run=async args=>{const result=await original(args);if(args[0]==='buildx'&&args[1]==='build'){now+=2200000;assert.equal(scheduler.usage().leases,1);}return result;};
 await assert.rejects(runResourceBoundBuild({...f,resources,args:['build','context'],scheduler,schedulerOwner:'build:test'}),/expired during execution/);
 const lease=JSON.parse(await readFile(f.receiptFile));assert.equal(lease.status,'failed');assert.equal(lease.cleanup.verified,true);assert.equal(lease.scheduling.released,true);assert.equal(scheduler.usage().leases,0);
});

test('recovery refuses substituted scheduler and fence before any backend action',async t=>{
 const {LeaseScheduler}=await import('@thewrkr/worlds-core/core/scheduler'),{recoverBuildLease}=await import('@thewrkr/worlds-worker/build/build-resources'),{atomicWrite}=await import('@thewrkr/worlds-store/core/persistence');
 const f=await fixture(t),scheduler=new LeaseScheduler({directory:join(f.directory,'scheduler'),capacity:{cpu:1,memoryMb:768},autoTickMs:0}),other=new LeaseScheduler({directory:join(f.directory,'other'),capacity:{cpu:1,memoryMb:768},autoTickMs:0});t.after(()=>{scheduler.close();other.close();});
 const result=await runResourceBoundBuild({...f,resources,args:['build','context'],scheduler,schedulerOwner:'build:test'});
 const calls=[],backend={async run(args){calls.push(args);throw new Error('backend must not be reached');}};
 await assert.rejects(recoverBuildLease({backend,receiptFile:f.receiptFile,scheduler:other}),/Original build scheduler/);
 const lease=structuredClone(result.lease);lease.scheduling.fence++;atomicWrite(f.receiptFile,lease);
 await assert.rejects(recoverBuildLease({backend,receiptFile:f.receiptFile,scheduler}),/reservation mismatch/);assert.equal(calls.length,0);
});

test('aborted build command still runs unsignalled cleanup and releases only verified capacity',async t=>{
 const {LeaseScheduler}=await import('@thewrkr/worlds-core/core/scheduler'),{existsSync}=await import('node:fs');
 const f=await fixture(t),scheduler=new LeaseScheduler({directory:join(f.directory,'scheduler'),capacity:{cpu:1,memoryMb:768},autoTickMs:0});t.after(()=>scheduler.close());
 const pre=new AbortController();pre.abort(new Error('pre-cancelled'));
 await assert.rejects(runResourceBoundBuild({...f,resources,args:['build','context'],scheduler,schedulerOwner:'build:test',signal:pre.signal}),/pre-cancelled/);assert.equal(f.calls.length,0);assert.equal(existsSync(f.receiptFile),false);
 const controller=new AbortController(),original=f.backend.run;let entered;const started=new Promise(r=>{entered=r;});
 f.backend.run=async(args,options={})=>{
  if(controller.signal.aborted)assert.equal(options.signal,undefined,'Cleanup cannot inherit cancellation');
  const value=await original(args);
  if(args[0]==='buildx'&&args[1]==='build'){assert.equal(options.signal,controller.signal);entered();return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true}));}
  return value;
 };
 const work=runResourceBoundBuild({...f,resources,args:['build','context'],scheduler,schedulerOwner:'build:test',signal:controller.signal}),failure=assert.rejects(work,/cancel-active/);
 await started;assert.equal(scheduler.usage().leases,1);controller.abort(new Error('cancel-active'));await failure;
 const lease=JSON.parse(await readFile(f.receiptFile));assert.equal(lease.cleanup.verified,true);assert.equal(lease.scheduling.released,true);assert.equal(scheduler.usage().leases,0);
});

test('oversized builder diagnostics retain identity without blocking terminal cleanup evidence',async t=>{
 const {boundedBuildObservation}=await import('@thewrkr/worlds-worker/build/build-resources');const {digest}=await import('@thewrkr/worlds-store/core/persistence');
 const f=await fixture(t),original=f.backend.run,huge='診断'.repeat(20000);let inspection=0;
 f.backend.run=async args=>{
  if(args[0]==='buildx'&&args[1]==='build')throw new Error(huge);
  if(args[0]==='exec')return huge;
  const result=await original(args);if(args[0]==='inspect'&&++inspection>1){const parsed=JSON.parse(result);parsed[0].State={Error:huge};return JSON.stringify(parsed);}return result;
 };
 await assert.rejects(runResourceBoundBuild({...f,resources,args:['build','context']}),error=>error.message===huge);
 const lease=JSON.parse(await readFile(f.receiptFile));assert.equal(lease.cleanup.verified,true);assert.equal(lease.status,'failed');assert.ok(Buffer.byteLength(JSON.stringify(lease,null,2))<8192);assert.ok(lease.error.includes(digest(JSON.stringify(huge))));assert.equal(lease.containerState.omitted,true);assert.equal(lease.containerState.digest,digest(JSON.stringify({Error:huge})));assert.ok(lease.memoryEvents.startsWith('Diagnostic omitted:'));assert.equal(boundedBuildObservation('small'),'small');
});
