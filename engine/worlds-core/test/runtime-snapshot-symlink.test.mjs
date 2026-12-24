import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {compileWorkloadPack} from '../src/core/workload.mjs';
import {WorldRuntime} from '../src/core/runtime.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

const image='sha256:'+'a'.repeat(64);
const backend=()=>({
 maxArchiveBytes:1024*1024,
 capabilities:()=>({isolationClasses:['trusted-product'],features:['oci'],egress:'deny-only'}),
 async available(){return {};},async resolve(){return image;},async network(){},async volume(){},
 async create(world,component){return `${world}-${component.id}`;},async start(){},async stop(){},
 async inspect(){return {State:{Running:true}};},async endpoints(){return {};},async exec(){return {exitCode:0,stdout:'ok'};},
 async destroy(){return {verified:true,residue:{containers:[],networks:[],volumes:[]}};},
});

test('snapshot publication succeeds when the state directory is reached through a symlink', { skip: WIN_SKIP }, async t=>{
 const real=fs.mkdtempSync(path.join(os.tmpdir(),'worlds-symlinked-state-'));
 const alias=real+'-alias';fs.symlinkSync(real,alias);
 t.after(()=>{fs.rmSync(alias,{force:true});fs.rmSync(real,{recursive:true,force:true});});
 const directory=path.join(alias,'state');
 const runtime=new WorldRuntime({directory,backend:backend(),snapshotStorageMaxBytes:16*1024*1024});
 const plan=compileWorkloadPack({apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'symlinked'},revisions:{baseline:'a',candidate:'b'},components:[{id:'app',image,provides:['app']}],claims:[{id:'works',requiresCapabilities:['app']}]});
 const world=await runtime.create(plan);
 const manifest=await runtime.snapshot(world.id);
 const published=path.join(fs.realpathSync(real),'state','snapshots',manifest.id,'manifest.json');
 assert.equal(JSON.parse(fs.readFileSync(published,'utf8')).digest,manifest.digest);
 assert.equal(runtime.snapshotStorage.status().pending.length,0);
});
