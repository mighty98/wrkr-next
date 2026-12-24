import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WorldRuntime} from '../src/core/runtime.mjs';
import {compileWorkloadPack} from '../src/core/workload.mjs';

test('failed creation attempts destruction even when failure evidence cannot be persisted',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-failure-cleanup-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const image='sha256:'+'a'.repeat(64);let destroyed=0;
 const backend={capabilities:()=>({isolationClasses:['trusted-product'],features:[]}),resolve:async()=>image,network:async()=>{},create:async()=> 'owned-cell',start:async()=>{throw new Error('startup failed');},destroy:async()=>{destroyed++;return {verified:true,residue:{containers:[],networks:[],volumes:[]}};}};
 const runtime=new WorldRuntime({directory,backend});
 const record=runtime.record.bind(runtime);runtime.record=(id,status,details)=>{if(status==='failed')throw Object.assign(new Error('failure evidence disk full'),{code:'ENOSPC'});return record(id,status,details);};
 const plan=compileWorkloadPack({apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'failure-cleanup'},revisions:{baseline:'a',candidate:'a'},components:[{id:'app',image,provides:['app']}],claims:[{id:'works',requiresCapabilities:['app']}]});
 await assert.rejects(runtime.create(plan),error=>error.message==='startup failed'&&error.failureEvidenceError==='failure evidence disk full');
 assert.equal(destroyed,1);assert.equal(runtime.list()[0].status,'destroyed');
});

test('cleanup and evidence failures remain explicit and cannot turn failed destruction into success',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-failure-residue-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 const image='sha256:'+'a'.repeat(64);let destroyed=0;
 const backend={capabilities:()=>({isolationClasses:['trusted-product'],features:[]}),resolve:async()=>image,network:async()=>{throw new Error('allocation failed');},destroy:async()=>{destroyed++;return {verified:false,residue:{containers:['owned-residue'],networks:[],volumes:[]}};}};
 const runtime=new WorldRuntime({directory,backend}),record=runtime.record.bind(runtime);
 runtime.record=(id,status,details)=>{if(['failed','tainted'].includes(status))throw new Error('evidence unavailable');return record(id,status,details);};
 const plan=compileWorkloadPack({apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'failure-residue'},revisions:{baseline:'a',candidate:'a'},components:[{id:'app',image,provides:['app']}],claims:[{id:'works',requiresCapabilities:['app']}]});
 await assert.rejects(runtime.create(plan),error=>error.message==='allocation failed'&&error.failureEvidenceError==='evidence unavailable'&&error.cleanupError==='Resource residue remains'&&error.cleanupEvidenceError==='evidence unavailable');
 assert.equal(destroyed,1);assert.notEqual(runtime.list()[0].status,'destroyed');assert.equal(runtime.list()[0].cleanup.verified,false);
});
