import { syncDirectory } from '@thewrkr/worlds-core/core/host-platform';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DurableWorldStore, server, listen, closeServer, body, json } from '@thewrkr/worlds-boundary/core/boundary-store';
import { ProviderStatePool } from '@thewrkr/worlds-boundary/provider/provider-state-pool';
import { existsSync, readFileSync, unlinkSync, openSync, closeSync, fsyncSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { verifyProviderPlan, providerContractRuntime } from '@thewrkr/worlds-contracts/provider-contract';
import { compileHttpParameters } from '@thewrkr/worlds-contracts/http-parameters';
import { compileStructuralSchema } from '@thewrkr/worlds-contracts/structural-schema';
const { clone, canonical, digest, freeze, identifier, bounded, pointer, evaluate, validateState, persistenceLimit, secretRefs } = providerContractRuntime;
/** One durable owner for shared logical state, independent of provider wire projections. */
export class ProviderWorld {
 /** Explicit additive-model transition in a private, cold copied volume. */
 static migrateOwnedVolume({directory,fromWorldId,worldId,sourceContract,destinationContract,expectedSnapshotDigest,policy}){
  const sourcePlan=verifyProviderPlan(sourceContract),targetPlan=verifyProviderPlan(destinationContract);
  identifier(fromWorldId);identifier(worldId);
  if(fromWorldId===worldId)throw new Error('Distinct provider migration world identities required');
  if(policy!=='preserve-exact-additive-model-v1')throw new Error('Explicit supported provider migration policy required');
  if(typeof expectedSnapshotDigest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(expectedSnapshotDigest))throw new Error('Pinned provider snapshot digest required');
  if(canonical(sourcePlan.entities)!==canonical(targetPlan.entities)||sourcePlan.fidelity!==targetPlan.fidelity)throw new Error('Provider migration requires explicit entity or fidelity transformation');
  for(const key of ['maxEntities','maxStateBytes','maxBodyBytes','maxObservations'])if(sourcePlan[key]!==targetPlan[key])throw new Error('Provider migration changes existing runtime bounds');
  for(const provider of sourcePlan.providers){
   const target=targetPlan.providers.find(p=>p.id===provider.id);
   const header=p=>({...p,operations:[]});
   if(!target||canonical(header(provider))!==canonical(header(target)))throw new Error('Provider migration changes existing provider policy');
   for(const operation of provider.operations)if(canonical(operation)!==canonical(target.operations.find(o=>o.id===operation.id)))throw new Error('Provider migration changes existing operation behavior');
  }
  const file=id=>join(directory,'providers-'+createHash('sha256').update(id).digest('hex')+'.json');
  const sourcePath=file(fromWorldId),destinationPath=file(worldId);
  const regular=path=>{if(!lstatSync(path).isFile()||realpathSync(path)!==path)throw new Error('Provider migration requires regular owned files');};
  if(realpathSync(directory)!==directory)throw new Error('Provider migration requires canonical owned directory');
  regular(sourcePath);if(lstatSync(sourcePath).size>134217728)throw new Error('Provider migration snapshot byte bound exceeded');
  if(existsSync(sourcePath+'.lock'))throw new Error('Provider migration source must be closed and copied without a writer lock');
  const bytes=readFileSync(sourcePath);
  if(bytes.length>134217728||'sha256:'+createHash('sha256').update(bytes).digest('hex')!==expectedSnapshotDigest)throw new Error('Provider migration snapshot identity mismatch');
  const source=JSON.parse(bytes);
  if(source.version!==1||source.worldId!==fromWorldId||source.contractDigest!==sourcePlan.digest||source.quiescent!==true)throw new Error('Provider migration requires matching quiescent source');
  validateState(sourcePlan,source.entities);validateState(targetPlan,source.entities);
  if(!Array.isArray(source.observations)||!source.faults||typeof source.faults!=='object'||Array.isArray(source.faults))throw new Error('Invalid provider migration state');
  for(const [operation,fault]of Object.entries(source.faults)){if(!sourcePlan.selectedOperations.includes(operation)||!targetPlan.selectedOperations.includes(operation))throw new Error('Provider migration fault operation mismatch');bounded(fault.status,400,599);bounded(fault.remaining,0,100);}
  const migration={policy,sourceWorldId:fromWorldId,sourceContractDigest:sourcePlan.digest,destinationContractDigest:targetPlan.digest,snapshotDigest:expectedSnapshotDigest,stateDigest:digest(source.entities),faultDigest:digest(source.faults),observationDigest:digest(source.observations)};
  const initial={contractDigest:targetPlan.digest,entities:clone(source.entities),faults:clone(source.faults),observations:[],coverageOverflow:false,quiescent:false,migratedFrom:migration};
  // Keep the copied source as pinned provenance. It is never a live source owner.
  // The destination store's atomic create is the durable transition commit.
  if(existsSync(destinationPath))regular(destinationPath);
  const target=new DurableWorldStore({directory,worldId,kind:'providers',maxBytes:persistenceLimit(targetPlan),initial});
  try{
   if(canonical(target.state)!==canonical({version:1,worldId,...initial}))throw new Error('Provider migration destination changed or has different lineage');
   return freeze({kind:'ProviderStateMigration',worldId,...migration,destinationStateDigest:digest(target.state),coverageReset:true,independentValidationRequired:true});
  }finally{target.close();}
 }
 /** Read-only startup gate: migrated state must already exist; never seed a replacement. */
 static validateMigratedVolume({directory,fromWorldId,worldId,contract,sourceContractDigest,snapshotDigest}){
  const plan=verifyProviderPlan(contract);identifier(fromWorldId);identifier(worldId);
  if(fromWorldId===worldId||typeof sourceContractDigest!=='string'||typeof snapshotDigest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(sourceContractDigest)||!/^sha256:[a-f0-9]{64}$/.test(snapshotDigest))throw new Error('Explicit provider migration lineage required');
  const file=join(directory,'providers-'+createHash('sha256').update(worldId).digest('hex')+'.json');
  if(realpathSync(directory)!==directory||!lstatSync(file).isFile()||realpathSync(file)!==file||lstatSync(file).size>134217728)throw new Error('Provider migrated state requires bounded regular owned storage');
  const state=JSON.parse(readFileSync(file)),lineage=state.migratedFrom;
  if(state.version!==1||state.worldId!==worldId||state.contractDigest!==plan.digest||lineage?.policy!=='preserve-exact-additive-model-v1'||lineage.sourceWorldId!==fromWorldId||lineage.sourceContractDigest!==sourceContractDigest||lineage.destinationContractDigest!==plan.digest||lineage.snapshotDigest!==snapshotDigest)throw new Error('Provider migrated state lineage mismatch');
  validateState(plan,state.entities);
  return freeze({worldId,fromWorldId,contractDigest:plan.digest,sourceContractDigest,snapshotDigest,validated:true});
 }
 /** Rebind only a cold snapshot copied into an exclusively owned destination volume. */
 static restoreOwnedVolume({directory,fromWorldId,worldId,contract}){
  const plan=verifyProviderPlan(contract);identifier(fromWorldId);identifier(worldId);
  if(fromWorldId===worldId)throw new Error('Distinct provider restore world identities required');
  const file=id=>join(directory,'providers-'+createHash('sha256').update(id).digest('hex')+'.json');
  const sourcePath=file(fromWorldId),destinationPath=file(worldId);
  const discardSource=()=>{if(existsSync(sourcePath))unlinkSync(sourcePath);if(existsSync(sourcePath+'.lock'))unlinkSync(sourcePath+'.lock');syncDirectory(directory);};
  if(existsSync(destinationPath)){
   const existing=JSON.parse(readFileSync(destinationPath,'utf8'));
   if(existing.version!==1||existing.worldId!==worldId||existing.contractDigest!==plan.digest||existing.restoredFrom?.worldId!==fromWorldId)throw new Error('Provider destination does not match restore lineage');
   validateState(plan,existing.entities);
   if(existsSync(sourcePath)&&existing.restoredFrom.snapshotDigest!=='sha256:'+createHash('sha256').update(readFileSync(sourcePath)).digest('hex'))throw new Error('Provider restore source changed');
   discardSource();return {worldId,fromWorldId,alreadyRestored:true};
  }
  const bytes=readFileSync(sourcePath),source=JSON.parse(bytes);
  if(source.version!==1||source.worldId!==fromWorldId||source.contractDigest!==plan.digest)throw new Error('Provider checkpoint scope or contract mismatch');
  validateState(plan,source.entities);
  if(!Array.isArray(source.observations)||!source.faults||typeof source.faults!=='object'||Array.isArray(source.faults))throw new Error('Invalid provider checkpoint state');
  for(const [operation,fault]of Object.entries(source.faults)){if(!plan.selectedOperations.includes(operation))throw new Error('Unknown checkpoint fault operation');bounded(fault.status,400,599);bounded(fault.remaining,0,100);}
  const restoredFrom={worldId:fromWorldId,snapshotDigest:'sha256:'+createHash('sha256').update(bytes).digest('hex'),observationDigest:digest(source.observations),stateDigest:digest(source.entities)};
  const destination=new DurableWorldStore({directory,worldId,kind:'providers',maxBytes:persistenceLimit(plan),initial:{contractDigest:plan.digest,entities:clone(source.entities),faults:clone(source.faults),observations:[],quiescent:false,restoredFrom}});
  destination.close();discardSource();return {worldId,fromWorldId,restored:true,restoredFrom};
 }
 constructor({directory,worldId,contract,resolveSecret,stateStoragePolicy}){
  this.plan=verifyProviderPlan(contract);this.worldId=identifier(worldId);this.resolveSecret=resolveSecret;this.listeners=[];this.closed=false;this.poisoned=false;
  this.validators=new Map(this.plan.providers.flatMap(p=>p.operations.map(op=>[p.id+'.'+op.id,{parameters:op.parameters?compileHttpParameters(op.parameters):null,request:op.requestValidation?compileStructuralSchema(op.requestValidation.schema):null,response:op.responseSchema!==undefined?compileStructuralSchema(op.responseSchema):null}])));
  // State is bounded by declared entity bytes plus a conservative, fixed-size
  // observation allowance. This protects durable validation and instance
  // volumes even though receipt retention is accounted by a separate policy.
  this.persistenceMaxBytes=persistenceLimit(this.plan);
  if (stateStoragePolicy !== undefined) {
   this.statePool = new ProviderStatePool({ directory: stateStoragePolicy.directory, maxBytes: stateStoragePolicy.maxBytes });
   this.stateReservation = this.statePool.reserve({ worldId: this.worldId, contractDigest: this.plan.digest, maxBytes: this.persistenceMaxBytes });
  }
  const statePath=join(directory,'providers-'+createHash('sha256').update(this.worldId).digest('hex')+'.json');
  try{this.store=new DurableWorldStore({directory,worldId,kind:'providers',maxBytes:this.persistenceMaxBytes,initial:{contractDigest:contract.digest,entities:clone(contract.seed),observations:[],faults:{},quiescent:false,coverageOverflow:false}});if(this.statePool)this.stateReservation=this.statePool.commit({worldId:this.worldId,contractDigest:this.plan.digest,maxBytes:this.persistenceMaxBytes});}
  catch(error){
   // A failed constructor before publication must not permanently consume the
   // aggregate. Once a state path exists it is retained for manual recovery.
   if(this.statePool&&!existsSync(statePath))try{this.statePool.discard({worldId:this.worldId,contractDigest:this.plan.digest,maxBytes:this.persistenceMaxBytes});}catch(rollback){error.rollbackError=rollback.message;}
   throw error;
  }
  try{if(this.store.state.contractDigest!==contract.digest)throw new Error('Provider state contract mismatch');validateState(this.plan,this.store.state.entities);}catch(e){this.store.close();throw e;}
 }
 _check(){if(this.closed||this.poisoned)throw new Error('Provider world unavailable');}
 _save(next){try{this.store.state=next;this.store.save();}catch(error){this.poisoned=true;throw error;}}
 inspect(){this._check();return clone(this.store.state);}
 setFault(operation,{status,remaining=1}){this._check();if(!this.plan.selectedOperations.includes(operation))throw new Error('Unknown fault operation');bounded(status,400,599);bounded(remaining,0,100);const next=this.inspect();next.faults[operation]={status,remaining};this._save(next);}
 quiesce(){this._check();const next=this.inspect();next.quiescent=true;this._save(next);return {worldId:this.worldId,contractDigest:this.plan.digest,stateDigest:digest(next.entities)};}
 resume(){this._check();const next=this.inspect();next.quiescent=false;this._save(next);}
 coverage(){this._check();const observations=this.store.state.observations,observedOperations=[...new Set(observations.filter(o=>o.outcome==='accepted'||o.outcome==='declared-error').map(o=>o.operation))].sort(),unknownCount=observations.filter(o=>['unknown','unsupported','response-schema-rejected'].includes(o.outcome)).length+(this.store.state.coverageOverflow?1:0);return {worldId:this.worldId,contractDigest:this.plan.digest,observedOperations,unknownCount,complete:unknownCount===0&&this.plan.selectedOperations.every(o=>observedOperations.includes(o)),observationDigest:digest(observations),stateDigest:digest({entities:this.store.state.entities,faults:this.store.state.faults})};}
 observationReport(){this._check();return {worldId:this.worldId,contractDigest:this.plan.digest,coverage:this.coverage(),observations:clone(this.store.state.observations)};}
 async start({host='127.0.0.1',ports={}}={}){
  this._check();if(this.listeners.length)throw new Error('Provider world already listening');const endpoints={};
  try{for(const provider of this.plan.providers){const listener=server(async(req,res)=>{try{await this._request(provider,req,res);}catch(error){if(!this.closed&&!this.poisoned&&!res.headersSent){this._record(res,{operation:null,outcome:'unsupported',status:400});}else throw error;}});this.listeners.push(listener);endpoints[provider.id]=await listen(listener,host,ports[provider.id]??0);}return endpoints;}catch(e){await Promise.all(this.listeners.map(closeServer));this.listeners=[];throw e;}
 }
 async _request(provider,request,response){
  this._check();const raw=await body(request,this.plan.maxBodyBytes);this._check();
  const url=new URL(request.url,'http://provider.invalid'),parts=url.pathname.split('/');let params={},op;
  const requestInputDigest=digest({version:2,method:request.method,target:request.url,headers:request.rawHeaders??request.headers,body:raw});
  const record=(observation,...args)=>this._record(response,{requestIdentityVersion:2,requestInputDigest,...observation},...args);
  for(const candidate of provider.operations){const pattern=candidate.path.split('/');if(candidate.method!==request.method||pattern.length!==parts.length)continue;const matched={};if(pattern.every((p,i)=>{if(p.startsWith(':')){matched[p.slice(1)]=decodeURIComponent(parts[i]);return parts[i].length>0;}return p===parts[i];})){op=candidate;params=matched;break;}}
  const operation=op?provider.id+'.'+op.id:null;
  if(!op)return record({providerId:provider.id,operation:null,outcome:'unknown',status:501,routeDigest:digest({method:request.method,path:url.pathname}),requestDigest:digest({method:request.method,path:url.pathname})});
  let parsed={};const type=(request.headers['content-type']??'').split(';')[0].trim().toLowerCase();
  const validation=this.validators.get(operation);
  if(op.requestValidation&&raw&&type!=='application/json')return record({providerId:provider.id,operation,outcome:'request-media-rejected',status:415});
  if(op.requestValidation?.required&&!raw)return record({providerId:provider.id,operation,outcome:'request-required',status:400});
  if(raw){if(type==='application/json'){try{parsed=JSON.parse(raw);}catch(error){if(!op.requestValidation)throw error;return record({providerId:provider.id,operation,outcome:'request-json-rejected',status:400});}}else if(type==='application/x-www-form-urlencoded'){const form=new URLSearchParams(raw);for(const [k,v] of form){if(Object.hasOwn(parsed,k))throw new Error('Repeated form field unsupported');Object.defineProperty(parsed,k,{value:v,enumerable:true});}}else return record({operation,outcome:'unsupported',status:415});}
  const query=Object.fromEntries(url.searchParams),context={body:parsed,params,query,headers:request.headers,entities:this.store.state.entities};
  for(const auth of op?.auth?(Array.isArray(op.auth)?op.auth:[op.auth]):[]){const expected=await this.resolveSecret?.(auth.secretRef);if(typeof expected!=='string'||!expected.length)throw new Error('Provider authentication secret unavailable');const supplied=pointer(context,auth.source),actual=Buffer.from(typeof supplied==='string'?supplied:''),wanted=Buffer.from((auth.prefix??'')+expected);if(actual.length!==wanted.length||!timingSafeEqual(actual,wanted))return record({operation,outcome:'unauthorized',status:401,requestDigest:requestInputDigest});}
  context.secrets={};for(const reference of secretRefs(op.response.body)){const value=await this.resolveSecret?.(reference);if(typeof value!=='string'||!value.length)throw new Error('Provider response secret unavailable');context.secrets[reference]=value;}
  // No asynchronous boundary below: compute, validate and persist mutation plus observation before replying.
  this._check();context.entities=this.store.state.entities;
  const observation={providerId:provider.id,operation,routeDigest:digest({method:request.method,path:url.pathname}),requestDigest:requestInputDigest};
  if(!op)return record({...observation,outcome:'unknown',status:501});
  if(this.store.state.quiescent)return record({...observation,outcome:'quiescent',status:503});
  if(this.store.state.observations.length>=this.plan.maxObservations)throw new Error('Provider observation capacity reached');
  if(op.requestValidation&&raw){let valid=false;try{valid=validation.request.check(parsed);}catch{}if(!valid)return record({...observation,outcome:'request-schema-rejected',status:422});}
  if(validation.parameters){
   let decoded;try{decoded=validation.parameters.decode({searchParams:url.searchParams,headers:request.headers,rawHeaders:request.rawHeaders,params});}catch{return record({...observation,outcome:'request-parameters-rejected',status:422});}
   context.query={...query,...decoded.query};context.params={...params,...decoded.params};context.headers={...request.headers,...decoded.headers};
  }
  const next=this.inspect(),fault=next.faults[operation];
  if(fault?.remaining){fault.remaining--;return record({...observation,outcome:'fault',status:fault.status},next);}
  for(const guard of op.guards){const left=evaluate(guard.left,context),ok=guard.op==='eq'?canonical(left)===canonical(evaluate(guard.right,context)):guard.op==='exists'?left!==undefined&&left!==null:left===undefined||left===null;if(!ok)return record({...observation,outcome:'guard-rejected',status:guard.status??409},next);}
  const working={...context,entities:next.entities};
  try{for(const effect of op.effects){const key=identifier(evaluate(effect.key,working)),table=next.entities[effect.entity];if(effect.op==='delete')delete table[key];else{const value=evaluate(effect.value,working);if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('Invalid entity mutation');if(effect.op==='merge'&&!Object.hasOwn(table,key))throw new Error('Missing merge entity');Object.defineProperty(table,key,{value:effect.op==='merge'?{...table[key],...value}:value,enumerable:true,writable:true,configurable:true});}}validateState(this.plan,next.entities);}catch{return record({...observation,outcome:'state-rejected',status:409});}
  const result=evaluate(op.response.body??null,working);if(result===undefined) return record({...observation,outcome:'response-undefined',status:500});
  if(validation.response){let valid=false;try{valid=validation.response.check(result);}catch{}if(!valid)return record({...observation,outcome:'response-schema-rejected',status:502});}
  if(Buffer.byteLength(canonical(result))>this.plan.maxBodyBytes)throw new Error('Provider response capacity exceeded');
  return record({...observation,outcome:'accepted',status:op.response.status},next,result,op.response.headers);
 }
 _record(response,observation,next=this.inspect(),result={error:'Provider request rejected'},headers={}){
  if(next.observations.length>=this.plan.maxObservations){next.coverageOverflow=true;this._save(next);response.writeHead(503);response.end();return;}
  if(observation.outcome==='accepted'&&observation.status>=400)observation.outcome='declared-error';
  next.observations.push({...observation,sequence:next.observations.length+1});this._save(next);
  response.writeHead(observation.status,{'content-type':'application/json','cache-control':'no-store',...headers});response.end(JSON.stringify(result));
 }
 async close(){if(this.closed)return;this.closed=true;await Promise.all(this.listeners.map(closeServer));this.store.close();}
}
