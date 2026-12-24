import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {projectWorldRecordBudget} from '../src/world/world-record-budget.mjs';
import {WorldRecordStore} from '../src/world/world-record-store.mjs';
const initialState={worlds:{},events:[],creationRequests:{}};
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'pw-record-store-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return path.join(root,'worlds.json');}
test('reservation and candidate commits are durable; refusal preserves both disk and memory',t=>{
 const file=fixture(t),store=new WorldRecordStore({file,initialState,policy:{maxBytes:8000,eventMaxBytes:4096,controlReserveBytes:128}});
 store.reserve('one',{allowanceBytes:2048,cleanupBytes:512});const state=store.state();state.worlds.one={status:'allocating',data:'x'.repeat(300)};store.commit(state);
 const before=store.state(),disk=fs.readFileSync(file);assert.throws(()=>store.reserve('two',{allowanceBytes:2048,cleanupBytes:512}),e=>e.code==='WORLD_RECORD_STORAGE_FULL');assert.deepEqual(store.state(),before);assert.deepEqual(fs.readFileSync(file),disk);
 const reopened=new WorldRecordStore({file});assert.deepEqual(reopened.state(),before);assert.equal(reopened.status().records[0].phase,'active');
 const candidate=reopened.state();candidate.worlds.one.data='x'.repeat(1600);assert.throws(()=>reopened.commit(candidate),e=>e.code==='WORLD_RECORD_GROWTH_FULL');
 reopened.beginCleanup('one');candidate.worldRecordStorage=reopened.state().worldRecordStorage;reopened.commit(candidate);assert.equal(reopened.status().records[0].phase,'cleanup');
 assert.throws(()=>new WorldRecordStore({file,policy:{maxBytes:9000}}),/differs/);
});
test('publication failure and stale writer cannot advance or overwrite durable obligations',t=>{
 const file=fixture(t),store=new WorldRecordStore({file,initialState,policy:{maxBytes:10000,eventMaxBytes:4096}}),stale=new WorldRecordStore({file});
 const rename=t.mock.method(fs,'renameSync',()=>{throw new Error('injected rename refusal');});assert.throws(()=>store.reserve('one',{allowanceBytes:2048,cleanupBytes:512}),/rename refusal/);rename.mock.restore();assert.equal(store.status().records.length,0);
 store.reserve('one',{allowanceBytes:2048,cleanupBytes:512});assert.throws(()=>stale.reserve('two',{allowanceBytes:2048,cleanupBytes:512}),/changed outside/);
 const state=store.state();delete state.worldRecordStorage.reservations.one;assert.throws(()=>store.commit(state),/cannot change/);
 assert.deepEqual(fs.readdirSync(path.dirname(file)),['worlds.json']);
});

test('cleanup phase transition stays admissible when the aggregate budget is exactly full',t=>{
 const file=fixture(t),store=new WorldRecordStore({file,initialState,policy:{maxBytes:8000,eventMaxBytes:4096}});
 store.reserve('one',{allowanceBytes:2048,cleanupBytes:512});const candidate=store.state();candidate.padding='';
 candidate.padding='x'.repeat(projectWorldRecordBudget(candidate,candidate.worldRecordStorage).availableBytes);store.commit(candidate);assert.equal(store.status().availableBytes,0);
 store.beginCleanup('one');assert.equal(store.status().availableBytes,0);assert.equal(new WorldRecordStore({file}).status().records[0].phase,'cleanup');
 assert.throws(()=>store.beginCleanup('__proto__'),/Unknown/);
});

test('settlement refuses unverified cleanup and unreleased or mismatched scheduler fences',t=>{
 const file=fixture(t),store=new WorldRecordStore({file,initialState:{...initialState,schedulerConfigured:true},policy:{maxBytes:10000,eventMaxBytes:4096}});
 store.reserve('one',{allowanceBytes:2048,cleanupBytes:512});let candidate=store.state();candidate.worlds.one={id:'one',status:'destroyed',containers:{},endpoints:{},cleanup:{verified:false},reservation:{id:'one',owner:'runtime:one',fence:'f'}};store.commit(candidate);
 const released={id:'one',owner:'runtime:one',fence:'f',status:'released'};
 assert.throws(()=>store.settleDestroyed('one',{schedulerLease:released}),/Verified terminal/);
 candidate=store.state();candidate.worlds.one.cleanup.verified=true;store.commit(candidate);
 assert.throws(()=>store.settleDestroyed('one'),/Scheduler reconciliation/);
 assert.throws(()=>store.settleDestroyed('one',{schedulerLease:{...released,status:'active'}}),/Released matching/);
 assert.throws(()=>store.settleDestroyed('one',{schedulerLease:{...released,fence:'wrong'}}),/fence differs/);
 assert.equal(store.status().records.length,1);const before=store.status().chargedBytes;
 store.settleDestroyed('one',{schedulerLease:released});assert.equal(store.status().records.length,0);assert.ok(store.status().chargedBytes<before);assert.equal(new WorldRecordStore({file}).state().worlds.one.status,'destroyed');
 assert.throws(()=>store.reserve('one',{allowanceBytes:2048,cleanupBytes:512}),/identity already retained/);
});

test('event sequence digit growth remains writable at exact aggregate capacity',t=>{
 const file=fixture(t),store=new WorldRecordStore({file,initialState:{...initialState,sequence:9},policy:{maxBytes:8000,eventMaxBytes:4096}});
 store.reserve('one',{allowanceBytes:2048,cleanupBytes:512});let candidate=store.state();candidate.worlds.one={id:'one',status:'ready'};candidate.padding='';
 candidate.padding='x'.repeat(projectWorldRecordBudget(candidate,candidate.worldRecordStorage).availableBytes);store.commit(candidate);assert.equal(store.status().availableBytes,0);
 candidate=store.state();candidate.sequence=10;store.commit(candidate);assert.equal(store.state().sequence,10);assert.equal(store.status().availableBytes,0);
 store.beginCleanup('one');assert.equal(store.status().availableBytes,0);
});
