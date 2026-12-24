import test from 'node:test';
import assert from 'node:assert/strict';
import {worldRecordBytes,projectWorldRecordBudget,assertWorldRecordAdmission} from '../src/world/world-record-budget.mjs';

test('world reservation accounting charges future cleanup growth and exact formatted Unicode bytes',()=>{
 const record={id:'one',plan:{text:'é🙂'},status:'allocating'},state={worlds:{one:record},events:[]};
 const text=JSON.stringify(state,null,2),start=text.indexOf('{',text.indexOf('"one":'));
 const last=text.indexOf('\n  },\n  "events"');
 assert.equal(worldRecordBytes(record),Buffer.byteLength(text.slice(start,last).trimEnd()));
 const policy={maxBytes:10000,eventMaxBytes:4096,controlReserveBytes:256,reservations:{one:{allowanceBytes:2048,cleanupBytes:512,phase:'active'}}};
 const before=projectWorldRecordBudget(state,policy);assert.equal(before.records[0].usedBytes,worldRecordBytes(record));assert.equal(before.records[0].remainingBytes,2048-worldRecordBytes(record));
 state.worlds.one.containers={app:'a'.repeat(64)};const after=projectWorldRecordBudget(state,policy);assert.equal(after.chargedBytes,before.chargedBytes);
 assert.equal(after.retainedBytes,Buffer.byteLength(JSON.stringify(state,null,2)));assert.ok(after.reservedRemainingBytes>=512);
});

test('ordinary growth cannot consume cleanup reserve; explicit cleanup phase can, without implying release',()=>{
 const state={worlds:{one:{data:'x'.repeat(1600)}},events:[]};
 const policy={maxBytes:10000,eventMaxBytes:4096,reservations:{one:{allowanceBytes:2048,cleanupBytes:512,phase:'active'}}};
 assert.throws(()=>assertWorldRecordAdmission(state,policy),e=>e.code==='WORLD_RECORD_GROWTH_FULL');
 policy.reservations.one.phase='cleanup';const result=assertWorldRecordAdmission(state,policy);assert.ok(result.records[0].remainingBytes>0);
 state.worlds.one.status='destroyed';assert.equal(assertWorldRecordAdmission(state,policy).records.length,1);
 state.worlds.one.data='x'.repeat(3000);assert.throws(()=>assertWorldRecordAdmission(state,policy),e=>e.code==='WORLD_RECORD_GROWTH_FULL');
});

test('pending reservations and retained unreserved records cannot escape aggregate admission',()=>{
 const state={worlds:{old:{data:'x'.repeat(1000),status:'destroyed',cleanup:{verified:true}}},events:[],creationRequests:{old:{status:'failed'}}};
 const policy={maxBytes:7000,eventMaxBytes:4096,controlReserveBytes:128,reservations:{pending:{allowanceBytes:2048,cleanupBytes:512,phase:'active'}}};
 const original=structuredClone(state);const projected=projectWorldRecordBudget(state,policy);assert.equal(projected.records[0].usedBytes,0);assert.equal(projected.overBudget,true);
 assert.throws(()=>assertWorldRecordAdmission(state,policy),e=>e.code==='WORLD_RECORD_STORAGE_FULL');assert.deepEqual(state,original);
 policy.maxBytes=projected.chargedBytes;assert.equal(assertWorldRecordAdmission(state,policy).availableBytes,0);
 state.creationRequests.new={status:'pending'};assert.throws(()=>assertWorldRecordAdmission(state,policy),e=>e.code==='WORLD_RECORD_STORAGE_FULL');
});

test('existing live or uncertain worlds require reservations before policy admission',()=>{
 const policy={maxBytes:10000,eventMaxBytes:4096,reservations:{}};
 for(const world of [{status:'ready'},{status:'destroyed',cleanup:{verified:false}},{status:'tainted'},{}])assert.throws(()=>assertWorldRecordAdmission({worlds:{existing:world},events:[]},policy),e=>e.code==='WORLD_RECORD_RESERVATION_MISSING');
});
