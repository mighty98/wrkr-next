import {goNativeAcquisitionGeneration} from '@thewrkr/worlds-worker/go/go-native-acquisition-generation';
import {retainNativeEvaluationSelection} from '@thewrkr/worlds-worker/go/go-native-evaluation-selection';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
import {validateGoNativeEvaluationObservation,validateGoNativeEvaluationInput} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {materializeRepositoryAssuranceRuntime,consumeRetainedRepositoryRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {launchGoCompilerEvidenceSession} from '@thewrkr/worlds-worker/go/go-compiler-evidence-assurance-adapter';
import {scheduleGoEvaluationDemand} from '@thewrkr/worlds-worker/go/go-evaluation-demand-scheduling';
import {collectGoNativeEvaluationAuthority} from '@thewrkr/worlds-worker/go/go-native-evaluation-acquisition';
import {prepareGoEvaluationSupplementPublication} from '@thewrkr/worlds-worker/go/go-compiler-supplement-publication';
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const fail=message=>{throw Error(`Native evaluation acquisition: ${message}`);};
/** A source-build observation. The only launched workload is the fixed idle
 * reader; no application branch, bootstrap, HTTP request, trace or coverage. */
export function createGoNativeEvaluationAssuranceAdapter(options={}){
 const indexes=new WeakMap();
 return Object.freeze({id:'go-native-evaluation',staticAcquisitionGeneration:goNativeAcquisitionGeneration,retainedBaselineAdapterIds:['http-service','go-native-evaluation'],inputModes:['go-native-evaluation'],roles:['observation'],maximumCode:'extracted',maximumFidelity:'real',evidenceRetained:retainNativeEvaluationSelection,
  async *evidenceSupplements({evidence,adapterReference,signal}){
   const index=indexes.get(evidence);if(!index||adapterReference?.adapterEvidenceDigest!==assuranceDigest(evidence))fail('unowned publication');
   yield* prepareGoEvaluationSupplementPublication({index,evidence,adapterReference,signal});
  },
  async execute({source,input,signal,retainedEvidence}){
   validateGoNativeEvaluationInput(input);
   if(input.staticAcquisitionGeneration!==undefined&&assuranceDigest(input.staticAcquisitionGeneration)!==assuranceDigest(goNativeAcquisitionGeneration))throw Object.assign(Error('Native acquisition implementation generation differs'),{code:'STATIC_ACQUISITION_GENERATION_MISMATCH'});
   if(!exact(input,['revision','baselineNodeDigest','evaluationDemand',...(input.staticAcquisitionGeneration===undefined?[]:['staticAcquisitionGeneration'])])||input.revision!==source?.revision||!/^sha256:[a-f0-9]{64}$/u.test(input.baselineNodeDigest??'')||!exact(input.evaluationDemand,['actuals','summaries',...(input.evaluationDemand?.version===3?['version']:[])]))fail('invalid bounded request');
   if(!retainedEvidence?.available||typeof retainedEvidence.readBaseline!=='function')fail('authenticated baseline unavailable');
   const prior=await retainedEvidence.readBaseline(input.baselineNodeDigest,signal),e=prior.evidence;
   if(prior.nodeReceiptDigest!==input.baselineNodeDigest||prior.adapterReference?.adapterEvidenceStored!==true||prior.adapterReference.adapterEvidenceDigest!==prior.sealedEvidenceDigest||e.source!==source.revision||typeof e.sourcePath!=='string')fail('nomination lineage differs');
   const entrypoint=e.entrypoint??null,sourceInput={sourcePath:e.sourcePath,...(entrypoint?{entrypointPath:entrypoint.path}:{}),evaluationDemand:{baselineNodeDigest:input.baselineNodeDigest,...input.evaluationDemand}};
   const {demand}=await scheduleGoEvaluationDemand({source,input:sourceInput,retainedEvidence,signal});
   if(!demand||![2,3].includes(demand.request.version))fail('bounded native demand unavailable');
   let runtime,session,collected,cleanup,owned;
   try{
    runtime=await materializeRepositoryAssuranceRuntime({...options,source,sourcePath:entrypoint?.path??e.sourcePath,entrypointMode:entrypoint!==null,goCoverage:true,nativeEvaluationOnly:true,evaluationDemand:demand,signal});
    owned=consumeRetainedRepositoryRuntime(runtime);
    const selection=runtime.materialized?.materialization?.runtimeSelection;
    if(!exact(selection,['purpose','applicationBuilt','applicationExecuted','evaluationDemandDigest'])||selection.purpose!=='go-native-evaluation'||selection.applicationBuilt!==false||selection.applicationExecuted!==false||selection.evaluationDemandDigest!==demand.digest||owned.imageConfig?.Labels?.['dev.worlds.native-only']!=='go-evaluation-v1')fail('materialization purpose differs');
    session=await launchGoCompilerEvidenceSession({...options,source,image:runtime.image,signal});
    collected=await collectGoNativeEvaluationAuthority({backend:options.backend,session,demand,signal});
    // Keep both source/materialization ownership and the reader hold through
    // the complete native read. Cleanup is authoritative before publication.
    cleanup=await session.close();
    const current=consumeRetainedRepositoryRuntime(runtime);if(assuranceDigest(current)!==assuranceDigest(owned))fail('materialization ownership changed');
   }finally{
    const errors=[];try{if(session&&!cleanup)cleanup=await session.close();}catch(error){errors.push(error);}
    try{await runtime?.releaseImage();}catch(error){errors.push(error);}
    if(errors.length)throw Object.assign(new AggregateError(errors,'Native acquisition cleanup unconfirmed'),{code:'CLEANUP_UNCONFIRMED'});
   }
   const evidence=validateGoNativeEvaluationObservation({kind:'GoNativeEvaluationObservation',version:1,observationKind:'static-native-acquisition',source:source.revision,sourcePath:e.sourcePath,entrypoint,nomination:{nodeReceiptDigest:prior.nodeReceiptDigest,adapterEvidenceDigest:prior.adapterReference.adapterEvidenceDigest},image:owned.image,executionCapsule:owned.capsule,executionCapsuleJson:JSON.stringify(owned.capsule),sourceBuildReceipt:owned.sourceBuildReceipt,materialization:{purpose:'go-native-evaluation',applicationBuilt:false,applicationExecuted:false,evaluationDemandDigest:demand.digest,recipeDigest:owned.sourceBuildReceipt.dockerfileDigest},nativeIdentity:collected.index.identity,compilerAuthority:collected.authorityWire,evaluationAcquisition:collected.evaluationAcquisition,session:session.receipt,cleanup,runtimeExecutionObserved:false,causalCompleteness:false,...(collected.buildInputs?{buildInputs:collected.buildInputs}:{})});
   if(Buffer.byteLength(canonicalAssuranceJson(evidence))>16777216)fail('observation exceeds existing evidence envelope bound');
   indexes.set(evidence,collected.index);
   const output={kind:'GoNativeEvaluationDelivery',version:1,image:owned.image,requestDigest:demand.digest,nativeInventories:collected.evaluationAcquisition.nativeInventories,runtimeExecutionObserved:false,causalCompleteness:false};
   return {status:'passed',traceIds:[],output,outputDigest:assuranceDigest(output),evidence,evidenceDigest:assuranceDigest(evidence)};
  }
 });
}
