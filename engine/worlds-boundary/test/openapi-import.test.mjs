import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {importOpenApi} from '../src/core/openapi-import.mjs';
import {ProviderWorld} from '../src/provider/provider-contract.mjs';
const ref='pwsecret:v1:11111111-1111-1111-1111-111111111111';
const response=(schema={type:'object'})=>({'200':{description:'Declared fixture',content:{'application/json':{schema}}}});
function directorySpec(){return {openapi:'3.0.3',info:{title:'Synthetic directory',version:'1'},paths:{'/people/{id}':{parameters:[{$ref:'#/components/parameters/Id'}],get:{operationId:'readPerson',security:[{key:[]}],responses:response({$ref:'#/components/schemas/Person'})}},'/unused':{get:{operationId:'unselected',responses:{'200':{$ref:'https://invalid.example/unused'}}}}},components:{parameters:{Id:{name:'id',in:'path',required:true,schema:{type:'string'}}},schemas:{Person:{type:'object',required:['name'],properties:{name:{type:'string'}}}},securitySchemes:{key:{type:'apiKey',in:'header',name:'x-fixture-key'}}}};}
function directoryInput(){return {document:directorySpec(),selectedOperationIds:['readPerson'],providerId:'directory',name:'directory-import',responseExamples:{readPerson:{status:200,body:{name:'Ada'}}},authBindings:{key:{secretRef:ref}}};}
async function serve(t,report,resolveSecret){assert.equal(report.runnable,true,JSON.stringify(report.gaps));const directory=await mkdtemp(join(tmpdir(),'pw-openapi-'));const world=new ProviderWorld({directory,worldId:'import-world',contract:report.contract,resolveSecret});t.after(async()=>{await world.close();await rm(directory,{recursive:true,force:true});});return {world,endpoints:await world.start()};}

test('reusable OpenAPI 3.0 import selects only requested routes; real HTTP mock enforces bound API key and records unknown coverage',async t=>{
 const input=directoryInput(),report=importOpenApi(input);assert.equal(report.fidelity,'contract-mock');assert.match(report.provenance.documentDigest,/^sha256:[a-f0-9]{64}$/);assert.equal(report.contract.fidelity,'contract-mock');assert.deepEqual(report.contract.selectedOperations,['directory.readPerson']);assert(Object.isFrozen(report.coverage));
 const {world,endpoints}=await serve(t,report,r=>{assert.equal(r,ref);return 'owned-key';});
 assert.equal((await fetch(endpoints.directory+'/people/one')).status,401);
 assert.deepEqual(await (await fetch(endpoints.directory+'/people/one',{headers:{'x-fixture-key':'owned-key'}})).json(),{name:'Ada'});assert.equal(world.coverage().complete,true);
 assert.equal((await fetch(endpoints.directory+'/unused')).status,501);assert.equal(world.coverage().unknownCount,1);assert.equal(world.coverage().complete,false);
 const changed=structuredClone(input);changed.document.info.title='changed';assert.notEqual(importOpenApi(changed).provenance.documentDigest,report.provenance.documentDigest);
});

test('unrelated OpenAPI 3.1 media and named local examples remain literals, not DSL',async t=>{
 const document={openapi:'3.1.0',info:{title:'Synthetic weather',version:'1'},paths:{'/forecast':{get:{operationId:'forecast',responses:{'200':{$ref:'#/components/responses/Weather'}}}}},components:{responses:{Weather:{description:'ok',content:{'application/json':{examples:{sunny:{$ref:'#/components/examples/Sunny'}},example:{temp:19}}}}},examples:{Sunny:{value:{$ref:'literal-payload-reference'}}}}};
 const input={document,providerId:'weather',name:'weather-import',selectedOperationIds:['forecast'],responseExamples:{forecast:{status:200,exampleName:'sunny'}}};
 const report=importOpenApi(input),{endpoints}=await serve(t,report);
 assert.deepEqual(await(await fetch(endpoints.weather+'/forecast')).json(),{$ref:'literal-payload-reference'});
 input.responseExamples.forecast={status:200,useMediaExample:true};assert.equal(importOpenApi(input).contract.providers[0].operations[0].response.body.$literal.temp,19);
});

