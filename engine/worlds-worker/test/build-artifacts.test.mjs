import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {digest,atomicWrite} from '@thewrkr/worlds-store/core/persistence';
import {materializeBuildArtifact} from '@thewrkr/worlds-worker/build/build-artifacts';
import {buildSource} from '@thewrkr/worlds-worker/build/source-build';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
const image='sha256:'+'a'.repeat(64);
async function fixture(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'pw-artifact-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));return root;}
function manifest(bytes){const body={kind:'BuildArtifact',version:1,image,sourcePath:'/dist',fileSuffixes:[],provenance:null,files:[{path:'dist/index.d.ts',size:bytes.length,mode:0o600,digest:digest(bytes)}],totalBytes:bytes.length};return {...body,digest:digest(body)};}
test('artifact materialization binds exact bytes and modes, rejects changed input and links', { skip: WIN_SKIP }, async t=>{
 const root=await fixture(t),input=path.join(root,'input');await fs.mkdir(path.join(input,'files/dist'),{recursive:true});const bytes=Buffer.from('export declare const value: 1;');const m=manifest(bytes);atomicWrite(path.join(input,'artifact.json'),m);await fs.writeFile(path.join(input,'files/dist/index.d.ts'),bytes);
 const receipt=await materializeBuildArtifact({directory:input,digest:m.digest},path.join(root,'copy'));assert.equal(receipt.image,image);assert.deepEqual(await fs.readFile(path.join(root,'copy/dist/index.d.ts')),bytes);
 await fs.writeFile(path.join(input,'files/dist/index.d.ts'),Buffer.alloc(bytes.length,120));await assert.rejects(materializeBuildArtifact({directory:input,digest:m.digest},path.join(root,'changed')),/digest/);
 await fs.unlink(path.join(input,'files/dist/index.d.ts'));await fs.symlink(path.join(root,'copy/dist/index.d.ts'),path.join(input,'files/dist/index.d.ts'));await assert.rejects(materializeBuildArtifact({directory:input,digest:m.digest},path.join(root,'linked')),/regular/);
 await assert.rejects(materializeBuildArtifact({directory:input,digest:image},path.join(root,'wrong')),/manifest/);
});
test('bounded archive reader selects regular declarations and refuses links and escaping names', { skip: WIN_SKIP }, async t=>{
 const root=await fixture(t),extractor=fileURLToPath(new URL('../src/build/build-artifact-extract.py',import.meta.url));
 const archive=(name,type='file')=>execFileSync('python3',['-c',"import io,sys,tarfile\nb=io.BytesIO()\nwith tarfile.open(fileobj=b,mode='w') as t:\n a=tarfile.TarInfo(sys.argv[1]);a.size=3\n if sys.argv[2]=='link':a.type=tarfile.SYMTYPE;a.linkname='/outside';a.size=0\n t.addfile(a,io.BytesIO(b'abc'))\nsys.stdout.buffer.write(b.getvalue())",name,type]);
 const result=JSON.parse(execFileSync('python3',[extractor,path.join(root,'valid'),'dist','[".d.ts"]'],{input:archive('dist/index.d.ts'),encoding:'utf8'}));assert.equal(result.files[0].digest,digest('abc'));assert.equal(await fs.readFile(path.join(root,'valid/dist/index.d.ts'),'utf8'),'abc');
 for(const [i,name,type]of [[0,'dist/../../outside','file'],[1,'dist/link.d.ts','link']])assert.throws(()=>execFileSync('python3',[extractor,path.join(root,'invalid'+i),'dist','[]'],{input:archive(name,type),stdio:['pipe','pipe','pipe']}));
 await assert.rejects(fs.access(path.join(root,'outside')));
});
test('artifact cleanup recovery refuses a live owner and changed identity, then removes only persisted ownership',async t=>{
 const {recoverBuildArtifactLease}=await import('@thewrkr/worlds-worker/build/build-artifacts');const root=await fixture(t),receiptFile=path.join(root,'lease.json'),name='worlds-artifact-11111111-1111-4111-8111-111111111111';
 const lease={kind:'BuildArtifactLease',name,image,ownerPid:process.pid,ownerHost:os.hostname(),engineId:'engine-one',cleanup:{verified:false},containerId:'owned-container'};atomicWrite(receiptFile,lease);
 const calls=[];let wrongIdentity=true;const backend={run:async args=>{calls.push(args);if(args[0]==='info')return 'engine-one';if(args[0]==='inspect')return JSON.stringify([{Id:wrongIdentity?'different-container':'owned-container',Image:image,State:{Running:false},Config:{Labels:{'dev.worlds.build-artifact':name}},Mounts:[]}]);return '';}};
 await assert.rejects(recoverBuildArtifactLease({backend,receiptFile}),/alive/);assert.equal(calls.length,0);
 lease.ownerPid=Number(execFileSync(process.execPath,['-e','console.log(process.pid)'],{encoding:'utf8'}));atomicWrite(receiptFile,lease);
 await assert.rejects(recoverBuildArtifactLease({backend,receiptFile}),/ownership/);assert(!calls.some(c=>c[0]==='rm'));
 wrongIdentity=false;const recovered=await recoverBuildArtifactLease({backend,receiptFile});assert.equal(recovered.status,'recovered');assert.equal(recovered.cleanup.verified,true);assert.deepEqual(calls.filter(c=>c[0]==='rm'),[['rm','-v','owned-container']]);
});

test('an unlabeled image and an incomplete receipt cannot manufacture source provenance',async t=>{
 const {exportBuildArtifact}=await import('@thewrkr/worlds-worker/build/build-artifacts');const root=await fixture(t);const calls=[];const backend={run:async args=>{calls.push(args);assert.deepEqual(args,['image','inspect',image]);return JSON.stringify([{Id:image,Config:{Labels:{}}}]);}};
 await assert.rejects(exportBuildArtifact({backend,image,sourcePath:'/dist',directory:path.join(root,'artifact'),sourceBuildReceipt:{kind:'SourceBuildReceipt',image}}),/source receipt/);assert.equal(calls.length,1);
});

test('artifact context exceeding remaining staging capacity refuses before destination creation',async t=>{
 const root=await fixture(t),input=path.join(root,'input');await fs.mkdir(path.join(input,'files/dist'),{recursive:true});const bytes=Buffer.from('declared output'),m=manifest(bytes);atomicWrite(path.join(input,'artifact.json'),m);await fs.writeFile(path.join(input,'files/dist/index.d.ts'),bytes);const destination=path.join(root,'copy');
 await assert.rejects(materializeBuildArtifact({directory:input,digest:m.digest},destination,{maxBytes:bytes.length-1}),error=>error.code==='BUILD_STAGING_FULL');await assert.rejects(fs.stat(destination),{code:'ENOENT'});
 const result=await materializeBuildArtifact({directory:input,digest:m.digest},destination,{maxBytes:bytes.length});assert.equal(result.totalBytes,bytes.length);
});
