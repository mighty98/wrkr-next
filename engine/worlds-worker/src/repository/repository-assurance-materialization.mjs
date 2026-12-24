import {materializeRepositoryJvmRuntime} from '@thewrkr/worlds-worker/repository/repository-jvm-materialization';
import {collectRustWorkspaceMetadata} from '@thewrkr/worlds-worker/rust/rust-workspace-metadata';
import {createAssuranceSourceLease} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
import {acquireAssuranceImageLease} from '@thewrkr/worlds-worker/assurance/assurance-image-lease';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {retainPrivateBuildDiagnostic} from '@thewrkr/worlds-worker/core/private-build-diagnostic';
import {MaterializationCache} from '@thewrkr/worlds-store/core/materialization-cache';
import {restoreSourceBuildImage} from '@thewrkr/worlds-worker/build/source-build-artifact';
import {validateGoDockerfileOverlayInjection} from '@thewrkr/worlds-worker/go/go-process-control';
// Bounded worker-local discovery reuse. Immutable Git IDs make results reusable
// across scenarios; no customer paths or source bytes enter a global disk cache.
const discoveries = new Map();
const ownedRuntimeContexts = new WeakMap();
export function consumeRetainedRepositoryRuntime(runtime) {
 const evidence=ownedRuntimeContexts.get(runtime);if(!evidence)throw Error("Retained source context needs a live owned repository runtime");return structuredClone(evidence);
}

/** A runtime whose image an owned step derived from a live owned runtime: the
 * same source capsule and source-build receipt, another image and selection.
 * Only a Go service evidence workbench derives one (its demand applied in an
 * owned container, then committed). Releasing it releases `release` only; the
 * workbench keeps its own hold. */
export function deriveRetainedRepositoryRuntime(base,{image,imageConfig,runtimeSelection,release}){
 const evidence=ownedRuntimeContexts.get(base);
 if(!evidence||base.materialized?.materialization?.runtimeSelection?.purpose!=='go-service-evidence-workbench'||runtimeSelection?.purpose!=='go-service-evidence'||!/^sha256:[a-f0-9]{64}$/.test(image??'')||image===base.image||typeof release!=='function')throw Error('Only a live Go evidence workbench derives a demand-applied runtime');
 const materialized=Object.freeze({...base.materialized,materialization:Object.freeze({...base.materialized.materialization,runtimeSelection})});
 let result,releasing;
 result=Object.freeze({materialized,capsule:base.capsule,image,imageConfig,rustNativeSelection:null,rustWorkspaceObservation:undefined,rustWorkspaceObservationUnavailable:undefined,goProcessControl:null,releaseImage:()=>releasing??=(async()=>{ownedRuntimeContexts.delete(result);await release();})()});
 ownedRuntimeContexts.set(result,structuredClone({...evidence,image,imageConfig}));
 return result;
}

async function discover(source, compileRepositoryDiscovery, signal) {
  const key = `${source.repository}\0${source.revision}`;
  if (discoveries.has(key)) return discoveries.get(key);
  const result = await compileRepositoryDiscovery({repository: source.repository, commit: source.revision, signal});
  if (discoveries.size >= 4) discoveries.delete(discoveries.keys().next().value);
  discoveries.set(key, result); return result;
}

