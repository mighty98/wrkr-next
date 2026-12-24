import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {compileWorkloadPack,stateCompatibilityDigest} from '../src/core/workload.mjs';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {WorldRuntime} from '../src/core/runtime.mjs';

test('checkpoint validation streams archives and rejects tampering before create or twin allocation', async t => {
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'worlds-stream-checkpoint-'));
 t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
 let allocations=0;
 const backend={capabilities:()=>({isolationClasses:['trusted-product'],features:['oci'],egress:'deny-only'}),resolve:async()=>{allocations++;throw new Error('Unexpected artifact resolution');}};
 const runtime=new WorldRuntime({directory,backend});
 const plan=compileWorkloadPack({apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'checkpoint'},revisions:{baseline:'a',candidate:'b'},components:[{id:'app',image:'sha256:'+'a'.repeat(64),provides:['app'],volumes:[{name:'state',mountPath:'/data'}]}],claims:[{id:'state',requiresCapabilities:['app']}]});
 const snapshotDirectory=path.join(directory,'snapshots','fixture');fs.mkdirSync(snapshotDirectory,{recursive:true});
 const file=path.join(snapshotDirectory,'state.tar'),fd=fs.openSync(file,'w'),hash=createHash('sha256'),chunk=Buffer.alloc(65536,0x61);
 try{for(let i=0;i<256;i++){fs.writeSync(fd,chunk);hash.update(chunk);}}finally{fs.closeSync(fd);}
 const checkpoint={archiveFormat:'gnu-tar-pax-xattrs-acls-v1',stateCompatibilityDigest:stateCompatibilityDigest(plan),volumes:[{name:'state',file,digest:`sha256:${hash.digest('hex')}`}]};
 const seal=()=>{delete checkpoint.digest;checkpoint.digest=digest(JSON.stringify(checkpoint));};seal();
 // Guard against regressions that load the full 16 MiB archive synchronously.
 const readFileSync=fs.readFileSync;
 t.mock.method(fs,'readFileSync',function(target,...args){if(path.resolve(String(target))===file)throw new Error('Archive must be streamed');return readFileSync.call(this,target,...args);});
 await runtime.validateCheckpoint(checkpoint,plan);
 const write=fs.openSync(file,'r+');try{fs.writeSync(write,Buffer.from('tampered'),0,8,65536);}finally{fs.closeSync(write);}
 await assert.rejects(runtime.create(plan,{checkpoint}),/archive digest mismatch/);
 await assert.rejects(runtime.forkTwins(checkpoint,plan,plan),/archive digest mismatch/);
 assert.equal(allocations,0);assert.deepEqual(runtime.list(),[]);
});
