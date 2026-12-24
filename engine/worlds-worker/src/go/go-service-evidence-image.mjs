import {createHash} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
import {sourceBuildReceiptIdentity} from '@thewrkr/worlds-contracts/go-application-build-premise';
import {validateGoCompilerEvidenceImage} from '@thewrkr/worlds-contracts/go-compiler-evidence-image';
import {consumeRetainedRepositoryRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {launchGoCompilerEvidenceSession} from '@thewrkr/worlds-worker/go/go-compiler-evidence-assurance-adapter';
import {assertGoObservationArtifactsUnchanged} from '@thewrkr/worlds-worker/go/go-source-trace';
import {readDockerInspect} from '@thewrkr/worlds-worker/container/docker-inspect-read';

// A Go service proof's application image depends only on its revision, so it
// stays one materialization per source. Every demand (evaluation, carrier,
// initialization) is read into a separate evidence-only image built from the
// same selected source stage and evidence recipe. It builds while the service
// runs; its compiler facts are read only after it is bound to the application.
const demandLabels=Object.freeze({evaluation:'dev.worlds.go-evaluation-demand',carrier:'dev.worlds.go-carrier-demand',initialization:'dev.worlds.go-initialization-demand'});
const evidenceOnlyLabel='dev.worlds.native-only';
// Names the workbench a demand-applied evidence image was committed from (go-service-evidence-workbench.mjs); never an instrumentation label.
const workbenchLabel='dev.worlds.go-evidence-workbench';
// Each build's own recipe-and-source digest; not an instrumentation capability.
const buildSourceLabel='dev.worlds.source';
// The request resource that owns an image derived by private-key sanitization (source-build-artifact.mjs): a workbench
// keeps the Go module and build caches, whose test keys are sanitized out, so its evidence images carry it and the
// application image does not. It names an owner for cleanup; it is not an instrumentation capability either.
const requestResourceLabel='dev.worlds.request-resource';
const hash=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const fail=message=>{throw Object.assign(Error(`Go service evidence image: ${message}`),{code:'GO_SERVICE_EVIDENCE_BINDING_FAILED'});};
// Generous for a large repository's projection; the reader is closed as soon
// as the read completes, and its lease reclaims it if this process dies.
const readerLifetimeMs=900000;

export function goServiceEvidenceDemanded({goCoverage,initializationDemand,carrierDemand,evaluationDemand}){
 return goCoverage===true&&(initializationDemand!==undefined||carrierDemand!==undefined||evaluationDemand!==undefined);
}

/** Starts the evidence-only materialization. The handle owns its runtime
 * hold: settle() aborts an unfinished build and releases the image hold. */
export function startGoServiceEvidenceImage({materialize,signal}){
 const controller=new AbortController(),active=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
 const pending=Promise.resolve().then(()=>materialize(active));
 pending.catch(()=>{});
 let settled;
 return Object.freeze({
  ready:()=>pending,
  settle:()=>settled??=(async()=>{
   controller.abort(Object.assign(Error('The service proof no longer needs its evidence image'),{code:'GO_SERVICE_EVIDENCE_SETTLED'}));
   let runtime;try{runtime=await pending;}catch{return;}
   await runtime.releaseImage();
  })(),
 });
}

function imageLabels(values,image){
 if(!Array.isArray(values)||values.length!==1||values[0]?.Id!==image)fail('image identity differs');
 return Object.fromEntries(Object.entries(values[0].Config?.Labels??{}).filter(([key])=>key.startsWith('dev.worlds.')&&key!==buildSourceLabel&&key!==requestResourceLabel));
}

/** Reads the service proof's native evidence from its evidence image and binds
 * it to the observed application image. The binding is the build both images
 * share: the evidence image must carry the application image's instrumentation
 * labels and the byte-identical build-input record its own build produced, and
 * the compiler facts must name the application build's dependency build digest.
 * `collect` receives the reader session; nothing it returns is trusted here. */
export async function readGoServiceEvidence({options,source,handle,applicationRuntime,applicationSession,demands,signal,collect}){
 const backend=options.backend,runtime=await handle.ready();
 const owned=consumeRetainedRepositoryRuntime(runtime),application=consumeRetainedRepositoryRuntime(applicationRuntime);
 const selection=runtime.materialized?.materialization?.runtimeSelection,expected={evaluation:demands.evaluationDemand?.digest??null,carrier:demands.carrierDemand?.digest??null};
 if(selection?.purpose!=='go-service-evidence'||selection.applicationBuilt!==false||selection.applicationExecuted!==false||selection.demandDigests?.evaluation!==expected.evaluation||selection.demandDigests.carrier!==expected.carrier||(selection.demandDigests.initialization===null)!==(demands.initializationDemand===undefined))fail('materialization purpose or demand differs');
 // One admitted source build target: the same pinned source, runtime and build.
 if(owned.capsule?.source?.commit!==source.revision||owned.image===application.image||!same(owned.capsule.source,application.capsule.source)||!same(owned.capsule.runtime,application.capsule.runtime)||!same(owned.capsule.build,application.capsule.build)||applicationSession?.receipt?.image!==application.image)fail('evidence and application builds differ');
 const [applicationLabels,evidenceLabels]=[imageLabels(await readDockerInspect(backend,['image','inspect',application.image],{signal,maxBuffer:1024*1024,timeout:10000}),application.image),imageLabels(await readDockerInspect(backend,['image','inspect',owned.image],{signal,maxBuffer:1024*1024,timeout:10000}),owned.image)];
 if(evidenceLabels[evidenceOnlyLabel]!=='go-service-evidence-v1'||applicationLabels[evidenceOnlyLabel]!==undefined)fail('image roles differ');
 for(const [family,label] of Object.entries(demandLabels))if(applicationLabels[label]!==undefined||evidenceLabels[label]!==(selection.demandDigests[family]??undefined))fail(`${family} demand label differs`);
 const instrumentation=Object.fromEntries(Object.entries(applicationLabels).sort(([a],[b])=>a<b?-1:a>b?1:0));
 if((evidenceLabels[workbenchLabel]!==undefined)!==(selection.workbench!==undefined)||selection.workbench!==undefined&&evidenceLabels[workbenchLabel]!==selection.workbench.image)fail('workbench binding differs');
 const evidenceInstrumentation=Object.fromEntries(Object.entries(evidenceLabels).filter(([key])=>key!==evidenceOnlyLabel&&key!==workbenchLabel&&!Object.values(demandLabels).includes(key)).sort(([a],[b])=>a<b?-1:a>b?1:0));
 if(!same(instrumentation,evidenceInstrumentation)||instrumentation['dev.worlds.go-build-inputs']!=='1'||!instrumentation['dev.worlds.go-trace']||!instrumentation['dev.worlds.go-coverage'])fail('instrumentation differs');
 const session=await launchGoCompilerEvidenceSession({...options,source,image:owned.image,signal,lifetimeMs:readerLifetimeMs});
 let result,binding;
 try{
  const read=async(target,file,maxBuffer)=>backend.run(['exec','--user','0:0',target.receipt.name,'/bin/cat',file],{signal,maxBuffer,timeout:15000});
  const before=[await assertGoObservationArtifactsUnchanged({backend,session:applicationSession,signal}),await assertGoObservationArtifactsUnchanged({backend,session,signal})];
  const applicationInputs=await read(applicationSession,'/pw-go-build-inputs.json',16*1024*1024),evidenceInputs=await read(session,'/pw-go-build-inputs.json',16*1024*1024);
  // The record each build wrote from its own selected source stage: equal
  // bytes mean both analysed (and the application compiled) the same inputs.
  if(typeof applicationInputs!=='string'||!applicationInputs||applicationInputs!==evidenceInputs)fail('build inputs differ');
  const applicationDependency=JSON.parse(await read(applicationSession,'/pw-go-dependency-facts.json',8*1024*1024));
  if(applicationDependency?.buildIdentityScope!=='complete-original-source-build-v2'||!/^sha256:[a-f0-9]{64}$/u.test(applicationDependency.buildDigest??''))fail('application build identity unavailable');
  result=await collect(session);
  if(result?.dependencyInventory?.buildDigest!==applicationDependency.buildDigest||result.image!==application.image||result.revision!==source.revision)fail('evidence names another build');
  const after=[await assertGoObservationArtifactsUnchanged({backend,session:applicationSession,signal}),await assertGoObservationArtifactsUnchanged({backend,session,signal})];
  // Both holds stayed live across the read: the evidence image's own and the application's.
  if(after.some((value,index)=>value.Id!==before[index].Id||value.Image!==before[index].Image)||consumeRetainedRepositoryRuntime(runtime).capsule.digest!==owned.capsule.digest||consumeRetainedRepositoryRuntime(applicationRuntime).capsule.digest!==application.capsule.digest)fail('reader or application changed');
  binding={applicationImage:application.image,image:owned.image,capsuleDigest:owned.capsule.digest,sourceReceiptDigest:sourceBuildReceiptIdentity(owned.sourceBuildReceipt),recipeDigest:owned.sourceBuildReceipt.dockerfileDigest,demands:{...selection.demandDigests},buildInputsDigest:hash(evidenceInputs),buildDigest:applicationDependency.buildDigest,instrumentationLabelsDigest:assuranceDigest(instrumentation)};
  await session.close();
 }catch(error){
  try{await session.close();}catch(cleanupError){throw Object.assign(new AggregateError([error,cleanupError],'Service evidence read and reader cleanup failed'),{code:'CLEANUP_UNCONFIRMED'});}
  throw error;
 }
 return {result,binding};
}

/** The sealed record, issued after the application build premise measured the
 * application binary that the binding's build produced. */
export function goCompilerEvidenceImageRecord({binding:bound,compilerCalls,applicationBuildPremise,evaluationAcquisition,carrierAcquisition}){
 const record={kind:'GoCompilerEvidenceImage',version:1,scope:'service-build-evidence-image-v1',revision:compilerCalls.revision,applicationImage:bound.applicationImage,image:bound.image,capsuleDigest:bound.capsuleDigest,sourceReceiptDigest:bound.sourceReceiptDigest,recipeDigest:bound.recipeDigest,demands:bound.demands,buildInputsDigest:bound.buildInputsDigest,buildDigest:bound.buildDigest,compilerFactsDigest:compilerCalls.inventoryDigest,application:{path:applicationBuildPremise?.application?.path,bytes:applicationBuildPremise?.application?.bytes,digest:applicationBuildPremise?.application?.digest},instrumentationLabelsDigest:bound.instrumentationLabelsDigest};
 return validateGoCompilerEvidenceImage(record,{compilerCalls,applicationBuildPremise,evaluationAcquisition,carrierAcquisition});
}
