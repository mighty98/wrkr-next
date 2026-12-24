import {executeHttpSourceSet} from '@thewrkr/worlds-worker/service/http-source-set-execution';
import {logStageFailure,transferCompilerFailure} from '@thewrkr/worlds-core/core/compiler-failure-diagnostic';
import {admitServiceBatch,serviceBatchCaseEvidence} from '@thewrkr/worlds-contracts/service-batch';
import {runServiceBatch} from '@thewrkr/worlds-worker/service/service-batch-execution';
import {encodeGoSourceTraceFrames} from '@thewrkr/worlds-contracts/go-source-trace-frames';
import {collectGoApplicationBuildPremise} from '@thewrkr/worlds-worker/go/go-application-build-premise';
import {scheduleGoEvaluationDemand,validateGoEvaluationDemandInput} from '@thewrkr/worlds-worker/go/go-evaluation-demand-scheduling';
import {scheduleGoCarrierDemand,validateGoCarrierDemandInput} from '@thewrkr/worlds-worker/go/go-carrier-demand-scheduling';
import {setTimeout as waitForObservation} from 'node:timers/promises';
import {prepareGoEvaluationSupplementPublication} from '@thewrkr/worlds-worker/go/go-compiler-supplement-publication';
import {loadInitializationPriorSelection,retainInitializationSelection} from '@thewrkr/worlds-worker/go/go-initialization-selection-store';
import {scheduleGoInitializationDemand} from '@thewrkr/worlds-worker/go/go-initialization-demand-scheduling';
import {captureResponseHeaders,matchesResponseHeaders,validateResponseHeaderNames} from '@thewrkr/worlds-contracts/service-response-headers';
import {serviceObservationRequestDigest} from '@thewrkr/worlds-contracts/request-source-execution';
import {redactServiceRequestAuth,serviceAuthorizationHeader,serviceRequestAuthValueNames,validateServiceRequestAuth} from '@thewrkr/worlds-contracts/service-request-auth';
import {snapshotGoCoverage,resetGoCoverageAfterRestart,deriveGoCoverageWindow} from '@thewrkr/worlds-worker/go/go-source-coverage';
import {collectGoRequestTrace,collectGoCompilerCalls} from '@thewrkr/worlds-worker/go/go-source-trace';
import {goServiceEvidenceDemanded,startGoServiceEvidenceImage,readGoServiceEvidence,goCompilerEvidenceImageRecord} from '@thewrkr/worlds-worker/go/go-service-evidence-image';
import {applyGoServiceEvidenceDemand,acquireGoEvidenceWorkbench,goEvidenceWorkbenchEnabled} from '@thewrkr/worlds-worker/go/go-service-evidence-workbench';
import path from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {isDeepStrictEqual} from 'node:util';
import {assuranceDigest as digest} from '@thewrkr/worlds-core/assurance/assurance-intent';
import {materializeRepositoryAssuranceRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {admitNetworkWorld,committedCargoLock} from '@thewrkr/worlds-worker/network/network-world';
import {admitNetworkWorldPlan} from '@thewrkr/worlds-contracts/network-world';
import {moduleTierPeer} from '@thewrkr/worlds-contracts/module-tier';
import {admitModuleTierRun} from '@thewrkr/worlds-worker/module/module-tier-admission';
import {moduleTierRunEvidence,prepareModuleTierGuest} from '@thewrkr/worlds-worker/module/module-tier-runtime';
import {admitStorageWorldForSource,storageAdmissionResolution} from '@thewrkr/worlds-worker/storage/storage-world';
import {ensureOwnedProtocolRuntime} from '@thewrkr/worlds-worker/core/protocol-runtime';
import {executeServiceWorld,validateServiceWorldInput} from '@thewrkr/worlds-worker/service/service-world-execution';
import {createGoCompilerProjectionPages,goCompilerProjectionPageLimits} from '@thewrkr/worlds-contracts/go-compiler-projection-pages';
import {admitOwnerContainerHttp} from '@thewrkr/worlds-contracts/owner-container-http';
import {admitServiceLaunchEnvironment,ownedServiceValueKinds} from '@thewrkr/worlds-contracts/service-launch-environment';
import {executeOwnerContainerHttp} from '@thewrkr/worlds-worker/container/owner-container-http-execution';

// Keep one half of the authenticated compiler transport available for a
// projection that is retrieved directly. Larger projections are delivered as
// sealed pages, independent of incidental response/cleanup envelope size.
const goCompilerInlineProjectionBytes=goCompilerProjectionPageLimits.maxPayloadBytes/2;

/** An HTTP observation of an owned source-bound application. This does not
 * attest instrumentation coverage: consumers must independently require traces. */
export function createRepositoryServiceAssuranceAdapter(options={}) {
  const supplementIndexes=new WeakMap();
  return Object.freeze({id:'http-service',inputModes:['repository-service','repository-service-workflow','repository-service-stateful-workflow'],roles:['trigger','observation'],maximumCode:'executed',maximumFidelity:'real',evidenceRetained:retainInitializationSelection,evidenceSupplements:({evidence,adapterReference,signal})=>evidence.compilerCalls?prepareGoEvaluationSupplementPublication({index:supplementIndexes.get(evidence),evidence,adapterReference,signal}):undefined,async execute({source,input,signal,retainedEvidence,sourceSet,execution}) {
    validate(input,source);
    if(input.httpSourceSet!==undefined)return executeHttpSourceSet({options,source,input,sourceSet,signal,execution,retainedEvidence});
    if(input.entrypointPath!==undefined) assertServiceModuleOwnership(source,input);
    const bytes=execFileSync('git',['-C',source.repository,'show',`${source.revision}:${input.sourcePath}`],{maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});
    const sourceDigest='sha256:'+createHash('sha256').update(bytes).digest('hex');
    if(input.ownerHttp!==undefined)return executeOwnerContainerHttp({options,source,input,signal,sourceDigest});
    // Outbound dependencies: admitted before anything builds, so an invented
    // boundary or unsealed model never reaches a runtime.
    const admittedWorld=input.networkWorld===undefined?undefined:await stage('NETWORK_WORLD_ADMISSION_FAILED',async()=>admitNetworkWorld({source,networkWorld:input.networkWorld,repositoryIntake:options.repositoryIntake,capabilities:options.networkWorld??{}}));
    // Data stores: owned engines admitted against the pinned source, before anything builds.
    const admittedStorage=input.storageWorld===undefined?undefined:await stage('STORAGE_WORLD_ADMISSION_FAILED',async()=>admitStorageWorldForSource({source,storageWorld:input.storageWorld,repositoryIntake:options.repositoryIntake}));
    // The module tier is rediscovered from the service's entry and admitted beside its network and storage worlds before anything builds.
    const moduleTier=input.moduleTier===undefined?undefined:await stage('MODULE_TIER_ADMISSION_FAILED',async()=>admitModuleTierRun({source,entryPath:input.entrypointPath??input.sourcePath,plan:input.moduleTier,repositoryIntake:options.repositoryIntake,
      peers:[...(admittedWorld?[moduleTierPeer('network',admitNetworkWorldPlan(input.networkWorld.plan,input.networkWorld.inventory),input.networkWorld.inventory)]:[]),...(admittedStorage?[moduleTierPeer('storage',admittedStorage.world.admission,admittedStorage.world.inventory)]:[])]}));
    const entrypoint=input.entrypointPath===undefined?null:{path:input.entrypointPath,digest:'sha256:'+createHash('sha256').update(execFileSync('git',['-C',source.repository,'show',`${source.revision}:${input.entrypointPath}`],{maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']})).digest('hex')};
    // A service process world runs the requests against two fresh instances in one admitted world.
    if(input.processWorld!==undefined)return executeServiceWorld({options,source,input,signal,admittedWorld,admittedStorage,moduleTier,sourceDigest,entrypoint});
    const batch=input.batch===undefined?null:admitServiceBatch(input.batch),batchRuns=[];
    const goCoverage=input.goCoverage===true;
    if(options.resolveGoInitializationDemand!==undefined&&typeof options.resolveGoInitializationDemand!=='function')throw Error('Invalid internal initialization demand resolver');
    const initializationSchedule=goCoverage&&!options.resolveGoInitializationDemand?await scheduleGoInitializationDemand({source,input,retainedEvidence,signal}):undefined;
    const initializationDemand=goCoverage&&options.resolveGoInitializationDemand?await options.resolveGoInitializationDemand({source,input,retainedEvidence,signal}):initializationSchedule?.demand;
    const carrierSchedule=goCoverage?await scheduleGoCarrierDemand({source,input,retainedEvidence,signal}):undefined;
    const carrierDemand=carrierSchedule?.demand;
    const evaluationSchedule=goCoverage?await scheduleGoEvaluationDemand({source,input,retainedEvidence,signal}):undefined;
    const evaluationDemand=evaluationSchedule?.demand;
    const materializationScope={...options,source,sourcePath:input.entrypointPath??input.sourcePath,entrypointMode:input.entrypointPath!==undefined,runtimeId:input.runtimeId,...(admittedStorage?{storageWorld:storageAdmissionResolution(admittedStorage)}:{}),...(admittedWorld?{networkWorldAnswers:{hostnames:[...new Set(admittedWorld.routes.map(route=>route.hostname))]}}:{}),denyEgressRuntime:true};
    // Demands never enter the application image: it is one materialization
    // per source. The demand-reading evidence image builds after it, beside
    // the service run; only the compiler-fact read waits for it. (Started any
    // earlier, it could take the one build lane from an uncached application.)
    const splitEvidence=goServiceEvidenceDemanded({goCoverage,initializationDemand,carrierDemand,evaluationDemand});
    const runtime=await stage('SERVICE_MATERIALIZATION_FAILED',()=>materializeRepositoryAssuranceRuntime({...materializationScope,...(input.runtimeAssets?{runtimeAssets:input.runtimeAssets}:{}),goCoverage,...(splitEvidence?{}:{initializationDemand,carrierDemand,evaluationDemand}),...(moduleTier?.build?{moduleTier:moduleTier.build}:{}),signal}));
    // With the workbench enabled, the build is one demand-free workbench per
    // revision (cached after the first proof) and each proof applies its
    // demands in an owned container off the build lane (go-service-evidence-workbench.mjs).
    const workbenchEvidence=splitEvidence&&goEvidenceWorkbenchEnabled();
    const goEvidence=splitEvidence?startGoServiceEvidenceImage({signal,materialize:workbenchEvidence
      ?async evidenceSignal=>{
        const scopeKey=JSON.stringify([source.cacheDirectory,source.repository,source.revision,materializationScope.sourcePath,materializationScope.entrypointMode,materializationScope.runtimeId??null,materializationScope.storageWorld??null,materializationScope.networkWorldAnswers??null,options.buildResources??null]);
        const shared=await stage('SERVICE_MATERIALIZATION_FAILED',()=>acquireGoEvidenceWorkbench(scopeKey,()=>materializeRepositoryAssuranceRuntime({...materializationScope,goCoverage,serviceEvidenceWorkbench:true})));
        // The evidence image is committed on top of the workbench: its runtime holds both until released.
        try{return await stage('GO_EVIDENCE_WORKBENCH_FAILED',()=>applyGoServiceEvidenceDemand({backend:options.backend,source,workbench:shared.runtime,releaseWorkbench:shared.release,demands:{initializationDemand,carrierDemand,evaluationDemand},resources:options.buildResources,storagePolicy:options.storagePolicy,signal:evidenceSignal}));}
        catch(error){await shared.release();throw error;}
      }
      :evidenceSignal=>stage('SERVICE_MATERIALIZATION_FAILED',()=>materializeRepositoryAssuranceRuntime({...materializationScope,goCoverage,serviceEvidenceOnly:true,initializationDemand,carrierDemand,evaluationDemand,signal:evidenceSignal}))}):null;
    try{
    let moduleRun,session,launchSession,stateValues,replicaRun=null;
    // A batch's replica is a fresh, isolated session; it launches and runs beside
    // the primary instead of after it. A failed primary stops it and awaits its cleanup.
    const replicaController=batch?new AbortController():null;
    const settleReplica=async()=>{
      if(!replicaRun)return null;
      replicaController.abort(new Error('The primary service instance stopped'));
      const failure=await replicaRun.then(()=>null,error=>error);
      return failure?.code==='CLEANUP_UNCONFIRMED'?failure:null;
    };
    try {
      moduleRun=moduleTier?await stage('MODULE_TIER_GUEST_FAILED',()=>prepareModuleTierGuest(moduleTier,{source,runtime,options,imageConfig:runtime.imageConfig,backend:options.backend,cacheDirectory:source.cacheDirectory,allowNetwork:options.allowBuildNetwork===true,signal})):undefined;
      const {launchRepositoryServiceSession}=await import('@thewrkr/worlds-worker/repository/repository-service-session');
      stateValues=createOwnedValues(input);
      for(const [name,value] of resolveSourceValues(source,input.sourceValues))stateValues.set(name,value);
      const networkWorld=admittedWorld?{admitted:admittedWorld,simulatorRuntime:await stage('NETWORK_WORLD_RUNTIME_FAILED',()=>ensureOwnedProtocolRuntime({backend:options.backend})),keys:options.networkWorld??{},cargoLock:committedCargoLock(source)}:undefined;
      // A batch's second instance is a fresh session launched exactly like the first.
      // Both sessions share this one materialized runtime. A session's cleanup
      // releases the runtime's image hold, and that hold also keeps the private
      // source-build lineage the primary's Go build premise reads after its
      // requests, so with a concurrent replica each session holds only its own
      // share and the hold goes with the last share released.
      const sessionRuntime=batch?runtimeShares(runtime,2):()=>runtime;
      launchSession=(launchSignal=signal)=>stage('SERVICE_LAUNCH_FAILED',()=>launchRepositoryServiceSession({...options,source,runtime:sessionRuntime(),signal:launchSignal,telemetry:true,networkWorld,...(admittedStorage?{storageWorld:{admitted:admittedStorage}}:{}),...(moduleRun?{moduleTier:moduleRun}:{}),...(input.port===undefined?{}:{port:input.port}),...serviceLaunchControls(input,stateValues)}));
      if(batch){
        const replicaSignal=signal?AbortSignal.any([signal,replicaController.signal]):replicaController.signal;
        // The second instance: a fresh session that replays the reviewed requests, then the same cases. Only cases both agree on are evidence.
        replicaRun=(async()=>{
          const replica=await launchSession(replicaSignal);
          let run,failure,replicaCleanup;
          try{
            const replay=createServiceRequester({session:replica,stateValues,traceparent:`00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`,signal:replicaSignal});
            for(const action of serviceActions(input))await replay(action);
            run=await stage('SERVICE_BATCH_FAILED',()=>runServiceBatch({session:replica,batch,stateValues,expand:expandTemplates,redact:redactOwnedValues,signal:replicaSignal}));
          }catch(error){failure=error;}
          finally{replicaCleanup=await replica.close();}
          if(failure)throw failure;
          return {run,replicaCleanup};
        })();
        replicaRun.catch(()=>{});
      }
      session=await launchSession();
    } catch (preparationError) {
      const replicaFailure=await settleReplica();
      if(replicaFailure)throw Object.assign(new AggregateError([preparationError,replicaFailure],'Service preparation failed and replica cleanup is unconfirmed'),{code:'CLEANUP_UNCONFIRMED'});
      // Session launch can already have released this hold; releaseImage is idempotent.
      try { await runtime.releaseImage?.(); }
      catch (cleanupError) { throw Object.assign(new AggregateError([preparationError,cleanupError],'Service preparation failed and runtime image cleanup is unconfirmed'),{code:'CLEANUP_UNCONFIRMED'}); }
      throw preparationError;
    }
    let result,cleanup,evidence,compilerSupplementIndex;
    try {
    try {
      if(session.stateBinding&&input.workflow?.some(action=>action.kind==='restart')&&input.workflow.at(-1)?.method!=='GET')throw Error('Embedded state proof requires a final read after checkpoint and restart');
      if(!session.stateBinding&&input.workflow?.some(action=>action.kind==='restart'))throw Error('State restart requires an owned embedded state binding');
      const traceId=randomBytes(16).toString('hex');
      const headers=new Headers(input.headers);
      headers.set('accept','application/json');
      headers.set('traceparent',`00-${traceId}-${randomBytes(8).toString('hex')}-01`);
      if(input.body!=null) headers.set('content-type','application/json');
      // A restore starts another process in the same container. Capture the
      // complete prior process before stopping it, and keep independent
      // windows for each process lifetime rather than joining its counters.
      const sourceFiles=goCoverage?execFileSync('git',['-C',source.repository,'ls-tree','-r','--name-only','-z',source.revision],{encoding:'utf8',maxBuffer:32*1024*1024}).split('\0'):null;
      const entry=input.entrypointPath??input.sourcePath;
      const manifest=sourceFiles?.filter(file=>path.posix.basename(file)==='go.mod'&&(path.posix.dirname(file)==='.'||entry.startsWith(path.posix.dirname(file)+'/'))).sort((a,b)=>b.length-a.length)[0];
      if(goCoverage&&!manifest)throw new Error('Go coverage source module unavailable');
      const moduleText=manifest?execFileSync('git',['-C',source.repository,'show',`${source.revision}:${manifest}`],{encoding:'utf8',maxBuffer:1024*1024}):null;
      const moduleName=moduleText?/^module\s+(?:"([^"]+)"|([^\s]+))/m.exec(moduleText):null;
      if(goCoverage&&!moduleName)throw new Error('Go coverage module identity unavailable');
      const requestDigest=goCoverage?serviceObservationRequestDigest(input):null;
      let coverageBefore=goCoverage?await stage('GO_COVERAGE_BEFORE_FAILED',()=>snapshotGoCoverage({backend:options.backend,session,phase:'before',signal})):null;
      const sourceObservationSegments=[];
      let segmentFirstActionIndex=0,sourceExecution,sourceTrace,sourceCatalog;
      const captureSegment=async(lastActionIndex)=>{
        if(!coverageBefore)return;
        const coverageAfter=await stage('GO_COVERAGE_AFTER_FAILED',()=>snapshotGoCoverage({backend:options.backend,session,phase:'after',signal}));
        sourceExecution=deriveGoCoverageWindow({before:coverageBefore,after:coverageAfter,moduleName:moduleName[1]??moduleName[2],moduleDirectory:path.posix.dirname(manifest),sourceFiles,revision:source.revision,image:runtime.image,requestDigest});
        sourceTrace=await stage('GO_REQUEST_TRACE_FAILED',()=>collectGoRequestTrace({backend:options.backend,session,sourceFiles,traceId,requestDigest,compiler:coverageAfter.compiler,signal,onSourceCatalog:value=>{sourceCatalog=value;}}));
        sourceObservationSegments.push({firstActionIndex:segmentFirstActionIndex,lastActionIndex,requestCount:lastActionIndex-segmentFirstActionIndex+1,...(sourceObservationSegments.length?{precedingCheckpointDigest:digest(session.receipt.stateCheckpoints.at(-1))}:{}),sourceExecution,sourceTrace:encodeGoSourceTraceFrames(sourceTrace)});
      };
      const request=createServiceRequester({session,stateValues,traceparent:headers.get('traceparent'),signal});
      const actions=serviceActions(input);
      const outputs=[];for(let index=0;index<actions.length;index++){
        const action=actions[index];
        if(action.kind==='restart'){
          if(goCoverage)await captureSegment(index-1);
          const stateCheckpoint=await stage('SERVICE_STATE_RESTART_FAILED',()=>session.checkpointRestart());
          outputs.push({kind:'restart',stateCheckpoint});
          if(goCoverage){
            sourceObservationSegments.at(-1).followingCheckpointDigest=digest(stateCheckpoint);
            await stage('GO_COVERAGE_RESET_FAILED',()=>resetGoCoverageAfterRestart({backend:options.backend,session,checkpoint:stateCheckpoint,signal}));
            coverageBefore=await stage('GO_COVERAGE_BEFORE_FAILED',()=>snapshotGoCoverage({backend:options.backend,session,phase:'before',signal}));
            segmentFirstActionIndex=index+1;
          }
        }else outputs.push(await request(action));
      }
      const output=input.workflow?{...outputs.at(-1),steps:outputs}:outputs[0];
      let observationWindow;
      if(input.postResponseObservationMs!==undefined){
        const started=performance.now();
        await stage('SERVICE_OBSERVATION_INTERRUPTED',()=>waitForObservation(input.postResponseObservationMs,undefined,{signal}));
        observationWindow={kind:'ServicePostResponseObservation',version:1,requestedMs:input.postResponseObservationMs,elapsedMs:performance.now()-started,completionClaim:false};
      }
      if(goCoverage)await captureSegment(actions.length-1);
      let compilerCalls,initializationReuse,carrierAcquisition,evaluationAcquisition,applicationBuildPremise,evidenceImageBinding,compilerEvidenceImage;
      if(coverageBefore){
        const collectCompilerCalls=readerSession=>collectGoCompilerCalls({backend:options.backend,session:readerSession,sourceTrace,sourcePath:input.sourcePath,signal,initializationDemand,carrierDemand,evaluationDemand,onEvaluationDemandReceipt:receipt=>{evaluationAcquisition=receipt;},onCarrierDemandReceipt:receipt=>{carrierAcquisition=receipt;},onCompilerSupplementIndex:index=>{compilerSupplementIndex=index;},initializationPriorSelectionLoader:async({currentUnits,capabilityVersion},readSignal)=>{const prior=await loadInitializationPriorSelection({source,input,retainedEvidence,currentUnits,capabilityVersion,signal:readSignal});initializationReuse=prior.outcome;return prior.units;}});
        if(goEvidence){const read=await stage('GO_COMPILER_CALLS_FAILED',()=>readGoServiceEvidence({options,source,handle:goEvidence,applicationRuntime:runtime,applicationSession:session,demands:{initializationDemand,carrierDemand,evaluationDemand},signal,collect:collectCompilerCalls}));compilerCalls=read.result;evidenceImageBinding=read.binding;}
        else compilerCalls=await stage('GO_COMPILER_CALLS_FAILED',()=>collectCompilerCalls(session));
        applicationBuildPremise=await stage('GO_APPLICATION_BUILD_PREMISE_FAILED',()=>collectGoApplicationBuildPremise({backend:options.backend,session,runtime,compilerCalls,sourceTrace,sourceExecution,signal}));
        if(evidenceImageBinding)compilerEvidenceImage=await stage('GO_COMPILER_CALLS_FAILED',async()=>goCompilerEvidenceImageRecord({binding:evidenceImageBinding,compilerCalls,applicationBuildPremise,evaluationAcquisition,carrierAcquisition}));
      }
      // A propagated ID is correlation only; no coverage is fabricated from it.
      const telemetry=await stage('SERVICE_TELEMETRY_FAILED',()=>session.collectTrace(traceId,signal));
      const networkWorldEvidence=session.collectNetworkWorld?await stage('NETWORK_WORLD_RECEIPT_FAILED',()=>session.collectNetworkWorld()):undefined;
      const moduleCollected=session.collectModuleTier?await stage('MODULE_TIER_RECEIPT_FAILED',()=>session.collectModuleTier()):undefined;
      const storageWorldEvidence=session.collectStorageWorld?await stage('STORAGE_WORLD_RECEIPT_FAILED',()=>session.collectStorageWorld()):undefined;
      const evidenceBase={telemetry,...(networkWorldEvidence?{networkWorld:networkWorldEvidence}:{}),...(storageWorldEvidence?{storageWorld:storageWorldEvidence}:{}),...(moduleCollected?moduleTierRunEvidence(moduleTier,moduleRun,moduleCollected,{...(networkWorldEvidence?{network:networkWorldEvidence.receipt}:{}),...(storageWorldEvidence?{storage:storageWorldEvidence.receipt}:{})}):{}),...(input.auth===undefined?{}:{requestAuth:redactServiceRequestAuth(input.auth)}),...(applicationBuildPremise?{applicationBuildPremise}:{}),...(carrierSchedule?{carrierScheduling:carrierSchedule.outcome}:{}),...(carrierAcquisition?{carrierAcquisition}:{}),...(evaluationSchedule?{evaluationScheduling:evaluationSchedule.outcome}:{}),...(evaluationAcquisition?{evaluationAcquisition}:{}),...(observationWindow?{observationWindow}:{}),...(initializationSchedule?{initializationScheduling:initializationSchedule.outcome}:{}),...(initializationReuse?{initializationReuse}:{}),...(sourceExecution?{sourceExecution}:{}),...(sourceTrace?{sourceTrace:encodeGoSourceTraceFrames(sourceTrace)}:{}),...(goCoverage?{sourceObservationSegments}:{}),...(sourceCatalog?{sourceCatalog}:{}),source:source.revision,sourcePath:input.sourcePath,sourceDigest,...(entrypoint?{entrypoint}:{}),session:session.receipt,traceId,outputDigest:digest(output)};
      // Keep the compiler projection inline until final cleanup is known. The
      // actual transport decision below must charge every field of the sealed
      // envelope, including cleanup, rather than an earlier approximation.
      evidence={...evidenceBase,...(compilerEvidenceImage?{compilerEvidenceImage}:{}),...(compilerCalls?{compilerCalls}:{})};
      result={status:'passed',traceIds:[traceId],output,outputDigest:digest(output)};
      // Generated cases run only after every observation of the reviewed requests is complete, so they never change it.
      if(batch)batchRuns.push(await stage('SERVICE_BATCH_FAILED',()=>runServiceBatch({session,batch,stateValues,expand:expandTemplates,redact:redactOwnedValues,signal})));
    } finally {cleanup=await session.close();}
    } catch (primaryError) {
      const replicaFailure=await settleReplica();
      if(replicaFailure)throw Object.assign(new AggregateError([primaryError,replicaFailure],'Service proof failed and replica cleanup is unconfirmed'),{code:'CLEANUP_UNCONFIRMED'});
      throw primaryError;
    }
    if(batch){
      const {run,replicaCleanup}=await replicaRun;
      batchRuns.push(run);
      evidence={...evidence,serviceBatch:serviceBatchEvidence(batch,batchRuns),batchReplica:{cleanup:replicaCleanup}};
    }
    evidence={...evidence,cleanup};
    const compilerCalls=evidence.compilerCalls;
    if(compilerCalls&&(Buffer.byteLength(JSON.stringify(compilerCalls))>goCompilerInlineProjectionBytes||Buffer.byteLength(JSON.stringify(evidence))>15*1024*1024)){
      const compilerPages=createGoCompilerProjectionPages(compilerCalls);
      const {compilerCalls:_,...rest}=evidence;
      evidence={...rest,compilerCallsPages:compilerPages.manifest};
      result={...result,evidenceArtifacts:compilerPages.pages};
    }
    if(compilerSupplementIndex)supplementIndexes.set(evidence,compilerSupplementIndex);
    return {...result,evidence,evidenceDigest:digest(evidence)};
    }finally{
      // Aborts an unfinished evidence build and releases its image hold. The
      // archive stays retained in the materialization cache for later readers.
      if(goEvidence)try{await goEvidence.settle();}catch(error){throw Object.assign(new AggregateError([error],'Service evidence image cleanup is unconfirmed'),{code:'CLEANUP_UNCONFIRMED'});}
    }
  }});
}
/** Sends reviewed request actions to one live service session and returns each bounded, redacted response. */
export function createServiceRequester({session,stateValues,traceparent,signal}){
  const values=new Map();
  return async action=>{
    const actionHeaders=new Headers(expandTemplates(action.headers,stateValues));
    // A credential naming an owned value is redacted as sent too, so a response echoing its encoded header does not carry it.
    const authorization=action.auth===undefined?undefined:serviceAuthorizationHeader(action.auth,stateValues),redactions=serviceRequestAuthValueNames(action.auth).length?new Map([...stateValues,['authorization',authorization]]):stateValues;
    if(authorization!==undefined)actionHeaders.set('authorization',authorization);
    if(action.authorizationFrom){const token=values.get(action.authorizationFrom);if(typeof token!=='string'||!token)throw new Error('Service workflow authorization source is unavailable');actionHeaders.set('authorization',`Bearer ${token}`);}
    actionHeaders.set('accept','application/json'); actionHeaders.set('traceparent',traceparent);
    if(action.rawBody!==undefined) actionHeaders.set('content-type',action.rawBody.contentType);
    else if(action.body!=null) actionHeaders.set('content-type','application/json');
    const response=await stage('SERVICE_REQUEST_FAILED',()=>fetch(new URL(action.path,session.baseUrl),{method:action.method,headers:actionHeaders,redirect:'manual',signal:AbortSignal.any([AbortSignal.timeout(15000),...(signal?[signal]:[])]),...(action.method==='GET'?{}:action.rawBody!==undefined?{body:Buffer.from(action.rawBody.dataBase64,'base64')}:action.body==null?{}:{body:JSON.stringify(expandTemplates(action.body,stateValues))})}));
    let length=0; const chunks=[];
    if(response.body) for await(const chunk of response.body) {length+=chunk.length;if(length>1024*1024){await response.body.cancel().catch(()=>{});throw new Error('Service response exceeds evidence limit');}chunks.push(chunk);}
    const text=Buffer.concat(chunks).toString('utf8');let body=null;if(text){try{body=JSON.parse(text);}catch{body=text;}}
    for(const capture of action.capture??[]){const value=jsonPointer(body,capture.pointer);if(typeof value!=='string'||!value)throw new Error('Service workflow capture is unavailable');values.set(capture.name,value);}
    return {status:response.status,body:redactOwnedValues(redactCapturedValues(body,action.capture??[]),redactions),...((action.captureResponseHeaders?.length??0)?{responseHeaders:captureResponseHeaders(response.headers,action.captureResponseHeaders)}:{})};
  };
}
/** The reviewed request actions of a service input: its workflow, or its one request. */
export function serviceActions(input){return input.workflow??[{method:input.method,path:input.path,headers:input.headers,body:input.body,...(input.rawBody===undefined?{}:{rawBody:input.rawBody}),...(input.auth===undefined?{}:{auth:input.auth}),...(input.captureResponseHeaders?{captureResponseHeaders:input.captureResponseHeaders}:{})}];}
export function assertServiceModuleOwnership(source,input) {
  const files=execFileSync('git',['-C',source.repository,'ls-tree','-r','--name-only','-z',source.revision],{encoding:'utf8',maxBuffer:32*1024*1024,stdio:['ignore','pipe','pipe']}).split('\0');
  if(!files.includes(input.sourcePath)||!files.includes(input.entrypointPath))throw new Error('Service source and entrypoint must be committed files');
  const modules=files.filter(file=>path.posix.basename(file)==='go.mod');
  const owner=file=>modules.filter(manifest=>{const root=path.posix.dirname(manifest);return root==='.'||file.startsWith(root+'/');}).sort((a,b)=>b.length-a.length)[0];
  const routeOwner=owner(input.sourcePath),entryOwner=owner(input.entrypointPath);
  if(!routeOwner||routeOwner!==entryOwner) throw new Error('Service source and reviewed entrypoint require the same committed Go module');
}
function validate(input,source) {
  if(input?.ownerHttp!==undefined){
    admitOwnerContainerHttp(input.ownerHttp);
    if(Object.keys(input).sort().join()!=='ownerHttp,revision,runtimeId,sourcePath'
      ||input.revision!==source.revision||typeof input.sourcePath!=='string'
      ||!/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/.test(input.sourcePath)
      ||input.sourcePath.startsWith('/')||input.sourcePath.includes('\\')
      ||input.sourcePath.split('/').some(part=>!part||part==='.'||part==='..')
      ||input.runtimeId!==`container:${input.sourcePath}`)throw new Error('Owner HTTP request requires one pinned Dockerfile target');
    return;
  }
  if(!input||typeof input!=='object'||Object.keys(input).some(key=>!['httpSourceSet','revision','sourcePath','entrypointPath','launchArguments','runtimeId','runtimeAssets','method','path','headers','body','port','goCoverage','workflow','bootstrap','captureResponseHeaders','rawBody','auth','postResponseObservationMs','carrierDemand','evaluationDemand','networkWorld','storageWorld','moduleTier','processWorld','batch','launchEnvironment','sourceValues'].includes(key))) throw new Error('Invalid repository service input');
  // Synthetic proof credentials are typed; a raw Authorization header stays protected below.
  validateServiceRequestAuth(input.auth);
  if(input.workflow!==undefined&&input.auth!==undefined)throw new Error('Workflow request credentials must be reviewed per action');
  if(input.evaluationDemand!==undefined){if(input.goCoverage!==true)throw Error('Evaluation demand requires Go observation');validateGoEvaluationDemandInput(input.evaluationDemand);}
  if(input.carrierDemand!==undefined){if(input.goCoverage!==true)throw Error('Carrier demand requires Go observation');validateGoCarrierDemandInput(input.carrierDemand);}
  validateRequestBody(input);
  if(input.postResponseObservationMs!==undefined&&(!Number.isSafeInteger(input.postResponseObservationMs)||input.postResponseObservationMs<1||input.postResponseObservationMs>10000))throw Error('Invalid bounded post-response observation window');
  validateResponseHeaderNames(input.captureResponseHeaders);
  if(input.workflow!==undefined&&input.captureResponseHeaders!==undefined)throw new Error('Workflow response header capture must be reviewed per action');
  if(input.workflow!==undefined&&input.rawBody!==undefined)throw new Error('Workflow raw request bodies must be reviewed per action');
  if(input.goCoverage!==undefined&&(input.goCoverage!==true||!String(input.sourcePath??'').endsWith('.go')||!String(input.entrypointPath??'').endsWith('.go')))throw new Error('Go coverage requires reviewed Go source and entrypoint paths');
  if(input.entrypointPath!==undefined&&(typeof input.entrypointPath!=='string'||!input.entrypointPath||path.posix.isAbsolute(input.entrypointPath)||input.entrypointPath.split(/[\\/]/).includes('..')||input.entrypointPath.includes('\0')))throw new Error('Invalid reviewed service entrypoint');
  if(input.launchArguments!==undefined&&(!Array.isArray(input.launchArguments)||input.launchArguments.length>64||input.launchArguments.some(value=>typeof value!=='string'||value.includes('\0')||value.length>4096)))throw new Error('Invalid reviewed service launch arguments');
  if(input.runtimeAssets!==undefined&&(!Array.isArray(input.runtimeAssets)||input.runtimeAssets.length<1||input.runtimeAssets.length>64||new Set(input.runtimeAssets).size!==input.runtimeAssets.length||input.runtimeAssets.some(value=>typeof value!=='string'||value.length<1||value.length>1024||value.startsWith('/')||value.includes('\\')||value.includes('\0')||value.split('/').some(segment=>!segment||segment==='.'||segment==='..'||!/^[A-Za-z0-9._-]+$/.test(segment)))))throw new Error('Invalid bounded committed runtime asset selection');
  if(input.port!==undefined&&(!Number.isSafeInteger(input.port)||input.port<1||input.port>65535))throw new Error('Invalid repository service port');
  if(input.revision!==source.revision||typeof input.sourcePath!=='string'||!input.sourcePath||path.posix.isAbsolute(input.sourcePath)||input.sourcePath.split(/[\\/]/).includes('..')||input.sourcePath.includes('\0')) throw new Error('Service requires pinned source revision and path');
  if(!/^(GET|POST|PUT|PATCH|DELETE)$/.test(input.method)||typeof input.path!=='string'||!input.path.startsWith('/')||input.path.startsWith('//')||/[#\\\r\n\0]/.test(input.path)||new URL(input.path,'http://worlds.invalid').origin!=='http://worlds.invalid') throw new Error('Invalid service method or path');
  if(!input.headers||typeof input.headers!=='object'||Array.isArray(input.headers)||Object.entries(input.headers).some(([key,value])=>! /^[a-z0-9-]{1,64}$/i.test(key)||typeof value!=='string'||/[\r\n\0]/.test(value)||/^(authorization|baggage|cookie|host|traceparent|tracestate|x-real-ip)$|^(proxy-|sec-|x-forwarded-)/i.test(key))) throw new Error('Invalid or protected service headers');
  // Owned values are generated inside the session; the plan names them only by exact {{value:name}} placeholder.
  const owned=new Set();
  if(input.bootstrap!==undefined){if(!input.bootstrap||typeof input.bootstrap!=='object'||Array.isArray(input.bootstrap)||Object.keys(input.bootstrap).some(key=>!['values','commands'].includes(key))||!Array.isArray(input.bootstrap.values)||input.bootstrap.values.length<1||input.bootstrap.values.length>8||!Array.isArray(input.bootstrap.commands)||input.bootstrap.commands.length<1||input.bootstrap.commands.length>4)throw new Error('Invalid owned state bootstrap');for(const value of input.bootstrap.values){if(!value||typeof value!=='object'||Object.keys(value).some(key=>key!=='name'&&key!=='kind')||typeof value.name!=='string'||!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value.name)||!ownedServiceValueKinds.includes(value.kind)||owned.has(value.name))throw new Error('Invalid owned state bootstrap value');owned.add(value.name);}}
  // A reviewed launch environment gives the service process generated values (an API key it reads at startup) or literal synthetic configuration.
  if(input.launchEnvironment!==undefined)for(const value of admitServiceLaunchEnvironment(input.launchEnvironment,owned).values)owned.add(value.name);
  if(input.bootstrap!==undefined)for(const command of input.bootstrap.commands){if(!Array.isArray(command)||command.length<1||command.length>64||command.some(argument=>typeof argument!=='string'||argument.length>4096||argument.includes('\0')||!validTemplate(argument,owned)))throw new Error('Invalid owned state bootstrap command');}
  if(input.workflow!==undefined){if(!Array.isArray(input.workflow)||input.workflow.length<1||input.workflow.length>16)throw new Error('Service workflow must contain one to sixteen actions');const names=new Set();for(const action of input.workflow){if(action?.kind==='restart'){if(Object.keys(action).length!==1)throw Error('Invalid owned state restart action');continue;}if(!action||typeof action!=='object'||Array.isArray(action)||Object.keys(action).some(key=>!['method','path','headers','body','capture','authorizationFrom','captureResponseHeaders','rawBody','auth'].includes(key))||action.auth!==undefined&&action.authorizationFrom!==undefined||!/^(GET|POST|PUT|PATCH|DELETE)$/.test(action.method)||typeof action.path!=='string'||!action.path.startsWith('/')||action.path.startsWith('//')||/[#\\\r\n\0]/.test(action.path)||new URL(action.path,'http://worlds.invalid').origin!=='http://worlds.invalid'||!action.headers||typeof action.headers!=='object'||Array.isArray(action.headers)||Object.entries(action.headers).some(([key,value])=>! /^[a-z0-9-]{1,64}$/i.test(key)||typeof value!=='string'||/[\r\n\0]/.test(value)||/^(authorization|baggage|cookie|host|traceparent|tracestate|x-real-ip)$|^(proxy-|sec-|x-forwarded-)/i.test(key))||action.authorizationFrom!==undefined&&(typeof action.authorizationFrom!=='string'||!names.has(action.authorizationFrom)))throw new Error('Invalid service workflow action');validateServiceRequestAuth(action.auth);validateRequestBody(action);validateResponseHeaderNames(action.captureResponseHeaders);if(action.capture!==undefined){if(!Array.isArray(action.capture)||action.capture.length>8)throw new Error('Invalid service workflow capture');for(const capture of action.capture){if(!capture||typeof capture!=='object'||Object.keys(capture).some(key=>key!=='name'&&key!=='pointer')||typeof capture.name!=='string'||!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(capture.name)||typeof capture.pointer!=='string'||!/^\/(?:[^~/]|~[01])*$/.test(capture.pointer)||names.has(capture.name))throw new Error('Invalid service workflow capture');names.add(capture.name);}}}}
  // Committed source values are owned {{value:name}} values too; a name a bootstrap or launch environment declares is refused.
  for(const name of validateSourceValues(input,owned))owned.add(name);
  // A credential header such as x-api-key may carry only a declared generated value; Authorization and Cookie stay protected.
  for(const action of serviceActions(input))if(action.kind!=='restart'&&action.headers&&typeof action.headers==='object'&&Object.values(action.headers).some(value=>typeof value==='string'&&!validTemplate(value,owned)))throw new Error('Service header refers to an undeclared generated value');
  // A typed bearer token or basic password may name an owned value the same way; it is expanded only when the request is sent.
  for(const auth of [...serviceActions(input).map(action=>action.auth),...(Array.isArray(input.batch?.cases)?input.batch.cases.map(item=>item?.request?.auth):[])])if(serviceRequestAuthValueNames(auth).some(name=>!owned.has(name)))throw new Error('Service request credential refers to an undeclared generated value');
  if(input.moduleTier!==undefined&&(!input.moduleTier||typeof input.moduleTier!=='object'||Array.isArray(input.moduleTier)||input.goCoverage===true))throw new Error('A service module tier is one module-tier plan and does not combine with Go coverage observation');
  if(input.batch!==undefined&&input.workflow?.some(action=>action.kind==='restart'))throw new Error('A service batch cannot follow an embedded-state restart');
  const {networkWorld,storageWorld,moduleTier,processWorld,batch,...request}=input;
  if(batch!==undefined&&JSON.stringify(batch).length>256*1024)throw new Error('Service batch exceeds its admission limit');
  if(moduleTier!==undefined&&JSON.stringify(moduleTier).length>1024*1024) throw new Error('Service module tier exceeds its admission limit');
  if(JSON.stringify(request).length>128*1024) throw new Error('Service input exceeds evidence limit');
  if(processWorld!==undefined)validateServiceWorldInput(input);
  if(networkWorld!==undefined&&JSON.stringify(networkWorld).length>4*1024*1024) throw new Error('Service network world exceeds its admission limit');
  if(storageWorld!==undefined&&JSON.stringify(storageWorld).length>4*1024*1024) throw new Error('Service storage world exceeds its admission limit');
}
function validateRequestBody(action){
  if(action.rawBody===undefined)return;
  const raw=action.rawBody;
  if(action.body!=null||action.method==='GET'||!raw||typeof raw!=='object'||Array.isArray(raw)
    ||Object.keys(raw).length!==2||!Object.hasOwn(raw,'contentType')||!Object.hasOwn(raw,'dataBase64')
    ||typeof raw.contentType!=='string'||raw.contentType.length<1||raw.contentType.length>256||!/^[\x20-\x7e]+$/.test(raw.contentType)
    ||typeof raw.dataBase64!=='string'||raw.dataBase64.length>87384)throw Error('Invalid bounded raw service body');
  const bytes=Buffer.from(raw.dataBase64,'base64');
  if(bytes.length>65536||bytes.toString('base64')!==raw.dataBase64)throw Error('Raw service body must use canonical bounded base64');
}
/** Fresh values for every owned name an admitted service input declares: its state bootstrap and launch environment. */
export function createOwnedValues(input){const values=new Map();for(const value of [...(input.bootstrap?.values??[]),...(input.launchEnvironment?.values??[])]){if(value.kind==='email')values.set(value.name,`pw-${randomBytes(12).toString('hex')}@example.invalid`);else if(value.kind==='token')values.set(value.name,randomBytes(32).toString('hex'));else values.set(value.name,randomBytes(32).toString('base64url'));}return values;}
/** The reviewed launch controls of a session, expanded with its owned values. Each digest binds the reviewed placeholders, never a generated value. */
export function serviceLaunchControls(input,values){return {...(input.launchArguments===undefined?{}:{launchArguments:expandTemplates(input.launchArguments,values)}),...(input.bootstrap===undefined?{}:{bootstrap:{commands:input.bootstrap.commands.map(command=>expandTemplates(command,values)),digest:digest({values:input.bootstrap.values,commands:input.bootstrap.commands})}}),...(input.launchEnvironment===undefined?{}:{launchEnvironment:{variables:expandTemplates(input.launchEnvironment.variables,values),digest:digest(input.launchEnvironment)}})};}
/** Fixed values a reviewed case names from committed source, such as a fixture API key: each is a quoted string
 * literal of a pinned file, named by digest so the literal never crosses the proof intent. They join the owned
 * {{value:name}} values of the session, so requests send them and responses redact them like generated values. */
function validateSourceValues(input,declared){
  if(input.sourceValues===undefined)return [];
  const names=new Set(declared),added=[];
  if(!Array.isArray(input.sourceValues)||input.sourceValues.length<1||input.sourceValues.length>4||input.processWorld!==undefined||input.httpSourceSet!==undefined)throw new Error('Invalid committed source values');
  for(const value of input.sourceValues){
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join()!=='name,path,sha256'||typeof value.name!=='string'||!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(value.name)||names.has(value.name)
      ||typeof value.path!=='string'||value.path.length>500||path.posix.isAbsolute(value.path)||value.path.includes('\\')||value.path.includes('\0')||value.path.split('/').some(part=>!part||part==='.'||part==='..')
      ||typeof value.sha256!=='string'||!/^[a-f0-9]{64}$/.test(value.sha256))throw new Error('Invalid committed source value');
    names.add(value.name);added.push(value.name);
  }
  return added;
}
/** Each declared literal, read from its file at the pinned revision; a digest no literal of the file matches is refused. */
export function resolveSourceValues(source,sourceValues){
  const values=new Map();
  for(const value of sourceValues??[]){
    const text=execFileSync('git',['-C',source.repository,'show',`${source.revision}:${value.path}`],{encoding:'utf8',maxBuffer:1024*1024,stdio:['ignore','pipe','pipe']});
    const literal=committedStringLiterals(text).find(item=>createHash('sha256').update(item).digest('hex')===value.sha256);
    if(literal===undefined)throw Object.assign(new Error('Committed source value is not a string literal of its file at this revision'),{code:'SERVICE_SOURCE_VALUE_UNRESOLVED'});
    values.set(value.name,literal);
  }
  return values;
}
/** Quoted string literals as the product plane names them: the bytes between matching quotes on one line, without escapes, printable ASCII. */
export function committedStringLiterals(text){return [...text.matchAll(/'([^'\\\r\n]{1,256})'|"([^"\\\r\n]{1,256})"/g)].map(match=>match[1]??match[2]).filter(item=>/^[\x20-\x7e]+$/.test(item));}
function validTemplate(value,names){const match=/^{{value:([A-Za-z][A-Za-z0-9_.-]{0,63})}}$/.exec(value);return !match||names.has(match[1]);}
export function expandTemplates(value,values){if(typeof value==='string'){const match=/^{{value:([A-Za-z][A-Za-z0-9_.-]{0,63})}}$/.exec(value);if(match){const next=values.get(match[1]);if(typeof next!=='string')throw new Error('Owned state value is unavailable');return next;}return value;}if(Array.isArray(value))return value.map(item=>expandTemplates(item,values));if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,expandTemplates(item,values)]));return value;}
export function redactOwnedValues(value,values){if(!values.size||value===null)return value;if(typeof value==='string'){if([...values.values()].includes(value))return '[redacted]';let redacted=value;for(const owned of values.values())redacted=redacted.replaceAll(owned,'[redacted]');return redacted;}if(Array.isArray(value))return value.map(item=>redactOwnedValues(item,values));if(typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,redactOwnedValues(item,values)]));return value;}
function jsonPointer(value,pointer){let current=value;for(const token of pointer.slice(1).split('/').map(item=>item.replace(/~1/g,'/').replace(/~0/g,'~'))){if(!current||typeof current!=='object'||!Object.hasOwn(current,token))return null;current=current[token];}return current;}
function redactCapturedValues(value,captures){if(!captures.length||!value||typeof value!=='object')return value;const clone=structuredClone(value);for(const capture of captures){const tokens=capture.pointer.slice(1).split('/').map(item=>item.replace(/~1/g,'/').replace(/~0/g,'~'));let parent=clone;for(const token of tokens.slice(0,-1)){if(!parent||typeof parent!=='object'||!Object.hasOwn(parent,token)){parent=null;break;}parent=parent[token];}const last=tokens.at(-1);if(parent&&typeof parent==='object'&&Object.hasOwn(parent,last))delete parent[last];}return clone;}
/** Hands out `count` views of one materialized runtime. Each view's
 * releaseImage releases only that view's share, once; the runtime's own image
 * hold is released with the last share. The runtime itself stays the identity
 * that owns its retained source context. */
export function runtimeShares(runtime,count){
  let open=count,issued=0;
  return ()=>{
    if(++issued>count)throw Error('Runtime shares are exhausted');
    let released;
    return Object.freeze({...runtime,releaseImage:()=>released??=(--open===0?Promise.resolve().then(()=>runtime.releaseImage?.()):Promise.resolve())});
  };
}
export async function stage(code, operation) {
  try { return await operation(); }
  catch (error) {
    if (error?.code) { logStageFailure(code,error); throw error; }
    const wrapped=Object.assign(new Error(code, {cause:error}), {code});
    transferCompilerFailure(error,wrapped);
    logStageFailure(code,error,wrapped);
    throw wrapped;
  }
}
export const serviceMatchAssuranceAdapter=Object.freeze({id:'service-match',roles:['assertion'],maximumCode:'none',maximumFidelity:'simulated',async execute({input,dependencies}) {
  if(typeof input?.actual!=='string'||typeof input?.expected!=='string'||!dependencies.has(input.actual)||!dependencies.has(input.expected)) throw new Error('Service comparison requires direct dependencies');
  const actual=dependencies.get(input.actual),expected=dependencies.get(input.expected);
  if(!actual||!expected||!Number.isInteger(actual.status)||!Number.isInteger(expected.status)||!Object.hasOwn(actual,'body')||!Object.hasOwn(expected,'body')||!['exact','subset','ignore'].includes(expected.match)) throw new Error('Invalid service comparison');
  const headersMatch=matchesResponseHeaders(actual.responseHeaders,expected.responseHeaders);
  const matches=headersMatch&&actual.status===expected.status&&(expected.match==='ignore'||(expected.match==='exact'?isDeepStrictEqual(actual.body,expected.body):subset(actual.body,expected.body)));
  const output={matches,actual,expected}; return {status:matches?'passed':'diverged',output,outputDigest:digest(output),evidenceDigest:digest({adapter:'service-match',output})};
}});
function subset(actual,expected){if(Array.isArray(expected))return Array.isArray(actual)&&expected.length<=actual.length&&expected.every((value,index)=>subset(actual[index],value));if(expected&&typeof expected==='object')return actual&&typeof actual==='object'&&!Array.isArray(actual)&&Object.entries(expected).every(([key,value])=>Object.hasOwn(actual,key)&&subset(actual[key],value));return isDeepStrictEqual(actual,expected);}

/** Both instances' outcomes for each case of an admitted batch, as its evidence. */
export function serviceBatchEvidence(batch,runs){
  return {kind:'WorldsServiceBatchEvidence',version:1,batchDigest:batch.digest,generator:{...batch.generator},
    storageReset:runs.some(run=>run.storageReset==='unsupported')?'unsupported':runs[0].storageReset,
    cases:batch.cases.map((item,index)=>serviceBatchCaseEvidence(item.digest,runs.map(run=>run.outcomes[index])))};
}
