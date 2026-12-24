import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,symlink,rename,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BuildStagingBudget} from '../src/build/build-staging.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
test('staging admission counts retained files and preserves control headroom across new instances',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pw-stage-budget-'));t.after(()=>rm(directory,{recursive:true,force:true}));await writeFile(join(directory,'archive'),Buffer.alloc(100));
 const budget=new BuildStagingBudget({directory,maxBytes:200,controlBytes:32});assert.equal((await budget.admit(68)).availableWriteBytes,68);await assert.rejects(()=>budget.admit(69),error=>error.code==='BUILD_STAGING_FULL');
 await writeFile(join(directory,'partial'),Buffer.alloc(69));assert.equal((await new BuildStagingBudget({directory,maxBytes:200,controlBytes:32}).status()).overBudget,true);await assert.rejects(()=>budget.admit(0),/quota/);
 await rm(join(directory,'partial'));assert.equal((await budget.admit(68)).retainedBytes,100);
});
test('staging inventory does not follow links and refuses a substituted root', { skip: WIN_SKIP }, async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pw-stage-links-'));t.after(()=>rm(directory,{recursive:true,force:true}));const stage=join(directory,'stage');await mkdir(stage);await writeFile(join(directory,'outside'),Buffer.alloc(100000));await symlink('../outside',join(stage,'link'));
 const budget=new BuildStagingBudget({directory:stage,maxBytes:200,controlBytes:32});assert.equal((await budget.status()).retainedBytes,Buffer.byteLength('../outside'));assert.equal((await budget.status()).symlinks,1);
 await rename(stage,join(directory,'original'));await mkdir(stage);await assert.rejects(()=>budget.admit(0),/identity/);
});

test('staging completion closes admission and recognizes canonical path aliases', { skip: WIN_SKIP }, async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pw-stage-finish-'));t.after(()=>rm(directory,{recursive:true,force:true}));const stage=join(directory,'stage'),alias=join(directory,'alias');await mkdir(stage);await symlink(stage,alias);
 const budget=new BuildStagingBudget({directory:stage,maxBytes:200,controlBytes:32});assert.equal(budget.containsFile(join(alias,'nested','receipt.json')),true);assert.equal(budget.containsFile(join(directory,'outside.json')),false);
 await writeFile(join(stage,'control'),Buffer.alloc(190));assert.equal((await budget.complete()).retainedBytes,190);await assert.rejects(()=>budget.admit(0),/closed/);
});

test('real-file staging inventory yields to the event loop before its scan completes',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'pw-stage-responsive-'));t.after(()=>rm(directory,{recursive:true,force:true}));await Promise.all(Array.from({length:64},(_,i)=>writeFile(join(directory,String(i)),Buffer.alloc(16))));
 const budget=new BuildStagingBudget({directory,maxBytes:4096,controlBytes:32});let finished=false,observed=false;
 const tick=new Promise(resolve=>setImmediate(()=>{observed=!finished;resolve();}));const usage=await budget.status();finished=true;await tick;assert.equal(observed,true);assert.equal(usage.retainedBytes,1024);
});
