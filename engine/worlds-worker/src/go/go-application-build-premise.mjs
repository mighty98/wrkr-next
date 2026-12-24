import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
import {deriveGoApplicationOriginalBuild,sourceBuildReceiptIdentity,verifyGoApplicationBuildPremise,goApplicationBuildLimitations} from '@thewrkr/worlds-contracts/go-application-build-premise';
import {consumeRetainedRepositoryRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {readGoApplicationImageBasis} from '@thewrkr/worlds-worker/go/go-native-image-basis';
const fail=()=>{throw Error('Go application build premise lacks exact owned materialization');};
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
/** No build, launch, source parser, or caller-supplied image proof. The runtime
 * handle must still hold its real source materialization image lease. */
export async function collectGoApplicationBuildPremise({backend,session,runtime,compilerCalls,sourceTrace,sourceExecution,signal}){
 signal?.throwIfAborted();
 const retained=consumeRetainedRepositoryRuntime(runtime),{capsule,image,sourceBuildReceipt:receipt}=retained;
 const revision=capsule?.source?.commit;
 if(receipt?.kind!=='SourceBuildReceipt'||receipt.revision!==revision||receipt.image!==image||session?.receipt?.image!==image||session.receipt.revision!==revision||session.receipt.capsuleDigest!==capsule.digest||capsule.runtime?.runtime!=='go')fail();
 const sourceReceiptDigest=sourceBuildReceiptIdentity(receipt);
 if(capsule.sourceReceiptDigest!==sourceReceiptDigest||receipt.executionCapsule?.sourceReceiptDigest!==sourceReceiptDigest||!capsule.outputs?.some(o=>o.kind==='container-image'&&o.identity===image)||!same(capsule.outputs,receipt.executionCapsule.outputs)||!same(capsule.materializations,receipt.executionCapsule.materializations))fail();
 for(const evidence of [compilerCalls,sourceTrace,sourceExecution])if(evidence?.image!==image||evidence.revision!==revision||evidence.sessionId!==session.id)fail();
 if(compilerCalls.requestDigest!==sourceTrace.requestDigest||sourceExecution.requestDigest!==sourceTrace.requestDigest||compilerCalls.traceId!==sourceTrace.traceId)fail();
 let originalBuild;try{originalBuild=deriveGoApplicationOriginalBuild(compilerCalls,sourceTrace);}catch(error){throw Error(`Go application build premise compiler identity is invalid: ${error instanceof Error?error.message:'unknown contract failure'}`);}
 const basis=await readGoApplicationImageBasis({backend,session,signal});
 if(basis.image!==image||basis.instrumentation.trace!==sourceTrace.instrumentationDigest||basis.instrumentation.coverage!==sourceExecution.instrumentationDigest)fail();
 signal?.throwIfAborted();
 // Re-read the immutable private authority; a released handle cannot publish.
 const current=consumeRetainedRepositoryRuntime(runtime);if(!same(current.capsule,capsule)||sourceBuildReceiptIdentity(current.sourceBuildReceipt)!==sourceReceiptDigest)fail();
 const body={kind:'GoApplicationBuildPremise',version:1,scope:'owned-go-application-build-v1',sessionId:session.id,containerId:basis.containerId,image,revision,capsuleDigest:capsule.digest,
  sourceBuild:{sourceReceiptDigest,sourceDigest:receipt.sourceDigest,effectiveSourceDigest:receipt.effectiveSourceDigest,patchDigest:receipt.patchDigest,recipeScope:'emitted-source-build-recipe',recipeDigest:receipt.dockerfileDigest,baseImages:[...receipt.baseImages].sort()},
  application:{path:basis.path,bytes:basis.bytes,digest:basis.digest},originalBuild,instrumentation:basis.instrumentation,observationArtifactsDigest:basis.observationArtifactsDigest,nativeEffectsComplete:false,limitations:[...goApplicationBuildLimitations]};
 try{return verifyGoApplicationBuildPremise({...body,digest:assuranceDigest(body)},{sessionId:session.id,containerId:session.receipt.startupPremise.containerId,image,revision,capsuleDigest:capsule.digest,compilerCalls,sourceTrace,sourceExecution});}catch{throw Error('Go application build premise immutable receipt join is invalid');}
}
