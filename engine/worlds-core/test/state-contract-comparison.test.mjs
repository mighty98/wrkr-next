import test from 'node:test';
import assert from 'node:assert/strict';
import {compileWorkloadPack,compareStateContracts,stateCompatibilityDigest} from '../src/core/workload.mjs';
import {canonicalJson} from '../src/core/kernel.mjs';
import {digest} from '@thewrkr/worlds-store/core/persistence';
function pack(){return {apiVersion:'worlds.dev/v1alpha1',kind:'WorkloadPack',metadata:{name:'contract-comparison'},revisions:{baseline:'one',candidate:'two'},components:[{id:'app',image:'sha256:'+'a'.repeat(64),provides:['application'],env:{PRIVATE_SEED:'private-old-value'},volumes:[{name:'state',mountPath:'/data'}]}],claims:[{id:'behavior',requiresCapabilities:['application']}]};}
function historicalDigest(plan){const copy=structuredClone(plan);delete copy.digest;delete copy.revisions;delete copy.workloadPackDigest;for(const c of copy.components){delete c.image;delete c.artifactDigest;delete c.sourceBuild;delete c.sourceRevision;if(c.revisionProbe)delete c.revisionProbe.expected;}return digest(canonicalJson(copy));}
test('state contract digest remains byte-compatible and source artifact changes stay compatible',()=>{
  const a=compileWorkloadPack(pack()),input=pack();input.components[0].image='sha256:'+'b'.repeat(64);input.revisions.candidate='three';const b=compileWorkloadPack(input);
  assert.equal(stateCompatibilityDigest(a),historicalDigest(a));assert.equal(stateCompatibilityDigest(b),historicalDigest(b));
  const result=compareStateContracts(a,b);assert.equal(result.compatible,true);assert.deepEqual(result.changes,[]);assert.equal(result.requiredAction,'verify-owned-checkpoint-archives');assert.notEqual(result.sourcePlanDigest,result.destinationPlanDigest);
});
test('state-changing environment or volume contract is refused without disclosing private values or keys',()=>{
  const a=compileWorkloadPack(pack()),input=pack();input.components[0].env={'PRIVATE_KEY_VALUE':'private-new-value'};input.components[0].volumes[0].mountPath='/other';const b=compileWorkloadPack(input);
  const result=compareStateContracts(a,b);assert.equal(result.compatible,false);assert.equal(result.requiredAction,'explicit-state-migration-and-independent-validation');
  assert(result.changes.some(c=>c.pointer==='/components/0/env'));assert(result.changes.some(c=>c.pointer==='/components/0/volumes/0/mountPath'));
  for(const value of ['private-old-value','PRIVATE_KEY_VALUE','private-new-value','PRIVATE_SEED','/other'])assert(!JSON.stringify(result).includes(value));
  assert(Object.isFrozen(result));assert(Object.isFrozen(result.changes));
});
test('forged plans cannot manufacture a compatible report',()=>{
  const plan=compileWorkloadPack(pack()),forged=structuredClone(plan);forged.components[0].env.PRIVATE_SEED='changed';assert.throws(()=>compareStateContracts(plan,forged),/digest mismatch/);
});
