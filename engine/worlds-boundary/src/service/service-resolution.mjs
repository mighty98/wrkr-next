import {JsonRecordPool} from '@thewrkr/worlds-store/core/json-record-pool';
import {join,resolve} from 'node:path';
import {mkdirSync,lstatSync,openSync,readFileSync,closeSync,constants,fstatSync} from 'node:fs';
import {atomicWrite,exclusiveLock,digest,identifier} from '@thewrkr/worlds-store/core/persistence';

const sha=/^sha256:[a-f0-9]{64}$/;
function read(file){
  let fd;
  try{if(!lstatSync(file).isFile())throw new Error('Resolution metadata must be a regular file');fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);const s=fstatSync(fd);if(!s.isFile()||s.size>65536)throw new Error('Resolution metadata bound exceeded');return JSON.parse(readFileSync(fd,'utf8'));}
  catch(e){if(e.code==='ENOENT')return null;throw e;}finally{if(fd!==undefined)closeSync(fd);}
}
function checkedRequest(value){
  for(const item of [value,value&&Object.getOwnPropertyDescriptor(value,'observation')?.value]){
    if(!item||Object.getPrototypeOf(item)!==Object.prototype||Object.getOwnPropertySymbols(item).length||Object.values(Object.getOwnPropertyDescriptors(item)).some(d=>!d.enumerable||!Object.hasOwn(d,'value')))throw new Error('Resolution metadata requires plain JSON fields');
  }
  if(!value||Object.keys(value).sort().join(',')!=='evidenceDigest,observation,requestKey,serviceId')throw new Error('Invalid service resolution fields');
  const {requestKey,serviceId,evidenceDigest,observation}=value;
  if(typeof requestKey!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestKey))throw new Error('Invalid resolution request key');
  identifier(serviceId,'service id');
  if(typeof evidenceDigest!=='string'||!sha.test(evidenceDigest)||!observation||Object.keys(observation).sort().join(',')!=='artifactDigest,requestDigest,worldId'||typeof observation.artifactDigest!=='string'||typeof observation.requestDigest!=='string'||!sha.test(observation.artifactDigest)||!sha.test(observation.requestDigest))throw new Error('Pinned evidence and observation digests required');
  identifier(observation.worldId,'observation world');
  return {requestKey,serviceId,evidenceDigest,observation:{worldId:observation.worldId,artifactDigest:observation.artifactDigest,requestDigest:observation.requestDigest}};
}
async function boundedResolve(resolver,request,timeoutMs){
  const abort=new AbortController();let timer;
  try{return await Promise.race([Promise.resolve().then(()=>resolver({...request,signal:abort.signal})),new Promise((_,reject)=>{timer=setTimeout(()=>{abort.abort();reject(new Error('Evidence resolution deadline'));},timeoutMs);})]);}
  finally{clearTimeout(timer);abort.abort();}
}

