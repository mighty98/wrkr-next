import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {EmulatorCatalog} from '../src/core/emulator-catalog.mjs';
import {ServiceResolver} from '../src/service/service-resolution.mjs';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {stockCandidate} from './fixtures/on-demand-service-model.mjs';
async function setup(t,options={}){
  const directory=await mkdtemp(join(tmpdir(),'pw-resolution-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const catalog=new EmulatorCatalog({directory:join(directory,'catalog')});
  return {directory,catalog,resolver:new ServiceResolver({directory:join(directory,'resolver'),catalog,...options})};
}
function request(catalog,candidate,key='request-one',serviceId='warehouse'){
  return {requestKey:key,serviceId,evidenceDigest:catalog.describe(candidate).inputDigest,observation:{worldId:'w-observed',artifactDigest:digest('reported-gap-artifact'),requestDigest:digest('reported-request')}};
}
test('reported service resolves pinned evidence, validates, saves and reuses without invoking evidence resolver again',async t=>{
  const {directory,catalog,resolver}=await setup(t),candidate=stockCandidate(),input=request(catalog,candidate);let calls=0;
  const first=await resolver.resolve(input,{resolveEvidence:async()=>{calls++;return candidate;}});assert.equal(first.resolved,true);assert.equal(first.reused,false);
  const reopened=new ServiceResolver({directory:join(directory,'resolver'),catalog});
  const replay=await reopened.resolve(input);assert.equal(replay.modelId,first.modelId);assert.equal(replay.reused,true);
  const next=await reopened.resolve({...input,requestKey:'another-observation',observation:{...input.observation,worldId:'w-next'}});assert.equal(next.modelId,first.modelId);assert.equal(next.reused,true);assert.equal(calls,1);
  const instance=await catalog.instantiate(first.modelId);
  try{const response=await fetch(instance.endpoints.warehouse+'/stock/one');assert.deepEqual(await response.json(),{count:2});}finally{await instance.close();}
  const receipt=JSON.parse(await readFile(first.receipt));assert.equal(receipt.status,'resolved');assert.equal(receipt.attempts.length,1);assert.equal(receipt.attempts[0].status,'admitted');
});
test('pinned wrong-state candidate is rejected independently, and substituted evidence cannot enter catalogue',async t=>{
  const {catalog,resolver,directory}=await setup(t),candidate=stockCandidate();candidate.source.input.stateBindings.changeStock.effects[0].value={count:99};candidate.source.input.stateBindings.changeStock.response.body={$ref:'/body'};
  const bad=await resolver.resolve(request(catalog,candidate),{resolveEvidence:async()=>candidate});assert.equal(bad.resolved,false);assert.deepEqual(bad.gaps,[{code:'check-failed'}]);
  const original=stockCandidate(),substituted=structuredClone(original);substituted.source.input.seed.stock.one.count=3;
  const mismatch=await resolver.resolve(request(catalog,original,'different-request'),{resolveEvidence:async()=>substituted});assert.deepEqual(mismatch.gaps,[{code:'service-evidence-digest-mismatch'}]);
  assert.deepEqual(await readdir(join(directory,'catalog/models')),[]);
});
test('a second service uses the same resolver and a mismatched provider cannot be bound under its name',async t=>{
  const {catalog,resolver}=await setup(t),candidate=stockCandidate();candidate.source.input.providerId='tickets';candidate.source.input.name='ticket-status';
  candidate.source.input.seed={stock:{one:{status:'open'},control:{status:'held'}}};
  for(const check of candidate.checks){
    check.providerId='tickets';
    if(check.body)check.body={status:'closed'};
    if(check.expect.body)check.expect.body={status:check.id==='initial-read'?'open':check.id==='control-read'?'held':'closed'};
    if(check.expect.entities)check.expect.entities={stock:{one:{status:'closed'},control:{status:'held'}}};
  }
  const first=await resolver.resolve(request(catalog,candidate,'tickets-one','tickets'),{resolveEvidence:async()=>candidate});assert.equal(first.resolved,true);
  const world=await catalog.instantiate(first.modelId);try{assert.deepEqual(await (await fetch(world.endpoints.tickets+'/stock/one')).json(),{status:'open'});}finally{await world.close();}
  const wrong=await resolver.resolve(request(catalog,candidate,'tickets-wrong','warehouse'),{resolveEvidence:async()=>candidate});assert.deepEqual(wrong.gaps,[{code:'service-provider-mismatch'}]);
});
test('missing or timed-out evidence remains incomplete, receives abort and is retained as an idempotent tombstone',async t=>{
  const {catalog,resolver}=await setup(t,{maxAttempts:2,resolverTimeoutMs:20}),input=request(catalog,stockCandidate());let signal;
  const first=await resolver.resolve(input,{resolveEvidence:async context=>{signal=context.signal;await new Promise(()=>{});}});assert.equal(first.resolved,false);assert.equal(signal.aborted,true);assert.deepEqual(first.gaps,[{code:'pinned-evidence-unavailable'}]);
  const retained=await resolver.resolve(input,{resolveEvidence:async()=>{throw new Error('must not execute');}});assert.equal(retained.resolved,false);assert.equal(retained.reused,true);assert.deepEqual(retained.gaps,first.gaps);
  const receipt=JSON.parse(await readFile(retained.receipt));assert.equal(receipt.attempts.length,1);assert.equal(receipt.status,'incomplete');assert.equal(receipt.cleanup.bindingReservation,'released');
});
test('concurrent callers cannot duplicate a live resolution; a later retry sees the saved result',async t=>{
  const {directory,catalog,resolver}=await setup(t),input=request(catalog,stockCandidate());let unblock,entered;const ready=new Promise(r=>entered=r);
  const first=resolver.resolve(input,{resolveEvidence:()=>{entered();return new Promise(r=>unblock=()=>r(stockCandidate()));}});await ready;
  const other=new ServiceResolver({directory:join(directory,'resolver'),catalog});await assert.rejects(other.resolve(input),/live daemon/);unblock();const result=await first;assert.equal((await other.resolve(input)).modelId,result.modelId);
});
test('conflicting keys, forged receipt output and metadata accessors are refused',async t=>{
  const {catalog,resolver}=await setup(t),input=request(catalog,stockCandidate());const first=await resolver.resolve(input,{resolveEvidence:async()=>stockCandidate()});
  await assert.rejects(resolver.resolve({...input,serviceId:'different'}),/conflicts/);
  const receipt=JSON.parse(await readFile(first.receipt));receipt.result.contractDigest=digest('forged');await writeFile(first.receipt,JSON.stringify(receipt));await assert.rejects(resolver.resolve(input),/does not match/);
  let invoked=false;const trap={...input};Object.defineProperty(trap,'observation',{enumerable:true,get(){invoked=true;throw new Error('trap');}});await assert.rejects(resolver.resolve(trap),/plain JSON/);assert.equal(invoked,false);
});
test('actual coordinator SIGKILL leaves a pending intent; retry records interruption and admits once', {timeout:10000},async t=>{
  const {directory,catalog,resolver}=await setup(t),input=request(catalog,stockCandidate());
  const script=`import {EmulatorCatalog} from ${JSON.stringify(new URL('../src/core/emulator-catalog.mjs',import.meta.url).href)};import {ServiceResolver} from ${JSON.stringify(new URL('../src/service/service-resolution.mjs',import.meta.url).href)};const catalog=new EmulatorCatalog({directory:${JSON.stringify(join(directory,'catalog'))}});const resolver=new ServiceResolver({directory:${JSON.stringify(join(directory,'resolver'))},catalog});await resolver.resolve(${JSON.stringify(input)},{resolveEvidence:async()=>{process.send('resolving');await new Promise(()=>{});}});`;
  const child=spawn(process.execPath,['--input-type=module','-e',script],{stdio:['ignore','ignore','pipe','ipc']});t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});
  const message=await once(child,'message');assert.equal(message[0],'resolving');const exited=once(child,'exit');child.kill('SIGKILL');await exited;
  assert.deepEqual(await readdir(join(directory,'catalog/models')),[]);
  const result=await resolver.resolve(input,{resolveEvidence:async()=>stockCandidate()});assert.equal(result.resolved,true);
  const receipt=JSON.parse(await readFile(result.receipt));assert.equal(receipt.attempts.length,2);assert.equal(receipt.attempts[0].status,'interrupted');assert.equal(receipt.attempts[1].status,'admitted');assert.equal((await readdir(join(directory,'catalog/models'))).length,1);
});
