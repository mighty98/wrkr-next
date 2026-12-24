import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileProviderContract, verifyProviderPlan } from '@thewrkr/worlds-contracts/provider-contract';
import { ProviderWorld } from '../src/provider/provider-contract.mjs';
const ref=path=>({$ref:path}), lookup=(entity,key,path)=>({$lookup:{entity,key,...(path?{path}:{})}});
function contract(){return {apiVersion:'worlds.dev/v1alpha1',kind:'ProviderContract',metadata:{name:'shared-business-world'},entities:[{id:'organizations'},{id:'customers',references:[{path:'/organization',entity:'organizations'}]},{id:'repositories',references:[{path:'/organization',entity:'organizations'}]}],providers:[{id:'billing',operations:[{id:'customer',method:'GET',path:'/customers/:id',guards:[{left:lookup('customers',ref('/params/id')),op:'exists',status:404}],response:{status:200,body:{customer:lookup('customers',ref('/params/id')),organization:lookup('organizations',lookup('customers',ref('/params/id'),'/organization'))}}},{id:'rename',method:'POST',path:'/customers/:id',requires:['billing.customer'],guards:[{left:lookup('customers',ref('/params/id')),op:'exists',status:404}],effects:[{op:'merge',entity:'organizations',key:lookup('customers',ref('/params/id'),'/organization'),value:{name:ref('/body/name')}}],response:{status:200,body:{organization:lookup('organizations',lookup('customers',ref('/params/id'),'/organization'))}}},{id:'unused',method:'GET',path:'/unused',response:{status:200,body:{}}}]},{id:'git',operations:[{id:'repository',method:'GET',path:'/repos/:id',response:{status:200,body:{repository:lookup('repositories',ref('/params/id')),owner:lookup('organizations',lookup('repositories',ref('/params/id'),'/organization'))}}}]}],claims:[{id:'coherence',requiresOperations:['billing.rename','git.repository']}],seed:{organizations:{acme:{name:'Acme'}},customers:{customer1:{organization:'acme'}},repositories:{repo1:{organization:'acme',name:'app'}}}};}
async function fixture(t,input=contract()){
 const directory=await mkdtemp(join(tmpdir(),'worlds-provider-'));const instances=[];
 const open=()=>{const w=new ProviderWorld({directory,worldId:'world-a',contract:compileProviderContract(input)});instances.push(w);return w;};
 t.after(async()=>{for(const w of instances)await w.close();await rm(directory,{recursive:true,force:true});});
 return {world:open(),open,directory};
}
const post=(url,value)=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value)});
test('claim closure is immutable and semantic plan tampering is refused',()=>{
 const plan=compileProviderContract(contract());assert.deepEqual(plan.selectedOperations,['billing.customer','billing.rename','git.repository']);assert.equal(plan.fidelity,'stateful-simulator');assert.ok(Object.isFrozen(plan.providers[0].operations));assert.equal(verifyProviderPlan(plan).digest,plan.digest);
 const changed=structuredClone(plan);changed.providers[0].operations[0].response.status=201;assert.throws(()=>verifyProviderPlan(changed),/identity/);
 const ambiguous=contract();ambiguous.providers[0].operations.push({...ambiguous.providers[0].operations[0],id:'overlap',path:'/customers/:other'});assert.throws(()=>compileProviderContract(ambiguous),/Ambiguous/);
 const dangling=contract();dangling.seed.customers.customer1.organization='missing';assert.throws(()=>compileProviderContract(dangling),/reference/);
 const unknown=contract();unknown.claims[0].requiresOperations.push('git.missing');assert.throws(()=>compileProviderContract(unknown),/Missing/);
});
test('two real HTTP provider projections share atomic entity state and survive restart',async t=>{
 const {world,open}=await fixture(t);const endpoints=await world.start();
 assert.equal((await fetch(endpoints.billing+'/customers/customer1')).status,200);
 assert.equal((await post(endpoints.billing+'/customers/customer1',{name:'Renamed'})).status,200);
 const repository=await (await fetch(endpoints.git+'/repos/repo1')).json();assert.equal(repository.owner.name,'Renamed');
 assert.equal(world.inspect().entities.organizations.acme.name,'Renamed');assert.equal(world.coverage().complete,true);
 await world.close();const recovered=open();assert.equal(recovered.inspect().entities.organizations.acme.name,'Renamed');assert.equal(recovered.coverage().complete,true);
 const again=await recovered.start();assert.equal((await fetch(again.billing+'/unused')).status,501);assert.equal(recovered.coverage().unknownCount,1);assert.equal(recovered.coverage().complete,false);
 await recovered.close();const final=open();assert.equal(final.coverage().unknownCount,1);
});
test('cross-provider dangling reference mutation is rejected without partial state',async t=>{
 const input=contract();input.providers[0].operations[1].effects=[{op:'merge',entity:'organizations',key:'acme',value:{name:'must-rollback'}},{op:'delete',entity:'organizations',key:'acme'}];
 const {world}=await fixture(t,input),endpoints=await world.start();
 assert.equal((await post(endpoints.billing+'/customers/customer1',{})).status,409);assert.equal(world.inspect().entities.organizations.acme.name,'Acme');assert.equal(world.inspect().observations[0].outcome,'state-rejected');
});
test('declared faults and quiescence survive process reopen and do not mutate business state',async t=>{
 const {world,open}=await fixture(t),endpoints=await world.start();world.setFault('billing.rename',{status:503,remaining:1});
 assert.equal((await post(endpoints.billing+'/customers/customer1',{name:'failed'})).status,503);assert.equal(world.inspect().entities.organizations.acme.name,'Acme');
 world.quiesce();await world.close();const recovered=open(),again=await recovered.start();
 assert.equal((await post(again.billing+'/customers/customer1',{name:'blocked'})).status,503);recovered.resume();
 assert.equal((await post(again.billing+'/customers/customer1',{name:'success'})).status,200);assert.equal(recovered.inspect().entities.organizations.acme.name,'success');
});
test('single-use operation is serialized across concurrent HTTP requests',async t=>{
 const input={apiVersion:'worlds.dev/v1alpha1',kind:'ProviderContract',metadata:{name:'single-use'},entities:[{id:'codes'}],providers:[{id:'oauth',operations:[{id:'exchange',method:'POST',path:'/token',guards:[{left:lookup('codes',ref('/body/code')),op:'exists',status:400}],effects:[{op:'delete',entity:'codes',key:ref('/body/code')}],response:{status:200,body:{accepted:true}}}]}],claims:[{id:'exchange',requiresOperations:['oauth.exchange']}],seed:{codes:{one:{subject:'user'}}}};
 const {world}=await fixture(t,input),endpoints=await world.start();const responses=await Promise.all(Array.from({length:8},()=>post(endpoints.oauth+'/token',{code:'one'})));assert.equal(responses.filter(r=>r.status===200).length,1);assert.equal(responses.filter(r=>r.status===400).length,7);assert.deepEqual(world.inspect().entities.codes,{});
});
test('scoped authentication gates mutations and does not appear in receipts',async t=>{
 const input=contract(),secretRef='pwsecret:v1:11111111-1111-1111-1111-111111111111';input.providers[0].operations[1].auth={source:'/headers/authorization',secretRef,prefix:'Basic '};
 const {world}=await fixture(t,input);world.resolveSecret=async r=>{assert.equal(r,secretRef);return 'synthetic-encoded-key';};const endpoints=await world.start();
 assert.equal((await post(endpoints.billing+'/customers/customer1',{name:'bad'})).status,401);assert.equal(world.inspect().entities.organizations.acme.name,'Acme');
 assert.equal((await fetch(endpoints.billing+'/customers/customer1',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',authorization:'Basic synthetic-encoded-key'},body:'name=Form+Name'})).status,200);
 assert.equal(world.inspect().entities.organizations.acme.name,'Form Name');assert.ok(!JSON.stringify(world.inspect()).includes('synthetic-encoded-key'));
});
test('scoped token response and multiple credentials never persist secret bytes',async t=>{
 const input=contract(),secretRef='pwsecret:v1:11111111-1111-1111-1111-111111111111',secondRef='pwsecret:v1:22222222-2222-2222-2222-222222222222';
 input.providers[0].operations[1].auth=[{source:'/body/code',secretRef},{source:'/body/client_secret',secretRef:secondRef}];input.providers[0].operations[1].response.body={access_token:{$secret:secondRef}};
 const {world}=await fixture(t,input);world.resolveSecret=async r=>r===secretRef?'ephemeral-code':'ephemeral-token';const endpoints=await world.start();
 const denied=await post(endpoints.billing+'/customers/customer1',{code:'ephemeral-code',client_secret:'wrong',name:'no'});assert.equal(denied.status,401);
 const accepted=await post(endpoints.billing+'/customers/customer1',{code:'ephemeral-code',client_secret:'ephemeral-token',name:'yes'});assert.deepEqual(await accepted.json(),{access_token:'ephemeral-token'});
 assert.ok(!JSON.stringify(world.inspect()).includes('ephemeral'));assert.ok(!JSON.stringify(world.plan).includes('ephemeral'));
 input.providers[0].operations[1].effects[0].value={name:{$secret:secondRef}};assert.throws(()=>compileProviderContract(input),/response-only/);
});
test('malformed and capacity-exhausting requests cannot retain a complete coverage verdict',async t=>{
 const input=contract();input.maxObservations=3;const {world}=await fixture(t,input),e=await world.start();
 await fetch(e.billing+'/customers/customer1');await post(e.billing+'/customers/customer1',{name:'changed'});await fetch(e.git+'/repos/repo1');assert.equal(world.coverage().complete,true);
 assert.equal((await fetch(e.git+'/unknown')).status,503);assert.equal(world.coverage().complete,false);assert.equal(world.coverage().unknownCount,1);
});
test('unknown operation with malformed payload still invalidates prior provider coverage',async t=>{
 const {world}=await fixture(t),e=await world.start();await fetch(e.billing+'/customers/customer1');await post(e.billing+'/customers/customer1',{name:'changed'});await fetch(e.git+'/repos/repo1');assert.equal(world.coverage().complete,true);
 assert.equal((await fetch(e.git+'/unknown',{method:'POST',headers:{'content-type':'application/json'},body:'{broken'})).status,501);assert.equal(world.coverage().complete,false);
});
test('claim compilation prunes unrelated entities but keeps transitive cross-provider references',()=>{
 const input=contract();input.entities.push({id:'unrelated'});input.seed.unrelated={large:{unused:true}};
 input.claims=[{id:'read',requiresOperations:['billing.customer']}];
 const plan=compileProviderContract(input);assert.deepEqual(plan.entities.map(e=>e.id),['customers','organizations']);assert.deepEqual(Object.keys(plan.seed).sort(),['customers','organizations']);assert.equal(plan.seed.organizations.acme.name,'Acme');assert.equal(plan.providers.length,1);assert.equal(verifyProviderPlan(plan).digest,plan.digest);
});

test('provider fidelity distinguishes imported mocks and rejects unsupported assurances',()=>{
 const input=contract();const original=compileProviderContract(input);assert.equal(original.fidelity,'stateful-simulator');
 input.fidelity='contract-mock';const mock=compileProviderContract(input);assert.equal(mock.fidelity,'contract-mock');assert.equal(verifyProviderPlan(mock).digest,mock.digest);assert.notEqual(mock.digest,original.digest);
 input.fidelity='real-self-hosted';assert.throws(()=>compileProviderContract(input),/fidelity/);
});

test('runtime request schemas reject before effects and invalid dynamic responses roll back staged state',async t=>{
 const input=contract(),operation=input.providers[0].operations[1];operation.requestValidation={required:true,schema:{type:'object',required:['name'],additionalProperties:false,properties:{name:{type:'string',minLength:1}}}};operation.responseSchema={type:'object',required:['organization'],properties:{organization:{type:'object',required:['name'],properties:{name:{const:'Accepted'}}}}};
 const f=await fixture(t,input),endpoints=await f.world.start(),url=endpoints.billing+'/customers/customer1';
 for(const [body,type,status] of [[undefined,undefined,400],['{','application/json',400],['name=Accepted','application/x-www-form-urlencoded',415],['{}','application/json',422],['{"name":1}','application/json',422],['{"name":""}','application/json',422]]){const response=await fetch(url,{method:'POST',...(body===undefined?{}:{body}),...(type?{headers:{'content-type':type}}:{})});assert.equal(response.status,status);assert.equal(f.world.inspect().entities.organizations.acme.name,'Acme');}
 const invalid=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Wrong response'})});assert.equal(invalid.status,502);assert.equal(f.world.inspect().entities.organizations.acme.name,'Acme');assert.equal(f.world.inspect().observations.at(-1).outcome,'response-schema-rejected');
 const valid=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Accepted'})});assert.equal(valid.status,200);assert.equal((await valid.json()).organization.name,'Accepted');assert.equal(f.world.inspect().entities.organizations.acme.name,'Accepted');assert.equal(f.world.coverage().complete,false);assert.equal(f.world.coverage().unknownCount,1);
 await f.world.close();const reopened=f.open();assert.equal(reopened.inspect().entities.organizations.acme.name,'Accepted');assert.equal(reopened.coverage().unknownCount,1);
});

test('public provider compiler refuses accessors and non-JSON arrays without executing properties',()=>{
 let called=false;const input=contract();Object.defineProperty(input,'metadata',{enumerable:true,get(){called=true;return {name:'trap'};}});assert.throws(()=>compileProviderContract(input),/Unsafe/);assert.equal(called,false);
 const array=contract();Object.defineProperty(array.entities,0,{enumerable:true,get(){called=true;return {id:'trap'};}});assert.throws(()=>compileProviderContract(array),/Unsafe/);assert.equal(called,false);
 const sparse=contract();sparse.entities=new Array(1);sparse.entities.extra={id:'trap'};assert.throws(()=>compileProviderContract(sparse),/Unsafe|dense/);
 const symbol=contract();symbol[Symbol('hidden')]='hidden';assert.throws(()=>compileProviderContract(symbol),/Unsafe/);
});

test('request evidence distinguishes query, header and body inputs while unknown routes retain a separate resolution identity',async t=>{
 const input={apiVersion:'worlds.dev/v1alpha1',kind:'ProviderContract',metadata:{name:'request-identity'},fidelity:'contract-mock',entities:[],seed:{},providers:[{id:'p',operations:[{id:'value',method:'POST',path:'/value',parameters:[{in:'query',name:'q',required:true,schema:{type:'string'}},{in:'header',name:'x-value',required:true,schema:{type:'string'}}],requestValidation:{required:true,schema:{type:'object'}},response:{status:200,body:{query:ref('/query/q'),header:ref('/headers/x-value'),body:ref('/body')}}}]}],claims:[{id:'value',requiresOperations:['p.value']}]};
 const {world,open}=await fixture(t,input),{p}=await world.start();
 const requests=[['first','a',{value:1}],['second','a',{value:1}],['second','b',{value:1}],['second','b',{value:2}]];
 for(const [q,header,value]of requests){const response=await fetch(p+'/value?q='+q,{method:'POST',headers:{'content-type':'application/json','x-value':header},body:JSON.stringify(value)});assert.equal(response.status,200);assert.deepEqual(await response.json(),{query:q,header,body:value});}
 const accepted=world.inspect().observations;assert.equal(new Set(accepted.map(o=>o.requestDigest)).size,4);assert.equal(new Set(accepted.map(o=>o.routeDigest)).size,1);assert(accepted.every(o=>o.requestIdentityVersion===2&&o.requestInputDigest===o.requestDigest));
 for(const value of ['private-one','private-two'])assert.equal((await fetch(p+'/unknown?q='+value,{method:'POST',body:value})).status,501);
 const unknown=world.inspect().observations.slice(-2);assert.equal(unknown[0].requestDigest,unknown[1].requestDigest);assert.equal(unknown[0].requestDigest,unknown[0].routeDigest);assert.notEqual(unknown[0].requestInputDigest,unknown[1].requestInputDigest);
 const report=world.observationReport();assert.equal(JSON.stringify(report).includes('private-one'),false);await world.close();assert.deepEqual(open().observationReport(),report);
});
