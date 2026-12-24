import {createHash} from 'node:crypto';
import {compileHttpParameters} from '@thewrkr/worlds-contracts/http-parameters';
import {compileStructuralSchema} from '@thewrkr/worlds-contracts/structural-schema';
import {compileProviderContract} from '@thewrkr/worlds-contracts/provider-contract';
const canonical = value => JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const hash = value => 'sha256:'+createHash('sha256').update(canonical(value)).digest('hex');
const freeze = value => {if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};
const object = v => !!v&&typeof v==='object'&&!Array.isArray(v);
const own = (v,k) => Object.hasOwn(v??{},k);
const identifier = v => typeof v==='string'&&/^[a-zA-Z0-9_.@-]{1,256}$/.test(v)&&!['__proto__','prototype','constructor'].includes(v);
const pointerPart = s => s.replaceAll('~','~0').replaceAll('/','~1');
export const OPENAPI_IMPORT_LIMITS = Object.freeze({maxBytes:8388608,maxResolvedBytes:8388608,maxNodes:100000,maxDepth:40,maxRefDepth:16,maxOperations:1000});
function jsonInput(value) {
 let nodes=0,bytes=0;
 function walk(v,depth) {
  if(++nodes>OPENAPI_IMPORT_LIMITS.maxNodes||depth>OPENAPI_IMPORT_LIMITS.maxDepth)throw new Error('OpenAPI JSON node/depth bound exceeded');
  if(typeof v==='string'){bytes+=Buffer.byteLength(v);if(bytes>OPENAPI_IMPORT_LIMITS.maxBytes)throw new Error('OpenAPI input size bound exceeded');return;}
  if(v===null||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return;
  if(v&&Object.getOwnPropertySymbols(v).length)throw new Error('OpenAPI input must be plain JSON');
  if(Array.isArray(v)){if(Object.getPrototypeOf(v)!==Array.prototype)throw new Error('OpenAPI input must be plain JSON');const descriptors=Object.getOwnPropertyDescriptors(v);if(Object.keys(descriptors).length!==v.length+1)throw new Error('Sparse or extended JSON array');for(let i=0;i<v.length;i++){const d=descriptors[i];if(!d||!own(d,'value'))throw new Error('Unsafe OpenAPI JSON property');walk(d.value,depth+1);}return;}
  if(!object(v)||Object.getPrototypeOf(v)!==Object.prototype)throw new Error('OpenAPI input must be plain JSON');
  for(const [key,descriptor] of Object.entries(Object.getOwnPropertyDescriptors(v))){if(!descriptor.enumerable||!own(descriptor,'value')||['__proto__','prototype','constructor'].includes(key))throw new Error('Unsafe OpenAPI JSON property');walk(descriptor.value,depth+1);}
 }
 walk(value,0);if(Buffer.byteLength(canonical(value))>OPENAPI_IMPORT_LIMITS.maxBytes)throw new Error('OpenAPI input size bound exceeded');
}
class Gap extends Error {constructor(code,detail){super(detail);this.code=code;}}
function resolver(document) {
 let nodes=0,bytes=0;
 const account = value => {bytes+=Buffer.byteLength(canonical(value));if(bytes>OPENAPI_IMPORT_LIMITS.maxResolvedBytes)throw new Gap('reference-bound','Resolved byte capacity exceeded');};
 function resolve(value,stack=[],depth=0,context=null) {
  if(++nodes>OPENAPI_IMPORT_LIMITS.maxNodes||depth>OPENAPI_IMPORT_LIMITS.maxDepth)throw new Gap('reference-bound','Resolved document exceeds bounds');
  if(Array.isArray(value))return value.map(v=>resolve(v,stack,depth+1,context));
  if(!object(value)){account(value??null);return value;}
  if(own(value,'$ref')) {
   const ref=value.$ref;
   if(typeof ref!=='string'||!ref.startsWith('#/'))throw new Gap('remote-reference','Only local JSON Pointer references are supported');
   if(Object.keys(value).some(k=>!['$ref','summary','description'].includes(k)))throw new Gap('reference-siblings','Reference siblings with semantic fields are unsupported');
   if(stack.includes(ref))throw new Gap('reference-cycle','Cyclic local reference');
   if(stack.length>=OPENAPI_IMPORT_LIMITS.maxRefDepth)throw new Gap('reference-bound','Local reference depth exceeded');
   let target=document;
   for(const raw of ref.slice(2).split('/')) {
    if(/~(?![01])/u.test(raw)||raw.includes('%'))throw new Gap('reference-pointer','Unsupported local reference encoding');
    const key=raw.replaceAll('~1','/').replaceAll('~0','~');
    if(!object(target)&&!Array.isArray(target)||!own(target,key))throw new Gap('reference-missing','Local reference target missing');
    target=target[key];
   }
   return resolve(target,[...stack,ref],depth+1,context);
  }
  // Example payloads are literal JSON; a payload property named $ref is not a spec reference.
  return Object.fromEntries(Object.entries(value).map(([k,v])=>{
   const literal=context!=='schemaProperties'&&(['example','default','enum','const'].includes(k)||k==='value'&&context==='exampleObject');
   const next=context==='exampleMap'?'exampleObject':k==='properties'?'schemaProperties':k==='examples'&&!Array.isArray(v)?'exampleMap':null;
   account(k);if(literal)account(v);
   return [k,literal?structuredClone(v):resolve(v,stack,depth+1,next)];
  }));
 }
 return resolve;
}
function runtimeSchema(schema,version,code='schema-unsupported') {
 if(schema===undefined)return undefined;
 const legacy=version.startsWith('3.0.');
 function convert(value) {
  if(typeof value==='boolean'){if(legacy)throw new Error('OpenAPI 3.0 requires object schemas');return value;}
  if(!object(value))throw new Error('Expected schema object');
  const result=structuredClone(value);
  if(own(result,'nullable')) {
   if(!legacy||typeof result.nullable!=='boolean')throw new Error('Unsupported nullable dialect');
   if(result.nullable){if(typeof result.type!=='string')throw new Error('nullable requires an explicit type');result.type=[result.type,'null'];}
   delete result.nullable;
  }
  if(legacy&&own(value,'type')&&(!['object','array','string','number','integer','boolean'].includes(value.type)))throw new Error('Unsupported OpenAPI 3.0 type');
  for(const key of ['readOnly','writeOnly'])if(own(result,key)){
   if(result[key]!==false)throw new Error('Directional schema semantics require explicit support');delete result[key];
  }
  if(legacy)for(const [exclusive,bound]of [['exclusiveMinimum','minimum'],['exclusiveMaximum','maximum']])if(own(result,exclusive)){
   if(typeof result[exclusive]!=='boolean')throw new Error('OpenAPI 3.0 exclusive bound must be boolean');
   if(result[exclusive]){if(typeof result[bound]!=='number')throw new Error('Exclusive bound requires numeric bound');result[exclusive]=result[bound];delete result[bound];}else delete result[exclusive];
  }
  if(object(result.properties))result.properties=Object.fromEntries(Object.entries(result.properties).map(([key,child])=>[key,convert(child)]));
  if(own(result,'items'))result.items=convert(result.items);
  return result;
 }
 try{const normalized=convert(schema);compileStructuralSchema(normalized);return normalized;}
 catch(error){throw new Gap(code,error.message);}
}
function securityBindings(security,schemes,bindings,resolve) {
 if(!Array.isArray(security))throw new Gap('security-unsupported','Security must be an array');
 if(!security.length)return [];
 if(security.length!==1||!object(security[0]))throw new Gap('security-alternatives','Multiple security alternatives are unsupported');
 const result=[];
 for(const [name,scopes]of Object.entries(security[0])) {
  const scheme=resolve(schemes?.[name]);
  if(!object(scheme)||!Array.isArray(scopes)||scopes.length)throw new Gap('security-unsupported','Missing scheme or unsupported security scopes');
  let source,prefix;
  if(scheme.type==='apiKey'&&['header','query'].includes(scheme.in)&&typeof scheme.name==='string'&&/^[a-zA-Z0-9_-]+$/.test(scheme.name))source='/'+(scheme.in==='header'?'headers/'+scheme.name.toLowerCase():'query/'+pointerPart(scheme.name));
  else if(scheme.type==='http'&&['basic','bearer'].includes(scheme.scheme)){source='/headers/authorization';prefix=scheme.scheme==='basic'?'Basic ':'Bearer ';}
  else throw new Gap('security-unsupported','Only header/query apiKey and HTTP basic/bearer equality bindings are supported');
  const binding=bindings[name];
  if(!object(binding)||Object.keys(binding).some(k=>k!=='secretRef')||!/^pwsecret:v1:[a-f0-9-]{36}$/.test(binding.secretRef))throw new Gap('auth-binding-missing','Security scheme requires an explicit scoped secretRef binding');
  result.push({source,secretRef:binding.secretRef,...(prefix?{prefix}:{})});
 }
 if(result.length>8)throw new Gap('security-unsupported','Too many conjunctive security bindings');
 return result;
}

/** Import a selected local JSON spec subset; reports are coverage plans, not observed proof. */
export function importOpenApi(input) {
 jsonInput(input);
 const {document,selectedOperationIds,providerId,name,responseExamples={},stateBindings={},entities=[],seed={},authBindings={}}=input;
 if(Object.keys(input).some(k=>!['document','selectedOperationIds','providerId','name','responseExamples','stateBindings','entities','seed','authBindings'].includes(k)))throw new Error('Unknown OpenAPI import input field');
 if(!identifier(providerId)||!identifier(name)||!Array.isArray(selectedOperationIds)||!selectedOperationIds.length||selectedOperationIds.length>1000||selectedOperationIds.some(id=>!identifier(id))||new Set(selectedOperationIds).size!==selectedOperationIds.length)throw new Error('Explicit bounded unique operation selection, providerId and name required');
 if(!object(document)||!/^3\.[01]\.\d+$/.test(document.openapi)||!object(document.paths))throw new Error('Expected local JSON OpenAPI 3.0 or 3.1 document');
 for(const map of [responseExamples,stateBindings,seed,authBindings])if(!object(map))throw new Error('Import bindings must be JSON objects');
 const gaps=[],coverage=[],operations=[],index=new Map(),resolve=resolver(document);
 const gap=(operationId,code,detail)=>gaps.push({...(operationId?{operationId}:{}),code,detail});
 // Index operation identities without resolving unrelated operation bodies.
 for(const [route,rawItem]of Object.entries(document.paths)) {
  let item=rawItem;
  try{if(own(item,'$ref'))item=resolve(item);if(!object(item))throw new Gap('path-unsupported','Invalid path item');}
  catch(error){gap(undefined,error.code??'path-unsupported',error.message);continue;}
  for(const method of ['get','post','put','patch','delete','head','options','trace'])if(own(item,method)) {
   const operation=item[method];if(!object(operation)||typeof operation.operationId!=='string')continue;
   if(index.has(operation.operationId)){gap(operation.operationId,'duplicate-operation-id','Operation IDs must be globally unique');continue;}
   index.set(operation.operationId,{operation,item,route,method});
  }
 }
 if(index.size>OPENAPI_IMPORT_LIMITS.maxOperations)gap(undefined,'operation-bound','Spec operation capacity exceeded');
 const selected=new Set(selectedOperationIds),pending=[...selectedOperationIds];
 while(pending.length){const operationId=pending.pop(),binding=stateBindings[operationId];if(binding?.requires!==undefined){if(!Array.isArray(binding.requires)||binding.requires.some(id=>!identifier(id))){gap(operationId,'state-binding-invalid','requires must contain local operationIds');continue;}for(const dependency of binding.requires)if(!selected.has(dependency)){selected.add(dependency);pending.push(dependency);}}if(selected.size>1000){gap(undefined,'operation-bound','Selected closure capacity exceeded');break;}}
 for(const operationId of [...selected].sort()) {
  const item=index.get(operationId),entry={operationId,method:item?.method.toUpperCase()??null,path:item?.route??null,mode:'missing',gaps:[]};coverage.push(entry);
  if(!item){gap(operationId,'operation-missing','Selected operation ID not found');continue;}
  try {
   const op=resolve(item.operation),route=item.route.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g,':$1');
   if(!['get','post','put','patch','delete'].includes(item.method)||/[{}]/.test(route))throw new Gap('route-unsupported','Unsupported method or path template');
   for(const server of op.servers??item.item.servers??document.servers??[]){if(!object(server)||typeof server.url!=='string'||server.variables||new URL(server.url,'http://owned.invalid').pathname!=='/')throw new Gap('server-basepath-unsupported','Server path prefixes or templates require explicit route adaptation');}
   if(op.callbacks&&Object.keys(op.callbacks).length)throw new Gap('callbacks-unsupported','Callback operations need a separate explicit callback contract');
   const parameterMap=new Map();
   for(const declarations of [resolve(item.item.parameters??[]),op.parameters??[]]){
    if(!Array.isArray(declarations))throw new Gap('parameters-unsupported','Parameters must be arrays');
    const seen=new Set();
    for(const parameter of declarations){
     if(!object(parameter)||typeof parameter.name!=='string')throw new Gap('parameters-unsupported','Invalid parameter declaration');
     const key=parameter.in+':'+(parameter.in==='header'?parameter.name.toLowerCase():parameter.name);
     if(seen.has(key))throw new Gap('parameters-unsupported','Duplicate parameter declaration');seen.add(key);parameterMap.set(key,parameter);
    }
   }
   const parameters=[];
   for(const parameter of parameterMap.values()){
    if(parameter.in==='header'&&['accept','content-type','authorization'].includes(parameter.name.toLowerCase()))continue;
    if(Object.keys(parameter).some(k=>!['in','name','required','schema','style','explode','allowEmptyValue','description','deprecated','example','examples','allowReserved'].includes(k))||!own(parameter,'schema')||parameter.allowReserved!==undefined&&parameter.allowReserved!==false)throw new Gap('parameters-unsupported','Unsupported parameter declaration');
    if(parameter.in==='path'&&!item.route.includes('{'+parameter.name+'}'))throw new Gap('parameters-unsupported','Declared path parameter is absent from route');
    parameters.push({in:parameter.in,name:parameter.name,required:parameter.required??false,schema:runtimeSchema(parameter.schema,document.openapi,'parameters-unsupported'),...Object.fromEntries(['style','explode','allowEmptyValue'].filter(k=>own(parameter,k)).map(k=>[k,parameter[k]]))});
   }
   for(const param of [...item.route.matchAll(/\{([^}]+)\}/g)])if(!parameters.some(p=>p.in==='path'&&p.name===param[1]))throw new Gap('parameters-unsupported','Path parameter declaration missing');
   try{compileHttpParameters(parameters);}catch(error){throw new Gap('parameters-unsupported',error.message);}
   let requestValidation;
   if(own(op,'requestBody')){
    const body=op.requestBody,content=body?.content;
    if(!object(body)||!object(content)||Object.keys(content).length!==1||!object(content['application/json']))throw new Gap('request-media-unsupported','Only explicit JSON request bodies are supported');
    if(Object.keys(body).some(k=>!['description','required','content'].includes(k))||own(body,'required')&&typeof body.required!=='boolean')throw new Gap('request-schema-unsupported','Unsupported request body declaration');
    requestValidation={required:body.required??false,schema:runtimeSchema(own(content['application/json'],'schema')?content['application/json'].schema:{},document.openapi,'request-schema-unsupported')};
   }
   const auth=securityBindings(op.security??document.security??[],document.components?.securitySchemes,authBindings,resolve);
   const binding=stateBindings[operationId],example=responseExamples[operationId];let response,mode;
   if(binding!==undefined){
    if(!object(binding)||Object.keys(binding).some(k=>!['guards','effects','response','requires'].includes(k))||!object(binding.response)||!Array.isArray(entities)||!entities.length||!own(input,'seed')||entities.some(e=>!own(seed,e.id)))throw new Gap('state-fixtures-missing','State bindings require explicit entity declarations, seed tables and DSL response');
    if(example!==undefined)throw new Gap('behavior-ambiguous','Choose one state binding or response example per operation');
    response=structuredClone(binding.response);mode='stateful';
   }else{
    if(!object(example)||Object.keys(example).some(k=>!['status','body','exampleName','useMediaExample'].includes(k))||!Number.isInteger(example.status)||[own(example,'body'),own(example,'exampleName'),example.useMediaExample===true].filter(Boolean).length!==1)throw new Gap('behavior-missing','Choose explicit status and body, exampleName, or useMediaExample');
    response={status:example.status};mode='example';
   }
   if(!Number.isInteger(response.status)||response.status<200||response.status>599||!own(op.responses,String(response.status)))throw new Gap('response-status-missing','Chosen response status must be explicitly declared');
   const declared=op.responses[String(response.status)];
   if(declared.links&&Object.keys(declared.links).length||declared.headers&&Object.keys(declared.headers).length)throw new Gap('response-metadata-unsupported','Response links and declared headers require unsupported bindings');
   if(!object(declared.content)||Object.keys(declared.content).length!==1||!own(declared.content,'application/json'))throw new Gap('response-media-unsupported','Only one application/json response representation is supported');
   const media=declared.content['application/json'],responseSchema=runtimeSchema(media.schema,document.openapi);
   if(mode==='example') {
    let value;if(own(example,'body'))value=example.body;
    else if(example.useMediaExample===true){if(!own(media,'example'))throw new Gap('behavior-missing','Chosen media example is missing');value=media.example;}
    else {const chosen=media.examples?.[example.exampleName];if(!object(chosen)||!own(chosen,'value')||own(chosen,'externalValue'))throw new Gap('behavior-missing','Chosen named example must contain a local literal value');value=chosen.value;}
    if(responseSchema!==undefined&&!compileStructuralSchema(responseSchema).check(value))throw new Gap('example-schema-mismatch','Explicit example does not match response schema');response.body={$literal:structuredClone(value)};
   }
   operations.push({...(parameters.length?{parameters}:{}),... (requestValidation?{requestValidation}:{}),...(responseSchema!==undefined?{responseSchema}:{}),id:operationId,method:item.method.toUpperCase(),path:route,...(binding?{guards:binding.guards??[],effects:binding.effects??[],requires:(binding.requires??[]).map(id=>providerId+'.'+id)}:{}),response,...(auth.length?{auth}:{})});entry.mode=mode;
  }catch(error){gap(operationId,error.code??'operation-unsupported',error.code?error.message:'Malformed or unsupported operation declaration');}
 }
 let contract=null;const fidelity=coverage.every(e=>e.mode==='stateful')?'stateful-simulator':'contract-mock';
 if(!gaps.length)try {
  contract=compileProviderContract({apiVersion:'worlds.dev/v1alpha1',kind:'ProviderContract',metadata:{name},fidelity,entities,seed,providers:[{id:providerId,operations}],claims:[{id:'imported-operations',requiresOperations:[...selectedOperationIds].sort().map(id=>providerId+'.'+id)}]});
  if(fidelity==='stateful-simulator'&&!contract.entities.length){contract=null;gap(undefined,'state-binding-unused','Stateful bindings must actually reference declared entity fixtures');}
 }catch(error){gap(undefined,'provider-contract-invalid',error.message);}
 for(const entry of coverage)entry.gaps=gaps.filter(g=>g.operationId===entry.operationId).map(g=>g.code);
 return freeze({apiVersion:'worlds.dev/v1alpha1',kind:'OpenApiImportReport',provenance:{documentDigest:hash(document),inputDigest:hash(input),openapiVersion:document.openapi},selectedOperationIds:[...selected].sort(),coverage,gaps,runnable:!!contract&&!gaps.length,fidelity,contract:gaps.length?null:contract});
}
