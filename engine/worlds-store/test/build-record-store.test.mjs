import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {BuildRecordStore} from '../src/build/build-record-store.mjs';import {contentDigest} from '@thewrkr/worlds-core/state/state';
const id='a'.repeat(64),inputDigest=contentDigest('input');
function fixture(t){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-build-records-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));return directory;}
test('durable build allowances refuse another dispatch, bound writers and settle only verified cleanup',t=>{
 const directory=fixture(t),store=new BuildRecordStore({directory,maxBytes:6000,limits:{job:1024,source:2048,lease:1024}});store.reserve(id,inputDigest);const before=store.status();assert.throws(()=>store.reserve('b'.repeat(64),inputDigest),e=>e.code==='BUILD_RECORD_STORAGE_FULL');
 assert.throws(()=>store.write(id,'source',{value:'x'.repeat(3000)}),e=>e.code==='BUILD_RECORD_GROWTH_FULL');assert.equal(fs.existsSync(path.join(directory,id+'.source.json')),false);
 store.write(id,'job',{id,inputDigest,status:'incomplete',cleanupVerified:false,stagingCleanupVerified:true});assert.equal(store.status().chargedBytes,before.chargedBytes);assert.throws(()=>store.settle(id),/terminal/);
 store.write(id,'job',{id,inputDigest,status:'incomplete',cleanupVerified:true,stagingCleanupVerified:true});store.settle(id);assert.equal(store.status().reservedRemainingBytes,0);store.reserve('b'.repeat(64),inputDigest);const reopened=new BuildRecordStore({directory});assert.equal(reopened.status().reservations.length,2);
});
test('failed reservation publication and stale policy writer cannot discard retained obligations',t=>{
 const directory=fixture(t),store=new BuildRecordStore({directory,maxBytes:20000,limits:{job:1024,source:2048,lease:1024}}),stale=new BuildRecordStore({directory});
 const rename=t.mock.method(fs,'renameSync',()=>{throw new Error('injected record rename refusal');});assert.throws(()=>store.reserve(id,inputDigest),/rename refusal/);rename.mock.restore();assert.equal(store.status().reservations.length,0);store.reserve(id,inputDigest);assert.throws(()=>stale.reserve('b'.repeat(64),inputDigest),/outside writer/);assert.equal(new BuildRecordStore({directory}).status().reservations.length,1);
});
