import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { materializeSourceCandidate } from '@thewrkr/worlds/source-candidates';
import { dedicatedFixture, dedicatedIsolation } from './dedicated-host-fixture.mjs';

const inMinutes=minutes=>new Date(Date.now()+minutes*60_000).toISOString();
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,stable(item)])):value;
const sha=value=>`sha256:${createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')}`;
function proofRequest(revision){
  const body={schemaVersion:1,kind:'qa-proof-intent',graphDigest:`sha256:${'d'.repeat(64)}`,revision,
    nodes:[{id:'node-1',role:'trigger',driverId:'http-service',component:'service',fidelity:'real',code:'executed',dependsOn:[],input:{}}]};
  return {schemaVersion:1,requestId:`proof-${Math.random().toString(36).slice(2)}`,tenantId:'tenant',repositoryId:'repo',revision,
    sourceAuthority:{sourceAccessRef:'source',grantGeneration:1},fundingMode:'dedicated-host',executionDeadline:inMinutes(10),
    analysisDigest:`sha256:${'c'.repeat(64)}`,obligationIds:['obligation-1'],proofNodeIds:['node-1'],proofIntent:{...body,digest:sha(body)}};
}
const patch='diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n fixture\n+head\n';
const patchDigest=`sha256:${createHash('sha256').update(patch).digest('hex')}`;

/** A provisioned Resolve on a dedicated tenant VM, beside a Worlds front
 * that materializes the same deterministic candidate in its own store and
 * grants exactly its base and the candidates it admitted. */
