import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {buildSource} from '@thewrkr/worlds-worker/build/source-build';
import {archivePinnedSource} from '@thewrkr/worlds-worker/build/source-archive';
const exec=promisify(execFile);
async function source(t){const directory=await mkdtemp(join(tmpdir(),'pw-source-ceiling-'));t.after(()=>rm(directory,{recursive:true,force:true}));await exec('git',['init',directory]);await writeFile(join(directory,'data'),'owned source\n'.repeat(8192));await writeFile(join(directory,'Dockerfile'),'FROM scratch\n');await exec('git',['-C',directory,'add','data','Dockerfile']);await exec('git',['-C',directory,'-c','user.name=Worlds','-c','user.email=worlds@example.invalid','commit','-m','fixture']);return {directory,revision:(await exec('git',['-C',directory,'rev-parse','HEAD'])).stdout.trim()};}
test('source archive cancellation and invalid bounds refuse before opening output',async t=>{
 const {directory,revision}=await source(t),file=join(directory,'cancelled.tar'),controller=new AbortController();controller.abort(new Error('cancelled'));
 await assert.rejects(archivePinnedSource({source:directory,revision,file,signal:controller.signal}),/cancelled/);await assert.rejects(stat(file),{code:'ENOENT'});
 await assert.rejects(archivePinnedSource({source:directory,revision,file,maxBytes:0}),/Invalid/);await assert.rejects(stat(file),{code:'ENOENT'});
});


test('source build enforces the archive ceiling before backend allocation and removes its owned stage',async t=>{
 const {directory,revision}=await source(t),stage=join(directory,'owned-stage');let backendCalls=0;
 await assert.rejects(buildSource({context:directory,revision,dockerfile:'Dockerfile',sourceArchiveMaxBytes:20000},{stagingDirectory:stage,backend:{run:async()=>{backendCalls++;throw new Error('Unexpected allocation');}}}),error=>error.code==='SOURCE_ARCHIVE_FULL');
 assert.equal(backendCalls,0);await assert.rejects(stat(stage),{code:'ENOENT'});
});

test('source archive refuses an existing output file without deleting it',async t=>{
 const {directory,revision}=await source(t),file=join(directory,'existing.tar');await writeFile(file,'pre-existing bytes');
 await assert.rejects(archivePinnedSource({source:directory,revision,file}),{code:'EEXIST'});
 assert.equal(await readFile(file,'utf8'),'pre-existing bytes');
});
