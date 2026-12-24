import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {compileMeasuredExecutionEscalation, issueMeasuredRuntimeExecutionReceipt} from '@thewrkr/worlds-intake/repository/repository-admission';
import {verifyTwoPhaseOwnedContainerOperationObservation} from '@thewrkr/worlds-worker/container/owned-container-operation-observation';
import {verifyEnrichedSourceOperationObservation} from '@thewrkr/worlds-worker/process/enriched-source-operation-observation';
import {verifyMeasuredRuntimeReplayArtifact} from '@thewrkr/worlds-worker/build/measured-runtime-replay-store';

const HASH=/^sha256:[a-f0-9]{64}$/;
const REVISION=/^[a-f0-9]{40,64}$/;
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const canonical=value=>Array.isArray(value)?`[${value.map(canonical).join(',')}]`:plain(value)?`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`:JSON.stringify(value);
const digest=value=>`sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const fail=(code,message)=>{const error=new Error(message);error.code=code;throw error;};
const exact=(value,keys,label)=>{if(!plain(value)||Object.keys(value).length!==keys.length||keys.some(key=>!Object.hasOwn(value,key)))fail('MEASURED_TOPOLOGY_INPUT_INVALID',`${label} is incomplete or has unknown fields`);};
const sourceBuild=(value,{revision,sourceDigest,image})=>{if(!plain(value)||value.kind!=='SourceBuildReceipt'||value.revision!==revision||value.sourceDigest!==sourceDigest||value.image!==image||!plain(value.sourceArchive)||value.sourceArchive.digest!==sourceDigest||!Number.isSafeInteger(value.sourceArchive.bytes)||value.sourceArchive.bytes<1||value.baseImagesPinned!==true||!Array.isArray(value.baseImages)||!value.baseImages.length||value.baseImages.some(item=>typeof item!=='string'||(item!=='scratch'&&!/@sha256:[a-f0-9]{64}$/i.test(item)))||!HASH.test(value.effectiveSourceDigest??'')||!HASH.test(value.patchDigest??'')||!HASH.test(value.dockerfileDigest??''))fail('MEASURED_TOPOLOGY_SOURCE_BUILD_INVALID','a pinned Worlds source-build receipt must bind the operation source archive, image, revision, and immutable bases');return Object.freeze({digest:digest(value),effectiveSourceDigest:value.effectiveSourceDigest,sourceDigest:value.sourceDigest,image:value.image,revision:value.revision});};
const git=(root,args)=>String(execFileSync('git',['-C',root,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']})).trim();

/**
 * Produce the runtime-admission receipt from Worlds-owned evidence only.
 *
 * This deliberately accepts neither a shell command nor loose runtime/result
 * fields. The only executable evidence is a complete networkless two-phase
 * operation receipt made by the worker. Its source coordinate is checked
 * against a clean, pinned Git worktree, and all result identities are derived
 * from that evidence. The HMAC is applied last by the deployment-owned key.
 */
export function issueMeasuredRuntimeTopologyReceipt({discovery,plan,observation,sourceWorld,sourceBuildReceipt,operationReceipt,enrichedObservation,replayArtifact,key}={}){
  const escalation=compileMeasuredExecutionEscalation(discovery,plan,observation);
  exact(sourceWorld,['root'],'source world');
  if(typeof sourceWorld.root!=='string'||!path.isAbsolute(sourceWorld.root))fail('MEASURED_TOPOLOGY_SOURCE_INVALID','source world must be an absolute isolated Git worktree');
  let head,tree,status;
  try { head=git(sourceWorld.root,['rev-parse','HEAD']); tree=git(sourceWorld.root,['rev-parse','HEAD^{tree}']); status=git(sourceWorld.root,['status','--porcelain']); }
  catch { fail('MEASURED_TOPOLOGY_SOURCE_INVALID','source world is not a readable Git worktree'); }
  if(!REVISION.test(head)||!REVISION.test(tree)||status!==''||head!==escalation.source.commit||tree!==escalation.source.tree)fail('MEASURED_TOPOLOGY_SOURCE_MISMATCH','source world must be clean and exactly match the escalation commit and tree');

  let operation, enrichment;
  try { operation=verifyTwoPhaseOwnedContainerOperationObservation(operationReceipt); enrichment=verifyEnrichedSourceOperationObservation(enrichedObservation); }
  catch { fail('MEASURED_TOPOLOGY_EVIDENCE_INVALID','a complete verified Worlds two-phase operation and enriched source observation are required'); }
  if(enrichment.operationReceiptDigest!==operationReceipt.digest||enrichment.source.commit!==head||enrichment.source.tree!==tree||enrichment.source.archiveDigest!==operation.identity.sourceDigest||enrichment.scope.sourceDigest!==operation.identity.sourceDigest||enrichment.scope.imageDigest!==operation.identity.image||enrichment.scope.operationId!==operation.identity.operationId||enrichment.scope.stateDigest!==operation.state.digest||enrichment.cleanupVerified!==true)fail('MEASURED_TOPOLOGY_EVIDENCE_MISMATCH','runtime observation is not exactly bound to the verified operation, source world, and state transcript');
  if(!HASH.test(operation.identity.sourceDigest)||!HASH.test(operation.identity.image)||!HASH.test(operation.state.digest))fail('MEASURED_TOPOLOGY_EVIDENCE_INVALID','owned operation has invalid durable identities');
  const build=sourceBuild(sourceBuildReceipt,{revision:head,sourceDigest:operation.identity.sourceDigest,image:operation.identity.image});
  let replay;try{replay=verifyMeasuredRuntimeReplayArtifact(replayArtifact);}catch{fail('MEASURED_TOPOLOGY_REPLAY_REQUIRED','a retained private replay artifact from the owned measurement worker is required');}
  if(replay.source.commit!==head||replay.source.tree!==tree||replay.sourceBuild.receiptDigest!==build.digest||replay.operationReceiptDigest!==operationReceipt.digest||replay.enrichedObservationDigest!==enrichedObservation.digest)fail('MEASURED_TOPOLOGY_REPLAY_MISMATCH','replay artifact differs from the exact source build and measurement evidence');

  const limits={
    maxWallMillis:operationReceipt.control.seconds*1000,
    maxCpuMillis:Math.ceil(operationReceipt.control.seconds*1000*operationReceipt.resources.cpus),
    maxMemoryBytes:operationReceipt.resources.memoryMb*1024*1024,
    egress:'sealed', networkObservation:'complete', processTreeObservation:'complete',
  };
  const observer={adapterId:'worlds-owned-two-phase-container-v1',adapterDigest:digest({adapter:'worlds-owned-two-phase-container-v1',receiptKind:'WorldsOwnedTwoPhaseContainerOperationObservation',network:'none',rootfs:'read-only',cleanup:'container-absent'}),measurementHandle:replay.digest};
  const result={
    status:'observed',
    runtimeDigest:digest({runtimeEntities:enrichedObservation.runtimeEntities,scope:enrichedObservation.scope}),
    buildDigest:digest({source:enrichedObservation.source,sourceBuild:build.digest,effectiveSource:build.effectiveSourceDigest,image:operation.identity.image,operationReceipt:operationReceipt.digest}),
    startDigest:digest({control:operationReceipt.control,operation:operationReceipt.lifecycle.operationExec,receipt:operationReceipt.digest}),
    topologyDigest:digest({runtimeEntities:enrichedObservation.runtimeEntities,collector:enrichedObservation.collector}),
    outputDigest:operation.state.digest,
    cleanupVerified:true,
  };
  return issueMeasuredRuntimeExecutionReceipt({kind:'MeasuredRuntimeExecutionReceipt',version:1,escalationDigest:escalation.digest,source:escalation.source,frontierTaskIds:[...escalation.frontier].sort(),observer,limits,result},key);
}
