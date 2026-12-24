import {mkdir,open,link,unlink} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson,verifyAssuranceProofIntent} from '@thewrkr/worlds';
import {goCompilerSourceFileIdentityKey} from '@thewrkr/worlds/go-compiler-source-file';
import {goCompilerSourceRepairContext,planGoCompilerSourceRepair,validateGoSourceRepairBasis} from '@thewrkr/worlds/go-source-repair';
import type {RecoverNativeSources} from './assurance-spine.js';
import type {WorldsDaemonExecutionPort,PrerequisiteAcquisitionRequest} from './resolve-worlds-executor.js';
import {validateStaticAcquisitionGeneration,type StaticAcquisitionGeneration} from './compiler-writer-acquisition.js';
import {syncDirectory,replaceFile} from '../host-platform.js';
/** Capability absence is deferred compatibility, never permission to invent a graph. */
export function readGoSourcePrerequisiteCapabilities(value:unknown):{supported:boolean;generation?:StaticAcquisitionGeneration}{
 const capabilities=value as {assurance?:{evidencePrerequisites?:{version?:unknown};adapters?:Array<{id?:string;staticAcquisitionGeneration?:unknown}>}}|null;
 if(capabilities?.assurance?.evidencePrerequisites?.version!==1)return {supported:false};
 const generation=capabilities.assurance.adapters?.find(adapter=>adapter.id==='go-native-evaluation')?.staticAcquisitionGeneration;
 return {supported:true,...(generation===undefined?{}:{generation:validateStaticAcquisitionGeneration(generation)})};
}
async function readBounded(path:string,signal:AbortSignal){const file=await open(path,'r');try{const before=await file.stat();if(!before.isFile()||before.size>1048576)throw Error('Prerequisite descriptor exceeds bound.');const bytes=Buffer.alloc(before.size+1);let length=0;while(length<bytes.length){signal.throwIfAborted();const part=await file.read(bytes,length,bytes.length-length,length);if(!part.bytesRead)break;length+=part.bytesRead;}const after=await file.stat();if(length!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw Error('Prerequisite descriptor changed.');return bytes.subarray(0,length).toString('utf8');}finally{await file.close();}}
async function retainExact(path:string,value:unknown,signal:AbortSignal){
 const body=canonicalAssuranceJson(value);if(Buffer.byteLength(body)>1048576)throw Error('Prerequisite descriptor exceeds bound.');
 const temporary=path+'.'+randomUUID()+'.tmp';let file;
 try{file=await open(temporary,'wx',0o600);await file.writeFile(body,{signal});await file.sync();await file.close();file=undefined;
  try{await link(temporary,path);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
  if(await readBounded(path,signal)!==body)throw Error('Retained prerequisite identity differs.');
  await syncDirectory(dirname(path));
 }finally{await file?.close().catch(()=>{});await unlink(temporary).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}
}
/** Durable static prerequisite requests. No graph receipt or product success. */
export function createGoSourcePrerequisiteRecovery(input:{directory:string;port:Pick<WorldsDaemonExecutionPort,'acquirePrerequisite'|'verifyAcquisitionResult'|'retainAcquisitionDerivedEvidence'>;sourceAuthority:(request:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string})=>Promise<PrerequisiteAcquisitionRequest['sourceAuthority']>;reconcile:(identity:{requestId:string;tenantId:string;repositoryId:string},signal?:AbortSignal)=>Promise<unknown>;capabilities:(signal:AbortSignal)=>Promise<{supported:boolean;generation?:StaticAcquisitionGeneration}>;availableSources:(request:Parameters<RecoverNativeSources>[0],files:Parameters<RecoverNativeSources>[2],signal:AbortSignal)=>Promise<number>}):RecoverNativeSources{
 return async(request,baseline,missing,parentSignal)=>{
  const signal=parentSignal?AbortSignal.any([parentSignal,AbortSignal.timeout(120000)]):AbortSignal.timeout(120000);
  if(assuranceDigest(baseline.evidence)!==baseline.evidenceDigest)throw Error('Source prerequisite baseline differs.');
  const allFiles=[...new Map(missing.map(file=>[goCompilerSourceFileIdentityKey(file),file])).values()].sort((a,b)=>Buffer.compare(Buffer.from(goCompilerSourceFileIdentityKey(a)),Buffer.from(goCompilerSourceFileIdentityKey(b))));
  if(!allFiles.length)return false;
  const capabilities=await input.capabilities(signal);if(!capabilities.supported)return false;
  const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision,sourceAccessRef:request.sourceAccessRef},sourceAuthority=await input.sourceAuthority(scope),scopeEpoch={...scope,...(sourceAuthority?{sourceAuthority}:{})},directory=join(input.directory,assuranceDigest(scopeEpoch).slice(7));await mkdir(directory,{recursive:true,mode:0o700});
  const currentGeneration=capabilities.generation,cursorKey=assuranceDigest({baseline:baseline.evidenceDigest,files:allFiles,generation:currentGeneration??null}),cursorPath=join(directory,'page-'+cursorKey.slice(7)+'.json');let offset=0;
  try{const cursor=JSON.parse(await readBounded(cursorPath,signal));if(cursor.key!==cursorKey||!Number.isSafeInteger(cursor.offset)||cursor.offset<0||cursor.offset>=allFiles.length||cursor.offset%32!==0)throw Error('Source prerequisite cursor differs.');offset=cursor.offset;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const sourceFiles=allFiles.slice(offset,offset+32),initialAvailable=await input.availableSources(request,sourceFiles,signal);if(initialAvailable>0)return true;

  const basis=validateGoSourceRepairBasis({kind:'retained-native-prerequisite',version:1,baselineNodeDigest:baseline.nodeReceiptDigest,baselineEvidenceDigest:'adapterEvidenceDigest' in baseline?baseline.adapterEvidenceDigest:baseline.evidenceDigest,sourceRepairDigest:assuranceDigest(sourceFiles),sourceFiles});
  const plan=planGoCompilerSourceRepair(goCompilerSourceRepairContext(baseline.evidence),sourceFiles);
  for(const mode of ['retained','rebuild'] as const){
   if(mode==='rebuild'&&!plan.evaluationDemand)continue;
   const generation=mode==='rebuild'?currentGeneration:undefined;
   if(mode==='rebuild'&&!generation)continue;
   const nodeId=mode==='retained'?'compiler-source-prerequisite':'native-source-prerequisite';
   const body={schemaVersion:2,kind:'qa-evidence-acquisition-intent',acquisitionBasis:basis,revision:request.revision,nodes:[{id:nodeId,role:'observation',driverId:mode==='retained'?'go-compiler-evidence':'go-native-evaluation',component:'compiler-evidence',fidelity:'real',code:'extracted',dependsOn:[],input:{revision:request.revision,baselineNodeDigest:baseline.nodeReceiptDigest,...(mode==='retained'?{compilerUnits:plan.staticUnitKeys}:{evaluationDemand:plan.evaluationDemand,staticAcquisitionGeneration:validateStaticAcquisitionGeneration(generation)})}}]};
   const proofIntent={...body,digest:assuranceDigest(body)};
   // A settled interruption has no usable result and the daemon deliberately
   // will not execute the same request identity again. Advance a bounded,
   // deterministic attempt identity only after observing settled ownership.
   for(let attempt=0;attempt<3;attempt++){
   const requestId='source-prerequisite-'+assuranceDigest({scopeEpoch,proofIntent,recoveryGeneration:2,...(attempt?{attempt}:{})}).slice(7);
   const acquisition:PrerequisiteAcquisitionRequest={schemaVersion:2,requestId,...scope,...(sourceAuthority?{sourceAuthority}:{}),obligationIds:[],proofNodeIds:[nodeId],proofIntent};verifyAssuranceProofIntent(proofIntent,acquisition);
   await retainExact(join(directory,requestId+'.json'),acquisition,signal);
   const marker=join(directory,requestId+'.observed.json');
   let observed=false;try{const value=JSON.parse(await readBounded(marker,signal));if(value.requestDigest!==assuranceDigest(acquisition)||value.authority!=='scheduling-only')throw Error('Prerequisite scheduling marker differs.');observed=true;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
   const identity={requestId,tenantId:scope.tenantId,repositoryId:scope.repositoryId};
   if(canonicalAssuranceJson(await input.sourceAuthority(scope)??null)!==canonicalAssuranceJson(sourceAuthority??null))throw Error('Prerequisite source-grant epoch changed before recovery.');
   let remote=await input.reconcile(identity,signal) as {status?:string;executionSettled?:boolean;result?:unknown},result;
   if(remote.status==='completed'&&remote.executionSettled===true&&remote.result)result=await input.port.verifyAcquisitionResult(remote.result,acquisition,signal);
   else if(remote.status==='absent'){
    try{result=await input.port.acquirePrerequisite(acquisition,signal);}catch(error){if((error as {status?:number}).status!==409)throw error;remote=await input.reconcile(identity,signal) as typeof remote;if(remote.status==='completed'&&remote.executionSettled===true&&remote.result)result=await input.port.verifyAcquisitionResult(remote.result,acquisition,signal);else return false;}
   }else if(remote.executionSettled===false)return false;
   else if((remote.status==='cancelled'||remote.status==='interrupted')&&remote.executionSettled===true)continue;
   else throw Error('Invalid prerequisite recovery state.');
   if(canonicalAssuranceJson(await input.sourceAuthority(scope)??null)!==canonicalAssuranceJson(sourceAuthority??null))throw Error('Prerequisite source-grant epoch changed before retained evidence admission.');
   result=await input.port.retainAcquisitionDerivedEvidence(acquisition,result,signal);
   if(result.nodes?.some(node=>node.retainedEvidence?.compilerSupplements?.indexStatus==='pending'))return false;
   if(!observed){await retainExact(marker,{authority:'scheduling-only',requestDigest:assuranceDigest(acquisition),resultDigest:result.evidenceDigest},signal);await syncDirectory(directory);

   }
   if(await input.availableSources(request,sourceFiles,signal)>initialAvailable)return true;
   }
  }
  const nextOffset=offset+32<allFiles.length?offset+32:0,temporary=cursorPath+'.'+randomUUID()+'.tmp';
  try{await retainExact(temporary,{key:cursorKey,offset:nextOffset},signal);await replaceFile(temporary,cursorPath);await syncDirectory(directory);}finally{await unlink(temporary).catch(()=>{});}
  return false;
 };
}
