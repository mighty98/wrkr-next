import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { dedicatedFixture, dedicatedIsolation } from './dedicated-host-fixture.mjs';

const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,stable(item)])):value;
const sha=value=>`sha256:${createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')}`;
const inMinutes=minutes=>new Date(Date.now()+minutes*60_000).toISOString();

function proofRequest(revision,overrides={}){
  const body={schemaVersion:1,kind:'qa-proof-intent',graphDigest:`sha256:${'d'.repeat(64)}`,revision,
    nodes:[{id:'node-1',role:'trigger',driverId:'http-service',component:'service',fidelity:'real',code:'executed',dependsOn:[],input:{}}]};
  return {schemaVersion:1,requestId:`proof-${Math.random().toString(36).slice(2)}`,tenantId:'tenant',repositoryId:'repo',revision,
    sourceAuthority:{sourceAccessRef:'source',grantGeneration:1},fundingMode:'dedicated-host',executionDeadline:inMinutes(10),
    analysisDigest:`sha256:${'c'.repeat(64)}`,obligationIds:['obligation-1'],proofNodeIds:['node-1'],proofIntent:{...body,digest:sha(body)},...overrides};
}

async function fixture(t){
  const executed=[];
  const executor={execute:async request=>{executed.push(request);return {evidenceDigest:`sha256:${'e'.repeat(64)}`,status:'blocked',proofNodeIds:['node-1']};}};
  const context=await dedicatedFixture(t,{executor});
  const submit=async request=>{const response=await context.call('POST','/v1/assurance/proofs',request);return {status:response.status,body:await response.json()};};
  const settled=async id=>{for(let i=0;i<200;i++){const job=await (await context.call('GET',`/v1/assurance/proofs/${id}`)).json();if(!['accepted','running'].includes(job.status))return job;await delay(25);}throw Error('proof job did not settle');};
  return {...context,executed,submit,settled};
}

test('a dedicated-host proof for the pinned tenant runs without a quote and records its funding and isolation',async t=>{
  const {remote,revision,executed,submit,settled}=await fixture(t);
  remote.isolation=dedicatedIsolation();
  const request=proofRequest(revision);
  const admitted=await submit(request);
  assert.equal(admitted.status,202,JSON.stringify(admitted.body));
  assert.equal(admitted.body.request.fundingMode,'dedicated-host');
  assert.deepEqual(admitted.body.isolation,remote.isolation);
  const job=await settled(admitted.body.id);
  assert.equal(job.status,'completed');
  assert.equal(job.request.fundingMode,'dedicated-host');
  assert.equal(job.request.executionDeadline,request.executionDeadline);
  assert.deepEqual(job.isolation,remote.isolation);
  assert.equal(executed.length,1);
});

test('a dedicated host refuses another tenant, an expired host, and a deadline beyond its bounds before dispatch',async t=>{
  const {remote,revision,executed,submit}=await fixture(t);
  const refusals=[
    [dedicatedIsolation({tenantId:'other-tenant'}),proofRequest(revision),/pinned to a different tenant/],
    [dedicatedIsolation({tenantId:'other-tenant'}),proofRequest(revision,{fundingMode:'operator'}),/pinned to a different tenant/],
    [dedicatedIsolation({hostExpiresAt:new Date(Date.now()-1000).toISOString()}),proofRequest(revision),/host has expired/],
    [dedicatedIsolation({hostExpiresAt:inMinutes(5)}),proofRequest(revision),/deadline exceeds the dedicated host expiry/],
    [dedicatedIsolation(),proofRequest(revision,{executionDeadline:inMinutes(45)}),/within 30 minutes/],
    [dedicatedIsolation(),proofRequest(revision,{executionDeadline:new Date(Date.now()-1000).toISOString()}),/within 30 minutes/],
    [{class:'trusted-product'},proofRequest(revision),/not a dedicated tenant VM/],
    [undefined,proofRequest(revision),/not a dedicated tenant VM/],
    [{class:'hostile-certified'},proofRequest(revision),/Worlds isolation report is invalid/],
  ];
  for(const [isolation,request,error] of refusals){
    remote.isolation=isolation;
    const reply=await submit(request);
    assert.equal(reply.status,400,JSON.stringify({isolation,reply}));
    assert.match(reply.body.error,error);
  }
  remote.isolation=dedicatedIsolation();
  const {executionDeadline:_deadline,...noDeadline}=proofRequest(revision);
  assert.match((await submit(noDeadline)).body.error,/exact absolute deadline/);
  assert.match((await submit(proofRequest(revision,{executionDeadline:'2026-09-30T12:00:00Z'}))).body.error,/exact absolute deadline/);
  assert.equal(executed.length,0);
});

