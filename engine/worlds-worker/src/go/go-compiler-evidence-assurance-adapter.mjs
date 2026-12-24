import {validateGoNativeEvaluationObservation,validateGoNativeCompilerAuthority} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {createGoSourceCatalogEvidence,MAX_GO_SOURCE_CATALOG_BYTES} from '@thewrkr/worlds-worker/go/go-source-coordinate-remapping';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {acquireAssuranceImageLease} from '@thewrkr/worlds-worker/assurance/assurance-image-lease';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {assertGoObservationArtifactsUnchanged} from '@thewrkr/worlds-worker/go/go-source-trace';
import {collectGoWriterSupplementIndex} from '@thewrkr/worlds-worker/go/go-writer-static-acquisition';
import {validateGoCarrierDemandInput} from '@thewrkr/worlds-worker/go/go-carrier-demand-scheduling';
import {prepareGoCompilerSupplement} from '@thewrkr/worlds-worker/go/go-compiler-evidence-supplement';
import {prepareGoWriterSupplementPublication} from '@thewrkr/worlds-worker/go/go-writer-supplement-publication';
import {restoreGoCompilerEvidenceImage} from '@thewrkr/worlds-worker/go/go-compiler-evidence-image';
import {isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-operation-protocol';
import {goNativeAcquisitionGeneration} from '@thewrkr/worlds-worker/go/go-native-acquisition-generation';
import {goCompilerEvidenceReadImage} from '@thewrkr/worlds-contracts/go-compiler-evidence-image';
import {readDockerEngineId} from '@thewrkr/worlds-worker/container/docker-engine-identity';
import {readDockerInspect} from '@thewrkr/worlds-worker/container/docker-inspect-read';

const digest=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const fail=message=>{throw Error(`Go compiler evidence: ${message}`);};
const boundedBackend=backend=>({run:(args,options={})=>backend.run(args,{timeout:10000,maxBuffer:256*1024,...options})});
const staticPhases=new Set(['IMAGE_INSPECT','IMAGE_RESTORE','IMAGE_METADATA','IMAGE_LEASE','ENGINE_ID','CONTAINER_LEASE','CONTAINER_CREATE','CONTAINER_START','CONTAINER_ATTEST','WRITER_INDEX_READ']);
const staticPhaseFailure=(error,phase,signal)=>{
 if(!staticPhases.has(phase))throw new TypeError('Unknown Go static evidence phase');
 if(signal?.aborted||['CLEANUP_UNCONFIRMED','GO_STATIC_IMAGE_READ_TIMEOUT','GO_STATIC_IMAGE_READ_CONNECTION'].includes(error?.code)||phase==='WRITER_INDEX_READ'&&/^GO_STATIC_WRITER_(?:INDEX_(?:ADMISSION|CONTAINER_ATTEST|NATIVE_ARTIFACT_READ|BASELINE_IDENTITY|REPOSITORY_EFFECTS|BINDING_SHARD_INDEX|BINDING_SHARD_READ|SOURCE_FILE_READ|SUPPLEMENT_INDEX|BASELINE_BINDING|FINAL_ATTEST|DELIVERY)|SUPPLEMENT_(?:BASELINE|EVALUATION_READ|CARRIER_READ|IDENTITY|WRITER_AUTHORITY|ARGUMENT_COPIES|EVALUATION_UNITS|CARRIER_UNITS|SOURCE_FILE_UNITS|DEMAND_RECEIPTS|DEMAND_NORMALIZE|DEMAND_VALIDATE|DEMAND_PUBLISHED_INSTANCES|DEMAND_PUBLISHED_ACTUALS|DEMAND_SUMMARY_OUTCOMES|CATALOG))_FAILED$/u.test(error?.code??''))return error;
 // A finite phase code is safe to seal; host command output, source bytes and
 // exception text never cross the adapter's public failure boundary.
 return Object.assign(new Error('Go static evidence phase failed'),{code:`GO_STATIC_${phase}_FAILED`});
};

/** Read a retained immutable image with fixed tools, restoring its exact owned
 * archive when evicted. No application, bootstrap, source build or pull runs. */
export async function launchGoCompilerEvidenceSession({backend,source,image,signal,storagePolicy,baselineEvidence,lifetimeMs=60000,...storageOptions}){
 if(!backend?.run||!path.isAbsolute(source?.cacheDirectory??'')||!/^([a-f0-9]{40}|[a-f0-9]{64})$/u.test(source?.revision??'')||!digest(image))fail('invalid owned static session');
 // The idle reader outlives its owner's bounded read by 30s; the owner closes
 // it explicitly and a timer closes it at the end of its lifetime regardless.
 if(!Number.isSafeInteger(lifetimeMs)||lifetimeMs<1000||lifetimeMs>1800000||lifetimeMs%1000)fail('invalid static reader lifetime');
 const sleep=String(lifetimeMs/1000+30);
 const bounded=boundedBackend(backend),id=randomUUID(),name=`pw-assurance-go-evidence-${id}`;
 let hold,lease,closed,timer,phase='IMAGE_INSPECT';
 const close=()=>closed??=(async()=>{
  clearTimeout(timer);const errors=[];
  // Release the kernel hold even if container cleanup fails: the retained
  // container journal remains authoritative and Docker/image-lease reclamation
  // independently refuses images with container consumers.
  try{await lease?.close();}catch(error){errors.push(error);}
  try{await hold?.release();}catch(error){errors.push(error);}
  if(errors.length)throw Object.assign(new AggregateError(errors,'Static evidence cleanup unconfirmed'),{code:'CLEANUP_UNCONFIRMED'});
  return {kind:'GoCompilerEvidenceCleanup',version:1,id,containerClosed:true,imageHoldReleased:true};
 })();
 try{
  signal?.throwIfAborted();
  let imageInspection;
  try{imageInspection=await readDockerInspect(bounded,['image','inspect',image],{signal,timeout:10000});}
  catch(error){
   if(isMissingDockerImageError(error,image)&&baselineEvidence){
    phase='IMAGE_RESTORE';
    const restored=await restoreGoCompilerEvidenceImage({backend,source,image,baselineEvidence,signal,storagePolicy,...storageOptions});hold=restored.hold;
    phase='IMAGE_INSPECT';
    imageInspection=await readDockerInspect(bounded,['image','inspect',image],{signal,timeout:10000});
   }else{
   const cause=error?.cause;
   // execFile owns this exact 10s timeout. CLI exit codes, absent images,
   // permission errors and malformed image metadata are not retry classified.
   if(!signal?.aborted&&(cause?.code==='ETIMEDOUT'||cause?.killed===true&&cause?.signal==='SIGTERM'&&cause?.code===null))throw Object.assign(new Error('Static image inspection timed out',{cause:error}),{code:'GO_STATIC_IMAGE_READ_TIMEOUT'});
   if(!signal?.aborted&&['ECONNRESET','ECONNREFUSED'].includes(cause?.code))throw Object.assign(new Error('Static image inspection connection failed',{cause:error}),{code:'GO_STATIC_IMAGE_READ_CONNECTION'});
   throw error;
   }
  }
  phase='IMAGE_METADATA';
  const metadata=imageInspection[0];
  if(metadata?.Id!==image||Object.keys(metadata.Config?.Volumes??{}).length)fail('image unavailable or contains implicit volume mounts');
  phase='IMAGE_LEASE';
  hold??=await acquireAssuranceImageLease({backend:bounded,cacheDirectory:source.cacheDirectory,image,ownedImage:false,signal,storagePolicy});
  phase='ENGINE_ID';
  const engineId=await readDockerEngineId(bounded,{signal});
  phase='CONTAINER_LEASE';
  lease=await createAssuranceContainerLease({backend:bounded,source,name,ttlMs:lifetimeMs+60000,engineId});
  signal?.throwIfAborted();
  phase='CONTAINER_CREATE';
  await bounded.run(['create','--name',name,...lease.createArguments,'--label',`dev.worlds.assurance-service=${id}`,'--label',`dev.worlds.revision=${source.revision}`,'--network','none','--read-only','--no-healthcheck','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','128m','--memory-swap','128m','--cpus','1','--pids-limit','32','--user','65534:65534','--entrypoint','/bin/sleep',image,sleep],{signal});
  phase='CONTAINER_START';
  await bounded.run(['start',name],{signal});
  const receipt={kind:'GoCompilerEvidenceSession',version:1,name,image,revision:source.revision,engineId,command:['/bin/sleep',sleep],network:'none',readOnly:true};
  const session={id,receipt,close};
  phase='CONTAINER_ATTEST';
  const inspection=await assertGoObservationArtifactsUnchanged({backend:bounded,session,signal});
  if(!inspection.State?.Running||!/^[a-f0-9]{64}$/u.test(inspection.Id??'')||await readDockerEngineId(bounded,{signal})!==engineId)fail('static reader did not start on its owned engine');
  receipt.containerId=inspection.Id;
  timer=setTimeout(()=>{void close().catch(()=>{});},lifetimeMs);timer.unref();
  return Object.freeze({...session,receipt:Object.freeze(receipt)});
 }catch(error){try{await close();}catch(cleanup){throw Object.assign(new AggregateError([error,cleanup],'Static reader launch and cleanup failed'),{code:'CLEANUP_UNCONFIRMED'});}throw staticPhaseFailure(error,phase,signal);}
}

export function createGoCompilerEvidenceAssuranceAdapter(options={}){
 const observations=new WeakMap();
 return Object.freeze({id:'go-compiler-evidence',staticAcquisitionGeneration:goNativeAcquisitionGeneration,retainedBaselineAdapterId:'http-service',retainedBaselineAdapterIds:['http-service','go-native-evaluation'],inputModes:['go-compiler-evidence'],roles:['observation'],maximumCode:'extracted',maximumFidelity:'real',
  evidenceSupplementBaseline(evidence){const retained=observations.get(evidence);if(!retained)fail('unowned static delivery evidence');return retained.nodeReceiptDigest;},
  async *evidenceSupplements({evidence,baselineEvidence,adapterReference,signal}){
   const retained=observations.get(evidence);if(!retained||assuranceDigest(baselineEvidence)!==retained.baselineEvidenceDigest||adapterReference?.adapterEvidenceDigest!==retained.sealedBaselineEvidenceDigest)fail('publication baseline changed');
   if(retained.catalog){yield {delivery:{version:1,status:'unavailable',reason:'catalog-only-request'}};return;}
   if(!retained.directory){
    if(!retained.unitKeys.length){yield {delivery:{version:1,status:'unavailable',reason:'carrier-unit-unavailable'}};return;}
    for await(const item of prepareGoWriterSupplementPublication({index:retained.index,evidence:baselineEvidence,adapterReference,unitKeys:retained.unitKeys,signal})){
     if(item.delivery&&retained.carrierUnavailable&&item.delivery.status==='complete')yield {delivery:{version:1,status:'partial',reason:'carrier-unit-unavailable'}};
     else yield item;
    }
    return;
   }
   let complete=true;for(let offset=0;offset<retained.unitKeys.length;offset+=32){
    signal?.throwIfAborted();const plan=prepareGoCompilerSupplement(retained.index,{binding:retained.binding,unitKeys:retained.unitKeys.slice(offset,offset+32)});
    if(plan.manifest.outcomes.some(o=>o.status!=='admitted'))complete=false;yield {plan};
   }
   yield {delivery:{version:1,status:complete?'complete':'partial',...(!complete?{reason:'owner-directory-delivery-frontier'}:{})}};
  },
  async execute({source,input,signal,retainedEvidence}){
   if(input?.staticAcquisitionGeneration!==undefined&&assuranceDigest(input.staticAcquisitionGeneration)!==assuranceDigest(goNativeAcquisitionGeneration))throw Object.assign(Error('Writer acquisition implementation generation differs'),{code:'STATIC_ACQUISITION_GENERATION_MISMATCH'});
   const selector=input?.catalog!==undefined?'catalog':input?.compilerUnits!==undefined?'compilerUnits':input?.carrierOwners!==undefined?'carrierOwners':input?.effectRoots!==undefined?'effectRoots':input?.directory!==undefined?'directory':'owners',names=input?.[selector];
   if(!exact(input,['revision','baselineNodeDigest',selector,...(input?.staticAcquisitionGeneration===undefined?[]:['staticAcquisitionGeneration'])])||input.revision!==source?.revision||!digest(input.baselineNodeDigest)||!(selector==='catalog'?input.catalog===true:selector==='carrierOwners'?Boolean(validateGoCarrierDemandInput({baselineNodeDigest:input.baselineNodeDigest,units:names})):selector!=='directory'?Array.isArray(names)&&names.length>0&&names.length<=32&&new Set(names).size===names.length&&names.every(owner=>(selector!=='compilerUnits'||digest(owner))&&typeof owner==='string'&&owner&&Buffer.byteLength(owner)<=2048&&!/[\x00\r\n]/u.test(owner)):exact(input.directory,['offset','pageCount'])&&Number.isSafeInteger(input.directory.offset)&&input.directory.offset>=0&&input.directory.offset%32===0&&Number.isSafeInteger(input.directory.pageCount)&&input.directory.pageCount>=1&&input.directory.pageCount<=256))fail('invalid current source/owner request');
   if(!retainedEvidence?.available||typeof retainedEvidence.readBaseline!=='function')fail('authenticated retained baseline unavailable');
   const timeout=AbortSignal.timeout(60000),readSignal=signal?AbortSignal.any([signal,timeout]):timeout;
   const prior=await retainedEvidence.readBaseline(input.baselineNodeDigest,readSignal),native=prior.evidence?.kind==='GoNativeEvaluationObservation',baseline=native?validateGoNativeCompilerAuthority(validateGoNativeEvaluationObservation(prior.evidence).compilerAuthority):prior.evidence?.compilerCalls;
   if(native&&selector!=='compilerUnits')fail('native predecessor supports explicit compiler units only');
   if(prior.nodeReceiptDigest!==input.baselineNodeDigest||!baseline||baseline.revision!==source.revision||prior.evidence.source!==source.revision||prior.adapterReference?.adapterEvidenceStored!==true||prior.adapterReference.adapterEvidenceDigest!==prior.sealedEvidenceDigest)fail('retained baseline identity');
   // The source catalog belongs to the observed application image; native
   // compiler artifacts to the image they were acquired from, which for a
   // service proof with demand is its separate evidence image.
   const session=await launchGoCompilerEvidenceSession({...options,backend:options.backend,source,image:selector==='catalog'?baseline.image:goCompilerEvidenceReadImage(prior.evidence),baselineEvidence:prior.evidence,signal:readSignal});
   let collected,cleanup;
   if(selector==='catalog'){
    let sourceCatalog;
    try{
     const trace=prior.evidence.sourceTrace;
     if(trace?.image!==baseline.image||trace?.revision!==source.revision)fail('historical trace image/source mismatch');
     await assertGoObservationArtifactsUnchanged({backend:boundedBackend(options.backend),session,signal:readSignal});
     // Build artifacts may intentionally be root-only. This fixed read uses
     // the same immutable, network-none/cap-drop session; no path or command
     // is selected by the caller and no application process is invoked.
     let catalogJson;
     try{catalogJson=await boundedBackend(options.backend).run(['exec','--user','0',session.receipt.name,'cat','/pw-trace-catalog.json'],{signal:readSignal,maxBuffer:MAX_GO_SOURCE_CATALOG_BYTES});}
     catch(error){if(readSignal.aborted)throw readSignal.reason;throw Object.assign(new Error('Owned source catalog read failed',{cause:error}),{code:'GO_SOURCE_CATALOG_READ_FAILED'});}
     await assertGoObservationArtifactsUnchanged({backend:boundedBackend(options.backend),session,signal:readSignal});
     try{sourceCatalog=createGoSourceCatalogEvidence(JSON.parse(catalogJson),trace);}
     catch(error){throw Object.assign(new Error('Owned source catalog identity is invalid',{cause:error}),{code:'GO_SOURCE_CATALOG_INVALID'});}
    }finally{cleanup=await session.close();}
    const output={kind:'GoSourceCatalogDelivery',version:1,baselineNodeDigest:prior.nodeReceiptDigest,catalogDigest:sourceCatalog.catalogDigest,sourceInventoryDigest:sourceCatalog.sourceInventoryDigest,runtimeExecutionObserved:false};
    const evidence={kind:'GoCompilerEvidenceObservation',version:1,observationKind:'static-native-artifact-read',source:source.revision,baselineNodeDigest:prior.nodeReceiptDigest,baselineEvidenceDigest:prior.adapterReference.adapterEvidenceDigest,image:baseline.image,sourceCatalog,artifactRead:{user:'0',path:'/pw-trace-catalog.json',command:['cat','/pw-trace-catalog.json']},session:session.receipt,cleanup,runtimeExecutionObserved:false};
    observations.set(evidence,{catalog:true,nodeReceiptDigest:prior.nodeReceiptDigest,baselineEvidenceDigest:assuranceDigest(prior.evidence),sealedBaselineEvidenceDigest:prior.sealedEvidenceDigest});
    return {status:'passed',traceIds:[],output,outputDigest:assuranceDigest(output),evidence,evidenceDigest:assuranceDigest(evidence)};
   }
   try{collected=await collectGoWriterSupplementIndex({backend:boundedBackend(options.backend),session,baselineEvidence:prior.evidence,owners:input.owners,directory:input.directory,effectRoots:input.effectRoots,compilerUnits:input.compilerUnits,carrierOwners:input.carrierOwners,signal:readSignal});}
   catch(error){throw staticPhaseFailure(error,'WRITER_INDEX_READ',readSignal);}
   finally{cleanup=await session.close();}
   const evidence={kind:'GoCompilerEvidenceObservation',version:1,observationKind:'static-native-artifact-read',source:source.revision,baselineNodeDigest:prior.nodeReceiptDigest,baselineEvidenceDigest:prior.adapterReference.adapterEvidenceDigest,baselineCompilerProjectionDigest:collected.binding.baselineCompilerProjectionDigest,image:baseline.image,acquisition:collected.acquisition,session:session.receipt,cleanup,runtimeExecutionObserved:false};
   observations.set(evidence,{index:collected.index,unitKeys:collected.unitKeys,binding:collected.binding,directory:input.directory!==undefined,carrierUnavailable:input.carrierOwners!==undefined&&collected.acquisition.outcomes.some(outcome=>!outcome.available),nodeReceiptDigest:prior.nodeReceiptDigest,baselineEvidenceDigest:assuranceDigest(prior.evidence),sealedBaselineEvidenceDigest:prior.sealedEvidenceDigest});
   const output=input.carrierOwners?{kind:'GoCarrierUnitDelivery',version:1,baselineNodeDigest:prior.nodeReceiptDigest,requestedUnits:collected.acquisition.requestedUnits,outcomes:collected.acquisition.outcomes,writerSearchComplete:false,runtimeExecutionObserved:false}:input.compilerUnits?{kind:'GoCompilerUnitDelivery',version:1,baselineNodeDigest:prior.nodeReceiptDigest,requestedUnitKeys:collected.acquisition.requestedUnitKeys,outcomes:collected.acquisition.outcomes,writerSearchComplete:false,runtimeExecutionObserved:false}:input.effectRoots?{kind:'GoCompilerEffectRootDelivery',version:1,baselineNodeDigest:prior.nodeReceiptDigest,requestedTargets:collected.acquisition.requestedTargets,outcomes:collected.acquisition.outcomes,writerSearchComplete:false,runtimeExecutionObserved:false}:input.directory?{kind:'GoCompilerOwnerDirectoryDelivery',version:1,baselineNodeDigest:prior.nodeReceiptDigest,directory:collected.acquisition,writerSearchComplete:false,runtimeExecutionObserved:false}:{kind:'GoCompilerEvidenceDelivery',version:1,baselineNodeDigest:prior.nodeReceiptDigest,requestedOwners:collected.acquisition.requestedOwners,outcomes:collected.acquisition.outcomes,writerSearchComplete:false,runtimeExecutionObserved:false};
   return {status:'passed',traceIds:[],output,outputDigest:assuranceDigest(output),evidence,evidenceDigest:assuranceDigest(evidence)};
  }
 });
}
