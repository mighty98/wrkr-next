import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {SnapshotStorage} from '../src/core/snapshot-storage.mjs';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
const first='s-11111111-1111-4111-8111-111111111111',second='s-22222222-2222-4222-8222-222222222222';
async function fixture(t){const directory=await mkdtemp(join(tmpdir(),'pw-storage-'));t.after(()=>rm(directory,{recursive:true,force:true}));return directory;}
async function payload(directory,id,size){await mkdir(join(directory,'snapshots',id),{recursive:true});await writeFile(join(directory,'snapshots',id,'data.tar'),Buffer.alloc(size));}
test('snapshot quota charges existing bytes and future reservation bytes once, across reopened instances',async t=>{
 const directory=await fixture(t),budget=new SnapshotStorage({directory,maxBytes:150});
 const a=budget.reserve(first,{worldId:'world-a',allowanceBytes:100});await payload(directory,first,40);
 assert.equal(budget.status().chargedBytes,100);assert.equal(budget.status().retainedBytes,40);assert.equal(budget.status().reservedRemainingBytes,60);
 const reopened=new SnapshotStorage({directory});assert.throws(()=>reopened.reserve(second,{worldId:'world-b',allowanceBytes:60}),error=>error.code==='STORAGE_FULL');
 assert.throws(()=>budget.settle(first,'wrong-fence'),/fence mismatch/);assert.equal(budget.status().chargedBytes,100);
 budget.settle(first,a.fence);assert.equal(budget.status().chargedBytes,40);
 reopened.reserve(second,{worldId:'world-b',allowanceBytes:100});await payload(directory,second,20);
 assert.equal(new SnapshotStorage({directory}).status().chargedBytes,140);
 assert.throws(()=>budget.settleDestroyedWorld('world-b',{cleanupVerified:false}),/Verified world destruction/);
 assert.equal(budget.status().chargedBytes,140);assert.throws(()=>budget.settleDestroyedWorld('world-b',{cleanupVerified:true}),/writer is still alive/);
 reopened.settleDestroyedWorld('world-b',{cleanupVerified:true});assert.equal(budget.status().chargedBytes,60);
 assert.throws(()=>budget.reserve(first,{worldId:'world-a',allowanceBytes:1}),/already used/);
 assert.throws(()=>new SnapshotStorage({directory,maxBytes:151}),/persisted policy/);
});
test('preexisting over-budget files remain visible and are never deleted to admit new writes',async t=>{
 const directory=await fixture(t);await payload(directory,first,120);const budget=new SnapshotStorage({directory,maxBytes:100});
 assert.equal(budget.status().overBudget,true);assert.equal(budget.status().retainedBytes,120);assert.throws(()=>budget.reserve(second,{worldId:'world-b',allowanceBytes:1}),error=>error.code==='STORAGE_FULL');
 assert.equal((await readFile(join(directory,'snapshots',first,'data.tar'))).length,120);
});
test('partial overrun retains its hold and filesystem links refuse without traversal', { skip: WIN_SKIP }, async t=>{
 const directory=await fixture(t),budget=new SnapshotStorage({directory,maxBytes:100});const a=budget.reserve(first,{worldId:'world-a',allowanceBytes:50});await payload(directory,first,60);
 assert.throws(()=>budget.settle(first,a.fence),/hold retained/);assert.equal(budget.hasPending('world-a'),true);assert.equal(budget.status().chargedBytes,60);
 const other=join(directory,'outside');await writeFile(other,'preserved');await symlink(other,join(directory,'snapshots','link'));
 assert.throws(()=>budget.status(),/symlink/);assert.throws(()=>budget.settleDestroyedWorld('world-a',{cleanupVerified:true}),/symlink/);assert.equal(await readFile(other,'utf8'),'preserved');
});
test('a missing persisted policy cannot be silently reset when required',async t=>{
 const directory=await fixture(t);const budget=new SnapshotStorage({directory,maxBytes:100});await rm(join(directory,'snapshot-storage','budget.json'));
 assert.throws(()=>budget.status(),/missing/);
 assert.throws(()=>new SnapshotStorage({directory,maxBytes:100,requireExisting:true}),/missing/);
});
test('invalid initial quota does not leave a policy marker that blocks valid initialization',async t=>{
 const directory=await fixture(t);assert.throws(()=>new SnapshotStorage({directory,maxBytes:0}),/Positive snapshot storage policy/);assert.equal(SnapshotStorage.configured(directory),false);assert.equal(new SnapshotStorage({directory,maxBytes:100}).status().maxBytes,100);
});
test('invalid and dangling policy files cannot reset persisted admission', { skip: WIN_SKIP }, async t=>{
 const directory=await fixture(t),file=join(directory,'snapshot-storage','budget.json');new SnapshotStorage({directory,maxBytes:100});
 await writeFile(file,'null');assert.throws(()=>new SnapshotStorage({directory,maxBytes:100}),/Invalid snapshot storage policy/);
 await rm(file);await symlink(join(directory,'missing-target'),file);assert.equal(SnapshotStorage.configured(directory),true);
 assert.throws(()=>new SnapshotStorage({directory,maxBytes:100}),/policy file invalid/);
});
test('a crashed writer keeps its allowance until verified world cleanup, then retains actual partial bytes',async t=>{
 const directory=await fixture(t);const moduleUrl=new URL('../src/core/snapshot-storage.mjs',import.meta.url).href;
 const child=spawn(process.execPath,['--input-type=module','-e',`import {SnapshotStorage} from ${JSON.stringify(moduleUrl)};
 const budget=new SnapshotStorage({directory:process.argv[1],maxBytes:150});
 budget.reserve(${JSON.stringify(first)},{worldId:'world-a',allowanceBytes:100});
 process.send({ready:true});setInterval(()=>{},1000);`,directory],{stdio:['ignore','ignore','pipe','ipc']});
 const exited=once(child,'exit');t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exited;});
 await Promise.race([once(child,'message'),exited.then(()=>{throw new Error('Writer exited before reservation');})]);
 await payload(directory,first,40);const reopened=new SnapshotStorage({directory});
 assert.equal(reopened.status().chargedBytes,100);assert.throws(()=>reopened.settleDestroyedWorld('world-a',{cleanupVerified:true}),/writer is still alive/);
 child.kill('SIGKILL');const [code,signal]=await exited;assert.equal(code,null);assert.equal(signal,'SIGKILL');
 const recovered=new SnapshotStorage({directory});assert.equal(recovered.status().chargedBytes,100);
 assert.throws(()=>recovered.settleDestroyedWorld('world-a',{cleanupVerified:false}),/Verified world destruction/);
 assert.throws(()=>recovered.reserve(second,{worldId:'world-b',allowanceBytes:60}),error=>error.code==='STORAGE_FULL');
 recovered.settleDestroyedWorld('world-a',{cleanupVerified:true});assert.equal(recovered.status().chargedBytes,40);assert.equal(recovered.status().pending.length,0);
 recovered.reserve(second,{worldId:'world-b',allowanceBytes:100});assert.equal(recovered.status().chargedBytes,140);
 assert.equal((await readFile(join(directory,'snapshots',first,'data.tar'))).length,40);
});

