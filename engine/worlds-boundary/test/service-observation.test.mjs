import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {compileProviderContract} from '@thewrkr/worlds-contracts/provider-contract';
import {ProviderWorld} from '../src/provider/provider-contract.mjs';
import {verifyMissingServiceObservation} from '../src/service/service-observation.mjs';import {contentDigest} from '@thewrkr/worlds-core/state/state';
test('real unknown HTTP requests bind to the correct service and survive reopen without exposing bodies',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'pw-service-observation-'));let world;
 const contract=compileProviderContract({apiVersion:'worlds.dev/v1alpha1',kind:'ProviderContract',metadata:{name:'two-services'},entities:[],providers:['alpha','beta'].map(id=>({id,operations:[{id:'read',method:'GET',path:'/known',response:{status:200,body:{ok:true}}}]})),claims:[{id:'both',requiresOperations:['alpha.read','beta.read']}],seed:{}});
 try{world=new ProviderWorld({directory,worldId:'source',contract});const endpoints=await world.start();
  assert.equal((await fetch(endpoints.alpha+'/missing',{method:'POST',body:'private payload'})).status,501);
  const report=world.observationReport(),requestDigest=report.observations[0].requestDigest;
  const input={report,contract,worldId:'source',serviceId:'alpha',requestDigest};assert.equal(verifyMissingServiceObservation(input).serviceId,'alpha');assert.equal(JSON.stringify(report).includes('private payload'),false);assert.equal(Object.hasOwn(report,'entities'),false);
  assert.throws(()=>verifyMissingServiceObservation({...input,serviceId:'beta'}),/not bound/);
  assert.throws(()=>verifyMissingServiceObservation({...input,worldId:'other'}),/scope/);
  const tampered=structuredClone(report);tampered.observations[0].providerId='beta';assert.throws(()=>verifyMissingServiceObservation({...input,report:tampered}),/integrity/);
  const legacy=structuredClone(report);delete legacy.observations[0].providerId;legacy.coverage.observationDigest=contentDigest(legacy.observations);assert.throws(()=>verifyMissingServiceObservation({...input,report:legacy}),/not bound/);
  let invoked=false;const accessor={};Object.defineProperty(accessor,'coverage',{enumerable:true,get(){invoked=true;return {};}});assert.throws(()=>verifyMissingServiceObservation({...input,report:accessor}),/JSON fields/);assert.equal(invoked,false);
  await world.close();world=new ProviderWorld({directory,worldId:'source',contract});assert.deepEqual(verifyMissingServiceObservation({...input,report:world.observationReport()}),verifyMissingServiceObservation(input));
 }finally{await world?.close();await rm(directory,{recursive:true,force:true});}
});
