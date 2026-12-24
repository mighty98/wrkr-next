import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {WorldRuntime} from '../src/core/runtime.mjs';
import {compileWorkloadPack,stateCompatibilityDigest} from '../src/core/workload.mjs';
import {digest} from '@thewrkr/worlds-store/core/persistence';

test('another world admission cannot detach an in-flight migration receipt from durable state',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-record-concurrency-'));const image='sha256:'+'a'.repeat(64);
 let release,entered;const gate=new Promise(r=>release=r),witness=new Promise(r=>entered=r);
 const backend={capabilities:()=>({isolationClasses:['trusted-product'],features:[]}),resolve:async()=>image,network:async()=>{},volume:async()=>{},restoreVolume:async()=>{},create:async()=> 'cell',start:async()=>{},inspect:async()=>({State:{Running:true}}),endpoints:async()=>({}),destroy:async()=>({verified:true,residue:{containers:[],networks:[],volumes:[]}}),migrateCheckpointStep:async(_id,_step,_plan,{onAllocated})=>{onAllocated('validator');entered();await gate;return {exitCode:0,stdoutDigest:digest('ok'),cleanupVerified:true};}};
 const runtime=new WorldRuntime({directory,backend,maxRetainedEventBytes:4096,worldRecordStoragePolicy:{maxBytes:100000,worldAllowanceBytes:30000,cleanupBytes:5000}});
 t.after(async()=>{release();try{for(const w of runtime.list())await runtime.destroy(w.id);}finally{fs.rmSync(directory,{recursive:true,force:true});}});
 const plan=compileWorkloadPack({apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'concurrent-receipt'},revisions:{baseline:'a',candidate:'a'},components:[{id:'app',image,provides:['app'],volumes:[{name:'state',mountPath:'/data'}]}],claims:[{id:'works',requiresCapabilities:['app']}]});
 const root=path.join(directory,'snapshots','fixture');fs.mkdirSync(root,{recursive:true});const file=path.join(root,'state.tar');fs.writeFileSync(file,'mock archive: concurrency transport');
 const checkpoint={id:'fixture',worldId:'source',planDigest:plan.digest,archiveFormat:'gnu-tar-pax-xattrs-acls-v1',stateCompatibilityDigest:stateCompatibilityDigest(plan),volumes:[{name:'state',file,digest:digest('mock archive: concurrency transport')}]};checkpoint.digest=digest(JSON.stringify(checkpoint));
 const contract={apiVersion:'worlds.dev/v1alpha1',kind:'CheckpointMigration',sourcePlanDigest:plan.digest,destinationPlanDigest:plan.digest,checkpointDigest:checkpoint.digest,volumes:[{name:'state',mode:'preserve'}],steps:[{id:'validate',role:'validate',image,entrypoint:['node'],command:['-e','process.stdout.write("ok")'],user:'0:0',resources:{cpus:0.25,memoryMb:64,pids:16},volumes:[{name:'state',readOnly:true}],timeoutMs:1000,expectedStdoutDigest:digest('ok')}]};
 const migrating=runtime.create(plan,{requestKey:'migration',checkpoint,migration:{sourcePlan:plan,contract}});await witness;
 try{const other=await runtime.create(plan,{requestKey:'other'});assert.equal(other.status,'ready');assert.throws(()=>runtime.record(other.id,'ready',{oversized:'x'.repeat(40000)}),e=>e.code==='WORLD_RECORD_GROWTH_FULL');assert.equal(runtime.get(other.id).oversized,undefined);}finally{release();}
 const result=await migrating;assert.equal(result.migration.status,'validated');assert.equal(result.migration.steps[0].status,'completed');assert.equal(result.migration.steps[0].containerId,'validator');
 const durable=JSON.parse(fs.readFileSync(path.join(directory,'worlds.json')));assert.deepEqual(durable.worlds[result.id].migration,result.migration);
});
