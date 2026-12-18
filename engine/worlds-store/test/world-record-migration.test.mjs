import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {WorldRuntime} from '@thewrkr/worlds-core/core/runtime';
import {digest,exclusiveLock} from '../src/core/persistence.mjs';
import {WorldRecordStore} from '../src/world/world-record-store.mjs';
import {planWorldRecordMigration,migrateWorldRecordBudget} from '../src/world/world-record-migration.mjs';
const policy={maxBytes:30000,worldAllowanceBytes:8192,cleanupBytes:2048};
function fixture(t){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-record-migration-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));new WorldRuntime({directory,backend:{},maxRetainedEventBytes:4096});return {directory,file:path.join(directory,'worlds.json')};}
test('migration preserves retained state and reserves every world including terminal cleanup obligations',t=>{
 const {directory,file}=fixture(t),state=JSON.parse(fs.readFileSync(file));
 state.worlds.live={id:'live',status:'ready',containers:{app:'cell'}};state.worlds.done={id:'done',status:'destroyed',cleanup:{verified:true},containers:{},endpoints:{}};
 state.creationRequests.key={status:'pending',worldId:'live',inputDigest:'retained'};state.creationRequests.old={status:'completed',worldId:'done'};fs.writeFileSync(file,JSON.stringify(state,null,2));
 const before=fs.readFileSync(file),planned=planWorldRecordMigration(state,policy);assert.deepEqual(planned.state.worlds,state.worlds);assert.deepEqual(planned.state.events,state.events);assert.equal(state.creationRequests.key.terminalPadding,undefined);
 const receipt=migrateWorldRecordBudget({directory,expectedDigest:digest(before),policy});assert.equal(receipt.beforeDigest,digest(before));const store=new WorldRecordStore({file});assert.equal(store.status().records.length,2);assert.equal(store.state().creationRequests.key.terminalPadding,'xx');assert.deepEqual(store.state().worlds,state.worlds);
 assert.throws(()=>migrateWorldRecordBudget({directory,expectedDigest:receipt.afterDigest,policy}),/provenance/);
});
test('migration refuses stale review, daemon ownership and insufficient capacity without changing records',t=>{
 const {directory,file}=fixture(t),before=fs.readFileSync(file),expectedDigest=digest(before);
 assert.throws(()=>migrateWorldRecordBudget({directory,expectedDigest:'sha256:'+'0'.repeat(64),policy}),/changed/);
 const unlock=exclusiveLock(directory);try{assert.throws(()=>migrateWorldRecordBudget({directory,expectedDigest,policy}));}finally{unlock();}
 assert.throws(()=>migrateWorldRecordBudget({directory,expectedDigest,policy:{...policy,maxBytes:4096}}),e=>e.code==='WORLD_RECORD_STORAGE_FULL');assert.deepEqual(fs.readFileSync(file),before);
 const rename=t.mock.method(fs,'renameSync',()=>{throw new Error('injected migration publication failure');});assert.throws(()=>migrateWorldRecordBudget({directory,expectedDigest,policy}),/publication failure/);rename.mock.restore();assert.deepEqual(fs.readFileSync(file),before);
 assert.equal(fs.readdirSync(directory).some(name=>name.includes('.tmp')),false);
 migrateWorldRecordBudget({directory,expectedDigest,policy});const reopened=new WorldRuntime({directory,backend:{}});assert.equal(reopened.recordStorageStatus().worldRecordBytes.maxBytes,30000);
});
