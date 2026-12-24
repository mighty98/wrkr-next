import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {EvidenceStore} from '@thewrkr/worlds-core/evidence/evidence';
import {EvidenceStorage} from '../src/evidence/evidence-storage.mjs';
import {contentDigest} from '@thewrkr/worlds-core/state/state';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
const planDigest='sha256:'+'a'.repeat(64);
async function fixture(t){const directory=await mkdtemp(join(tmpdir(),'pw-evidence-storage-'));t.after(()=>rm(directory,{recursive:true,force:true}));return directory;}
const open=directory=>new EvidenceStore({directory,runId:'run',planDigest,storageMaxBytes:20000,sealMetadataMaxBytes:256});
test('evidence quota counts deduplicated blobs and metadata; reserves failed-case closure and a valid seal',async t=>{
 const directory=await fixture(t),store=open(directory);t.after(()=>store.close());store.startCase('work');const bytes=Buffer.alloc(2048,3);let refused=false;
 for(let n=0;n<100;n++){try{store.addArtifact({kind:'assertion',bytes,metadata:{caseId:'work',n}});}catch(error){assert.equal(error.code,'EVIDENCE_STORAGE_FULL');refused=true;break;}}
 assert.equal(refused,true);assert.equal(store.storageStatus().blobFiles,1);assert.equal(store.storageStatus().blobBytes,2048);assert.ok(store.artifacts.length>1);assert.equal(store.storageStatus().overBudget,false);
 const head=store.journal.head,files=fs.readdirSync(join(directory,'blobs'));assert.throws(()=>store.addArtifact({kind:'large',bytes:Buffer.alloc(30000)}),e=>e.code==='EVIDENCE_STORAGE_FULL');assert.equal(store.journal.head,head);assert.deepEqual(fs.readdirSync(join(directory,'blobs')),files);
 const error='x'.repeat(50000);store.finishCase('work',{status:'failed',error});assert.equal(store.cases[0].error.detailsOmitted,true);assert.equal(store.cases[0].error.originalErrorDigest,contentDigest(error));
 const capsule=store.seal({note:'quota exercised'});assert.equal(store.verifyCapsule(capsule),true);const status=store.storageStatus();assert.equal(status.terminalReservedBytes,0);assert.ok(status.retainedBytes<=20000);store.close();
 const reopened=new EvidenceStore({directory,runId:'run',planDigest});try{assert.equal(reopened.verifyCapsule(capsule),true);assert.deepEqual(reopened.storageStatus(),status);}finally{reopened.close();}
 assert.throws(()=>new EvidenceStore({directory,runId:'run',planDigest,storageMaxBytes:20001}),/differs from persisted policy/);
});
test('each concurrent pending case retains enough room for bounded failure and the final capsule',async t=>{
 const directory=await fixture(t),store=open(directory);t.after(()=>store.close());let refused=false;
 for(let n=0;n<100;n++){try{store.startCase('case-'+n,{worker:n});}catch(error){assert.equal(error.code,'EVIDENCE_STORAGE_FULL');refused=true;break;}}
 assert.equal(refused,true);const pending=store.cases;assert.ok(pending.length>1);for(const item of pending)store.finishCase(item.id,{status:'failed',error:'large failure '.repeat(5000)});
 assert.ok(store.cases.every(c=>c.status==='failed'));assert.equal(store.verifyCapsule(store.seal()),true);assert.equal(store.storageStatus().overBudget,false);
});
test('direct journal appends cannot bypass evidence admission; oversized seal metadata leaves the capsule open',async t=>{
 const directory=await fixture(t),store=open(directory);t.after(()=>store.close());const head=store.journal.head;
 assert.throws(()=>store.journal.append('extra',{payload:'x'.repeat(30000)}),e=>e.code==='EVIDENCE_STORAGE_FULL');assert.equal(store.journal.head,head);assert.throws(()=>store.seal({extra:'x'.repeat(1000)}),/seal metadata/);assert.equal(store.capsule,null);assert.equal(store.verifyCapsule(store.seal()),true);
});
test('missing policies and symlinked payloads refuse; invalid metadata never writes an orphan blob', { skip: WIN_SKIP }, async t=>{
 const directory=await fixture(t),store=open(directory);assert.throws(()=>store.addArtifact({kind:'bad',bytes:'payload',metadata:{bad:()=>{}}}),/finite JSON/);assert.deepEqual(fs.readdirSync(join(directory,'blobs')),[]);store.close();
 const outside=join(directory,'outside');fs.writeFileSync(outside,'preserved');fs.symlinkSync(outside,join(directory,'blobs','link'));assert.throws(()=>new EvidenceStore({directory,runId:'run',planDigest}),/non-regular/);assert.equal(fs.readFileSync(outside,'utf8'),'preserved');fs.unlinkSync(join(directory,'blobs','link'));
 fs.unlinkSync(join(directory,'.evidence-storage','policy.json'));assert.throws(()=>new EvidenceStore({directory,runId:'run',planDigest}),/policy is missing/);assert.throws(()=>open(directory),/policy is missing/);
});
test('actual writer death after blob persistence retains orphan bytes and never invents artifact evidence',async t=>{
 const directory=await fixture(t),url=new URL(import.meta.resolve('@thewrkr/worlds-core/evidence/evidence')).href;
 const child=spawn(process.execPath,['--input-type=module','-e',`import {EvidenceStore} from ${JSON.stringify(url)};const store=new EvidenceStore({directory:process.argv[1],runId:'run',planDigest:${JSON.stringify(planDigest)},storageMaxBytes:20000,sealMetadataMaxBytes:256});const append=store.journal.append.bind(store.journal);store.journal.append=(type,data)=>{if(type==='artifact.add'){process.send({blob:data.digest});Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}return append(type,data);};store.addArtifact({kind:'orphan',bytes:Buffer.alloc(4096,7)});`,directory],{stdio:['ignore','ignore','pipe','ipc']});
 const exited=once(child,'exit');t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exited;});const [message]=await Promise.race([once(child,'message'),exited.then(()=>{throw new Error('Writer exited before persistence witness');})]);
 assert.match(message.blob,/^sha256:[a-f0-9]{64}$/);const orphan=join(directory,'blobs',message.blob.slice(7));assert.equal(fs.statSync(orphan).size,4096);child.kill('SIGKILL');assert.equal((await exited)[1],'SIGKILL');
 const store=new EvidenceStore({directory,runId:'run',planDigest});try{assert.deepEqual(store.artifacts,[]);assert.equal(store.storageStatus().blobBytes,4096);const artifact=store.addArtifact({kind:'new',bytes:'verified'});assert.equal(store.verifyArtifact(artifact.id),true);assert.equal(store.verifyCapsule(store.seal()),true);assert.equal(fs.statSync(orphan).size,4096);assert.equal(store.storageStatus().overBudget,false);}finally{store.close();}
});
test('quota and evidence writes retain the same canonical directory after a host cwd change',async t=>{
 const directory=await fixture(t),previous=process.cwd();let store;
 try{process.chdir(directory);store=new EvidenceStore({directory:'owned',runId:'run',planDigest,storageMaxBytes:20000,sealMetadataMaxBytes:256});fs.mkdirSync(join(directory,'other'));process.chdir(join(directory,'other'));const artifact=store.addArtifact({kind:'assertion',bytes:'canonical'});assert.equal(store.verifyArtifact(artifact.id),true);assert.equal(fs.existsSync(join(directory,'owned','blobs',artifact.digest.slice(7))),true);assert.equal(fs.existsSync(join(directory,'other','owned')),false);assert.equal(store.storageStatus().blobBytes,9);}finally{store?.close();process.chdir(previous);}
});

test('concurrent initial policy publication cannot replace a stricter winning store limit',async t=>{
 const directory=await fixture(t),original=fs.mkdirSync;let entered=false;
 fs.mkdirSync=function(location,...args){if(!entered&&location===directory){entered=true;new EvidenceStorage({directory,maxBytes:10000,sealMetadataMaxBytes:256});}return original.call(fs,location,...args);};
 try{assert.throws(()=>new EvidenceStorage({directory,maxBytes:20000,sealMetadataMaxBytes:256}),/differs from persisted policy/);}finally{fs.mkdirSync=original;}
 assert.equal(entered,true);assert.equal(new EvidenceStorage({directory}).policy.maxBytes,10000);
});