test('explicit state DSL needs caller entity fixtures; dependency closure stays scoped and mutations use real HTTP',async t=>{
 const document={openapi:'3.1.1',info:{title:'Inventory',version:'1'},paths:{'/stock/{id}':{parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}}],get:{operationId:'readStock',responses:response()},post:{operationId:'changeStock',responses:response()}},'/unused':{get:{operationId:'unused',responses:response()}}}};
 const input={document,providerId:'warehouse',name:'inventory-import',selectedOperationIds:['changeStock'],entities:[{id:'stock'}],seed:{stock:{one:{count:2}}},stateBindings:{readStock:{response:{status:200,body:{$lookup:{entity:'stock',key:{$ref:'/params/id'}}}}},changeStock:{requires:['readStock'],effects:[{op:'merge',entity:'stock',key:{$ref:'/params/id'},value:{$ref:'/body'}}],response:{status:200,body:{$lookup:{entity:'stock',key:{$ref:'/params/id'}}}}}}};
 const report=importOpenApi(input);assert.equal(report.fidelity,'stateful-simulator');assert.deepEqual(report.selectedOperationIds,['changeStock','readStock']);const {world,endpoints}=await serve(t,report);
 assert.deepEqual(await(await fetch(endpoints.warehouse+'/stock/one',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({count:9})})).json(),{count:9});assert.equal(world.inspect().entities.stock.one.count,9);
 for(const remove of ['entities','seed']){const bad=structuredClone(input);delete bad[remove];const out=importOpenApi(bad);assert.equal(out.runnable,false);assert(out.gaps.some(g=>g.code==='state-fixtures-missing'));}
 const missing=structuredClone(input);delete missing.stateBindings.readStock;assert(importOpenApi(missing).gaps.some(g=>g.operationId==='readStock'&&g.code==='behavior-missing'));
});

test('missing behavior/auth and unsupported selected features fail closed with named gaps',()=>{
 const cases=[
 ['behavior-missing',x=>delete x.responseExamples.readPerson],
 ['auth-binding-missing',x=>x.authBindings={}],
 ['security-unsupported',x=>x.document.components.securitySchemes.key={type:'oauth2',flows:{}}],
 ['security-unsupported',x=>x.document.components.securitySchemes.key={type:'openIdConnect',openIdConnectUrl:'https://invalid.example'}],
 ['security-alternatives',x=>x.document.paths['/people/{id}'].get.security.push({})],
 ['remote-reference',x=>x.document.components.schemas.Person={$ref:'https://invalid.example/schema'}],
 ['reference-cycle',x=>x.document.components.schemas.Person={$ref:'#/components/schemas/Person'}],
 ['reference-missing',x=>x.document.components.schemas.Person={$ref:'#/missing'}],
 ['reference-siblings',x=>x.document.components.schemas.Person={$ref:'#/components/schemas/Other',type:'object'}],
 ['schema-unsupported',x=>x.document.components.schemas.Person.properties.name.pattern='.+'],
 ['example-schema-mismatch',x=>x.responseExamples.readPerson.body={}],
 ['response-status-missing',x=>x.responseExamples.readPerson.status=201],
 ['parameters-unsupported',x=>x.document.paths['/people/{id}'].get.parameters=[{name:'q',in:'query',schema:{type:'object'}}]],
 ['request-schema-unsupported',x=>x.document.paths['/people/{id}'].get.requestBody={content:{'application/json':{schema:{type:'object',pattern:'unsupported'}}}}],
 ['server-basepath-unsupported',x=>x.document.servers=[{url:'https://invalid.example/v1'}]],
 ['operation-missing',x=>x.selectedOperationIds=['missing']],
 ];
 for(const [code,change]of cases){const input=directoryInput();change(input);const report=importOpenApi(input);assert.equal(report.runnable,false,code);assert.equal(report.contract,null,code);assert(report.gaps.some(g=>g.code===code),JSON.stringify(report.gaps));}
});

