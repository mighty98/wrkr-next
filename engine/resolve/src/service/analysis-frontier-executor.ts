import {markAnalysisPreparationFailure} from './analysis-work-failure.js';
import {mkdir,open,link,unlink} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds';
import {verifyNerveGraphReceipt} from '../runtime/nerve-graph.js';
import {analysisCertification} from './assurance-spine.js';
import type {FrontierOptions,FrontierReference,FrontierWork,FrontierQuantumResult} from './analysis-frontier-jobs.js';
import type {AssuranceAnalysisStore,WorldsDaemonExecutionPort} from './resolve-worlds-executor.js';
import {executePreparedCompilerWriterAcquisition,readPreparedCompilerWriterAcquisition,type PreparedCompilerWriterAcquisition,type CompilerWriterAcquisitionRecovery} from './compiler-writer-acquisition.js';
import {syncDirectory} from '../host-platform.js';

export interface FrontierIdleDecision {outcome:'retry'|'fixedpoint';retryAt?:number}
export interface AnalysisFrontierExecutorOptions {
 directory:string;analyses:AssuranceAnalysisStore;port:WorldsDaemonExecutionPort;key:Uint8Array;
 /** Builds and durably retains an analysis, selecting at most one static request.
  * This callback prepares only; it must never dispatch application or proof work.
  * `admittedFrontierDigest` names the frontier this analysis established by
  * reconciling exactly the evidence it admitted, when nothing overlapped it. */
 prepareAnalysis(work:Readonly<FrontierWork>,signal:AbortSignal):Promise<{reference:FrontierReference;acquisition:PreparedCompilerWriterAcquisition|null;idle?:FrontierIdleDecision;admittedFrontierDigest?:string}>;
 /** Resolves an operator-owned scoped directory, never a path supplied by a client. */
 recoveryFor(reference:PreparedCompilerWriterAcquisition):CompilerWriterAcquisitionRecovery;
 readFrontier:FrontierOptions['readFrontier'];
}
interface Quantum {
 kind:'ResolveStaticFrontierQuantum';version:1;queryDigest:string;
 identity:{frontierDigest:string;implementationGeneration:string;epoch:number};
 reference:FrontierReference;acquisition:PreparedCompilerWriterAcquisition|null;idle?:FrontierIdleDecision;
 /** The frontier the analysis itself reconciled to; `identity` stays the
  * ownership identity the quantum was prepared under. */
 admitted?:{frontierDigest:string};
}
const hashPattern=/^sha256:[a-f0-9]{64}$/u;
function validateIdle(idle:FrontierIdleDecision):void{if(!idle||Object.keys(idle).some(k=>!['outcome','retryAt'].includes(k))||!['retry','fixedpoint'].includes(idle.outcome)||idle.retryAt!==undefined&&(!Number.isSafeInteger(idle.retryAt)||idle.retryAt<0||idle.outcome!=='retry'))throw Error('Invalid deferred frontier decision.');}
const same=(a:unknown,b:unknown)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
/** Small durable references connect the coordinator to the existing authenticated
 * acquisition port. No graph or analysis body is retained in a process cache. */
