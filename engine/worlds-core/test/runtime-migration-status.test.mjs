import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {WorldRuntime} from '../src/core/runtime.mjs';
import {compileWorkloadPack} from '../src/core/workload.mjs';
const image='sha256:'+'a'.repeat(64);
async function fixture(t){
 const directory=await mkdtemp(join(tmpdir(),'pw-migration-status-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 let cleanupVerified=true,destroyCalls=0;
 const backend={identity:async()=>({kind:'test-engine',id:'status-engine'}),resolve:async()=>image,capabilities:()=>({isolationClasses:['trusted-product'],features:['oci'],egress:'deny-only'}),network:async()=>{},create:async()=> 'cell',start:async()=>{},inspect:async()=>({State:{Running:true}}),endpoints:async()=>({}),destroy:async()=>{destroyCalls++;return {verified:cleanupVerified,residue:{containers:cleanupVerified?[]:['held'],networks:[],volumes:[]}};}};
 const runtime=new WorldRuntime({directory,backend});const plan=compileWorkloadPack({apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'migration-status'},revisions:{baseline:image,candidate:image},components:[{id:'app',image,provides:['app']}],claims:[{id:'state',requiresCapabilities:['app']}]});
 const world=await runtime.create(plan);
 return {directory,backend,runtime,world,setCleanup:v=>cleanupVerified=v,getDestroyCalls:()=>destroyCalls};
}
test('recovery terminates persisted migration intent while retaining receipts and unverified cleanup',async t=>{
 const f=await fixture(t),steps=[{id:'write',status:'completed',stdoutDigest:image,cleanupVerified:true},{id:'validate',status:'pending',containerId:'owned-validator'}];
 f.runtime.state.worlds[f.world.id].migration={status:'running',steps:structuredClone(steps)};f.runtime.persist();f.setCleanup(false);
 const restarted=new WorldRuntime({directory:f.directory,backend:f.backend});const results=await restarted.recover();assert.match(results[0].error,/residue/);
 const failed=restarted.get(f.world.id);assert.equal(failed.migration.status,'interrupted');assert.equal(failed.status,'tainted');assert.equal(failed.cleanup.verified,false);assert.deepEqual(failed.migration.steps,steps);assert.equal(failed.migration.termination.previousStatus,'running');
 const termination=structuredClone(failed.migration.termination);f.setCleanup(true);await restarted.recover();assert.equal(restarted.get(f.world.id).status,'destroyed');assert.deepEqual(restarted.get(f.world.id).migration.termination,termination);
});
test('recovery corrects historical destroyed-world migration status using retained failed-step evidence',async t=>{
 const f=await fixture(t);await f.runtime.destroy(f.world.id);const steps=[{id:'validate',status:'failed',exitCode:0,stdoutDigest:image,cleanupVerified:true}];
 f.runtime.state.worlds[f.world.id].migration={status:'running',steps:structuredClone(steps)};f.runtime.persist();const calls=f.getDestroyCalls();
 const restarted=new WorldRuntime({directory:f.directory,backend:f.backend});await restarted.recover();const world=restarted.get(f.world.id);assert.equal(world.status,'destroyed');assert.equal(world.migration.status,'failed');assert.deepEqual(world.migration.steps,steps);assert.equal(f.getDestroyCalls(),calls);
});
test('destroying a validated migration preserves its successful status and evidence',async t=>{
 const f=await fixture(t),migration={status:'validated',steps:[{id:'validate',status:'completed',stdoutDigest:image,cleanupVerified:true}]};f.runtime.state.worlds[f.world.id].migration=structuredClone(migration);f.runtime.persist();await f.runtime.destroy(f.world.id);assert.deepEqual(f.runtime.get(f.world.id).migration,migration);
});
