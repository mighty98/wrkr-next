import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {BuildJobs} from '@thewrkr/worlds-worker/build/build-jobs';import {LeaseScheduler} from '@thewrkr/worlds-core/core/scheduler';import {atomicWrite} from '@thewrkr/worlds-store/core/persistence';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
const resources={memoryMB:512,cpus:0.5,buildkitImage:'moby/buildkit@sha256:'+'a'.repeat(64)},image='sha256:'+'b'.repeat(64);

test('async build jobs bound active work, persist before dispatch, reuse completed identity and refuse key drift',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'pw-build-jobs-')),scheduler=new LeaseScheduler({directory:join(directory,'scheduler'),capacity:{cpu:1,memoryMb:1024},autoTickMs:0});
 let unblock,entered;const started=new Promise(r=>{entered=r;});let calls=0;
 const jobs=new BuildJobs({directory:join(directory,'builds'),scheduler,backend:{resolve:async()=>image},build:async(contract,options)=>{
  calls++;assert.equal(jobs.list()[0].status,'running');entered();await new Promise(r=>{unblock=r;});
  const receipt={image,buildResources:{cleanup:{verified:true},scheduling:{released:true}}};atomicWrite(options.receiptFile,receipt);return receipt;
 }});
 t.after(async()=>{unblock?.();await jobs.close();scheduler.close();rmSync(directory,{recursive:true,force:true});});
 const input={requestKey:'one',contract:{resources}},accepted=await jobs.submit(input);assert.equal(accepted.status,'accepted');await started;
 assert.equal((await jobs.submit(input)).reused,true);await assert.rejects(jobs.submit({...input,requestKey:'two'}),e=>e.code==='BUSY');
 await assert.rejects(jobs.submit({...input,allowNetwork:true}),e=>e.code==='CONFLICT');
 unblock();await Promise.all(jobs.active.values());assert.equal(jobs.get(accepted.id).status,'completed');assert.equal((await jobs.submit(input)).reused,true);assert.equal(calls,1);
 atomicWrite(jobs.receipt(accepted.id),{image:'changed'});await assert.rejects(jobs.submit(input),/receipt invalid/);
});

test('interrupted accepted build is retained incomplete and its key never dispatches compilation',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'pw-build-recovery-')),scheduler=new LeaseScheduler({directory:join(directory,'scheduler'),capacity:{cpu:1,memoryMb:1024},autoTickMs:0});
 const jobs=new BuildJobs({directory:join(directory,'builds'),scheduler,backend:{},build:async()=>{throw new Error('must not run');}});
 t.after(async()=>{await jobs.close();scheduler.close();rmSync(directory,{recursive:true,force:true});});
 const {contentDigest}=await import('@thewrkr/worlds-core/state/state');const input={requestKey:'interrupted',contract:{resources}},id=jobs.id(input.requestKey);
 jobs.save({id,inputDigest:contentDigest(input),status:'accepted',cleanupVerified:false});
 const results=await jobs.recover();assert.equal(results[0].status,'incomplete');assert.equal(results[0].cleanupVerified,true);
 const replay=await jobs.submit(input);assert.equal(replay.reused,true);assert.equal(replay.reason,'interrupted-build-not-replayed');assert.equal(jobs.active.size,0);
});

test('shutdown reports retained cleanup but releases its writer for recovery',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'pw-build-close-')),scheduler=new LeaseScheduler({directory:join(directory,'scheduler'),capacity:{cpu:1,memoryMb:1024},autoTickMs:0});
 t.after(()=>{scheduler.close();rmSync(directory,{recursive:true,force:true});});
 const settings={directory:join(directory,'builds'),scheduler,backend:{}},jobs=new BuildJobs(settings),id=jobs.id('retained');jobs.save({id,status:'incomplete',cleanupVerified:false});
 await assert.rejects(jobs.close(),/cleanup remains unverified/);
 const resumed=new BuildJobs(settings);assert.equal(resumed.get(id).cleanupVerified,false);resumed.save({id,status:'incomplete',cleanupVerified:true});await resumed.close();
});

