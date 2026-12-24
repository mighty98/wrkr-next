import test from 'node:test';
import assert from 'node:assert/strict';
import {contentDigest} from '@thewrkr/worlds-core/state/state';
import {projectBuildRecordBudget,assertBuildRecordBudget,assertBuildRecordSettlement,buildRecordFile} from '../src/build/build-record-budget.mjs';
const id='a'.repeat(64),inputDigest=contentDigest('input');
const policy=()=>({kind:'BuildRecordPolicy',version:1,maxBytes:20000,limits:{job:1000,source:2000,lease:1000},reservations:{[id]:{inputDigest,phase:'active',padding:'x'}}});
test('build records reserve all three future files and preserve exact charge through growth and settlement',()=>{
 const p=policy(),records={},start=projectBuildRecordBudget({policy:p,records});assert.equal(start.reservedRemainingBytes,4000);
 records[buildRecordFile(id,'source')]={bytes:1700};const grown=projectBuildRecordBudget({policy:p,records});assert.equal(grown.chargedBytes,start.chargedBytes);
 const beforePolicyBytes=Buffer.byteLength(JSON.stringify(p,null,2));p.reservations[id].phase='settled';p.reservations[id].padding='';assert.equal(Buffer.byteLength(JSON.stringify(p,null,2)),beforePolicyBytes);
 const settled=projectBuildRecordBudget({policy:p,records});assert.equal(settled.reservedRemainingBytes,0);assert.equal(settled.chargedBytes,grown.chargedBytes-2300);
 records[buildRecordFile(id,'source')].bytes=2001;assert.throws(()=>projectBuildRecordBudget({policy:p,records}),e=>e.code==='BUILD_RECORD_GROWTH_FULL');
});
test('unreserved retained files stay charged and aggregate refusal cannot erase cleanup reservations',()=>{
 const p=policy(),records={[buildRecordFile('b'.repeat(64),'lease')]:{bytes:19000}},before=structuredClone(p);
 assert.throws(()=>assertBuildRecordBudget({policy:p,records}),e=>e.code==='BUILD_RECORD_STORAGE_FULL');assert.deepEqual(p,before);
 assert.throws(()=>projectBuildRecordBudget({policy:p,records:{'../escape':{bytes:0}}}),/filename/);
});
test('build settlement requires terminal state, matching receipt and released resources',()=>{
 const reservation=policy().reservations[id],source={image:'image',buildResources:{cleanup:{verified:true},scheduling:{released:true}}};
 const job={id,inputDigest,status:'completed',cleanupVerified:true,stagingCleanupVerified:true,receiptDigest:contentDigest(source)};
 assertBuildRecordSettlement(id,reservation,{job,source});
 assert.throws(()=>assertBuildRecordSettlement(id,reservation,{job:{...job,status:'running'},source}),/terminal/);
 assert.throws(()=>assertBuildRecordSettlement(id,reservation,{job,source:{...source,image:'changed'}}),/receipt/);
 assert.throws(()=>assertBuildRecordSettlement(id,reservation,{job,source,lease:{cleanup:{verified:true},scheduling:{fence:'held',released:false}}}),/release/);
});