test('without a dedicated host, unleased proof funding keeps its prior refusal',async t=>{
  const {remote,revision,executed,submit}=await fixture(t);
  for(const isolation of [undefined,{class:'trusted-product'}]){
    remote.isolation=isolation;
    const reply=await submit(proofRequest(revision,{fundingMode:'operator'}));
    assert.equal(reply.status,400);
    assert.match(reply.body.error,/no authenticated monetary ledger/);
  }
  remote.isolation=dedicatedIsolation();
  const operator=await submit(proofRequest(revision,{fundingMode:'operator'}));
  assert.equal(operator.status,400);
  assert.match(operator.body.error,/no authenticated monetary ledger/);
  assert.equal(executed.length,0);
});

test('dedicated-host analysis admission requires the pinned tenant and a bounded proof deadline',async t=>{
  const {remote,revision,call}=await fixture(t);
  const analysis=overrides=>({schemaVersion:1,requestId:`analysis-${Math.random().toString(36).slice(2)}`,tenantId:'tenant',repositoryId:'repo',revision,sourceAccessRef:'source',scope:'bounded-cone',purpose:'proof',executionDeadline:inMinutes(10),...overrides});
  const analyze=async body=>{const response=await call('POST','/v1/assurance/analyze',body);return {status:response.status,body:await response.json()};};
  const join=async body=>{const response=await call('POST','/v1/assurance/analysis-work',body);return {status:response.status,body:await response.json()};};
  remote.isolation=undefined;
  assert.match((await analyze(analysis())).body.error,/no authenticated monetary ledger/);
  assert.match((await join(analysis())).body.error,/Attempt lease is required/);
  remote.isolation=dedicatedIsolation({tenantId:'other-tenant'});
  assert.match((await analyze(analysis())).body.error,/pinned to a different tenant/);
  assert.match((await join(analysis())).body.error,/pinned to a different tenant/);
  remote.isolation=dedicatedIsolation({hostExpiresAt:inMinutes(5)});
  assert.match((await analyze(analysis())).body.error,/deadline exceeds the dedicated host expiry/);
  assert.match((await join(analysis())).body.error,/deadline exceeds the dedicated host expiry/);
  remote.isolation=dedicatedIsolation();
  assert.match((await analyze(analysis({executionDeadline:inMinutes(45)}))).body.error,/within 30 minutes/);
  assert.match((await join(analysis({executionDeadline:inMinutes(45)}))).body.error,/within 30 minutes/);
  const admitted=await join(analysis());
  assert.equal(admitted.status,200,JSON.stringify(admitted.body));
  assert.equal(admitted.body.kind,'ResolveAnalysisWork');
});

test('a proof intent may seed a synthetic hashed credential, but never carries a credential',async t=>{
  const {remote,revision,submit}=await fixture(t);
  remote.isolation=dedicatedIsolation();
  const bcrypt='$2b$12$'+'R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW';
  const seeded=row=>{
    const body={schemaVersion:1,kind:'qa-proof-intent',graphDigest:`sha256:${'d'.repeat(64)}`,revision,
      nodes:[{id:'node-1',role:'trigger',driverId:'http-service',component:'service',fidelity:'real',code:'executed',dependsOn:[],input:{storageWorld:{datasets:{cut:{kind:'sql-rows',tables:[{name:'users',rows:[{email:'ada@example.test',...row}]}]}}}}}]};
    return proofRequest(revision,{proofIntent:{...body,digest:sha(body)}});
  };
  assert.equal((await submit(seeded({password_hash:bcrypt}))).status,202,'a bcrypt hash in a seeded row is not a credential');
  for(const row of [{password_hash:'hunter2'},{password:bcrypt},{api_token_hash:'sk_live_51H8x'}])
    assert.notEqual((await submit(seeded(row))).status,202,JSON.stringify(row));
});
