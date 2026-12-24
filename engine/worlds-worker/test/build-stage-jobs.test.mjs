import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {BuildJobs} from '@thewrkr/worlds-worker/build/build-jobs';
import {LeaseScheduler} from '@thewrkr/worlds-core/core/scheduler';
import {atomicWrite} from '@thewrkr/worlds-store/core/persistence';
import {contentDigest} from '@thewrkr/worlds-core/state/state';
const resources={memoryMB:512,cpus:0.5,buildkitImage:'moby/buildkit@sha256:'+'a'.repeat(64)},image='sha256:'+'b'.repeat(64);
function fixture(t){const directory=mkdtempSync(join(tmpdir(),'pw-pooled-builds-')),scheduler=new LeaseScheduler({directory:join(directory,'scheduler'),capacity:{cpu:2,memoryMb:2048},autoTickMs:0});return {directory:join(directory,'builds'),scheduler,backend:{resolve:async()=>image},cleanup:()=>{scheduler.close();rmSync(directory,{recursive:true,force:true});}};}
const input=requestKey=>({requestKey,contract:{resources,stagingMaxBytes:100000}});
test('shared build stage quota refuses before dispatch, settles only after cleanup, and preserves retry across reopen',async t=>{
 const settings=fixture(t);let release,entered,calls=0;const start=new Promise(r=>entered=r);
 const build=async(contract,options)=>{calls++;mkdirSync(options.stagingDirectory);writeFileSync(join(options.stagingDirectory,'partial'),Buffer.alloc(80));if(calls===1){entered();await new Promise(r=>release=r);}const receipt={image,buildResources:{cleanup:{verified:true},scheduling:{released:true}}};atomicWrite(options.receiptFile,receipt);return receipt;};
 let jobs=new BuildJobs({...settings,build,maxActive:2,stagingStorageMaxBytes:150000});t.after(async()=>{release?.();try{await jobs.close();}finally{settings.cleanup();}});
 const first=await jobs.submit(input('one'));await start;assert.equal((await jobs.stagePool.status()).chargedBytes,100000);await assert.rejects(jobs.submit(input('two')),error=>error.code==='BUILD_STAGE_POOL_FULL');assert.equal(calls,1);assert.equal(existsSync(jobs.file(jobs.id('two'))),false);assert.equal((await jobs.submit(input('one'))).reused,true);
 release();await Promise.all(jobs.active.values());assert.equal(jobs.get(first.id).cleanupVerified,true);assert.equal((await jobs.stagePool.status()).availableBytes,150000);
 await jobs.submit(input('two'));await Promise.all(jobs.active.values());assert.equal(calls,2);await jobs.close();
 assert.throws(()=>new BuildJobs({...settings,stagingStorageMaxBytes:150001}),/differs/);jobs=new BuildJobs({...settings,build});await jobs.recover();assert.equal((await jobs.submit(input('one'))).reused,true);assert.equal(calls,2);assert.equal((await jobs.stagePool.status()).reservations.length,2);
});
test('reservation-before-job-write interruption becomes a retained incomplete key without compiling',async t=>{
 const settings=fixture(t);let calls=0,jobs=new BuildJobs({...settings,stagingStorageMaxBytes:150000,build:async()=>{calls++;throw new Error('must not compile');}});t.after(async()=>{try{await jobs.close();}finally{settings.cleanup();}});
 const request=input('interrupted'),id=jobs.id(request.requestKey);await jobs.stagePool.reserve(id,{allowanceBytes:100000,inputDigest:contentDigest(request)});mkdirSync(jobs.stage(id));writeFileSync(join(jobs.stage(id),'partial'),'retained');await jobs.close();
 jobs=new BuildJobs({...settings,build:async()=>{calls++;throw new Error('must not compile');}});const recovered=await jobs.recover();assert.equal(recovered[0].status,'incomplete');assert.equal(recovered[0].cleanupVerified,true);assert.equal((await jobs.stagePool.status()).availableBytes,150000);assert.equal((await jobs.submit(request)).reused,true);assert.equal(calls,0);
});
test('pending admission consumes an active slot and shutdown cannot dispatch it after reservation',async t=>{
 const settings=fixture(t);let calls=0,release,entered;const start=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
 const jobs=new BuildJobs({...settings,stagingStorageMaxBytes:150000,build:async()=>{calls++;throw new Error('must not compile');}});t.after(async()=>{release();try{await jobs.close();}finally{settings.cleanup();}});
 const reserve=jobs.stagePool.reserve.bind(jobs.stagePool);jobs.stagePool.reserve=async(...args)=>{entered();await gate;return reserve(...args);};
 const pending=jobs.submit(input('one'));await start;await assert.rejects(jobs.submit(input('two')),error=>error.code==='BUSY');const closing=jobs.close();release();const result=await pending;await closing;assert.equal(result.status,'incomplete');assert.equal(result.reason,'shutdown-before-build-dispatch');assert.equal(result.cleanupVerified,true);assert.equal(calls,0);assert.equal((await jobs.stagePool.status()).availableBytes,150000);
});
