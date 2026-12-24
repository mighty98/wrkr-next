import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {digest} from '../src/core/persistence.mjs';
import {RetentionPins} from '../src/core/retention-pins.mjs';
import {planSnapshotRetention} from '../src/core/snapshot-retention-plan.mjs';
import {validateRetentionSelection} from '../src/core/retention-selection.mjs';
function fixture(t){const directory=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pw-retention-plan-')));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));const pins=new RetentionPins({directory:path.join(directory,'pins')});t.after(()=>pins.close());const id='s-11111111-1111-1111-1111-111111111111',location=path.join(directory,'snapshots',id);fs.mkdirSync(location,{recursive:true});const file=path.join(location,'data.tar');fs.writeFileSync(file,'archive');const body={id,worldId:'w-source',kind:'cold-volume-checkpoint',volumes:[{name:'data',file,bytes:7,digest:digest('archive')}]},manifest={...body,digest:digest(JSON.stringify(body))};fs.writeFileSync(path.join(location,'manifest.json'),JSON.stringify(manifest));const runtime={directory,state:{worlds:{'w-source':{id:'w-source',status:'destroyed',cleanup:{verified:true}}},creationRequests:{}}};return {directory,pins,runtime,manifest,file};}
test('reviewable plan binds files and distinguishes explicit pins, lineage and retained references',async t=>{const f=fixture(t),plan=()=>planSnapshotRetention(f);let p=await plan();assert.equal(p.entries[0].eligible,true);assert.equal(p.entries[0].files.length,2);f.pins.acquire('consumer',{artifact:{kind:'checkpoint',digest:f.manifest.digest},consumer:'consumer',reason:'restore'});p=await plan();assert.equal(p.entries[0].eligible,false);assert.match(p.entries[0].reasons[0],/^explicit-pin:/);f.pins.release('consumer');assert.equal((await plan()).entries[0].eligible,true);f.runtime.state.worlds.fork={id:'fork',checkpoint:f.manifest.digest};assert.match((await plan()).entries[0].reasons[0],/^world-lineage:/);delete f.runtime.state.worlds.fork;fs.mkdirSync(path.join(f.directory,'reruns'));fs.writeFileSync(path.join(f.directory,'reruns','receipt.json'),JSON.stringify({checkpoint:f.manifest.digest}));assert.match((await plan()).entries[0].reasons[0],/^retained-reference:/);});
test('uncertain writers remain protected and corrupt archive identity refuses a plan',async t=>{const f=fixture(t);f.runtime.state.creationRequests.failed={status:'failed',worldId:null};assert.equal((await planSnapshotRetention(f)).entries[0].eligible,false);fs.writeFileSync(f.file,'changed');await assert.rejects(planSnapshotRetention(f),/archive identity mismatch/);});

test('a pin acquired during archive hashing invalidates the proposal',async t=>{
 const f=fixture(t),pending=planSnapshotRetention(f);f.pins.acquire('late',{artifact:{kind:'checkpoint',digest:f.manifest.digest},consumer:'consumer',reason:'late reference'});await assert.rejects(pending,/references changed/);
});
test('new retained reference files during hashing invalidate inventory and bound refusals do not mutate data',async t=>{
 const f=fixture(t);fs.mkdirSync(path.join(f.directory,'reruns'));const pending=planSnapshotRetention(f);fs.writeFileSync(path.join(f.directory,'reruns','new.json'),JSON.stringify({checkpoint:f.manifest.digest}));await assert.rejects(pending,/reference inventory changed/);await assert.rejects(planSnapshotRetention({...f,maxHashBytes:1}),/hash byte bound/);assert.equal(fs.readFileSync(f.file,'utf8'),'archive');
});

test('apply-time selection rejects stale pins, changed files, duplicates and protected entries',async t=>{
 const f=fixture(t),plan=await planSnapshotRetention(f),artifacts=[f.manifest.digest];const selected=await validateRetentionSelection({...f,plan,artifacts});assert.equal(selected.bytes,plan.entries[0].bytes);assert.equal(fs.readFileSync(f.file,'utf8'),'archive');
 await assert.rejects(validateRetentionSelection({...f,plan,artifacts:[...artifacts,...artifacts]}),/distinct/);
 f.pins.acquire('new-reference',{artifact:{kind:'checkpoint',digest:f.manifest.digest},consumer:'consumer',reason:'new reference'});await assert.rejects(validateRetentionSelection({...f,plan,artifacts}),/stale/);const protectedPlan=await planSnapshotRetention(f);await assert.rejects(validateRetentionSelection({...f,plan:protectedPlan,artifacts}),/protected/);f.pins.release('new-reference');const updated=await planSnapshotRetention(f);fs.writeFileSync(f.file,'changed');await assert.rejects(validateRetentionSelection({...f,plan:updated,artifacts}),/archive identity mismatch/);
});
test('a pin published in the planner completion continuation invalidates application',async t=>{
 const f=fixture(t),plan=await planSnapshotRetention(f);let calls=0;const original=f.pins.status.bind(f.pins);f.pins.status=()=>{const result=original();if(++calls===2)queueMicrotask(()=>f.pins.acquire('late-apply',{artifact:{kind:'checkpoint',digest:f.manifest.digest},consumer:'consumer',reason:'late apply reference'}));return result;};await assert.rejects(validateRetentionSelection({...f,plan,artifacts:[f.manifest.digest]}),/references changed before application/);assert.equal(fs.readFileSync(f.file,'utf8'),'archive');
});
