import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {EvidencePool} from '../src/evidence/evidence-pool.mjs';
import {EvidenceStore} from '@thewrkr/worlds-core/evidence/evidence';
const planDigest='sha256:'+'a'.repeat(64);
function setup(t){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-evidence-pool-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));const pool=new EvidencePool({directory,maxBytes:30000,storeMaxBytes:20000,sealMetadataMaxBytes:256});const open=id=>new EvidenceStore({directory:path.join(directory,id),runId:id,planDigest});return {directory,pool,open};}
test('shared commitments refuse before store allocation and release only after a verified immutable seal',t=>{
 const {directory,pool,open}=setup(t);const a=open('a');t.after(()=>a.close());a.startCase('work');a.finishCase('work',{status:'failed',error:'expected'});
 assert.equal(pool.status().chargedBytes,20000);assert.throws(()=>open('b'),e=>e.code==='EVIDENCE_POOL_FULL');assert.equal(fs.existsSync(path.join(directory,'b')),false);
 a.close();assert.equal(pool.status().chargedBytes,20000);const reopened=open('a');t.after(()=>reopened.close());reopened.seal();assert.equal(pool.status().reservedRemainingBytes,0);assert.throws(()=>reopened.journal.append('extra',{}),/sealed/);
 const b=open('b');t.after(()=>b.close());assert.equal(pool.status().stores.b.status,'reserved');assert.ok(pool.status().chargedBytes<=30000);
});
test('durable seal recovery settles interrupted publication and preserves missing policy refusal',t=>{
 const {directory,pool,open}=setup(t);const a=open('a');const settle=a.storage.settleSeal;a.storage.settleSeal=()=>{throw new Error('interrupted settlement');};assert.throws(()=>a.seal(),/interrupted settlement/);a.close();assert.equal(pool.status().chargedBytes,20000);assert.deepEqual(pool.recoverSealed(),['a']);assert.equal(pool.status().reservedRemainingBytes,0);a.storage.settleSeal=settle;
 fs.unlinkSync(path.join(directory,'.evidence-pool','budget.json'));assert.throws(()=>open('b'),/policy is missing/);assert.equal(fs.existsSync(path.join(directory,'b')),false);
});
test('corrupt retained blob prevents settlement and keeps full commitment',t=>{
 const {directory,pool,open}=setup(t);const a=open('a');const artifact=a.addArtifact({kind:'assertion',bytes:'original'});a.storage.settleSeal=()=>{throw new Error('interrupted');};assert.throws(()=>a.seal(),/interrupted/);a.close();fs.writeFileSync(path.join(directory,'a','blobs',artifact.digest.slice(7)),'modified');assert.throws(()=>pool.recoverSealed(),/blob mismatch/);assert.equal(pool.status().chargedBytes,20000);
});

test('actual writer death after durable seal releases capacity only after dead-owner verification',async t=>{
 const {directory,pool,open}=setup(t),url=new URL(import.meta.resolve('@thewrkr/worlds-core/evidence/evidence')).href;
 const child=spawn(process.execPath,['--input-type=module','-e',`import {EvidenceStore} from ${JSON.stringify(url)};const store=new EvidenceStore({directory:process.argv[1],runId:'a',planDigest:${JSON.stringify(planDigest)}});store.addArtifact({kind:'assertion',bytes:'durable'});store.storage.settleSeal=()=>{process.send({capsule:store.capsule});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);};store.seal();`,path.join(directory,'a')],{stdio:['ignore','ignore','pipe','ipc']});
 const exited=once(child,'exit');t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exited;});
 const [message]=await Promise.race([once(child,'message'),exited.then(()=>{throw new Error('Writer exited before seal witness');})]);assert.equal(message.capsule.kind,'EvidenceCapsule');
 assert.deepEqual(pool.recoverSealed(),[]);assert.equal(pool.status().chargedBytes,20000);assert.throws(()=>open('b'),e=>e.code==='EVIDENCE_POOL_FULL');
 child.kill('SIGKILL');assert.equal((await exited)[1],'SIGKILL');assert.deepEqual(pool.recoverSealed(),['a']);assert.equal(pool.status().reservedRemainingBytes,0);
 const a=open('a');try{assert.equal(a.verifyCapsule(message.capsule),true);assert.throws(()=>a.addArtifact({kind:'extra',bytes:'late'}),/sealed/);}finally{a.close();}
 const b=open('b');try{assert.ok(pool.status().chargedBytes<=30000);}finally{b.close();}
});

test('a policy published after initial observation is reloaded without erasing its reservations',t=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-evidence-init-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));const original=fs.mkdirSync;let entered=false;
 fs.mkdirSync=function(location,...args){if(!entered&&location===directory){entered=true;const winner=new EvidencePool({directory,maxBytes:30000,storeMaxBytes:20000,sealMetadataMaxBytes:256});winner.reserve('first');}return original.call(fs,location,...args);};
 let pool;try{pool=new EvidencePool({directory,maxBytes:30000,storeMaxBytes:20000,sealMetadataMaxBytes:256});}finally{fs.mkdirSync=original;}
 assert.equal(entered,true);assert.equal(pool.status().chargedBytes,20000);assert.equal(pool.status().stores.first.status,'reserved');assert.throws(()=>pool.reserve('second'),e=>e.code==='EVIDENCE_POOL_FULL');
});
