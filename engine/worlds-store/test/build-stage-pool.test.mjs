import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,rm,readFile,rename,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {BuildStagePool} from '../src/build/build-stage-pool.mjs';
import {contentDigest} from '@thewrkr/worlds-core/state/state';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
const id=name=>contentDigest(name).slice(7),inputDigest=contentDigest('input');
async function fixture(t){const directory=await mkdtemp(join(tmpdir(),'pw-build-stage-pool-'));t.after(()=>rm(directory,{recursive:true,force:true}));return directory;}
test('shared staging reservations serialize capacity and preserve policy, unmanaged bytes and keyed tombstones',async t=>{
 const directory=await fixture(t),unmanaged=id('unmanaged');await mkdir(join(directory,unmanaged+'.stage'));await writeFile(join(directory,unmanaged+'.stage','data'),Buffer.alloc(40));
 const pool=new BuildStagePool({directory,maxBytes:200});const results=await Promise.allSettled(['one','two'].map(key=>pool.reserve(id(key),{allowanceBytes:150,inputDigest})));
 assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.code,'BUILD_STAGE_POOL_FULL');const reservation=results.find(r=>r.status==='fulfilled').value;
 let status=await new BuildStagePool({directory}).status();assert.equal(status.retainedBytes,40);assert.equal(status.chargedBytes,190);assert.equal(status.availableBytes,10);
 assert.throws(()=>new BuildStagePool({directory,maxBytes:201}),/differs/);
 await writeFile(join(directory,reservation.id+'.json'),JSON.stringify({id:reservation.id,inputDigest,status:'incomplete',cleanupVerified:false,stagingCleanupVerified:true}));await assert.rejects(pool.settle(reservation.id,reservation.fence),/unverified/);
 await writeFile(join(directory,reservation.id+'.json'),JSON.stringify({id:reservation.id,inputDigest,status:'incomplete',cleanupVerified:true,stagingCleanupVerified:true}));status=await pool.settle(reservation.id,reservation.fence);assert.equal(status.chargedBytes,40);assert.equal(status.reservations[0].status,'settled');await assert.rejects(pool.reserve(reservation.id,{allowanceBytes:1,inputDigest}),/already used/);
 await rm(pool.file);await assert.rejects(pool.status(),/missing/);assert.throws(()=>new BuildStagePool({directory,maxBytes:200}),/missing/);
});
test('actual staging-writer death retains allowance until stage absence and verified terminal cleanup',async t=>{
 const directory=await fixture(t),job=id('killed'),module=new URL('../src/build/build-stage-pool.mjs',import.meta.url).href;
 const source=`import {BuildStagePool} from ${JSON.stringify(module)};import {mkdir,writeFile} from 'node:fs/promises';import {join} from 'node:path';const directory=${JSON.stringify(directory)};const pool=new BuildStagePool({directory,maxBytes:300});const reservation=await pool.reserve(${JSON.stringify(job)},{allowanceBytes:200,inputDigest:${JSON.stringify(inputDigest)}});await mkdir(join(directory,${JSON.stringify(job+'.stage')}));await writeFile(join(directory,${JSON.stringify(job+'.stage')},'partial'),Buffer.alloc(80));console.log(JSON.stringify(reservation));setInterval(()=>{},1000);`;
 const child=spawn(process.execPath,['--input-type=module','-e',source],{stdio:['ignore','pipe','pipe']});const exited=once(child,'exit');let errors='';child.stderr.on('data',b=>errors+=b);t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exited;});
 const reservation=await new Promise((resolve,reject)=>{let text='';const timer=setTimeout(()=>reject(new Error('Writer startup deadline: '+errors)),10000);child.once('error',error=>{clearTimeout(timer);reject(error);});child.stdout.on('data',b=>{text+=b;if(text.includes('\n')){clearTimeout(timer);try{resolve(JSON.parse(text.trim()));}catch(error){reject(error);}}});});
 const pool=new BuildStagePool({directory});assert.equal((await pool.status()).chargedBytes,200);await assert.rejects(pool.settle(job,reservation.fence),/alive/);
 child.kill('SIGKILL');const [code,signal]=await exited;assert.equal(signal,'SIGKILL');assert.equal(code,null);assert.equal((await pool.status()).reservedRemainingBytes,120);
 await assert.rejects(pool.settle(job,reservation.fence),/absence/);await rm(join(directory,job+'.stage'),{recursive:true});await writeFile(join(directory,job+'.json'),JSON.stringify({id:job,inputDigest,status:'incomplete',cleanupVerified:true,stagingCleanupVerified:true}));assert.equal((await pool.settle(job,reservation.fence)).availableBytes,300);
});
test('pool refuses substituted policy directories without creating a lock through the link', { skip: WIN_SKIP }, async t=>{
 const directory=await fixture(t),pool=new BuildStagePool({directory,maxBytes:100}),outside=join(directory,'outside');await mkdir(outside);await rename(pool.control,join(directory,'original-policy'));await symlink(outside,pool.control);
 await assert.rejects(pool.status(),/identity/);await assert.rejects(readFile(join(outside,'daemon.lock')),{code:'ENOENT'});
});
