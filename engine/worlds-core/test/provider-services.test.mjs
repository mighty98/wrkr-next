import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {compileProviderContract} from '@thewrkr/worlds-contracts/provider-contract';
import {ProviderWorld} from '@thewrkr/worlds-boundary/provider/provider-contract';
import {WorldServices} from '../src/core/world-services.mjs';
async function fixture(t,{unknown=false,probeFails=false}={}){
 const directory=await mkdtemp(join(tmpdir(),'worlds-provider-services-')),id='scoped-world';
 const contract=compileProviderContract({apiVersion:'worlds.dev/v1alpha1',kind:'ProviderContract',metadata:{name:'directory'},entities:[{id:'users'}],providers:[{id:'directory',operations:[{id:'get',method:'GET',path:'/users/:id',response:{status:200,body:{$lookup:{entity:'users',key:{$ref:'/params/id'}}}}}]}],claims:[{id:'read',requiresOperations:['directory.get']}],seed:{users:{one:{name:'One'}}}});
 const provider=new ProviderWorld({directory:join(directory,'provider'),worldId:id,contract}),endpoints=await provider.start();
 const claim={id:'read',requiresCapabilities:['application','provider'],minimumBoundaryFidelity:{directory:'stateful-simulator'},requiredProviderOperations:{directory:['directory.get']}};
 const world={id,status:'ready',expiresAt:Date.now()+60000,plan:{digest:'sha256:'+'a'.repeat(64),components:[{id:'app',provides:['application']}],boundaries:[{id:'directory',componentId:'provider',provides:['provider'],providerContract:contract,providerCoverageProbe:{argv:['provider-probe']}}],claims:[claim]}};
 const runtime={redactors:new Map(),get:()=>world,capabilities:()=>({backend:'test'}),async exec(_id,_component,argv){if(argv[0]==='provider-probe'){if(probeFails)throw new Error('unavailable');provider.quiesce();return {exitCode:0,stdout:JSON.stringify({...provider.coverage(),quiescent:true}),stderr:''};}const response=await fetch(endpoints.directory+'/users/one');if(unknown)await fetch(endpoints.directory+'/unknown');return {exitCode:response.ok?0:1,stdout:await response.text(),stderr:''};},async destroy(){await provider.close();world.status='destroyed';world.cleanup={verified:true};return world;}};
 const services=new WorldServices({directory:join(directory,'services'),runtime});t.after(async()=>{await services.close();await provider.close();await rm(directory,{recursive:true,force:true});});
 await services.executeCase(id,{caseId:'read-user',claimIds:['read'],component:'app',argv:['read-user'],expect:{exitCode:0,stdoutIncludes:'One'}});
 return {services,world,id,runtime,serviceDirectory:join(directory,'services')};
}
test('normal service teardown captures owned quiescent coverage and seals a scoped claim',async t=>{
 const {services,id}=await fixture(t);await services.teardown(id);const sealed=services.seal(id);assert.equal(sealed.completion,'completed');assert.equal(sealed.verdicts[0].status,'proven');assert.equal(sealed.capsule.worldId,id);assert.equal(sealed.capsule.artifacts.filter(a=>a.kind==='provider-coverage').length,1);
});
test('unknown provider operation prevents completion despite successful application assertion and cleanup',async t=>{
 const {services,id}=await fixture(t,{unknown:true});await services.teardown(id);const sealed=services.seal(id);assert.equal(sealed.cleanup.verified,true);assert.equal(sealed.completion,'incomplete');assert.match(sealed.verdicts[0].reasons.join(' '),/unknown operations/);
});
test('failed provider evidence capture never prevents cleanup or fabricates coverage',async t=>{
 const {services,id}=await fixture(t,{probeFails:true});await services.teardown(id);const sealed=services.seal(id);assert.equal(sealed.cleanup.verified,true);assert.equal(sealed.completion,'incomplete');
});

test('captured provider and application evidence still seal after service restart',async t=>{
 const {services,id,runtime,serviceDirectory}=await fixture(t);await services.teardown(id);await services.close();
 const reopened=new WorldServices({directory:serviceDirectory,runtime});t.after(()=>reopened.close());
 assert.equal(reopened.observed.size,0);const sealed=reopened.seal(id);assert.equal(sealed.completion,'completed');assert.equal(sealed.verdicts[0].status,'proven');
});

test('interrupted cases close as unproven only after verified destruction and seal incomplete evidence',async t=>{
 const {services,id,world}=await fixture(t);const store=services.store(id);store.startCase('interrupted',{claimIds:['read'],component:'app'});
 assert.throws(()=>services.finalizeInterruptedCases(id),/verified world destruction/);assert.equal(store.cases.find(c=>c.id==='interrupted').status,'running');
 await services.teardown(id);assert.equal(world.cleanup.verified,true);assert.deepEqual(services.finalizeInterruptedCases(id),['interrupted']);
 const record=store.cases.find(c=>c.id==='interrupted');assert.equal(record.status,'failed');assert.match(record.error,/outcome remains unproven/);
 const sealed=services.seal(id);assert.equal(sealed.completion,'incomplete');assert.equal(sealed.capsule.cases.find(c=>c.id==='interrupted').status,'failed');assert.deepEqual(services.finalizeInterruptedCases(id),[]);
});
