import {validateGoNativeCompilerAuthority,createGoNativeEvaluationBinding} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {goCompilerEvidenceReadImage} from '@thewrkr/worlds-contracts/go-compiler-evidence-image';
import {readGoCompilerSourceFiles} from '@thewrkr/worlds-worker/go/go-compiler-source-files';
import {goCompilerSourceFileIdentityKey} from '@thewrkr/worlds-contracts/go-compiler-source-file';
import {readGoArgumentCopies} from '@thewrkr/worlds-worker/go/go-argument-copies';
import {planGoWriterEffectReads} from '@thewrkr/worlds-worker/go/go-writer-effect-demand';
import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {compilerWriterAuthorityKey,compilerEvidenceUnitKey,compilerOwnerDirectoryKey,compilerOwnerDirectoryLimits,createCompilerSupplementBaselineValidator} from '@thewrkr/worlds-contracts/compiler-evidence-supplement';
import {assertGoObservationArtifactsUnchanged} from '@thewrkr/worlds-worker/go/go-source-trace';
import {createGoBindingShardReader,createGoBindingShardVerifier,goBindingRequestBytes} from '@thewrkr/worlds-worker/go/go-call-binding-shards';
import {readGoRepositoryEffects} from '@thewrkr/worlds-worker/go/go-repository-effects';
import {indexGoCompilerSupplementUnits,requiredGoCompilerSourceFiles,selectGoCarrierUnitKeys} from '@thewrkr/worlds-worker/go/go-compiler-evidence-supplement';
const hash=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const fail=()=>{throw Error('Static writer acquisition differs from authenticated retained baseline');};
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));

/** Static reads only. The caller owns the already-leased image reader session
 * and authenticates the retained baseline before calling. No application action,
 * source trace or ordinary compiler projection is produced or replaced here. */