test('import refuses executable/non-JSON input and bounds cycles, depth and selection',()=>{
 const input=directoryInput();let executed=false;Object.defineProperty(input.document,'trap',{enumerable:true,get(){executed=true;return 1;}});assert.throws(()=>importOpenApi(input),/Unsafe/);assert.equal(executed,false);
 const arrayInput=directoryInput();Object.defineProperty(arrayInput.selectedOperationIds,0,{get(){executed=true;return 'readPerson';}});assert.throws(()=>importOpenApi(arrayInput),/Unsafe/);assert.equal(executed,false);
 const cyclic=directoryInput();cyclic.document.cycle=cyclic.document;assert.throws(()=>importOpenApi(cyclic),/depth/);
 const duplicate=directoryInput();duplicate.selectedOperationIds.push('readPerson');assert.throws(()=>importOpenApi(duplicate),/unique/);
 const chain=directoryInput();for(let i=0;i<20;i++)chain.document.components.schemas['R'+i]={$ref:'#/components/schemas/R'+(i+1)};chain.document.components.schemas.Person={$ref:'#/components/schemas/R0'};assert(importOpenApi(chain).gaps.some(g=>g.code==='reference-bound'));
});

test('local JSON pointer escapes and schema properties named value/example resolve correctly',()=>{
 const input=directoryInput();input.document.components.schemas.Person={type:'object',properties:{value:{$ref:'#/components/schemas/Value~1Name'},example:{$ref:'#/components/schemas/Value~1Name'}}};input.document.components.schemas['Value/Name']={type:'string'};input.responseExamples.readPerson.body={value:'a',example:'b'};
 assert.equal(importOpenApi(input).runnable,true);input.responseExamples.readPerson.body.value=4;assert(importOpenApi(input).gaps.some(g=>g.code==='example-schema-mismatch'));
});

test('mixed state and example closure stays contract-mock and cannot silently promote fidelity',()=>{
 const input=directoryInput();input.document.paths['/status']={get:{operationId:'status',responses:response()}};input.selectedOperationIds=['readPerson','status'];input.entities=[{id:'people'}];input.seed={people:{one:{name:'Ada'}}};input.stateBindings={readPerson:{response:{status:200,body:{$lookup:{entity:'people',key:{$ref:'/params/id'}}}}}};delete input.responseExamples.readPerson;input.responseExamples.status={status:200,body:{ok:true}};
 const report=importOpenApi(input);assert.equal(report.runnable,true,JSON.stringify(report.gaps));assert.equal(report.contract.fidelity,'contract-mock');
});

test('repeated references cannot amplify small input into unbounded resolved examples',()=>{
 const document={openapi:'3.1.0',info:{title:'bounded',version:'1'},paths:{},components:{responses:{Shared:{description:'explicit',content:{'application/json':{example:{text:'a'.repeat(131072)}}}}}}};
 const selectedOperationIds=[],responseExamples={};for(let i=0;i<70;i++){const operationId='read'+i;selectedOperationIds.push(operationId);responseExamples[operationId]={status:200,useMediaExample:true};document.paths['/path'+i]={get:{operationId,responses:{'200':{$ref:'#/components/responses/Shared'}}}};}
 const report=importOpenApi({document,selectedOperationIds,responseExamples,providerId:'bounded',name:'bounded'});assert.equal(report.runnable,false);assert.equal(report.contract,null);assert(report.gaps.some(g=>g.code==='reference-bound'));
});


test('imported request and dynamic response schemas enforce transactional state over HTTP',async t=>{
 const document={openapi:'3.1.0',paths:{'/stock':{post:{operationId:'change',requestBody:{required:true,content:{'application/json':{schema:{type:'object',required:['count'],additionalProperties:false,properties:{count:{type:'integer',minimum:0}}}}}},responses:response({type:'object',required:['count'],properties:{count:{type:'integer',maximum:10}}})}}}};
 const report=importOpenApi({document,providerId:'warehouse',name:'validated',selectedOperationIds:['change'],entities:[{id:'stock'}],seed:{stock:{one:{count:2}}},stateBindings:{change:{effects:[{op:'merge',entity:'stock',key:{$literal:'one'},value:{$ref:'/body'}}],response:{status:200,body:{$lookup:{entity:'stock',key:{$literal:'one'}}}}}}});
 const {world,endpoints}=await serve(t,report);
 const send=body=>fetch(endpoints.warehouse+'/stock',{method:'POST',headers:{'content-type':'application/json'},...(body===undefined?{}:{body})});
 for(const [body,status]of [[undefined,400],['{',400],['{}',422],['{"count":"3"}',422],['{"count":-1}',422],['{"count":11}',502]]){
  assert.equal((await send(body)).status,status);assert.equal(world.inspect().entities.stock.one.count,2);
 }
 assert.equal((await send('{"count":9}')).status,200);assert.equal(world.inspect().entities.stock.one.count,9);assert.equal(world.coverage().unknownCount,1);assert.equal(world.coverage().complete,false);
});

