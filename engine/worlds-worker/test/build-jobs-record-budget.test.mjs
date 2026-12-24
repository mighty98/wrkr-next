import {fileURLToPath} from 'node:url';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {BuildJobs} from '@thewrkr/worlds-worker/build/build-jobs';import {LeaseScheduler} from '@thewrkr/worlds-core/core/scheduler';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
const resources={memoryMB:512,cpus:0.5,buildkitImage:'moby/buildkit@sha256:'+'a'.repeat(64)},image='sha256:'+'b'.repeat(64);
test('build record quota precedes dispatch, preserves completion and is reused only after settlement',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-build-record-jobs-')),scheduler=new LeaseScheduler({directory:path.join(directory,'scheduler'),capacity:{cpu:2,memoryMb:2048},autoTickMs:0});let release,entered;const started=new Promise(r=>entered=r);let calls=0;
 const jobs=new BuildJobs({directory:path.join(directory,'builds'),backend:{resolve:async()=>image},scheduler,maxActive:2,recordStorageMaxBytes:2300000,build:async(contract,options)=>{calls++;entered();await new Promise(r=>release=r);const receipt={image,buildResources:{cleanup:{verified:true},scheduling:{released:true}}};options.writeSourceReceipt(options.receiptFile,receipt);return receipt;}});
 t.after(async()=>{release?.();await jobs.close();scheduler.close();fs.rmSync(directory,{recursive:true,force:true});});
 const input={requestKey:'one',contract:{resources}},first=await jobs.submit(input);await started;
 await assert.rejects(jobs.submit({...input,requestKey:'two'}),e=>e.code==='BUILD_RECORD_STORAGE_FULL');assert.equal(calls,1);assert.equal(jobs.list().length,1);
 release();await Promise.all(jobs.active.values());assert.equal(jobs.get(first.id).status,'completed');assert.equal(jobs.recordStore.status().reservedRemainingBytes,0);assert.equal((await jobs.submit(input)).reused,true);
 const second=await jobs.submit({...input,requestKey:'two'});await new Promise(r=>setImmediate(r));release();await Promise.all(jobs.active.values());assert.equal(jobs.get(second.id).status,'completed');assert.equal(calls,2);
});
test('record reservation before job publication is recovered incomplete without compilation replay',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-build-record-orphan-')),scheduler=new LeaseScheduler({directory:path.join(directory,'scheduler'),capacity:{cpu:2,memoryMb:2048},autoTickMs:0});
 const jobs=new BuildJobs({directory:path.join(directory,'builds'),backend:{},scheduler,recordStorageMaxBytes:2300000,build:async()=>{throw new Error('must not compile');}});
 t.after(async()=>{await jobs.close();scheduler.close();fs.rmSync(directory,{recursive:true,force:true});});
 const {contentDigest}=await import('@thewrkr/worlds-core/state/state');const input={requestKey:'orphan',contract:{resources}},id=jobs.id('orphan');jobs.recordStore.reserve(id,contentDigest(input));
 await jobs.recover();const record=jobs.get(id);assert.equal(record.status,'incomplete');assert.equal(record.cleanupVerified,true);assert.equal(jobs.recordStore.status().reservedRemainingBytes,0);assert.equal((await jobs.submit(input)).reused,true);
});
test('oversized source receipt fails without publication and settles only the cleaned incomplete job',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-build-record-overflow-')),scheduler=new LeaseScheduler({directory:path.join(directory,'scheduler'),capacity:{cpu:2,memoryMb:2048},autoTickMs:0});
 const jobs=new BuildJobs({directory:path.join(directory,'builds'),backend:{},scheduler,recordStorageMaxBytes:2300000,build:async(contract,options)=>{options.writeSourceReceipt(options.receiptFile,{oversized:'x'.repeat(2097152)});throw new Error('unreachable');}});
 t.after(async()=>{await jobs.close();scheduler.close();fs.rmSync(directory,{recursive:true,force:true});});
 const first=await jobs.submit({requestKey:'overflow',contract:{resources}});await Promise.all(jobs.active.values());assert.equal(jobs.get(first.id).status,'incomplete');assert.equal(jobs.get(first.id).cleanupVerified,true);assert.equal(fs.existsSync(jobs.receipt(first.id)),false);assert.equal(jobs.recordStore.status().reservedRemainingBytes,0);
});
test('stage admission refusal reconciles the earlier record allowance without compilation',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-build-record-stage-refusal-')),scheduler=new LeaseScheduler({directory:path.join(directory,'scheduler'),capacity:{cpu:2,memoryMb:2048},autoTickMs:0});let calls=0;
 const jobs=new BuildJobs({directory:path.join(directory,'builds'),backend:{},scheduler,recordStorageMaxBytes:2300000,stagingStorageMaxBytes:100000,build:async()=>calls++});
 t.after(async()=>{await jobs.close();scheduler.close();fs.rmSync(directory,{recursive:true,force:true});});
 await assert.rejects(jobs.submit({requestKey:'stage-refused',contract:{resources,stagingMaxBytes:200000}}),e=>e.code==='BUILD_STAGE_POOL_FULL');assert.equal(calls,0);assert.equal(jobs.list()[0].cleanupVerified,true);assert.equal(jobs.recordStore.status().reservedRemainingBytes,0);
});
test('public build record status is authenticated, persisted and available through CLI after restart', { skip: WIN_SKIP }, async t=>{
 const {startDaemon}=await import('@thewrkr/worlds-core/core/daemon');const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-build-record-public-'));let daemon;
 t.after(async()=>{await daemon?.close();fs.rmSync(directory,{recursive:true,force:true});});const backend={available:async()=>({}),capabilities:()=>({isolationClasses:['trusted-product'],features:[]})};
 daemon=await startDaemon({directory,backend,buildRecordStorageMaxBytes:2300000});assert.equal((await fetch(daemon.info.url+'/v1/build-record-storage')).status,401);
 const cli=async()=>JSON.parse((await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../../../apps/cli/src/cli.mjs',import.meta.url)),'build-record-status','--state',directory])).stdout);assert.equal((await cli()).maxBytes,2300000);await daemon.close();daemon=undefined;
 daemon=await startDaemon({directory,backend});assert.equal((await cli()).maxBytes,2300000);await daemon.close();daemon=undefined;await assert.rejects(startDaemon({directory,backend,buildRecordStorageMaxBytes:2400000}),/differs/);
});