test('recovery removes only job-owned staging and refuses a substituted symlink', { skip: WIN_SKIP }, async t=>{
 const {mkdirSync,writeFileSync,existsSync,symlinkSync,unlinkSync,readFileSync}=await import('node:fs');
 const directory=mkdtempSync(join(tmpdir(),'pw-staging-recovery-')),scheduler=new LeaseScheduler({directory:join(directory,'scheduler'),capacity:{cpu:1,memoryMb:1024},autoTickMs:0});
 const jobs=new BuildJobs({directory:join(directory,'builds'),scheduler,backend:{}});
 t.after(async()=>{await jobs.close();scheduler.close();rmSync(directory,{recursive:true,force:true});});
 const id=jobs.id('stage'),outside=join(directory,'original-source');mkdirSync(outside);writeFileSync(join(outside,'keep'),'original');
 jobs.save({id,status:'running',stageVersion:1,cleanupVerified:false});mkdirSync(jobs.stage(id));writeFileSync(join(jobs.stage(id),'source.tar'),'copied');
 const [recovered]=await jobs.recover();assert.equal(recovered.cleanupVerified,true);assert.equal(recovered.stagingCleanupVerified,true);assert.equal(existsSync(jobs.stage(id)),false);assert.equal(readFileSync(join(outside,'keep'),'utf8'),'original');
 const changed=jobs.id('substituted');jobs.save({id:changed,status:'running',stageVersion:1,cleanupVerified:false});symlinkSync(outside,jobs.stage(changed));
 const [refused]=await jobs.recover();assert.equal(refused.cleanupVerified,false);assert.equal(refused.recoveryFailed,true);assert.equal(readFileSync(join(outside,'keep'),'utf8'),'original');
 unlinkSync(jobs.stage(changed));assert.equal((await jobs.recover())[0].cleanupVerified,true);
});

test('new submission cannot adopt or delete a preexisting staging path',async t=>{
 const {mkdirSync,writeFileSync,readFileSync}=await import('node:fs');
 const directory=mkdtempSync(join(tmpdir(),'pw-stage-collision-')),scheduler=new LeaseScheduler({directory:join(directory,'scheduler'),capacity:{cpu:1,memoryMb:1024},autoTickMs:0});
 const jobs=new BuildJobs({directory:join(directory,'builds'),scheduler,backend:{}});t.after(async()=>{await jobs.close();scheduler.close();rmSync(directory,{recursive:true,force:true});});
 const stage=jobs.stage(jobs.id('collision'));mkdirSync(stage);writeFileSync(join(stage,'keep'),'existing');
 await assert.rejects(jobs.submit({requestKey:'collision',contract:{resources}}),/already exists/);assert.equal(jobs.list().length,0);assert.equal(readFileSync(join(stage,'keep'),'utf8'),'existing');
});

test('cancellation is durable before abort, removes staging, and cannot replay the key',async t=>{
 const {mkdirSync,writeFileSync,existsSync}=await import('node:fs');
 const directory=mkdtempSync(join(tmpdir(),'pw-build-cancel-')),scheduler=new LeaseScheduler({directory:join(directory,'scheduler'),capacity:{cpu:1,memoryMb:1024},autoTickMs:0});
 let entered;const started=new Promise(r=>{entered=r;});let id,calls=0;
 const jobs=new BuildJobs({directory:join(directory,'builds'),scheduler,backend:{},build:async(contract,options)=>{
  calls++;mkdirSync(options.stagingDirectory);writeFileSync(join(options.stagingDirectory,'copy'),'owned');entered();
  await new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{assert.equal(jobs.get(id).cancelRequested,true);reject(options.signal.reason);},{once:true}));
 }});
 t.after(async()=>{await jobs.close();scheduler.close();rmSync(directory,{recursive:true,force:true});});
 const input={requestKey:'cancel',contract:{resources}},submitted=await jobs.submit(input);id=submitted.id;await started;
 const cancel=jobs.cancel(id);assert.equal(cancel.cancelAccepted,true);assert.equal(cancel.cancelRequested,true);await Promise.all(jobs.active.values());
 const result=jobs.get(id);assert.equal(result.status,'incomplete');assert.equal(result.reason,'build-cancelled');assert.equal(result.cleanupVerified,true);assert.equal(existsSync(jobs.stage(id)),false);
 assert.equal((await jobs.submit(input)).reused,true);assert.equal(jobs.cancel(id).cancelAccepted,false);assert.equal(calls,1);
});

test('shutdown requests cancellation and drains cleanup before releasing its writer',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'pw-build-cancel-close-')),scheduler=new LeaseScheduler({directory:join(directory,'scheduler'),capacity:{cpu:1,memoryMb:1024},autoTickMs:0});
 let entered;const started=new Promise(r=>{entered=r;});
 const jobs=new BuildJobs({directory:join(directory,'builds'),scheduler,backend:{},build:async(contract,{signal})=>{entered();await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}});
 t.after(()=>{scheduler.close();rmSync(directory,{recursive:true,force:true});});
 const submitted=await jobs.submit({requestKey:'close',contract:{resources}});await started;await jobs.close();assert.equal(jobs.get(submitted.id).reason,'build-cancelled');assert.equal(jobs.get(submitted.id).cleanupVerified,true);
});