export function resolveRepositoryBuildStorageOptions({storagePolicy,scheduler,schedulerOwner,worldRuntime,buildResources}) {
  if(storagePolicy){const runtime=typeof worldRuntime==='function'?worldRuntime():worldRuntime;scheduler??=runtime?.scheduler;schedulerOwner??=runtime?.schedulerOwner&&'assurance-build:'+runtime.schedulerOwner;if(!buildResources||!scheduler||!schedulerOwner)throw Error('Configured storage admission requires the shared runtime scheduler and bounded build resources');}
  return {storagePolicy,scheduler,schedulerOwner};
}
export async function materializeRepositoryAssuranceRuntime({source, repositoryIntake, backend, runtimeId, rustTarget, jvmTarget, sourcePath, moduleMode=false, scriptMode=false, entrypointMode=false, networkWorldAnswers, moduleInvocation, pythonDependencyProfile, goCoverage=false, goProcessControl=false, nativeEvaluationOnly=false, serviceEvidenceOnly=false, serviceEvidenceWorkbench=false, initializationDemand,carrierDemand,evaluationDemand,runtimeAssets, storageWorld, moduleTier, denyEgressRuntime=false, signal, allowBuildNetwork=false, buildResources, storagePolicy, scheduler, schedulerOwner, worldRuntime, sourceImageArtifactMaxBytes=backend?.maxArchiveBytes ?? 8*1024**3, materializationWaitMs=1800000}) {
  if(typeof goProcessControl!=='boolean'||goProcessControl&&(moduleMode||goCoverage||nativeEvaluationOnly))throw Error('The Go process control guest builds only a plain program for a process or service world');
  if(typeof nativeEvaluationOnly!=='boolean'||nativeEvaluationOnly&&(!goCoverage||!evaluationDemand||moduleMode||scriptMode||rustTarget||jvmTarget||pythonDependencyProfile||carrierDemand||initializationDemand))throw Error('Invalid native-only evaluation materialization');
  if(typeof serviceEvidenceWorkbench!=='boolean'||serviceEvidenceWorkbench&&(serviceEvidenceOnly||nativeEvaluationOnly||!goCoverage||initializationDemand!==undefined||carrierDemand!==undefined||evaluationDemand!==undefined||moduleMode||scriptMode||rustTarget||jvmTarget||pythonDependencyProfile||moduleTier!==undefined||runtimeAssets!==undefined))throw Error('Invalid service evidence workbench materialization');
  if(typeof serviceEvidenceOnly!=='boolean'||serviceEvidenceOnly&&(nativeEvaluationOnly||!goCoverage||initializationDemand===undefined&&carrierDemand===undefined&&evaluationDemand===undefined||moduleMode||scriptMode||rustTarget||jvmTarget||pythonDependencyProfile||moduleTier!==undefined||runtimeAssets!==undefined))throw Error('Invalid service evidence materialization');
  ({scheduler,schedulerOwner}=resolveRepositoryBuildStorageOptions({storagePolicy,scheduler,schedulerOwner,worldRuntime,buildResources}));
  const {compileRepositoryDiscovery,deriveDockerfileTargetAdmissions,deriveAutonomousAdmission,materializeRepositoryCapsule}=repositoryIntake;
  if (![compileRepositoryDiscovery,deriveDockerfileTargetAdmissions,deriveAutonomousAdmission,materializeRepositoryCapsule].every(value=>typeof value==='function') || typeof backend?.run!=='function') throw new Error('Repository materialization requires owned intake and OCI capabilities');
  if (!Number.isSafeInteger(sourceImageArtifactMaxBytes)||sourceImageArtifactMaxBytes<1||sourceImageArtifactMaxBytes>8*1024**3||!Number.isSafeInteger(materializationWaitMs)||materializationWaitMs<1) throw new Error('Invalid repository materialization policy');
  if(jvmTarget){
    if(rustTarget||sourcePath||moduleMode||scriptMode||entrypointMode||runtimeId!==undefined||moduleInvocation||pythonDependencyProfile||goCoverage||initializationDemand!==undefined||carrierDemand!==undefined||evaluationDemand!==undefined)throw Error('JVM library target cannot combine with another runtime mode');
    return materializeRepositoryJvmRuntime({source,jvmTarget,backend,allowBuildNetwork,buildResources,storagePolicy,scheduler,schedulerOwner,sourceImageArtifactMaxBytes,signal});
  }
  const input={runtimeId};
  let runtimeStage;
    const discovery = await discover(source, compileRepositoryDiscovery, signal);
    let dockerTargets;
    const availableDockerTargets = () => {
      if (dockerTargets) return dockerTargets;
      try { dockerTargets = deriveDockerfileTargetAdmissions(discovery); }
      catch (error) {
        if (error?.code !== 'DOCKERFILE_TARGET_UNAVAILABLE') throw error;
        dockerTargets = [];
      }
      return dockerTargets;
    };
    let moduleAdmission;
    if(moduleMode&&!input.runtimeId&&repositoryIntake.deriveRepositoryModuleAdmission){
      try{moduleAdmission=repositoryIntake.deriveRepositoryModuleAdmission(discovery,{repository:source.repository,sourcePath,boundaryBindings:moduleInvocation?.boundaryBindings??[]});}
      catch(error){if(!['MODULE_BUILD_CLOSURE_UNRESOLVED','MODULE_OWNER_UNRESOLVED','MODULE_RUNTIME_UNRESOLVED'].includes(error?.code))throw error;}
    }
    if (Boolean(sourcePath) && !input.runtimeId && !entrypointMode && !moduleAdmission) {
      const targets = availableDockerTargets().filter(item => { const dir = path.posix.dirname(item.target.dockerfile); return dir === '.' || sourcePath.startsWith(dir + '/'); }).sort((a,b) => b.target.dockerfile.length - a.target.dockerfile.length);
      if (targets.length && (targets.length === 1 || path.posix.dirname(targets[0].target.dockerfile) !== path.posix.dirname(targets[1].target.dockerfile))) input.runtimeId = targets[0].target.runtimeId;
    }
    if(rustTarget&&(moduleMode||scriptMode||entrypointMode))throw Error('Rust target cannot combine with another invocation mode');
    const rustAdmission=rustTarget?repositoryIntake.deriveRustWorkspaceAdmission(discovery,{repository:source.repository,target:rustTarget,runtimeId}):null;
    const admission = rustAdmission ?? moduleAdmission ?? (entrypointMode && repositoryIntake.deriveSourceEntrypointAdmission
      ? repositoryIntake.deriveSourceEntrypointAdmission(discovery,{sourcePath,runtimeId:input.runtimeId,...(storageWorld?{storageWorld}:{}),...(networkWorldAnswers?{networkWorldAnswers}:{})})
      : input.runtimeId?.startsWith('container:')
        ? availableDockerTargets().find(item => item.target.runtimeId === input.runtimeId)
      : scriptMode && repositoryIntake.deriveRepositoryScriptAdmission
        ? repositoryIntake.deriveRepositoryScriptAdmission(discovery,{sourcePath,runtimeId:input.runtimeId,...(storageWorld?{storageWorld}:{})})
        : deriveAutonomousAdmission(discovery, {denyEgressRuntime, ...(storageWorld ? {storageWorld} : {}), ...(networkWorldAnswers ? {networkWorldAnswers} : {})}));
    if (!admission || (input.runtimeId && admission.declaration.runtimeId !== input.runtimeId)) throw new Error('Requested runtime does not name an admitted pinned repository target');
    if (moduleMode && admission.target?.dockerfile) {
      const dockerfile = execFileSync('git', ['-C', source.repository, 'show', `${source.revision}:${admission.target.dockerfile}`], { encoding: 'utf8', maxBuffer: 128 * 1024 });
      const stages = [...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+([A-Za-z0-9_-]+)\s*$/gim)];
      const candidates = stages.filter((entry,index) => [...dockerfile.slice(entry.index, stages[index + 1]?.index).matchAll(/\b(?:npm|pnpm|yarn)\b[^\n]*(?:install|ci)\b[^\n]*/g)].some(match => !/(?:^|\s)(?:-g|--global)(?:\s|$)/.test(match[0])));
      if (candidates.length === 1) runtimeStage = candidates[0][1];
      else if (candidates.length > 1) throw new Error('Multiple dependency-bearing Dockerfile stages require an unambiguous runtime selection');
    }
    const name = `pw-assurance-materialize-${randomUUID()}`;
    // Reuse the journal-before-allocation lifecycle used by other runtimes.
    // A killed caller must leave a recoverable owner even before mkdir returns.
    const stagingLease=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});
    const stagingParent=stagingLease.directory;
    let imageHold;
    const retainLaunchImage=async({image,ownedTags=[],ownedImage})=>{let next;try{next=await acquireAssuranceImageLease({backend,cacheDirectory:source.cacheDirectory,image,ownedTags,ownedImage,storagePolicy,signal});const prior=imageHold;await prior?.release();imageHold=next;return {retained:true,async release(){await next.release();if(imageHold===next)imageHold=undefined;}};}catch(error){await next?.release();throw Object.assign(new Error(`Launch image ownership could not be retained: ${String(error?.message??error).replace(/[\x00-\x1f\x7f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,300)}`,{cause:error}),{code:'LAUNCH_IMAGE_LEASE_FAILED'});}};
    try {
      if (buildResources) fs.mkdirSync(path.join(source.cacheDirectory, 'build-receipts'), {recursive: true, mode: 0o700});
      const rustNativeSelection=rustAdmission?await collectRustWorkspaceMetadata({source,selection:rustAdmission.selection,backend,stagingDirectory:stagingParent,allowBuildNetwork,storagePolicy,scheduler,schedulerOwner,signal}):null;
      const materializationInput = { imageLeaseCacheDirectory:source.cacheDirectory, storagePolicy,scheduler,schedulerOwner, ...(rustAdmission?{rustAdmission,rustNativeSelection}:{}), ...(pythonDependencyProfile?{pythonDependencyProfile}:{}), ...(runtimeAssets?{runtimeAssets}:{}), goCoverage, ...(goProcessControl?{goProcessControl}:{}), ...(moduleTier?{moduleTier}:{}), initializationDemand,carrierDemand,evaluationDemand, ...(nativeEvaluationOnly?{runtimePurpose:'go-native-evaluation'}:serviceEvidenceOnly?{runtimePurpose:'go-service-evidence'}:serviceEvidenceWorkbench?{runtimePurpose:'go-service-evidence-workbench'}:{}), ...(moduleAdmission?{moduleAdmission}:{}), retainLaunchImage, discovery, declaration: admission.declaration, ...(runtimeStage ? {runtimeStage, runtimePurpose: moduleMode ? 'repository-module' : 'application'} : {}), repository: source.repository, ...(moduleMode&&moduleInvocation?{moduleInvocation}:{}), ...(buildResources ? {buildResources, buildReceiptFile: path.join(source.cacheDirectory, 'build-receipts', `${name}.json`)} : {}), backend, signal, stagingDirectory: path.join(stagingParent, 'stage'), allowNetwork: allowBuildNetwork, sourceImageArtifactMaxBytes, materializationCache: new MaterializationCache({ directory: path.join(source.cacheDirectory, 'materialization-cache') }) };
      const waitingSince = performance.now();
      let materialized;
      while (!materialized) {
        signal?.throwIfAborted();
        try { materialized = await materializeRepositoryCapsule(materializationInput); }
        catch (error) {
          if (error?.code !== 'MATERIALIZATION_CACHE_CONTENDED' || performance.now() - waitingSince >= materializationWaitMs) throw error;
          await delay(Math.min(1000, Math.max(1, materializationWaitMs - (performance.now() - waitingSince))), undefined, {signal});
        }
      }
      signal?.throwIfAborted();
      const capsule = materialized.materialization.executionCapsule;
      const image = capsule.outputs?.find(item => item.kind === 'container-image')?.identity;
      if (!/^sha256:[a-f0-9]{64}$/.test(image ?? '') || capsule.source.commit !== source.revision) throw new Error('Materialization did not return an image bound to the pinned source');
      if (materialized.materialization.cache?.status !== 'reused') await restoreSourceBuildImage({backend, reference: capsule.materializations.find(item => item.kind === 'oci-archive-v1'),signal,storagePolicy,scheduler,schedulerOwner});
      await retainLaunchImage({image,ownedTags:materialized.materialization.sourceBuildReceipt?.artifactSanitization?.tag?[materialized.materialization.sourceBuildReceipt.artifactSanitization.tag]:[]});
      const imageConfig = JSON.parse(await backend.run(['image', 'inspect', image], { signal }))[0]?.Config;
      let rustWorkspaceObservation, rustWorkspaceObservationUnavailable;
      if(scriptMode&&capsule.runtime.runtime==='rust'&&!rustNativeSelection){
        const receipt=materialized.materialization.sourceBuildReceipt;
        const compilers=receipt?.baseImages?.filter(reference=>/^rust@sha256:[a-f0-9]{64}$/.test(reference))??[];
        if(compilers.length!==1)rustWorkspaceObservationUnavailable={code:'RUST_BUILD_COMPILER_UNRESOLVED'};
        else {
          const buildSelection={kind:'RustBuiltWorkspaceSelection',version:1,revision:source.revision,tree:capsule.source.tree,manifestPath:capsule.runtime.id.slice('rust:'.length),compilerImage:compilers[0],executionImage:image,capsuleDigest:capsule.digest,sourceReceiptDigest:receipt.executionCapsule.sourceReceiptDigest};
          try{rustWorkspaceObservation=await collectRustWorkspaceMetadata({source,buildSelection,backend,stagingDirectory:stagingParent,allowBuildNetwork,storagePolicy,scheduler,schedulerOwner,signal});}
          catch(error){if(signal?.aborted||error?.code!=='RUST_BUILD_METADATA_UNAVAILABLE')throw error;rustWorkspaceObservationUnavailable={code:error.code};}
        }
      }
      const retainedEvidence=structuredClone({image,imageConfig,capsule,sourceBuildReceipt:materialized.materialization.sourceBuildReceipt});
      const injection=materialized.materialization.runtimeSelection?.goProcessControl;
      let result,releasing;result=Object.freeze({materialized,capsule,image,imageConfig,rustNativeSelection,rustWorkspaceObservation,rustWorkspaceObservationUnavailable,goProcessControl:injection===undefined?null:validateGoDockerfileOverlayInjection(injection),releaseImage:()=>releasing??=(async()=>{ownedRuntimeContexts.delete(result);await imageHold.release();})()});ownedRuntimeContexts.set(result,retainedEvidence);return result;
    } catch(error){
      try {
      retainPrivateBuildDiagnostic({error,cacheDirectory:source.cacheDirectory,revision:source.revision,buildReceiptFile:buildResources?path.join(source.cacheDirectory,'build-receipts',`${name}.json`):null});
      } finally {await imageHold?.release();}
      throw error;
    } finally { await stagingLease.close(); }

}
