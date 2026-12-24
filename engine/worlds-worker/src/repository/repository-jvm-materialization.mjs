import fs from 'node:fs/promises';
import {isImageWriteOperationalError} from '@thewrkr/worlds-worker/build/source-build-artifact';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';
import {createAssuranceSourceLease} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
import {deriveJvmGradleSelection} from '@thewrkr/worlds-worker/jvm/jvm-gradle-selection';
import {materializeJvmGradleModel,consumeJvmGradleMaterialization} from '@thewrkr/worlds-worker/jvm/jvm-gradle-materialization';
import {retainPrivateBuildDiagnostic} from '@thewrkr/worlds-worker/core/private-build-diagnostic';

/** Library build boundary used by repository intake's shared runtime adapter.
 * Committed declarations select the toolchain; callers cannot provide recipes,
 * build tasks, runtime images, classpaths, or service launch commands. */
export async function materializeRepositoryJvmRuntime({source,jvmTarget,backend,allowBuildNetwork=false,buildResources,sourceImageArtifactMaxBytes,storagePolicy,scheduler,schedulerOwner,signal}) {
 source=structuredClone(source);
 if(!jvmTarget||typeof jvmTarget!=='object'||Array.isArray(jvmTarget)||Object.keys(jvmTarget).some(key=>!['buildFile','projectPath','root'].includes(key)))throw Error('JVM target requires committed build file and Gradle project path');
 const selection=deriveJvmGradleSelection({repository:source.repository,revision:source.revision,...jvmTarget});
 const staging=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});let result;
 const receiptDirectory=path.join(source.cacheDirectory,'build-receipts'),buildReceiptFile=path.join(receiptDirectory,'jvm-'+randomUUID()+'.json');
 try{
  await fs.mkdir(receiptDirectory,{recursive:true,mode:0o700});
  result=await materializeJvmGradleModel({source,selection,backend,allowNetwork:allowBuildNetwork,buildResources,sourceImageArtifactMaxBytes,storagePolicy,scheduler,schedulerOwner,signal,buildReceiptFile,stagingDirectory:path.join(staging.directory,'build')});
  const compiled=consumeJvmGradleMaterialization(result,selection);
  await staging.close();
  return Object.freeze({kind:'JvmLibraryRuntime',selection,materialization:result,compiled,releaseImage:()=>result.releaseImage()});
 }catch(error){
  let failure=error;
  if(!signal?.aborted&&!isImageWriteOperationalError(error)&&!['MATERIALIZATION_CACHE_CONTENDED','CLEANUP_UNCONFIRMED','SOURCE_IMAGE_ENGINE_UNAVAILABLE','BUILD_STORAGE_PRESSURE','STORAGE_CLEANUP_UNCONFIRMED','BUILD_MEMORY_PRESSURE','BUILD_CPU_CAPACITY_EXCEEDED','BUILD_PHYSICAL_CAPACITY_UNAVAILABLE'].includes(error?.code)){
   const message=String(error?.message??error),details={source:{commit:source.revision,tree:selection.tree},runtimeId:'jvm-gradle:'+selection.projectPath,stage:'worker-owned-jvm-build-model',failureDigest:assuranceDigest({kind:'JvmMaterializationFailure',version:1,selectionDigest:selection.digest,message}),classification:{kind:'jvm-native-materialization-failed',origin:'unclassified',nextAction:'inspect-bounded-private-native-build-diagnostic'}};
   failure=Object.assign(Error('The pinned JVM build or native model could not be admitted.'),{code:'SOURCE_MATERIALIZATION_FAILED',details});
   Object.defineProperty(failure,'privateDiagnostic',{value:Object.freeze({message:message.slice(0,8192),code:typeof error?.code==='string'?error.code:undefined,...(error?.cause?{cause:{message:String(error.cause.message??error.cause).slice(0,4096),code:typeof error.cause.code==='string'?error.cause.code.slice(0,128):null}}:{})}),enumerable:false});
  }
  try{retainPrivateBuildDiagnostic({error:failure,cacheDirectory:source.cacheDirectory,revision:source.revision,buildReceiptFile});}finally{await result?.releaseImage();}throw failure;
 }
 finally{await staging.close();}
}
