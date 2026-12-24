import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startDaemon} from '../src/core/daemon.mjs';
import {compileWorkloadPack} from '../src/core/workload.mjs';

test('actual HTTP status stays responsive during held exec; full queue refuses before mutation and cleanup precedes backlog',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'pw-admission-'));
 const image='sha256:'+'a'.repeat(64),seen=[];
 let release,started;
 const entered=new Promise(r=>{started=r;});
 const backend={capabilities:()=>({isolationClasses:['trusted-product'],features:[]}),available:async()=>({}),resolve:async()=>image,
  network:async()=>{},create:async()=> 'cell',start:async()=>{},inspect:async()=>({State:{Running:true}}),endpoints:async()=>({}),
  exec:async()=>{started();await new Promise(r=>{release=r;});return {exitCode:0,stdout:'ok',stderr:''};},
  destroy:async()=>{seen.push('destroy');return {verified:true,residue:{containers:[],networks:[],volumes:[]}};}};
 const daemon=await startDaemon({directory,backend,reapMs:10,maxPendingOperations:1});
 t.after(async()=>{release?.();await daemon.close();rmSync(directory,{recursive:true,force:true});});
 const request=async(route,method='GET',body)=>{
  const response=await fetch(daemon.info.url+route,{method,headers:{authorization:'Bearer '+daemon.info.token,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(5000)});
  return {status:response.status,body:await response.json()};
 };
 const plan=compileWorkloadPack({apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'admission'},revisions:{baseline:'a',candidate:'a'},components:[{id:'app',image,provides:['app']}],claims:[{id:'works',requiresCapabilities:['app']}]});
 const {body:world}=await request('/v1/worlds','POST',{plan,ttlMs:1000});
 const executing=request('/v1/worlds/'+world.id+'/exec','POST',{component:'app',argv:['hold']});await entered;
 assert.equal((await request('/v1/worlds/'+world.id)).body.status,'ready');
 assert.equal((await request('/v1/worlds')).body.length,1);
 assert.equal((await request('/v1/capabilities')).status,200);
 const cancellation=await request('/v1/builds/'+'a'.repeat(64)+'/cancel','POST',{});assert.equal(cancellation.status,400);assert.match(cancellation.body.error,/Unknown build/);
 assert.equal((await request('/v1/scheduler')).body.active.length,1);
 // Let the actual one-second lease expire while the backend operation is held.
 await new Promise(r=>setTimeout(r,Math.max(0,world.expiresAt-Date.now()+10)));
 const renewal=request('/v1/worlds/'+world.id+'/heartbeat','POST',{ttlMs:60000});
 let control;
 for(let i=0;i<100;i++){control=(await request('/v1/control')).body;if(control.pending===1&&control.maintenancePending)break;await new Promise(r=>setTimeout(r,5));}
 assert.equal(control.pending,1);assert.equal(control.maintenancePending,true);
 const refused=await request('/v1/worlds','POST',{plan});assert.equal(refused.status,409);assert.equal(refused.body.code,'BUSY');
 assert.equal(daemon.runtime.list().length,1);assert.equal(seen.length,0);
 release();assert.equal((await executing).status,400);assert.equal((await renewal).status,400);
 assert.equal((await request('/v1/worlds/'+world.id)).body.status,'destroyed');
 assert.equal((await request('/v1/scheduler')).body.active.length,0);assert.deepEqual(seen,['destroy']);
});