async function fixture(t){
  const executed=[];
  const context=await dedicatedFixture(t,{executor:{execute:async request=>{executed.push(request);return {evidenceDigest:`sha256:${'e'.repeat(64)}`,status:'passed',proofNodeIds:['node-1']};}}});
  const {remote,revision,root}=context;
  remote.isolation=dedicatedIsolation();
  const work=await mkdtemp(join(tmpdir(),'resolve-dedicated-candidate-'));t.after(()=>rm(work,{recursive:true,force:true}));
  // The worker's pull-request head: the same change committed on its own clone.
  const head=join(work,'head');
  execFileSync('git',['clone','-q',root,head]);
  await writeFile(join(head,'README.md'),'fixture\nhead\n');
  execFileSync('git',['-C',head,'-c','user.name=w','-c','user.email=w@example.invalid','commit','-qam','head']);
  const headRevision=execFileSync('git',['-C',head,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
  const headTree=execFileSync('git',['-C',head,'rev-parse','HEAD^{tree}'],{encoding:'utf8'}).trim();
  const granted=new Set([revision]),worldsRequests=[];
  remote.handlers['/v1/assurance/candidates']=async body=>{
    worldsRequests.push(body);
    const {fundingMode:_f,executionDeadline:_d,expectedTree:_e,...input}=body;
    const {repository:_r,...receipt}=await materializeSourceCandidate({...input,repository:root,directory:join(work,'worlds'),sourceAuthority:{sourceAccessRef:'source',grantGeneration:1}});
    granted.add(receipt.revision);
    return Response.json(receipt);
  };
  remote.handlers['/v1/assurance/source-capability/check']=body=>Response.json({status:granted.has(body.revision)?'active':'awaiting-provisioning',grantGeneration:granted.has(body.revision)?1:null,
    tenantId:body.tenantId,repositoryId:body.repositoryId,sourceAccessRef:body.sourceAccessRef,revision:body.revision});
  const post=async(path,body)=>{const response=await context.call('POST',path,body);return {status:response.status,body:await response.json()};};
  const admission=(overrides={})=>({tenantId:'tenant',repositoryId:'repo',sourceAccessRef:'source',baseRevision:revision,patch,patchDigest,
    expectedTree:headTree,fundingMode:'dedicated-host',executionDeadline:inMinutes(5),...overrides});
  const check=revision=>post('/v1/assurance/source-capability/check',{tenantId:'tenant',repositoryId:'repo',sourceAccessRef:'source',revision,generation:1});
  return {...context,executed,headRevision,headTree,worldsRequests,post,admission,check};
}

test('a dedicated tenant VM admits a pull-request merge from its granted base under the active epoch, and grants that exact pair only',async t=>{
  const {executed:_executed,revision,headRevision,headTree,worldsRequests,post,admission,check}=await fixture(t);
  const admitted=await post('/v1/assurance/candidates',admission());
  assert.equal(admitted.status,200,JSON.stringify(admitted.body));
  assert.deepEqual([admitted.body.baseRevision,admitted.body.patchDigest,admitted.body.tree],[revision,patchDigest,headTree]);
  assert.deepEqual(admitted.body.sourceAuthority,{sourceAccessRef:'source',grantGeneration:1});
  assert.equal(worldsRequests.length,1);
  assert.deepEqual([worldsRequests[0].fundingMode,worldsRequests[0].expectedTree],['dedicated-host',headTree],'Worlds enforces the same dedicated-host lane');
  const candidate=admitted.body.revision;
  assert.deepEqual([(await check(candidate)).body.status,(await check(candidate)).body.worlds],['active','active'],'both brokers grant the admitted candidate');
  assert.equal((await check(revision)).body.status,'active');
  // Nothing beyond the exact base and its admitted candidate: not the head commit, not any other revision.
  for(const ungranted of [headRevision,'f'.repeat(40)]){const observed=await check(ungranted);assert.equal(observed.body.status,'awaiting-provisioning',JSON.stringify(observed));}
  // The reviewed proof runs against the admitted candidate; the head commit itself has no grant.
  const proof=await post('/v1/assurance/proofs',proofRequest(candidate));
  assert.equal(proof.status,202,JSON.stringify(proof.body));
  assert.deepEqual([proof.body.request.revision,proof.body.request.fundingMode],[candidate,'dedicated-host']);
  const refused=await post('/v1/assurance/proofs',proofRequest(headRevision));
  assert.equal(refused.status,400,JSON.stringify(refused.body));
  // A derived candidate cannot be the base of another.
  const chained=await post('/v1/assurance/candidates',admission({baseRevision:candidate}));
  assert.equal(chained.status,400);assert.match(chained.body.error,/exact granted base revision/);
});

test('a dedicated-host merge is refused before any source work off the pinned host, past its deadline, or for another tree',async t=>{
  const {remote,state,worldsRequests,post,admission}=await fixture(t);
  const refusals=[
    [dedicatedIsolation({tenantId:'other-tenant'}),admission(),/pinned to a different tenant/],
    [{class:'trusted-product'},admission(),/not a dedicated tenant VM/],
    [dedicatedIsolation(),admission({executionDeadline:inMinutes(45)}),/within 30 minutes/],
    [dedicatedIsolation({hostExpiresAt:inMinutes(3)}),admission(),/deadline exceeds the dedicated host expiry/],
    [dedicatedIsolation(),admission({fundingMode:'paid'}),/Invalid dedicated-host candidate admission/],
    [dedicatedIsolation(),admission({expectedTree:undefined}),/Invalid dedicated-host candidate admission/],
  ];
  for(const [isolation,request,error] of refusals){
    remote.isolation=isolation;
    const refused=await post('/v1/assurance/candidates',request);
    assert.equal(refused.status,400,JSON.stringify(refused.body));assert.match(refused.body.error,error);
  }
  assert.deepEqual(worldsRequests,[]);
  assert.deepEqual(await readdir(join(state,'source-candidates')).catch(()=>[]),[],'no candidate was materialized');
  remote.isolation=dedicatedIsolation();
  const tampered=await post('/v1/assurance/candidates',admission({expectedTree:'e'.repeat(40)}));
  assert.equal(tampered.status,400);assert.match(tampered.body.error,/differs from the expected merge tree/);
  assert.deepEqual(worldsRequests,[],'a tree mismatch never reaches Worlds');
  // The paid lane's legacy admission stays closed under provisioned grants.
  const {fundingMode:_f,executionDeadline:_d,expectedTree:_e,...legacy}=admission();
  assert.match((await post('/v1/assurance/candidates',legacy)).body.error,/CANDIDATE_LEASE_REQUIRED/);
});