/** Durable resolution of reported gaps. Observation authenticity is checked by the caller's evidence plane. */
export class ServiceResolver {
  constructor({directory,catalog,maxAttempts=3,resolverTimeoutMs=5000,recordStoragePolicy,candidateGenerator,physicalFence}){
    if(!catalog||!Number.isInteger(maxAttempts)||maxAttempts<1||maxAttempts>8||!Number.isInteger(resolverTimeoutMs)||resolverTimeoutMs<10||resolverTimeoutMs>30000)throw new Error('Invalid resolution bounds');
    if(candidateGenerator!==undefined&&typeof candidateGenerator!=='function')throw new Error('Candidate generator must be a function');
    if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('Invalid resolution physical directory fence');
    this.directory=resolve(directory);this.catalog=catalog;this.maxAttempts=maxAttempts;this.resolverTimeoutMs=resolverTimeoutMs;this.candidateGenerator=candidateGenerator;this.physicalFence=physicalFence;
    mkdirSync(join(this.directory,'requests'),{recursive:true,mode:0o700});mkdirSync(join(this.directory,'bindings'),{recursive:true,mode:0o700});
    if(recordStoragePolicy!==undefined||JsonRecordPool.configured(this.directory))this.recordPool=new JsonRecordPool({...recordStoragePolicy,recordMaxBytes:65536,directory:this.directory});
  }
  writeRecord(file,value,writer){
    const existing=read(file),publish=()=>atomicWrite(file,value,{maxBytes:65536}),maximumWriteBytes=Buffer.byteLength(JSON.stringify(value,null,2))+(existing?Buffer.byteLength(JSON.stringify(existing,null,2)):0);
    return this.physicalFence?this.physicalFence.withAdmission({writer,maximumWriteBytes},publish).result:publish();
  }
  async resolve(request,{resolveEvidence,resolveSecret,validateCandidate}={}){
    if(validateCandidate!==undefined&&typeof validateCandidate!=='function')throw new Error('Candidate validation must be a function');
    const input=checkedRequest(request),engine=this.catalog.identity();
    const identity={...input,engineDigest:engine.engineDigest,policy:{maxAttempts:this.maxAttempts,resolverTimeoutMs:this.resolverTimeoutMs}},inputDigest=digest(JSON.stringify(identity));
    const name=digest(input.requestKey).slice(7),file=join(this.directory,'requests',name+'.json');
    const release=exclusiveLock(join(this.directory,'writer'));
    try{
      let state=read(file);
      if(state&&state.recordPoolId!==this.recordPool?.id)throw new Error('Resolution pool binding differs');
      if(state&&(state.inputDigest!==inputDigest||JSON.stringify(state.identity)!==JSON.stringify(identity)))throw new Error('Resolution request key conflicts with prior inputs or engine');
      const bindingDigest=digest(JSON.stringify({serviceId:input.serviceId,evidenceDigest:input.evidenceDigest,engineDigest:engine.engineDigest})),bindingName='bindings/'+bindingDigest.slice(7)+'.json',bindingFile=join(this.directory,bindingName);
      state??={...(this.recordPool?{recordPoolId:this.recordPool.id}:{}),kind:'ServiceResolution',version:1,inputDigest,identity,status:'pending',attempts:[],result:null};
      const save=()=>this.recordPool?this.recordPool.write('requests/'+name+'.json',inputDigest,state):this.writeRecord(file,state,'resolution-request');
      // A resolution reserves both its durable request and a possible model
      // binding.  An incomplete result must retain the request as an idempotency
      // tombstone, but it must not retain an unpublished binding allowance.
      const reconcileIncomplete=()=>{
        if(state.cleanup?.bindingReservation==='released')return;
        state.cleanup={bindingReservation:'releasing',bindingFileAbsent:true};save();
        if(process.env.WORLDS_RESOLUTION_CLEANUP_CRASH_WITNESS){const witness=process.env.WORLDS_RESOLUTION_CLEANUP_CRASH_WITNESS;atomicWrite(witness,{requestKey:input.requestKey,serviceId:input.serviceId,requestFile:file,status:state.status,cleanup:structuredClone(state.cleanup),recordPoolId:state.recordPoolId??null},{maxBytes:65536});for(;;)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);}
        if(read(bindingFile))throw new Error('Incomplete resolution has a published binding');
        if(this.recordPool)this.recordPool.discardReservation(bindingName,bindingDigest);
        state.cleanup={bindingReservation:'released',bindingFileAbsent:true,verifiedAt:new Date().toISOString()};save();
        if(process.env.WORLDS_RESOLUTION_RELEASE_CRASH_WITNESS){const witness=process.env.WORLDS_RESOLUTION_RELEASE_CRASH_WITNESS;atomicWrite(witness,{requestKey:input.requestKey,serviceId:input.serviceId,requestFile:file,status:state.status,cleanup:structuredClone(state.cleanup),recordPoolId:state.recordPoolId??null},{maxBytes:65536});for(;;)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);}
      };
      const finish=result=>{state.result=result;state.status=result.resolved?'resolved':'incomplete';save();if(!result.resolved)reconcileIncomplete();return structuredClone({...result,receipt:file});};
      const verify=modelId=>{
        const model=this.catalog.get(modelId);
        if(!model.contract.providers.some(p=>p.id===input.serviceId))throw new Error('Saved model does not provide requested service');
        if(this.catalog.describe({source:model.definition.source,checks:model.definition.checks}).inputDigest!==input.evidenceDigest)throw new Error('Saved service binding evidence mismatch');
        return model;
      };
      if(state.status==='resolved'){
        const model=verify(state.result.modelId);
        if(state.result.resolved!==true||state.result.contractDigest!==model.contract.digest||state.result.evidenceDigest!==input.evidenceDigest||!Array.isArray(state.result.gaps)||state.result.gaps.length)throw new Error('Resolution receipt does not match saved model');
        return {resolved:true,reused:true,modelId:model.modelId,contractDigest:model.contract.digest,evidenceDigest:input.evidenceDigest,gaps:[],receipt:file};
      }
      if(state.status==='incomplete'){
        reconcileIncomplete();
        if(state.result?.resolved!==false||state.result.modelId!==null||!Array.isArray(state.result.gaps))throw new Error('Incomplete resolution receipt is invalid');
        return structuredClone({...state.result,reused:true,receipt:file});
      }
      this.recordPool?.reserveMany([{name:'requests/'+name+'.json',inputDigest},{name:bindingName,inputDigest:bindingDigest}]);
      save();
      if(process.env.WORLDS_RESOLUTION_RESERVE_CRASH_WITNESS){const witness=process.env.WORLDS_RESOLUTION_RESERVE_CRASH_WITNESS;atomicWrite(witness,{requestKey:input.requestKey,serviceId:input.serviceId,requestFile:file,status:state.status,attempts:state.attempts.length,recordPoolId:state.recordPoolId??null},{maxBytes:65536});for(;;)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);}
      const binding=read(bindingFile);
      if(binding){
        if(binding.recordPoolId!==this.recordPool?.id)throw new Error('Resolution binding pool differs');
        if(binding.serviceId!==input.serviceId||binding.evidenceDigest!==input.evidenceDigest||binding.engineDigest!==engine.engineDigest)throw new Error('Service binding identity mismatch');
        const model=verify(binding.modelId);return finish({resolved:true,reused:true,modelId:model.modelId,contractDigest:model.contract.digest,evidenceDigest:input.evidenceDigest,gaps:[]});
      }
      for(const attempt of state.attempts)if(attempt.status==='resolving'||attempt.status==='validating')attempt.status='interrupted';
      if(state.attempts.length>=this.maxAttempts)return finish({resolved:false,modelId:null,gaps:[{code:'resolution-attempt-budget-exhausted'}]});
      const attempt={number:state.attempts.length+1,status:'resolving',startedAt:new Date().toISOString()};state.attempts.push(attempt);state.status='resolving';save();
      if(process.env.WORLDS_RESOLUTION_ATTEMPT_CRASH_WITNESS){const witness=process.env.WORLDS_RESOLUTION_ATTEMPT_CRASH_WITNESS;atomicWrite(witness,{requestKey:input.requestKey,serviceId:input.serviceId,requestFile:file,status:state.status,attempt:structuredClone(attempt),recordPoolId:state.recordPoolId??null},{maxBytes:65536});for(;;)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,1000);}
      let candidate;
      try{
        if(typeof resolveEvidence!=='function')throw new Error('Evidence resolver unavailable');
        candidate=await boundedResolve(resolveEvidence,{serviceId:input.serviceId,evidenceDigest:input.evidenceDigest,observation:input.observation},this.resolverTimeoutMs);
      }catch{attempt.status='unresolved';attempt.finishedAt=new Date().toISOString();return finish({resolved:false,modelId:null,gaps:[{code:'pinned-evidence-unavailable'}]});}
      if(this.candidateGenerator)try{candidate=this.candidateGenerator(candidate,{serviceId:input.serviceId,observation:input.observation});}
      catch{attempt.status='rejected';attempt.finishedAt=new Date().toISOString();return finish({resolved:false,modelId:null,gaps:[{code:'invalid-service-evidence'}]});}
      let descriptor;
      try{descriptor=this.catalog.describe(candidate);}
      catch{attempt.status='rejected';return finish({resolved:false,modelId:null,gaps:[{code:'invalid-service-evidence'}]});}
      if(descriptor.inputDigest!==input.evidenceDigest){attempt.status='rejected';return finish({resolved:false,modelId:null,gaps:[{code:'service-evidence-digest-mismatch'}]});}
      if(descriptor.runnable&&!descriptor.providerIds.includes(input.serviceId)){attempt.status='rejected';return finish({resolved:false,modelId:null,gaps:[{code:'service-provider-mismatch'}]});}
      attempt.status='validating';state.status='validating';save();
      // The catalogue's loopback checks establish model coherence at
      // publication time, but do not establish that the target application can
      // use a candidate.  An owned application-flow validator is deliberately
      // required before immutable model publication.  A failed flow never
      // becomes a reusable catalogue entry.
      if(validateCandidate){
        let validation;
        try{validation=await boundedResolve(validateCandidate,{serviceId:input.serviceId,evidenceDigest:input.evidenceDigest,observation:input.observation,candidate},this.resolverTimeoutMs);}
        catch{attempt.status='rejected';attempt.finishedAt=new Date().toISOString();return finish({resolved:false,modelId:null,gaps:[{code:'application-flow-validation-unavailable'}]});}
        if(!validation||validation.passed!==true||typeof validation.receiptDigest!=='string'||!sha.test(validation.receiptDigest)){
          attempt.status='rejected';attempt.finishedAt=new Date().toISOString();return finish({resolved:false,modelId:null,gaps:[{code:'application-flow-validation-failed'}]});
        }
        attempt.applicationValidation={receiptDigest:validation.receiptDigest};state.status='validating';save();
      }
      const result=await this.catalog.ensure(candidate,{resolveSecret});
      attempt.finishedAt=new Date().toISOString();attempt.status=result.admitted?'admitted':'rejected';
      if(!result.admitted)return finish({resolved:false,modelId:null,gaps:result.gaps.map(g=>({code:g.code})).slice(0,128)});
      const model=verify(result.model.modelId);
      const savedBinding={...(this.recordPool?{recordPoolId:this.recordPool.id,inputDigest:bindingDigest}:{}),serviceId:input.serviceId,evidenceDigest:input.evidenceDigest,engineDigest:engine.engineDigest,modelId:model.modelId};
      if(this.recordPool)this.recordPool.write(bindingName,bindingDigest,savedBinding);else this.writeRecord(bindingFile,savedBinding,'resolution-binding');
      return finish({resolved:true,reused:result.reused,modelId:model.modelId,contractDigest:model.contract.digest,evidenceDigest:input.evidenceDigest,gaps:[]});
    }finally{release();}
  }
}
