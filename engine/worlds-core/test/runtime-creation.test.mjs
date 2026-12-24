import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { WorldRuntime } from '../src/core/runtime.mjs'
import { startDaemon } from '../src/core/daemon.mjs'
import { compileWorkloadPack } from '../src/core/workload.mjs'
const image='sha256:'+'a'.repeat(64)
const plan=compileWorkloadPack({apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'retry'},revisions:{baseline:'a',candidate:'a'},components:[{id:'app',image,provides:['app']}],claims:[{id:'works',requiresCapabilities:['app']}]})
class Backend {
  allocations=0; fail=false; resources=new Set()
  capabilities(){return {isolationClasses:['trusted-product'],features:['oci'],egress:'deny-only'}}
  async available(){return {}}
  async resolve(){return image}
  async network(id){this.allocations++;this.resources.add(id)}
  async create(id){if(this.fail)throw Error('injected allocation failure');return id+'-app'}
  async start(){} async inspect(){return {State:{Running:true}}} async endpoints(){return {}}
  async destroy(id){this.resources.delete(id);return {verified:true,residue:{containers:[],networks:[],volumes:[]}}}
}
function fixture(t,autoCleanup=true){const directory=fs.mkdtempSync(path.join(os.tmpdir(),'pw-create-'));if(autoCleanup)t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));const backend=new Backend();return {directory,backend,runtime:new WorldRuntime({directory,backend})}}
test('same creation request returns one world without extending its lease',async t=>{
 const {runtime,backend}=fixture(t)
 assert.ok(runtime.capabilities().features.includes('idempotent-create'))
 const [a,b]=await Promise.all([runtime.create(plan,{requestKey:'client-retry'}),runtime.create(plan,{requestKey:'client-retry'})])
 assert.equal(a.id,b.id);assert.equal(a.expiresAt,b.expiresAt);assert.equal(backend.allocations,1)
 await assert.rejects(runtime.create(plan,{requestKey:'client-retry',ttlMs:10000}),/different inputs/)
 assert.equal(backend.allocations,1);await runtime.destroy(a.id)
 assert.equal((await runtime.create(plan,{requestKey:'client-retry'})).status,'destroyed');assert.equal(backend.allocations,1)
})
test('durable creation replay after recovery never allocates a replacement',async t=>{
 const {directory,runtime,backend}=fixture(t);const a=await runtime.create(plan,{requestKey:'restart'})
 const reopened=new WorldRuntime({directory,backend});await reopened.recover()
 const b=await reopened.create(plan,{requestKey:'restart'});assert.equal(b.id,a.id);assert.equal(b.status,'destroyed');assert.equal(backend.allocations,1)
})
test('failed creation and interrupted intent require a new explicit request',async t=>{
 const {directory,runtime,backend}=fixture(t);backend.fail=true
 await assert.rejects(runtime.create(plan,{requestKey:'failed'}),/injected/);backend.fail=false
 await assert.rejects(runtime.create(plan,{requestKey:'failed'}),/did not complete/);assert.equal(backend.allocations,1)
 const file=path.join(directory,'worlds.json'),state=JSON.parse(fs.readFileSync(file));for(const entry of Object.values(state.creationRequests)){entry.status='pending';entry.worldId=null}fs.writeFileSync(file,JSON.stringify(state))
 const reopened=new WorldRuntime({directory,backend});await assert.rejects(reopened.create(plan,{requestKey:'failed'}),/interrupted/);assert.equal(backend.allocations,1)
})
test('public API retries bind request content and survive daemon restart',async t=>{
 const {directory,backend}=fixture(t,false);let daemon=await startDaemon({directory,backend});t.after(async()=>{try{await daemon.close()}finally{fs.rmSync(directory,{recursive:true,force:true})}})
 const req=body=>fetch(daemon.info.url+'/v1/worlds',{method:'POST',headers:{authorization:'Bearer '+daemon.info.token},body:JSON.stringify(body)})
 const body={plan,requestKey:'api-retry'},a=await (await req(body)).json(),b=await(await req(body)).json();assert.equal(a.id,b.id);assert.equal(backend.allocations,1)
 assert.equal((await req({...body,ttlMs:10000})).status,409)
 await daemon.close();daemon=await startDaemon({directory,backend});const restored=await(await req(body)).json();assert.equal(restored.id,a.id);assert.equal(restored.status,'destroyed');assert.equal(backend.allocations,1)
})
test('lost HTTP response can be retried without another allocation',async t=>{
 const {directory,backend}=fixture(t,false);let release,started
 const gate=new Promise(r=>{release=r}),entered=new Promise(r=>{started=r})
 backend.start=async()=>{started();await gate}
 const daemon=await startDaemon({directory,backend});t.after(async()=>{try{await daemon.close()}finally{fs.rmSync(directory,{recursive:true,force:true})}})
 const body={plan,requestKey:'lost-response'},abort=new AbortController()
 const request=signal=>fetch(daemon.info.url+'/v1/worlds',{method:'POST',headers:{authorization:'Bearer '+daemon.info.token},body:JSON.stringify(body),signal})
 const lost=request(abort.signal);const rejected=assert.rejects(lost,/abort/i)
 await entered;abort.abort();await rejected;release()
 const response=await request();assert.equal(response.status,200);const world=await response.json()
 assert.equal(world.status,'ready');assert.equal(backend.allocations,1);assert.equal(daemon.runtime.list().length,1)
})
test('request identity includes checkpoint input and invalid keys allocate nothing',async t=>{
 const {runtime,backend}=fixture(t)
 for(const requestKey of ['',true,'a\n','a'.repeat(129)])await assert.rejects(runtime.create(plan,{requestKey}),/requestKey/)
 assert.equal(backend.allocations,0)
 const world=await runtime.create(plan,{requestKey:'checkpoint-bound'})
 await assert.rejects(runtime.create(plan,{requestKey:'checkpoint-bound',checkpoint:{digest:'sha256:'+'b'.repeat(64)}}),/different inputs/)
 assert.equal(backend.allocations,1);await runtime.destroy(world.id)
})
