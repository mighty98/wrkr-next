import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,cp,rm,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {compileProviderContract} from '@thewrkr/worlds-contracts/provider-contract';
import {ProviderWorld} from '../src/provider/provider-contract.mjs';
const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const file=(directory,id)=>join(directory,'providers-'+createHash('sha256').update(id).digest('hex')+'.json');
function declaration(){return {apiVersion:'worlds.dev/v1alpha1',kind:'ProviderContract',metadata:{name:'migration'},entities:[{id:'records'}],providers:[{id:'service',operations:[{id:'read',method:'GET',path:'/records/:id',response:{status:200,body:{$lookup:{entity:'records',key:{$ref:'/params/id'}}}}},{id:'write',method:'POST',path:'/records/:id',effects:[{op:'merge',entity:'records',key:{$ref:'/params/id'},value:{$ref:'/body'}}],response:{status:200,body:{ok:true}}}]}],claims:[{id:'use',requiresOperations:['service.read','service.write']}],seed:{records:{one:{value:2},control:{value:17}}}};}
async function fixture(t){const directory=await realpath(await mkdtemp(join(tmpdir(),'pw-model-migration-'))),sourceDirectory=join(directory,'source'),destination=join(directory,'copy');let source=new ProviderWorld({directory:sourceDirectory,worldId:'source',contract:compileProviderContract(declaration())});const endpoints=await source.start();await fetch(endpoints.service+'/records/one',{method:'POST',headers:{'content-type':'application/json'},body:'{"value":40}'});await fetch(endpoints.service+'/unmodeled');source.setFault('service.write',{status:503,remaining:1});source.quiesce();await source.close();await cp(sourceDirectory,destination,{recursive:true});const input=declaration();input.providers[0].operations.push({id:'status',method:'GET',path:'/status',response:{status:200,body:{available:true}}});input.claims[0].requiresOperations.push('service.status');const sourceContract=compileProviderContract(declaration()),destinationContract=compileProviderContract(input),original=await readFile(file(sourceDirectory,'source'));t.after(()=>rm(directory,{recursive:true,force:true}));return {sourceDirectory,destination,original,input,spec:{directory:destination,fromWorldId:'source',worldId:'target',sourceContract,destinationContract,expectedSnapshotDigest:hash(original),policy:'preserve-exact-additive-model-v1'}};}

test('additive model migration preserves populated state/faults and requires fresh independent HTTP coverage',async t=>{
 const f=await fixture(t),receipt=ProviderWorld.migrateOwnedVolume(f.spec);
 assert.deepEqual(ProviderWorld.migrateOwnedVolume(f.spec),receipt);
 assert.equal(receipt.independentValidationRequired,true);
 const target=new ProviderWorld({directory:f.destination,worldId:'target',contract:f.spec.destinationContract});t.after(()=>target.close());
 assert.equal(target.inspect().entities.records.one.value,40);assert.equal(target.inspect().entities.records.control.value,17);
 assert.equal(target.coverage().complete,false);assert.equal(target.coverage().unknownCount,0);
 const urls=await target.start();assert.deepEqual(await(await fetch(urls.service+'/records/one')).json(),{value:40});
 const update=()=>fetch(urls.service+'/records/one',{method:'POST',headers:{'content-type':'application/json'},body:'{"value":41}'});
 assert.equal((await update()).status,503);assert.equal((await update()).status,200);
 assert.deepEqual(await(await fetch(urls.service+'/status')).json(),{available:true});assert.equal(target.coverage().complete,true);
 assert.deepEqual(await(await fetch(urls.service+'/records/control')).json(),{value:17});
 assert.deepEqual(await readFile(file(f.sourceDirectory,'source')),f.original);
 await target.close();assert.throws(()=>ProviderWorld.migrateOwnedVolume(f.spec),/destination changed/);
});

test('migration refuses replaced snapshots, changed behavior, transformed entities and live/nonquiescent sources',async t=>{
 const f=await fixture(t);
 assert.throws(()=>ProviderWorld.migrateOwnedVolume({...f.spec,expectedSnapshotDigest:'sha256:'+'0'.repeat(64)}),/snapshot identity/);
 const changed=structuredClone(f.input);changed.providers[0].operations[0].response.body={value:999};
 assert.throws(()=>ProviderWorld.migrateOwnedVolume({...f.spec,destinationContract:compileProviderContract(changed)}),/existing operation/);
 const limits=structuredClone(f.input);limits.maxBodyBytes=512;assert.throws(()=>ProviderWorld.migrateOwnedVolume({...f.spec,destinationContract:compileProviderContract(limits)}),/runtime bounds/);
 const entities=structuredClone(f.input);entities.entities[0].references=[{path:'/parent',entity:'records',nullable:true}];
 assert.throws(()=>ProviderWorld.migrateOwnedVolume({...f.spec,destinationContract:compileProviderContract(entities)}),/entity or fidelity/);
 await writeFile(file(f.destination,'source')+'.lock','{}');assert.throws(()=>ProviderWorld.migrateOwnedVolume(f.spec),/writer lock/);await rm(file(f.destination,'source')+'.lock');
 const state=JSON.parse(f.original);state.quiescent=false;const bytes=JSON.stringify(state);await writeFile(file(f.destination,'source'),bytes);
 assert.throws(()=>ProviderWorld.migrateOwnedVolume({...f.spec,expectedSnapshotDigest:hash(bytes)}),/quiescent/);
 await assert.rejects(readFile(file(f.destination,'target')),/ENOENT/);
});


test('migrated startup refuses absent, substituted and ordinary seeded state without creating a replacement',async t=>{
 const f=await fixture(t),spec={directory:f.destination,fromWorldId:'source',worldId:'target',contract:f.spec.destinationContract,sourceContractDigest:f.spec.sourceContract.digest,snapshotDigest:f.spec.expectedSnapshotDigest};
 assert.throws(()=>ProviderWorld.validateMigratedVolume(spec),/ENOENT/);
 await assert.rejects(readFile(file(f.destination,'target')),/ENOENT/);
 ProviderWorld.migrateOwnedVolume(f.spec);
 assert.equal(ProviderWorld.validateMigratedVolume(spec).validated,true);
 assert.throws(()=>ProviderWorld.validateMigratedVolume({...spec,snapshotDigest:'sha256:'+'0'.repeat(64)}),/lineage/);
 assert.throws(()=>ProviderWorld.validateMigratedVolume({...spec,fromWorldId:'different'}),/lineage/);
 const state=JSON.parse(await readFile(file(f.destination,'target'),'utf8'));delete state.migratedFrom;await writeFile(file(f.destination,'target'),JSON.stringify(state));
 assert.throws(()=>ProviderWorld.validateMigratedVolume(spec),/lineage/);
 assert.equal(JSON.parse(await readFile(file(f.destination,'target'),'utf8')).entities.records.one.value,40);
});
