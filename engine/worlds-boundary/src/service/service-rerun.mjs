import {JsonRecordPool} from '@thewrkr/worlds-store/core/json-record-pool';
import {join,resolve,basename} from 'node:path';
import {mkdirSync,readFileSync,openSync,closeSync,fstatSync,lstatSync,existsSync,constants} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {atomicWrite,exclusiveLock} from '@thewrkr/worlds-store/core/persistence';
import {contentDigest} from '@thewrkr/worlds-core/state/state';
import {verifyPlan} from '@thewrkr/worlds-core/core/workload';
function bounded(value){
 const pending=[[value,0]];let nodes=0,bytes=0;
 while(pending.length){const [v,depth]=pending.pop();if(++nodes>100000||depth>48)throw new Error('Rerun JSON structure exceeds bound');
  if(typeof v==='string')bytes+=Buffer.byteLength(v);
  else if(v!==null&&typeof v==='object'){
   if(Object.getOwnPropertySymbols(v).length||Object.getPrototypeOf(v)!==(Array.isArray(v)?Array.prototype:Object.prototype))throw new Error('Rerun requires plain JSON');
   const descriptors=Object.getOwnPropertyDescriptors(v);if(Array.isArray(v)&&Object.keys(descriptors).length!==v.length+1)throw new Error('Rerun requires dense arrays');
   for(const [key,d] of Object.entries(descriptors)){if(Array.isArray(v)&&key==='length')continue;if(!d.enumerable||!Object.hasOwn(d,'value'))throw new Error('Rerun requires JSON fields');bytes+=Buffer.byteLength(key);pending.push([d.value,depth+1]);}
  }else if(v!==null&&typeof v!=='boolean'&&!(typeof v==='number'&&Number.isFinite(v)))throw new Error('Rerun requires JSON values');
  if(bytes>1048576)throw new Error('Rerun JSON exceeds 1 MiB');
 }if(Buffer.byteLength(JSON.stringify(value))>1048576)throw new Error('Rerun JSON exceeds 1 MiB');return structuredClone(value);
}
function read(file){let fd;try{fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);const stat=fstatSync(fd);if(!stat.isFile()||stat.size>1048576)throw new Error('Invalid rerun receipt file');return bounded(JSON.parse(readFileSync(fd,'utf8')));}catch(e){if(e.code==='ENOENT')return null;throw e;}finally{if(fd!==undefined)closeSync(fd);}}
/** Serial durable reruns; interrupted application actions are cleaned up, never replayed. */
export class ServiceRerun {
 constructor({directory,runtime,services,catalog,resolver,recordStoragePolicy,physicalFence}){if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('Invalid rerun physical directory fence');this.directory=resolve(directory);mkdirSync(this.directory,{recursive:true,mode:0o700});Object.assign(this,{runtime,services,catalog,resolver,physicalFence});if(recordStoragePolicy!==undefined||JsonRecordPool.configured(this.directory))this.recordPool=new JsonRecordPool({...recordStoragePolicy,directory:this.directory});}
 publishFallback(file,value){let existing;try{existing=lstatSync(file)}catch(error){if(error.code!=='ENOENT')throw error}if(existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('Rerun record target must be regular');const publish=()=>atomicWrite(file,value,{maxBytes:1048576}),maximumWriteBytes=Buffer.byteLength(JSON.stringify(value,null,2))+(existing?.size??0);return this.physicalFence?this.physicalFence.withAdmission({writer:'rerun-record',maximumWriteBytes},publish).result:publish();}
 async run(raw){
  const input=bounded(raw);
  if(!input||Object.keys(input).some(k=>!['requestKey','resolution','destination','cases'].includes(k))||typeof input.requestKey!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input.requestKey))throw new Error('Invalid rerun request');
  const {destination,cases}=input;
  if(!destination||Object.keys(destination).some(k=>!['plan','boundaryId','state','ttlMs'].includes(k)))throw new Error('Explicit rerun destination required');
  verifyPlan(destination.plan);
  if(!Number.isInteger(destination.ttlMs)||destination.ttlMs<1000||destination.ttlMs>86400000)throw new Error('Explicit bounded rerun TTL required');
  const statePolicy=destination.state;
  if(!statePolicy||!['fresh-seed','checkpoint'].includes(statePolicy.mode)||Object.keys(statePolicy).some(k=>!(statePolicy.mode==='fresh-seed'?['mode']:['mode','checkpoint','migration']).includes(k))||statePolicy.mode==='checkpoint'&&!statePolicy.checkpoint)throw new Error('Explicit rerun state policy required');
  if(!Array.isArray(cases)||!cases.length||cases.length>64||new Set(cases.map(c=>c.caseId)).size!==cases.length)throw new Error('Rerun requires 1..64 distinct cases');
  if(!input.resolution?.request||Object.keys(input.resolution).some(k=>!['request','candidate'].includes(k)))throw new Error('Rerun resolution required');
  if(statePolicy.mode==='checkpoint'&&statePolicy.checkpoint.worldId!==input.resolution.request.observation?.worldId)throw new Error('Rerun checkpoint must belong to the observed source world');
  const inputDigest=contentDigest(input),file=join(this.directory,contentDigest(input.requestKey).slice(7)+'.json'),release=exclusiveLock(join(this.directory,'writer'));
  try{
   let receipt=read(file);
   if(receipt&&(receipt.recordPoolId!==this.recordPool?.id))throw new Error('Rerun record pool binding differs');
   if(receipt&&receipt.inputDigest!==inputDigest)throw new Error('Rerun request key conflicts with prior input');
   const save=()=>this.recordPool?this.recordPool.write(basename(file),inputDigest,receipt):this.publishFallback(file,receipt);
   // The runtime creation key already owns the world. An auxiliary receipt
   // write must not prevent runtime-owned destruction after a storage failure.
   const saveBeforeCleanup=()=>{try{save();}catch{receipt.controlPersistenceIncomplete=true;}};
   const locate=()=>{const bound=this.runtime.creationRequest(receipt.creationKey)?.worldId;if(receipt.worldId&&receipt.worldId!==bound)throw new Error('Rerun world binding mismatch');return bound;};
   const cleanup=async()=>{const id=locate();if(!id)return true;receipt.worldId=id;saveBeforeCleanup();const world=await this.services.teardown(id);return world.cleanup?.verified===true;};
   const sealIncomplete=()=>{
    if(!receipt.cleanupVerified||!receipt.worldId)return;
    try{const interrupted=this.services.finalizeInterruptedCases(receipt.worldId);receipt.interruptedCases=[...new Set([...(receipt.interruptedCases??[]),...interrupted])];const sealed=this.services.seal(receipt.worldId);receipt.capsuleDigest=sealed.capsule.digest;receipt.cases=this.services.store(receipt.worldId).cases.map(c=>({caseId:c.id,status:c.status}));}
    catch{receipt.evidenceIncomplete=true;}
   };
   if(receipt){
    if(receipt.status==='completed'){
     this.services.verifyServiceGap(input.resolution.request);
     const store=this.services.store(receipt.worldId),world=this.runtime.get(receipt.worldId);
     this.catalog.get(receipt.modelId);
     if(!store.verifyCapsule()||store.capsule.digest!==receipt.capsuleDigest||world.cleanup?.verified!==true||world.status!=='destroyed')throw new Error('Rerun completed evidence or cleanup invalid');
     const sealed=this.services.seal(receipt.worldId);if(sealed.completion!=='completed')throw new Error('Rerun claims no longer proven');
     return {...receipt,reused:true,receipt:file};
    }
    if(receipt.status==='incomplete'&&receipt.cleanupVerified===true){sealIncomplete();save();return {...receipt,reused:true,receipt:file};}
    receipt.status='interrupted';saveBeforeCleanup();receipt.cleanupVerified=await cleanup();receipt.status='incomplete';receipt.reason='interrupted-rerun-not-replayed';sealIncomplete();save();return {...receipt,reused:true,receipt:file};
   }
   this.services.verifyServiceGap(input.resolution.request);
   this.recordPool?.reserve(basename(file),inputDigest);
   receipt={...(this.recordPool?{recordPoolId:this.recordPool.id}:{}),kind:'ServiceRerun',version:1,inputDigest,creationKey:'rerun-'+randomUUID(),status:'resolving',worldId:null,modelId:null,cases:[],cleanupVerified:false};save();
   const reserveWitness=process.env.WORLDS_RERUN_RESERVE_CRASH_WITNESS;
   if(reserveWitness&&existsSync(reserveWitness+'.arm')){atomicWrite(reserveWitness,{requestKey:input.requestKey,receipt:file,creationKey:receipt.creationKey,status:receipt.status,worldId:receipt.worldId,modelId:receipt.modelId,ownerPid:process.pid},{maxBytes:65536});for(;;)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);}
   try{
    const resolution=await this.resolver.resolve(input.resolution.request,{resolveEvidence:async()=>input.resolution.candidate});
    if(!resolution.resolved){receipt.reason='model-resolution-incomplete';receipt.status='incomplete';receipt.cleanupVerified=true;save();return {...receipt,receipt:file};}
    const model=this.catalog.get(resolution.modelId),boundary=destination.plan.boundaries.find(b=>b.id===destination.boundaryId);
    if(!boundary?.providerCoverageProbe||!boundary.providerObservationProbe||boundary.providerContract?.digest!==model.contract.digest)throw new Error('Destination must bind admitted model and provider coverage probe');
    if(!destination.plan.claims.some(c=>c.requiredProviderOperations?.[boundary.id]?.length))throw new Error('Destination claims must require admitted provider operations');
    receipt.modelId=model.modelId;receipt.status='creating';save();
    const world=await this.runtime.create(destination.plan,{ttlMs:destination.ttlMs,requestKey:receipt.creationKey,...(statePolicy.mode==='checkpoint'?{checkpoint:statePolicy.checkpoint,...(statePolicy.migration?{migration:statePolicy.migration}:{})}:{})});
    receipt.worldId=world.id;save();if(world.status!=='ready')throw new Error('Rerun destination is not ready');
    for(const item of cases){receipt.status='executing';receipt.pendingCase=item.caseId;save();const result=await this.services.executeCase(world.id,item);receipt.cases.push({caseId:item.caseId,status:result.status});delete receipt.pendingCase;save();if(result.status!=='passed')throw new Error('Rerun case failed');}
    receipt.status='verifying-route';save();
    receipt.routeReadback=await this.services.verifyResolvedService(world.id,{boundaryId:boundary.id,serviceId:input.resolution.request.serviceId,requestDigest:input.resolution.request.observation.requestDigest});save();
    receipt.status='cleaning';save();receipt.cleanupVerified=await cleanup();
    const sealed=this.services.seal(world.id);receipt.capsuleDigest=sealed.capsule.digest;receipt.status=receipt.cleanupVerified&&sealed.completion==='completed'?'completed':'incomplete';if(receipt.status!=='completed')receipt.reason='rerun-evidence-incomplete';save();
   }catch{receipt.reason='rerun-failed';receipt.failureStage=receipt.status;receipt.status='cleaning';saveBeforeCleanup();try{receipt.cleanupVerified=await cleanup();}catch{receipt.cleanupVerified=false;}receipt.status='incomplete';sealIncomplete();save();}
   return {...receipt,reused:false,receipt:file};
  }finally{release();}
 }
}