export function createAnalysisFrontierExecutor(options:AnalysisFrontierExecutorOptions):Pick<FrontierOptions,'prepareQuantum'|'executeQuantum'|'reconcileQuantum'|'cancelQuantum'> {
 async function verifyReference(reference:FrontierReference,work:Readonly<FrontierWork>):Promise<void>{
  if(!reference||Object.keys(reference).sort().join(',')!=='analysisDigest,certification,graphDigest'||!hashPattern.test(reference.analysisDigest)||!/^[a-f0-9]{64}$/u.test(reference.graphDigest)||!['certified','incomplete'].includes(reference.certification))throw Error('Invalid frontier analysis reference.');
  const analysis=await options.analyses.get(reference.analysisDigest);
  if(!analysis||analysis.digest!==reference.analysisDigest||analysis.repositoryId!==work.query.repositoryId||analysis.revision!==work.query.revision||analysis.graphDigest!==reference.graphDigest||reference.certification!==analysisCertification(analysis))throw Error('Frontier analysis reference differs from retained analysis.');
  verifyNerveGraphReceipt(analysis.receipt,analysis.graph,options.key);
 }
 function verifyScope(acquisition:PreparedCompilerWriterAcquisition,work:Readonly<FrontierWork>):void{
  const {tenantId,repositoryId,revision,sourceAccessRef}=work.query;
  if(!same(acquisition.scope,{tenantId,repositoryId,revision,sourceAccessRef}))throw Error('Frontier acquisition differs from its source scope.');
 }
 async function read(work:Readonly<FrontierWork>,signal:AbortSignal):Promise<Quantum>{
  let phase='reconcile-read-identity';
  try{
  if(!work.acquisitionRef||!hashPattern.test(work.acquisitionRef)||!work.acquisitionIdentity)throw Error('Frontier quantum lacks its original durable identity.');
  phase='reconcile-read-file';
  const handle=await open(join(options.directory,work.acquisitionRef.slice(7)+'.json'),'r');let quantum:Quantum;
  try{if((await handle.stat()).size>16384)throw Error('Frontier quantum exceeds reference bound.');signal.throwIfAborted();quantum=JSON.parse(await handle.readFile('utf8')) as Quantum;}finally{await handle.close();}
  phase='reconcile-read-envelope';
  if(!quantum||Object.keys(quantum).sort().join(',')!==['acquisition','identity','kind','queryDigest','reference','version',...(Object.hasOwn(quantum,'idle')?['idle']:[]),...(Object.hasOwn(quantum,'admitted')?['admitted']:[])].sort().join(',')||quantum.admitted!==undefined&&(!quantum.admitted||Object.keys(quantum.admitted).join(',')!=='frontierDigest'||!hashPattern.test(quantum.admitted.frontierDigest))||quantum.kind!=='ResolveStaticFrontierQuantum'||quantum.version!==1||assuranceDigest(quantum)!==work.acquisitionRef||quantum.queryDigest!==assuranceDigest(work.query)||!same(quantum.identity,work.acquisitionIdentity))throw Error('Frontier quantum identity differs from durable ownership.');
  phase='reconcile-read-acquisition';
  if(quantum.acquisition){verifyScope(quantum.acquisition,work);await readPreparedCompilerWriterAcquisition(quantum.acquisition,options.recoveryFor(quantum.acquisition),signal);}
  phase='reconcile-read-idle';
  if(quantum.idle)validateIdle(quantum.idle);
  phase='reconcile-read-analysis-reference';
  await verifyReference(quantum.reference,work);return quantum;
  }catch(error){markAnalysisPreparationFailure(error,phase);throw error;}
 }
 async function result(work:Readonly<FrontierWork>,quantum:Quantum,outcome:FrontierQuantumResult['outcome'],signal:AbortSignal):Promise<FrontierQuantumResult>{
  signal.throwIfAborted();
  // Never stamp an old analysis with a newer frontier. The coordinator reads
  // current identity independently and reruns when evidence changed. The
  // frontier the analysis reconciled to is not newer: it describes exactly
  // the evidence that analysis read.
  return {frontierDigest:quantum.admitted?.frontierDigest??quantum.identity.frontierDigest,implementationGeneration:quantum.identity.implementationGeneration,ownership:'settled',outcome,reference:quantum.reference,...(outcome==='retry'&&quantum.idle?.retryAt!==undefined?{retryAt:quantum.idle.retryAt}:{})};
 }
 async function reconcileQuantum(work:Readonly<FrontierWork>,signal:AbortSignal):ReturnType<FrontierOptions['reconcileQuantum']>{
   let phase='reconcile-quantum-read';
   try{
    const quantum=await read(work,signal);
    if(!quantum.acquisition){phase='reconcile-result';return {state:'settled',result:await result(work,quantum,quantum.idle?.outcome??'retry',signal)};}
    phase='reconcile-recovery-scope';const recovery=options.recoveryFor(quantum.acquisition);
    phase='reconcile-delivery';const delivery=await executePreparedCompilerWriterAcquisition(quantum.acquisition,options.port,options.key,recovery,signal,{allowDispatch:false});
    if(delivery.status==='pending')return {state:'pending'};
    phase='reconcile-result';return {state:'settled',result:await result(work,quantum,delivery.status==='retained'?'progress':'retry',signal)};
   }catch(error){markAnalysisPreparationFailure(error,phase);throw error;}

  }
 return {
  async cancelQuantum(work,signal){
   const quantum=await read(work,signal);
   if(!quantum.acquisition)return;
   const saved=await readPreparedCompilerWriterAcquisition(quantum.acquisition,options.recoveryFor(quantum.acquisition),signal);
   const acknowledgement=await options.port.cancelEvidence(saved.request,signal) as {status?:unknown;executionSettled?:unknown};
   if(!acknowledgement||!['cancelled','not-active','completed'].includes(String(acknowledgement.status)))throw Error('Remote acquisition cancellation was not acknowledged.');
  },
  async prepareQuantum(work,signal){
   signal.throwIfAborted();const prepared=await options.prepareAnalysis(work,signal);await verifyReference(prepared.reference,work);
   if(prepared.acquisition){verifyScope(prepared.acquisition,work);await readPreparedCompilerWriterAcquisition(prepared.acquisition,options.recoveryFor(prepared.acquisition),signal);}
   const quantum:Quantum={kind:'ResolveStaticFrontierQuantum',version:1,queryDigest:assuranceDigest(work.query),identity:{frontierDigest:work.frontierDigest,implementationGeneration:work.implementationGeneration,epoch:work.epoch},reference:prepared.reference,acquisition:prepared.acquisition,...(!prepared.acquisition?{idle:prepared.idle??{outcome:'retry' as const,retryAt:Date.now()+60000}}:{}),...(prepared.admittedFrontierDigest!==undefined?{admitted:{frontierDigest:prepared.admittedFrontierDigest}}:{})};
   if(prepared.admittedFrontierDigest!==undefined&&!hashPattern.test(prepared.admittedFrontierDigest))throw Error('Invalid admitted frontier identity.');
   if(quantum.idle)validateIdle(quantum.idle);
   const raw=canonicalAssuranceJson(quantum);if(Buffer.byteLength(raw)>16384)throw Error('Frontier quantum exceeds reference bound.');
   const acquisitionRef=assuranceDigest(quantum);await mkdir(options.directory,{recursive:true,mode:0o700});
   const file=join(options.directory,acquisitionRef.slice(7)+'.json'),temporary=file+'.'+randomUUID()+'.tmp',handle=await open(temporary,'wx',0o600);
   try{await handle.writeFile(raw);await handle.sync();}finally{await handle.close();}
   try{await link(temporary,file);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}finally{await unlink(temporary);}
   await syncDirectory(options.directory);
   return {acquisitionRef,...(quantum.admitted?{admittedFrontierDigest:quantum.admitted.frontierDigest}:{})};
  },
  async executeQuantum(work,signal){
   const quantum=await read(work,signal);
   if(!quantum.acquisition)return result(work,quantum,quantum.idle?.outcome??'retry',signal);
   const recovery=options.recoveryFor(quantum.acquisition);
   const delivery=await executePreparedCompilerWriterAcquisition(quantum.acquisition,options.port,options.key,recovery,signal, {asyncDispatch:true});
   if(delivery.status==='pending')return {ownership:'pending'};
   // A dispatch response is not an ownership release. Reconcile independently;
   // transport errors or ambiguous remote state leave the exact ref attached.
   const reconciled=await reconcileQuantum(work,signal);
   if(reconciled.state!=='settled'||!reconciled.result)return {ownership:'pending'};
   return reconciled.result;
  },
  reconcileQuantum
 };
}
