import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import {spawn} from 'node:child_process';import {once} from 'node:events';
import {BuildRecordStore} from '../src/build/build-record-store.mjs';import {recoverBuildLease} from '@thewrkr/worlds-worker/build/build-resources';import {contentDigest} from '@thewrkr/worlds-core/state/state';
const id='a'.repeat(64),inputDigest=contentDigest('input');
test('active build leases cannot consume the bytes reserved for recovery',t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-build-headroom-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));const store=new BuildRecordStore({directory,maxBytes:2300000});store.reserve(id,inputDigest);
 const lease={status:'building',padding:''};lease.padding='x'.repeat(65536-Buffer.byteLength(JSON.stringify(lease,null,2)));
 assert.throws(()=>store.write(id,'lease',lease),e=>e.code==='BUILD_RECORD_GROWTH_FULL');assert.equal(fs.existsSync(path.join(directory,id+'.source.json.lease.json')),false);
});
test('near-limit admitted lease recovers through durable intent and terminal evidence',async t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-build-recovery-headroom-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));const store=new BuildRecordStore({directory,maxBytes:2300000});store.reserve(id,inputDigest);
 const child=spawn(process.execPath,['-e','']);await once(child,'exit');const name='worlds-build-12345678-1234-1234-1234-123456789abc',node=name+'-node',container='buildx_buildkit_'+node;
 const lease={kind:'BuildLease',id:name,node,container,volume:container+'_state',ownerPid:child.pid,ownerHost:os.hostname(),engineId:'owned-engine',status:'building',cleanup:{verified:false},padding:''};lease.padding='x'.repeat(49152-Buffer.byteLength(JSON.stringify(lease,null,2)));store.write(id,'lease',lease);
 const before=store.status(),calls=[],backend={run:async args=>{calls.push(args);return args[0]==='info'?'owned-engine':'';}};
 const result=await recoverBuildLease({backend,receiptFile:path.join(directory,id+'.source.json.lease.json'),writeReceipt:(file,value)=>store.write(id,'lease',value)});assert.equal(result.cleanup.verified,true);assert.equal(result.status,'recovered');assert.equal(result.padding,lease.padding);assert.ok(calls.some(args=>args[0]==='buildx'));assert.equal(store.status().chargedBytes,before.chargedBytes);assert.ok(fs.statSync(path.join(directory,id+'.source.json.lease.json')).size<65536);
});
