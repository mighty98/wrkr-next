/**
 * The provider contract: what a model-authored state machine or a catalogue
 * emulator says an outside service does. Compilation is pure and shared, so
 * the author of a world (the wrkr) and the executor (the wrkr) bind the same
 * digest to the same semantics. The runtime that serves a compiled plan is
 * ProviderWorld in @thewrkr/worlds-boundary.
 */
import {compileHttpParameters} from './http-parameters.mjs';
import {compileStructuralSchema} from './structural-schema.mjs';
import { createHash } from 'node:crypto';
const clone = structuredClone;
const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v);
const digest = value => 'sha256:' + createHash('sha256').update(canonical(value)).digest('hex');
const freeze = v => { if(v && typeof v === 'object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v; };
const identifier = v => { if(typeof v !== 'string' || ['__proto__','prototype','constructor'].includes(v) || !/^[a-zA-Z0-9_.@-]{1,256}$/.test(v))throw new Error('Invalid provider identifier');return v; };
const fields = (v, keys) => {if(!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !keys.includes(k)))throw new Error('Unknown or invalid provider contract field');};
const bounded = (v,min,max) => {if(!Number.isSafeInteger(v)||v<min||v>max)throw new Error('Provider bound exceeded');return v;};
function pointer(value,path){
 if(typeof path !== 'string'||(path!==''&&!path.startsWith('/')))throw new Error('Invalid JSON pointer');
 for(const encoded of path.slice(1).split('/').filter((_,i)=>path!=='')){
  if(/~(?![01])/u.test(encoded))throw new Error('Invalid JSON pointer escape');
  const key=encoded.replaceAll('~1','/').replaceAll('~0','~');
  if(['__proto__','prototype','constructor'].includes(key))throw new Error('Unsafe JSON pointer');
  value=value!==null&&typeof value==='object'&&Object.hasOwn(value,key)?value[key]:undefined;
 }
 return value;
}
function expression(v, entities, depth=0){
 if(depth>32)throw new Error('Provider expression nesting exceeded');
 if(v===null||['string','boolean'].includes(typeof v)||typeof v==='number'&&Number.isFinite(v))return;
 if(Array.isArray(v)){v.forEach(x=>expression(x,entities,depth+1));return;}
 if(!v||typeof v!=='object')throw new Error('Invalid provider expression');
 if(Object.keys(v).some(k=>['__proto__','prototype','constructor'].includes(k)))throw new Error('Unsafe provider expression');
 if(Object.keys(v).some(k=>k.startsWith('$'))){
  if(Object.keys(v).length!==1)throw new Error('Expression operator must stand alone');
  if(Object.hasOwn(v,'$secret')){if(typeof v.$secret!=='string'||!/^pwsecret:v1:[a-f0-9-]{36}$/.test(v.$secret))throw new Error('Invalid response secret reference');return;}
  if(Object.hasOwn(v,'$literal')){if(Buffer.byteLength(canonical(v.$literal))>1048576)throw new Error('Literal too large');return;}
  if(Object.hasOwn(v,'$ref')){pointer({},v.$ref);return;}
  if(Object.hasOwn(v,'$lookup')){fields(v.$lookup,['entity','key','path']);if(!entities.has(v.$lookup.entity))throw new Error('Unknown lookup entity');expression(v.$lookup.key,entities,depth+1);pointer({},v.$lookup.path??'');return;}
  throw new Error('Unsupported provider expression');
 }
 Object.values(v).forEach(x=>expression(x,entities,depth+1));
}
function evaluate(v,context){
 if(v===null||typeof v!=='object')return v;
 if(Array.isArray(v))return v.map(x=>evaluate(x,context));
 if(Object.hasOwn(v,'$secret'))return context.secrets[v.$secret];
 if(Object.hasOwn(v,'$literal'))return clone(v.$literal);
 if(Object.hasOwn(v,'$ref'))return clone(pointer(context,v.$ref));
 if(Object.hasOwn(v,'$lookup')){const q=v.$lookup,key=evaluate(q.key,context);return clone(pointer(context.entities[q.entity]?.[key],q.path??''));}
 return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,evaluate(x,context)]));
}
function validateState(plan,entities){
 assertJson(entities);
 let count=0;
 for(const table of plan.entities){
  const rows=entities[table.id];if(!rows||typeof rows!=='object'||Array.isArray(rows))throw new Error('Missing entity table');
  for(const [key,row] of Object.entries(rows)){
   identifier(key);if(++count>plan.maxEntities)throw new Error('Provider entity capacity reached');
   if(!row||typeof row!=='object'||Array.isArray(row))throw new Error('Entity must be an object');
   for(const ref of table.references){const target=pointer(row,ref.path);if(target==null&&ref.nullable)continue;if(typeof target!=='string'||!Object.hasOwn(entities[ref.entity]??{},target))throw new Error('Provider entity reference violation');}
  }
 }
 if(Object.keys(entities).some(k=>!plan.entities.some(e=>e.id===k)))throw new Error('Undeclared entity table');
 if(Buffer.byteLength(canonical(entities))>plan.maxStateBytes)throw new Error('Provider state capacity reached');
}
function persistenceLimit(plan){
 const limit=plan.maxStateBytes+plan.maxObservations*1024+65536;
 if(!Number.isSafeInteger(limit)||limit>268435456)throw new Error('Provider persistence capacity exceeded');
 return limit;
}
function secretRefs(value, result=new Set()){if(value&&typeof value==='object'){if(Object.hasOwn(value,'$literal'))return result;if(Object.hasOwn(value,'$secret'))result.add(value.$secret);else Object.values(value).forEach(v=>secretRefs(v,result));}return result;}
function assertJson(v,depth=0){
 if(depth>40)throw new Error('Provider JSON nesting exceeded');
 if(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v))return;
 if(!v||typeof v!=='object'||Object.getPrototypeOf(v)!==(Array.isArray(v)?Array.prototype:Object.prototype))throw new Error('Provider contract must be JSON');
 const descriptors=Object.getOwnPropertyDescriptors(v);
 if(Array.isArray(v)){
  if(Reflect.ownKeys(v).length!==v.length+1)throw new Error('Provider JSON arrays must be dense and unextended');
  for(let i=0;i<v.length;i++){const d=descriptors[i];if(!d||!Object.hasOwn(d,'value')||!d.enumerable)throw new Error('Unsafe provider JSON array');assertJson(d.value,depth+1);}
  return;
 }
 for(const key of Reflect.ownKeys(v)){
  const d=descriptors[key];if(typeof key!=='string'||!d.enumerable||!Object.hasOwn(d,'value')||['__proto__','prototype','constructor'].includes(key))throw new Error('Unsafe provider JSON key or property');assertJson(d.value,depth+1);
 }
}
function referencedEntities(value,names,result=new Set()){
 if(!value||typeof value!=='object'||Object.hasOwn(value,'$literal'))return result;
 if(value.$lookup)result.add(value.$lookup.entity);
 if(typeof value.$ref==='string'){
  const parts=value.$ref.split('/').slice(1).map(s=>s.replaceAll('~1','/').replaceAll('~0','~'));
  if(parts[0]==='entities'){if(parts.length===1)names.forEach(n=>result.add(n));else {if(!names.has(parts[1]))throw new Error('Unknown referenced entity');result.add(parts[1]);}}
 }
 Object.values(value).forEach(v=>referencedEntities(v,names,result));return result;
}
/** Compile only the operations required by claims and their explicit dependencies. */
export function compileProviderContract(input){
 assertJson(input);if(Buffer.byteLength(canonical(input))>67108864)throw new Error('Provider contract capacity exceeded');
 fields(input,['apiVersion','kind','metadata','fidelity','entities','providers','claims','seed','maxEntities','maxStateBytes','maxBodyBytes','maxObservations']);
 if(input.apiVersion!=='worlds.dev/v1alpha1'||input.kind!=='ProviderContract')throw new Error('Expected ProviderContract');
 const fidelity=input.fidelity??'stateful-simulator';if(!['contract-mock','stateful-simulator'].includes(fidelity))throw new Error('Invalid provider fidelity');
 fields(input.metadata,['name']);identifier(input.metadata.name);
 if(!Array.isArray(input.entities)||!Array.isArray(input.providers)||!Array.isArray(input.claims)||!input.claims.length)throw new Error('Provider declarations required');
 if(input.entities.length>100||input.providers.length>100||input.claims.length>100)throw new Error('Provider declaration capacity exceeded');
 const names=new Set();const entities=input.entities.map(e=>{fields(e,['id','references']);identifier(e.id);if(names.has(e.id))throw new Error('Duplicate entity');names.add(e.id);return {id:e.id,references:clone(e.references??[])};});
 for(const e of entities)for(const ref of e.references){fields(ref,['path','entity','nullable']);pointer({},ref.path);if(!names.has(ref.entity)||ref.nullable!==undefined&&typeof ref.nullable!=='boolean')throw new Error('Invalid entity reference');}
 const operations=new Map(), providerIds=new Set();
 const providers=input.providers.map(p=>{
  fields(p,['id','operations']);identifier(p.id);if(providerIds.has(p.id)||!Array.isArray(p.operations))throw new Error('Invalid provider');providerIds.add(p.id);
  const routes=[];
  const ops=p.operations.map(op=>{
   fields(op,['id','method','path','requires','guards','effects','response','auth','requestValidation','responseSchema','parameters']);identifier(op.id);
   if(!['GET','POST','PUT','PATCH','DELETE'].includes(op.method)||typeof op.path!=='string'||!/^\/(?:[A-Za-z0-9_.~%-]+|:[A-Za-z][A-Za-z0-9_]*)(?:\/(?:[A-Za-z0-9_.~%-]+|:[A-Za-z][A-Za-z0-9_]*))*$/.test(op.path))throw new Error('Invalid provider route');
   const segments=op.path.split('/');const params=segments.filter(s=>s.startsWith(':'));if(new Set(params).size!==params.length)throw new Error('Duplicate route parameter');
   if(routes.some(r=>r.method===op.method&&r.path.split('/').length===segments.length&&r.path.split('/').every((s,i)=>s===segments[i]||s.startsWith(':')||segments[i].startsWith(':'))))throw new Error('Ambiguous provider route');routes.push(op);
   const normalized={...clone(op),requires:clone(op.requires??[]),guards:clone(op.guards??[]),effects:clone(op.effects??[])};
   if(!Array.isArray(normalized.requires)||!Array.isArray(normalized.guards)||!Array.isArray(normalized.effects)||normalized.effects.length>100||normalized.guards.length>100)throw new Error('Invalid operation declarations');
   if(op.requestValidation!==undefined){fields(op.requestValidation,['required','schema']);if(typeof op.requestValidation.required!=='boolean')throw new Error('Request validation requires explicit required flag');compileStructuralSchema(op.requestValidation.schema);}
   if(op.responseSchema!==undefined)compileStructuralSchema(op.responseSchema);
   if(op.parameters!==undefined)compileHttpParameters(op.parameters);
   if(op.auth){const bindings=Array.isArray(op.auth)?op.auth:[op.auth];if(!bindings.length||bindings.length>8)throw new Error('Invalid provider authentication');for(const binding of bindings){fields(binding,['source','secretRef','prefix']);pointer({},binding.source);if(!/^pwsecret:v1:[a-f0-9-]{36}$/.test(binding.secretRef)||binding.prefix!==undefined&&typeof binding.prefix!=='string')throw new Error('Invalid provider authentication');}}
   for(const guard of normalized.guards){fields(guard,['left','op','right','status']);if(!['eq','exists','absent'].includes(guard.op))throw new Error('Invalid provider guard');expression(guard.left,names);if(guard.op==='eq')expression(guard.right,names);bounded(guard.status??409,400,499);}
   for(const effect of normalized.effects){fields(effect,['op','entity','key','value']);if(!['put','merge','delete'].includes(effect.op)||!names.has(effect.entity))throw new Error('Unsupported provider effect');expression(effect.key,names);if(effect.op!=='delete')expression(effect.value,names);}
   fields(op.response,['status','headers','body']);bounded(op.response.status,200,599);expression(op.response.body??null,names);
   for(const [k,v] of Object.entries(op.response.headers??{})){if(!/^[a-z0-9-]+$/.test(k)||['connection','transfer-encoding','content-length','set-cookie'].includes(k)||typeof v!=='string'||/[\r\n]/.test(v))throw new Error('Invalid provider response header');}
   if(secretRefs(normalized.effects).size||secretRefs(normalized.guards).size)throw new Error('Secret expressions are response-only');
   const key=p.id+'.'+op.id;if(operations.has(key))throw new Error('Duplicate provider operation');operations.set(key,normalized);return normalized;
  });return {id:p.id,operations:ops};
 });
 if(operations.size>1000)throw new Error('Provider operation capacity exceeded');
 for(const op of operations.values())for(const requirement of op.requires)if(!operations.has(requirement))throw new Error('Unknown operation dependency');
 const claimIds=new Set(),claims=input.claims.map(c=>{fields(c,['id','requiresOperations']);identifier(c.id);if(claimIds.has(c.id)||!Array.isArray(c.requiresOperations)||!c.requiresOperations.length)throw new Error('Invalid provider claim');claimIds.add(c.id);return {id:c.id,requiresOperations:[...new Set(c.requiresOperations)].sort()};});
 const selected=new Set(),pending=claims.flatMap(c=>c.requiresOperations);
 while(pending.length){const key=pending.pop();if(selected.has(key))continue;if(!operations.has(key))throw new Error('Missing required provider operation');selected.add(key);pending.push(...operations.get(key).requires);}
 const entityClosure=new Set();
 for(const key of selected){const op=operations.get(key);referencedEntities({guards:op.guards,effects:op.effects,response:op.response.body},names,entityClosure);op.effects.forEach(e=>entityClosure.add(e.entity));}
 const entityPending=[...entityClosure];while(entityPending.length){const name=entityPending.pop();for(const ref of entities.find(e=>e.id===name).references)if(!entityClosure.has(ref.entity)){entityClosure.add(ref.entity);entityPending.push(ref.entity);}}
 if(input.seed&&Object.keys(input.seed).some(name=>!names.has(name)))throw new Error('Undeclared entity seed');
 const selectedEntities=entities.filter(e=>entityClosure.has(e.id));
 const selectedSeed=Object.fromEntries(selectedEntities.map(e=>[e.id,clone(input.seed?.[e.id]??{})]));
 const plan={apiVersion:input.apiVersion,kind:'ProviderPlan',name:input.metadata.name,fidelity,entities:selectedEntities.sort((a,b)=>a.id.localeCompare(b.id)),providers:providers.map(p=>({...p,operations:p.operations.filter(o=>selected.has(p.id+'.'+o.id)).sort((a,b)=>a.id.localeCompare(b.id))})).filter(p=>p.operations.length).sort((a,b)=>a.id.localeCompare(b.id)),claims:claims.sort((a,b)=>a.id.localeCompare(b.id)),selectedOperations:[...selected].sort(),seed:selectedSeed,maxEntities:bounded(input.maxEntities??10000,1,100000),maxStateBytes:bounded(input.maxStateBytes??8388608,1,67108864),maxBodyBytes:bounded(input.maxBodyBytes??1048576,1,16777216),maxObservations:bounded(input.maxObservations??10000,1,100000)};
 validateState(plan,plan.seed);return freeze({...plan,digest:digest(plan)});
}
export function verifyProviderPlan(plan){
 if(plan?.kind!=='ProviderPlan')throw new Error('Expected ProviderPlan');
 const rebuilt=compileProviderContract({apiVersion:plan.apiVersion,kind:'ProviderContract',metadata:{name:plan.name},fidelity:plan.fidelity,entities:plan.entities,providers:plan.providers,claims:plan.claims,seed:plan.seed,maxEntities:plan.maxEntities,maxStateBytes:plan.maxStateBytes,maxBodyBytes:plan.maxBodyBytes,maxObservations:plan.maxObservations});
 if(canonical(rebuilt)!==canonical(plan))throw new Error('Provider plan identity or semantics mismatch');return rebuilt;
}
/**
 * The request paths of `operations` that no route of the plan's single
 * provider matches (a `:name` segment matches any non-empty segment). The
 * wildcard operation of an origin-only cut, `/*`, is answered by any route.
 */
export function providerPlanUnansweredOperations(plan, operations) {
 const routes=plan.providers.flatMap(provider=>provider.operations.map(operation=>operation.path.split('/')));
 return operations.filter(operation=>operation!=='/*'&&!routes.some(route=>{const parts=operation.split('/');return route.length===parts.length&&route.every((part,index)=>part.startsWith(':')?parts[index].length>0:part===parts[index]);}));
}
/** Pure helpers the provider runtime evaluates a compiled plan with. */
export const providerContractRuntime = Object.freeze({ clone, canonical, digest, freeze, identifier, bounded, pointer, evaluate, validateState, persistenceLimit, secretRefs });
