import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {mkdtemp,writeFile,readFile,rm,stat} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DockerBackend} from '@thewrkr/worlds-worker/container/oci';
const image='sha256:'+'a'.repeat(64);
async function fixture(t,mode,maxArchiveBytes=8192){
 const directory=await mkdtemp(join(tmpdir(),'pw-archive-budget-'));t.after(()=>rm(directory,{recursive:true,force:true}));
 const script=join(directory,'child.mjs'),pid=join(directory,'pid');
 await writeFile(script,`import fs from 'node:fs';fs.writeFileSync(process.argv[3],String(process.pid));
 const mode=process.argv[2];
 if(mode==='restore'){process.stdin.resume();}
 else if(mode==='diagnostic'){process.stderr.write(Buffer.alloc(2*1024*1024,120));process.exitCode=7;}
 else {const count=mode==='exact'?2:32;for(let i=0;i<count;i++)await new Promise(resolve=>process.stdout.write(Buffer.alloc(4096,7),resolve));if(mode==='overflow')setInterval(()=>{},1000);}`);
 const backend=new DockerBackend({binary:process.execPath,helperImage:image,maxArchiveBytes,timeoutMs:10000}),calls=[];
 backend.checkArchiveSupportWithinSlot=async()=>{};backend.commandArgs=()=>[script,mode,pid];backend.run=async args=>{calls.push(args);return '';};
 return {directory,backend,calls,pid,file:join(directory,'data.tar')};
}
test('archive byte ceiling validates configuration and reports its public capability',()=>{
 for(const value of [0,-1,1.1,Infinity,'8192'])assert.throws(()=>new DockerBackend({maxArchiveBytes:value}),/ceiling/);
 assert.equal(new DockerBackend({maxArchiveBytes:8192}).capabilities().maxArchiveBytes,8192);
});
test('preexisting output is preserved and oversized restore refuses before any helper command',async t=>{
 const f=await fixture(t,'exact');await writeFile(f.file,'original');await assert.rejects(f.backend.snapshotVolume('world-a','data',f.file),error=>error.code==='EEXIST');assert.equal(await readFile(f.file,'utf8'),'original');
 await writeFile(f.file,Buffer.alloc(8193));f.calls.length=0;let probes=0;f.backend.checkArchiveSupportWithinSlot=async()=>{probes++;};
 await assert.rejects(f.backend.restoreVolume('world-a','data',f.file),/byte ceiling/);assert.equal(probes,0);assert.equal(f.calls.length,0);assert.equal((await stat(f.file)).size,8193);
});
test('helper diagnostics are drained with bounded error output and failed cleanup cannot pass',async t=>{
 const failed=await fixture(t,'diagnostic');await assert.rejects(failed.backend.snapshotVolume('world-a','data',failed.file),error=>error.message.startsWith('Snapshot helper failed:')&&error.message.length<600);await assert.rejects(stat(failed.file),error=>error.code==='ENOENT');
 const residue=await fixture(t,'exact');residue.backend.run=async args=>args[0]==='ps'?'retained-helper':'';
 await assert.rejects(residue.backend.snapshotVolume('world-b','data',residue.file),/cleanup unverified: Archive helper remains/);
 assert.equal((await stat(residue.file)).size,8192);
});
test('bounded restore streams existing bytes without altering its source',async t=>{
 const f=await fixture(t,'restore');await writeFile(f.file,Buffer.alloc(8192,3));const before=await readFile(f.file);
 assert.equal((await f.backend.restoreVolume('world-a','data',f.file)).bytes,8192);assert.deepEqual(await readFile(f.file),before);
});
test('over-limit snapshot reports ARCHIVE_LIMIT even when the helper exit wins the race',async t=>{
 const f=await fixture(t,'exact');const script=join(f.directory,'pipe-helper.mjs');
 // The helper overflows the ceiling and exits non-zero as soon as its pipe breaks.
 await writeFile(script,`process.stdout.on('error',()=>process.exit(141));process.stdout.write(Buffer.alloc(65536,7),()=>process.exit(1));`);
 f.backend.commandArgs=()=>[script];
 // Model a loaded host: closing the partial archive completes only after the helper exit is observed.
 const create=fs.createWriteStream;
 t.mock.method(fs,'createWriteStream',function(...args){const stream=create.apply(this,args),destroy=stream._destroy;stream._destroy=function(error,callback){setTimeout(()=>destroy.call(this,error,callback),200);};return stream;});
 await assert.rejects(f.backend.snapshotVolume('world-a','data',f.file),error=>error.code==='ARCHIVE_LIMIT'&&/byte ceiling of 8192/.test(error.message));
 await assert.rejects(stat(f.file),{code:'ENOENT'});
});