test('schema dialect conversion preserves nullable enum and exclusive bounds and refuses unsupported semantics',()=>{
 const input=directoryInput();
 const check=(schema,body)=>{input.document.components.schemas.Person=schema;input.responseExamples.readPerson.body=body;return importOpenApi(input);};
 assert.equal(check({type:'string',nullable:true},null).runnable,true);
 assert(check({type:'string',nullable:true,enum:['ok']},null).gaps.some(g=>g.code==='example-schema-mismatch'));
 assert.equal(check({type:'number',minimum:2,exclusiveMinimum:true},3).runnable,true);
 assert(check({type:'number',minimum:2,exclusiveMinimum:true},2).gaps.some(g=>g.code==='example-schema-mismatch'));
 for(const schema of [true,{type:['string','null']},{type:'object',properties:{name:{type:'string',readOnly:true}}}])assert(check(schema,{}).gaps.some(g=>g.code==='schema-unsupported'));
 input.document.openapi='3.1.0';assert.equal(check(true,{}).runnable,true);assert.equal(check({type:['string','null']},null).runnable,true);
 assert(check({type:'string',nullable:true},null).gaps.some(g=>g.code==='schema-unsupported'));
});

test('imported query/header parameters validate before effects and operation declarations override path-level constraints',async t=>{
 const document={openapi:'3.1.0',paths:{'/stock/{id}':{
  parameters:[{name:'id',in:'path',required:true,schema:{type:'string'}},{name:'count',in:'query',required:true,schema:{type:'integer',maximum:3}}],
  post:{operationId:'change',parameters:[{name:'count',in:'query',required:true,schema:{type:'integer',minimum:0,maximum:10}},{name:'tag',in:'query',required:true,schema:{type:'array',minItems:2,items:{type:'string'}}},{name:'X-Enabled',in:'header',required:true,schema:{type:'boolean'}}],responses:response()}
 }}};
 const input={document,providerId:'warehouse',name:'parameters',selectedOperationIds:['change'],entities:[{id:'stock'}],seed:{stock:{one:{count:2}}},stateBindings:{change:{effects:[{op:'merge',entity:'stock',key:{$ref:'/params/id'},value:{count:{$ref:'/query/count'},tags:{$ref:'/query/tag'},enabled:{$ref:'/headers/x-enabled'}}}],response:{status:200,body:{$lookup:{entity:'stock',key:{$ref:'/params/id'}}}}}}};
 const {world,endpoints}=await serve(t,importOpenApi(input));
 const send=(query,headers={'x-enabled':'true'})=>fetch(endpoints.warehouse+'/stock/one?'+query,{method:'POST',headers});
 for(const [query,headers]of [['tag=a&tag=b',undefined],['count=11&tag=a&tag=b',undefined],['count=2&count=3&tag=a&tag=b',undefined],['count=2&tag=a',undefined],['count=2&tag=a&tag=b',{}],['count=2&tag=a&tag=b',{'x-enabled':'yes'}]]){
  assert.equal((await send(query,headers)).status,422);assert.equal(world.inspect().entities.stock.one.count,2);
 }
 const result=await send('count=9&tag=a%2Cb&tag=c%2Bd');assert.equal(result.status,200);assert.deepEqual(await result.json(),{count:9,tags:['a,b','c+d'],enabled:true});assert.equal(world.coverage().complete,true);
 const bad=structuredClone(input);bad.document.paths['/stock/{id}'].post.parameters.push(bad.document.paths['/stock/{id}'].post.parameters[0]);assert(importOpenApi(bad).gaps.some(g=>g.code==='parameters-unsupported'));
});

test('schema const data resembling provider expressions does not enter entity dependency closure',()=>{
 const input=directoryInput();input.document.components.schemas.Person={const:{$ref:'/entities/nonexistent'}};input.responseExamples.readPerson.body={$ref:'/entities/nonexistent'};
 const report=importOpenApi(input);assert.equal(report.runnable,true,JSON.stringify(report.gaps));assert.deepEqual(report.contract.entities,[]);
});
