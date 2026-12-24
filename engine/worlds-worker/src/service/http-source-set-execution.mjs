import {validateHttpSourceSet,httpSourceSetDigest} from '@thewrkr/worlds-contracts/http-source-set';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {materializeRepositoryAssuranceRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {launchRepositoryServiceSession} from '@thewrkr/worlds-worker/repository/repository-service-session';
/** Runs the producer's actual committed image beside the consumer. No response model is installed. */
export async function executeHttpSourceSet({options,source,input,sourceSet,signal,execution,retainedEvidence}){
 const plan=validateHttpSourceSet(input.httpSourceSet,source);
 if(!sourceSet?.producer||sourceSet.producer.repositoryId!==plan.producer.repositoryId||sourceSet.producer.revision!==plan.producer.revision
  ||sourceSet.producer.sourceAccessRef!==plan.producer.sourceAccessRef||sourceSet.producer.grantGeneration!==plan.producer.grantGeneration)throw Error('HTTP source set lacks its independently authorized producer');
 if(['networkWorld','storageWorld','processWorld','moduleTier','batch','ownerHttp','workflow','bootstrap','launchEnvironment','goCoverage'].some(key=>input[key]!==undefined))throw Error('Initial live HTTP source set supports one request without alternate worlds or replay');
 if(typeof execution?.executionDeadline!=='string'||!Number.isFinite(Date.parse(execution.executionDeadline)))throw Error('Live source set requires its funded execution deadline');
 if(!['operator','dedicated-host'].includes(execution.fundingMode))throw Error('Live HTTP source sets require a bounded operator or dedicated-host funding profile');
 const deadline=Date.parse(execution.executionDeadline);
 const runtime=await materializeRepositoryAssuranceRuntime({...options,source:sourceSet.producer,sourcePath:plan.producer.sourcePath,runtimeId:`container:${plan.producer.sourcePath}`,denyEgressRuntime:true,signal});
 let producer,producerCleanup,result;
 try{
  producer=await launchRepositoryServiceSession({backend:options.backend,source:sourceSet.producer,runtime,port:plan.producer.port,fixedImageEntry:true,signal,executionDeadline:deadline,telemetry:false,...(options.memoryMiB===undefined?{}:{memoryMiB:options.memoryMiB}),...(options.cpus===undefined?{}:{cpus:options.cpus})});
  const liveDependency=await producer.liveDependencyLink(plan.binding.environment);
  const {httpSourceSet:_,...consumerInput}=input;
  const {createRepositoryServiceAssuranceAdapter}=await import('@thewrkr/worlds-worker/assurance/repository-service-assurance-adapter');
  result=await createRepositoryServiceAssuranceAdapter({...options,liveDependency,executionDeadline:deadline}).execute({source,input:consumerInput,signal,execution,retainedEvidence});
  if(result.status!=='passed'||result.evidence?.cleanup?.status!=='closed')throw Error('Consumer source-set request did not close successfully');
 }finally{
  if(producer)producerCleanup=await producer.close();
  else await runtime.releaseImage?.();
 }
 const evidence={...result.evidence,httpSourceSet:{kind:'WorldsHttpSourceSetEvidence',version:1,planDigest:httpSourceSetDigest(plan,source),producer:{repositoryId:plan.producer.repositoryId,revision:plan.producer.revision,sourceAccessRef:plan.producer.sourceAccessRef,grantGeneration:plan.producer.grantGeneration,image:runtime.image,capsuleDigest:runtime.capsule.digest,session:producer.receipt,cleanup:producerCleanup},binding:{environment:plan.binding.environment,mode:'live-owned-http'},causalCompleteness:false}};
 return {...result,evidence,evidenceDigest:assuranceDigest(evidence)};
}