test('import publication moves only its own byte accounting; a competing staging writer retains its allowance',async t=>{
 const directory=await fixture(t),budget=new SnapshotStorage({directory,maxBytes:300}),finalId='s-import-'+'a'.repeat(64);
 const a=budget.reserveImport(first.slice(2),{finalId,allowanceBytes:100}),b=budget.reserveImport(second.slice(2),{finalId,allowanceBytes:100});
 await payload(directory,a.storageGroup,60);await payload(directory,b.storageGroup,20);assert.equal(budget.status().chargedBytes,200);
 assert.equal(budget.publishImport(a.id,a.fence),true);budget.settle(a.id,a.fence);assert.equal(budget.status().chargedBytes,160);assert.equal(budget.status().pending[0].observedBytes,20);
 assert.equal(budget.publishImport(b.id,b.fence),false);budget.settle(b.id,b.fence);assert.equal(budget.status().chargedBytes,80);assert.equal((await readFile(join(directory,'snapshots',finalId,'data.tar'))).length,60);
});

test('import recovery refuses live-writer release and reconciles a dead publication gap without deleting bytes',async t=>{
 const directory=await fixture(t),moduleUrl=new URL('../src/core/snapshot-storage.mjs',import.meta.url).href,finalId='s-import-'+'b'.repeat(64);
 const child=spawn(process.execPath,['--input-type=module','-e',`import fs from 'node:fs';import path from 'node:path';import {SnapshotStorage} from ${JSON.stringify(moduleUrl)};
 const directory=process.argv[1],budget=new SnapshotStorage({directory,maxBytes:150}),a=budget.reserveImport(${JSON.stringify(first.slice(2))},{finalId:${JSON.stringify(finalId)},allowanceBytes:100});
 const staging=path.join(directory,'snapshots',a.storageGroup);fs.mkdirSync(staging,{recursive:true});fs.writeFileSync(path.join(staging,'data.tar'),Buffer.alloc(40));fs.renameSync(staging,path.join(directory,'snapshots',${JSON.stringify(finalId)}));process.send({ready:true});setInterval(()=>{},1000);`,directory],{stdio:['ignore','ignore','pipe','ipc']});
 const exited=once(child,'exit');t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exited;});
 await Promise.race([once(child,'message'),exited.then(()=>{throw new Error('Writer exited before publication gap');})]);const budget=new SnapshotStorage({directory});assert.equal(budget.status().chargedBytes,140);assert.deepEqual(budget.recoverDeadImports().recovered,[]);
 child.kill('SIGKILL');await exited;const recovery=budget.recoverDeadImports();assert.deepEqual(recovery.recovered,[first]);assert.equal(recovery.usage.chargedBytes,40);assert.equal(recovery.usage.pending.length,0);assert.equal((await readFile(join(directory,'snapshots',finalId,'data.tar'))).length,40);
});

test('manifest publication accepts a symlinked ancestor but refuses a snapshot directory redirected elsewhere', { skip: WIN_SKIP }, async t=>{
 const real=await fixture(t),alias=real+'-alias';await symlink(real,alias);t.after(()=>rm(alias,{force:true}));
 const directory=join(alias,'state'),budget=new SnapshotStorage({directory,maxBytes:1<<20});
 budget.reserve(first,{worldId:'world-a',allowanceBytes:4096});await mkdir(join(directory,'snapshots',first),{recursive:true});
 budget.publishManifest(first,join(directory,'snapshots',first,'manifest.json'),{id:first});
 assert.deepEqual(JSON.parse(await readFile(join(real,'state','snapshots',first,'manifest.json'),'utf8')),{id:first});
 const outside=join(real,'outside');await mkdir(outside);await symlink(outside,join(directory,'snapshots',second));
 assert.throws(()=>budget.publishManifest(second,join(directory,'snapshots',second,'manifest.json'),{id:second}),/path mismatch/);
 assert.throws(()=>budget.publishManifest(first,join(directory,'snapshots',second,'manifest.json'),{id:first}),/path mismatch/);
 await assert.rejects(readFile(join(outside,'manifest.json')),{code:'ENOENT'});
});