export async function collectGoWriterSupplementIndex({backend,session,baselineEvidence,owners,directory,effectRoots,compilerUnits,carrierOwners,signal}){
 let phase='ADMISSION';
 try{
 const native=baselineEvidence?.kind==='GoNativeEvaluationObservation',baselineWire=native?baselineEvidence.compilerAuthority:undefined,baseline=native?validateGoNativeCompilerAuthority(baselineWire):baselineEvidence?.compilerCalls;
 const validNames=names=>Array.isArray(names)&&names.length>0&&names.length<=32&&new Set(names).size===names.length&&names.every(x=>typeof x==='string'&&x&&Buffer.byteLength(x)<=2048&&!/[\x00\r\n]/u.test(x));
 // Native bytes are read from the image the baseline acquired them from: a
 // service proof's separate evidence image, or else the baseline's own image.
 const readImage=goCompilerEvidenceReadImage(baselineEvidence);
 const mode=carrierOwners!==undefined?'carrier-owners':compilerUnits!==undefined?'units':effectRoots!==undefined?'effects':directory!==undefined?'directory':'owners';
 const carrierSelection=mode==='carrier-owners'&&owners===undefined&&directory===undefined&&effectRoots===undefined&&compilerUnits===undefined&&Array.isArray(carrierOwners)&&carrierOwners.length>0&&carrierOwners.length<=32&&new Set(carrierOwners.map(assuranceDigest)).size===carrierOwners.length;
 if(!baseline||!baseline.repositoryEffects||baseline.dependencyInventory?.buildIdentityScope!=='complete-original-source-build-v2'||!(mode==='carrier-owners'?carrierSelection:mode==='units'?owners===undefined&&directory===undefined&&effectRoots===undefined&&Array.isArray(compilerUnits)&&compilerUnits.length>0&&compilerUnits.length<=32&&new Set(compilerUnits).size===compilerUnits.length&&compilerUnits.every(k=>typeof k==='string'&&/^sha256:[a-f0-9]{64}$/.test(k)):mode==='effects'?owners===undefined&&directory===undefined&&validNames(effectRoots):mode==='owners'?validNames(owners):owners===undefined&&directory&&Object.keys(directory).sort().join(',')==='offset,pageCount'&&Number.isSafeInteger(directory.offset)&&directory.offset>=0&&directory.offset%32===0&&Number.isSafeInteger(directory.pageCount)&&directory.pageCount>=1&&directory.pageCount<=256)||session?.receipt?.image!==readImage||session.receipt.revision!==baseline.revision)fail();
 const timeout=AbortSignal.timeout(30000),readSignal=signal?AbortSignal.any([signal,timeout]):timeout;
 readSignal.throwIfAborted();
 phase='CONTAINER_ATTEST';
 const inspection=await assertGoObservationArtifactsUnchanged({backend,session,signal:readSignal});
 if(inspection.Image!==readImage||inspection.Config.Labels?.['dev.worlds.go-source-coordinates']!=='1'||inspection.Config.Labels?.['dev.worlds.go-repository-effects']!=='1')fail();
 phase='NATIVE_ARTIFACT_READ';
 const nativePaths=['/pw-go-compiler-facts.json','/pw-go-dependency-facts.json','/pw-go-repository-effects.json'],raw=[];
 for(const [index,path] of nativePaths.entries()){const limit=index===0?16*1024*1024:8*1024*1024;readSignal.throwIfAborted();const value=await backend.run(['exec',session.receipt.name,'cat',path],{signal:readSignal,maxBuffer:limit,timeout:15000});if(typeof value!=='string'||Buffer.byteLength(value)>limit)fail();raw.push(value);}
 phase='BASELINE_IDENTITY';
 if(hash(raw[0])!==baseline.inventoryDigest||hash(raw[1])!==baseline.dependencyInventory.inventoryDigest||hash(raw[2])!==baseline.repositoryEffects.inventoryDigest)fail();
 const facts=JSON.parse(raw[0]),dependency=JSON.parse(raw[1]),symbols=new Map(facts.symbols.map(s=>[s.id,s]));
 if(facts.version!==4||(owners??[]).some(owner=>!symbols.has(owner)))fail();
 phase='REPOSITORY_EFFECTS';
 const repository=readGoRepositoryEffects(raw[2],{facts,compilerFactsDigest:baseline.inventoryDigest,dependencyRaw:raw[1],policyDigest:baseline.dependencyInventory.effects.policyDigest,adapterDigest:baseline.repositoryEffects.adapterDigest});
 const verify=createGoBindingShardVerifier(facts),members=new Map();
 for(const member of baseline.callBindingShards.loaded){const verified=verify(member);members.set(verified.digest,{digest:verified.digest,json:verified.json});}
 phase='BINDING_SHARD_INDEX';
 const reader=createGoBindingShardReader({facts,signal:readSignal,read:(descriptors,{signal:shardSignal})=>backend.run(['exec',session.receipt.name,'cat',...descriptors.map(d=>'/pw-go-binding-shards/'+d.digest.slice(7)+'.json')],{signal:shardSignal,maxBuffer:descriptors.reduce((n,d)=>n+d.bytes,0)+256,timeout:15000})});
 const selected=[...(owners??[])].sort(compare),targets=[...(effectRoots??(mode==='carrier-owners'?carrierOwners.filter(unit=>unit.source!=='compiler').map(unit=>unit.owner):[]))].sort(compare),effectPlan=['effects','carrier-owners'].includes(mode)&&targets.length?planGoWriterEffectReads({facts,dependency,repository,shards:[...members.values()],targets}):undefined;
 const requestedCopies=mode==='units'&&inspection.Config.Labels['dev.worlds.go-argument-copies']!==undefined?readGoArgumentCopies(facts,inspection.Config.Labels['dev.worlds.go-argument-copies']):undefined;
 const requestedKeys=new Set(compilerUnits??[]);
 const copyOwners=[...new Set((requestedCopies?.witnesses??[]).filter(w=>requestedKeys.has(compilerEvidenceUnitKey('argument-copy','compiler',w))).map(w=>w.owner))];
 const needed=[...new Set([...(effectPlan?.needed??[]),...[...selected,...copyOwners,...(mode==='carrier-owners'?carrierOwners.filter(unit=>unit.source==='compiler').map(unit=>unit.owner):[])].flatMap(owner=>(reader.owners.get(owner)?.shards??[]).map(d=>d.digest))])],missing=needed.filter(digest=>!members.has(digest));
 phase='BINDING_SHARD_READ';
 const result=await reader.load(missing,goBindingRequestBytes,8192);
 for(const [digest,member]of result.loaded)members.set(digest,{digest,json:member.json});
 readSignal.throwIfAborted();
 // These policies belong to the authenticated retained acquisition. A newly
 // compiled analyzer policy must never relabel the unchanged old native bytes.
 const evaluationPolicy=baseline.evaluationProvenance?.policyDigest??facts.evaluationProvenance?.policyDigest;
 // A bounded baseline can omit carrier units while the authenticated native
 // dependency/repository artifacts still contain them. The native reader below
 // requires every present source to carry this same policy digest.
 const carrierPolicy=baseline.carrierFlow?.policyDigest??facts.carrierFlow?.policyDigest??dependency.effects?.carrierFlow?.policyDigest??repository.carrierFlow?.policyDigest;
 phase='SOURCE_FILE_READ';
 const sourceFiles=mode==='units'?await readGoCompilerSourceFiles({backend,session,capability:inspection.Config.Labels['dev.worlds.go-compiler-source-files'],signal:readSignal,requestedUnitKeys:compilerUnits}):undefined;
 const sourceKeys=new Set(mode==='units'?requiredGoCompilerSourceFiles(baseline).map(goCompilerSourceFileIdentityKey):[]);
 const sourceFilesOnly=mode==='units'&&compilerUnits.every(unit=>sourceKeys.has(unit));
 phase='SUPPLEMENT_INDEX';
 const index=indexGoCompilerSupplementUnits({sourceFiles,sourceFilesOnly,baselineWire,authenticatedAcquisition:true,compilerRaw:raw[0],dependencyRaw:raw[1],repositoryRaw:raw[2],baseline,sites:baseline.callBindingShards.loaded.flatMap(s=>JSON.parse(s.json).sites),capabilities:{evaluation:inspection.Config.Labels['dev.worlds.go-evaluation-provenance'],carrier:inspection.Config.Labels['dev.worlds.go-carrier-flow'],argumentCopies:inspection.Config.Labels['dev.worlds.go-argument-copies']},policyDigests:{evaluation:evaluationPolicy,carrier:carrierPolicy},writerAuthority:{shards:[...members.values()],...(directory?{directory:true}:{})}});
 phase='BASELINE_BINDING';
 const binding=native?createGoNativeEvaluationBinding(baselineEvidence,index.identity):{nativeIdentity:index.identity,baselineEvidenceDigest:assuranceDigest(baselineEvidence),baselineCompilerProjectionDigest:assuranceDigest(baseline),image:baseline.image,requestDigest:baseline.requestDigest,traceId:baseline.traceId,sessionId:baseline.sessionId};
 createCompilerSupplementBaselineValidator(baselineEvidence)(binding);
 const outcomes=selected.map(owner=>{const indexed=reader.owners.get(owner),unread=(indexed?.shards??[]).filter(d=>!members.has(d.digest)).map(d=>({digest:d.digest,reason:result.unread.get(d.digest)??'unavailable'}));return {owner,storedShards: indexed?.shards.length??0,unread,nativeOmittedSites:indexed?.omittedSites??facts.calls.filter(c=>c.owner===owner&&c.kind==='direct').length,storedMembersAvailable:unread.length===0,writerSearchComplete:false};});
 phase='FINAL_ATTEST';
 const finalInspection=await assertGoObservationArtifactsUnchanged({backend,session,signal:readSignal});
 if(finalInspection.Id!==inspection.Id||finalInspection.Image!==inspection.Image)fail();

 phase='DELIVERY';
 if(mode==='carrier-owners'){
  const delivery=selectGoCarrierUnitKeys(index,carrierOwners);
  return Object.freeze({index,binding,unitKeys:delivery.unitKeys,acquisition:Object.freeze({kind:'GoStaticCarrierUnitDelivery',version:1,baselineCompilerProjectionDigest:binding.baselineCompilerProjectionDigest,image:baseline.image,readBytes:reader.readBytes,readLimit:goBindingRequestBytes,requestedUnits:carrierOwners.map(unit=>structuredClone(unit)),outcomes:delivery.outcomes,writerSearchComplete:false})});
 }
 if(mode==='units'){
  const requested=[...compilerUnits].sort(compare),catalog=new Map(index.catalog.map(row=>[row.unitKey,row]));
  const outcomes=requested.map(unitKey=>{const row=catalog.get(unitKey);if(row&&!['evaluation','carrier','argument-copy','source-file'].includes(row.family))fail();return {unitKey,available:!!row,family:row?.family??null,source:row?.source??null};});
  return Object.freeze({index,binding,unitKeys:Object.freeze(requested),acquisition:Object.freeze({kind:'GoStaticCompilerUnitDelivery',version:1,baselineCompilerProjectionDigest:binding.baselineCompilerProjectionDigest,image:baseline.image,readBytes:reader.readBytes,readLimit:goBindingRequestBytes,requestedUnitKeys:requested,outcomes,writerSearchComplete:false})});
 }
 if(effectPlan){
  const effectOutcomes=effectPlan.outcomes.map(({shards,...row})=>({...row,unread:shards.filter(digest=>!members.has(digest)).map(digest=>({digest,reason:result.unread.get(digest)??'unavailable'}))}));
  return Object.freeze({index,binding,unitKeys:Object.freeze(targets.map(target=>compilerWriterAuthorityKey('repository-effects',{kind:'GoEffectRootAuthority',version:1,target}))),acquisition:Object.freeze({kind:'GoStaticEffectRootDelivery',version:1,baselineCompilerProjectionDigest:binding.baselineCompilerProjectionDigest,image:baseline.image,readBytes:reader.readBytes,readLimit:goBindingRequestBytes,requestedTargets:targets,outcomes:effectOutcomes,writerSearchComplete:false})});
 }
 if(directory){
  const ids=[...symbols.keys()].sort(compare),directoryDigest=assuranceDigest(ids);
  if(directory.offset>=ids.length)fail();
  const pages=[];let encodedBytes=0;
  for(let offset=directory.offset;offset<ids.length&&pages.length<directory.pageCount;offset+=32){
   const page={kind:'GoCompilerOwnerDirectoryPage',version:1,directoryDigest,totalOwners:ids.length,offset,owners:ids.slice(offset,offset+32)},bytes=Buffer.byteLength(JSON.stringify(page));
   if(encodedBytes+bytes>compilerOwnerDirectoryLimits.maxAcquisitionBytes)break;
   pages.push(page);encodedBytes+=bytes;
  }
  if(!pages.length)fail();
  const nextOffset=directory.offset+pages.reduce((n,p)=>n+p.owners.length,0);
  return Object.freeze({index,binding,unitKeys:Object.freeze(pages.map(compilerOwnerDirectoryKey)),acquisition:Object.freeze({kind:'GoStaticOwnerDirectoryDelivery',version:1,baselineCompilerProjectionDigest:binding.baselineCompilerProjectionDigest,image:baseline.image,directoryDigest,totalOwners:ids.length,pageSize:32,totalPages:Math.ceil(ids.length/32),offset:directory.offset,requestedPageCount:directory.pageCount,selectedPageCount:pages.length,nextOffset:nextOffset<ids.length?nextOffset:null,encodedBytes,byteLimit:compilerOwnerDirectoryLimits.maxAcquisitionBytes,writerSearchComplete:false})});
 }
 const unitKeys=selected.map(owner=>compilerWriterAuthorityKey('compiler',{kind:'GoCompilerOwnerAuthority',version:1,symbol:{id:owner}}));
 readSignal.throwIfAborted();
 return Object.freeze({index,binding,unitKeys:Object.freeze(unitKeys),acquisition:Object.freeze({kind:'GoStaticWriterDelivery',version:1,baselineCompilerProjectionDigest:binding.baselineCompilerProjectionDigest,image:baseline.image,readBytes:reader.readBytes,readLimit:goBindingRequestBytes,requestedOwners:selected,outcomes,writerSearchComplete:false})});
 }catch(error){
  if(signal?.aborted)throw error;
  if(/^GO_STATIC_WRITER_SUPPLEMENT_(?:BASELINE|EVALUATION_READ|CARRIER_READ|IDENTITY|WRITER_AUTHORITY|ARGUMENT_COPIES|EVALUATION_UNITS|CARRIER_UNITS|SOURCE_FILE_UNITS|DEMAND_RECEIPTS|DEMAND_NORMALIZE|DEMAND_VALIDATE|DEMAND_PUBLISHED_INSTANCES|DEMAND_PUBLISHED_ACTUALS|DEMAND_SUMMARY_OUTCOMES|CATALOG)_FAILED$/u.test(error?.code??''))throw error;
  throw Object.assign(new Error('Static writer acquisition phase failed',{cause:error}),{code:`GO_STATIC_WRITER_INDEX_${phase}_FAILED`});
 }
}
