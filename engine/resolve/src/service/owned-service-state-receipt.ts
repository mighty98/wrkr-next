import {canonicalAssuranceJson} from '@thewrkr/worlds';
import {serviceObservationRequestDigest,verifyGoServiceObservationSegments} from '@thewrkr/worlds/request-source-execution';

/** Verify the semantic state lifecycle of a source-bound service proof.
 * The outer Worlds evidence object and output are separately hash-checked
 * by Resolve before this function is called. This check binds the requested
 * restart positions to the owned volume receipt and post-restart reads. */
export function verifyOwnedServiceStateReceipt(input: {workflow:unknown;serviceInput?:unknown;revision:string;adapterEvidence:unknown;output:unknown}): void {
  const fail=():never=>{throw Error('Stateful service proof lacks a bound owned checkpoint, restore, restart and readback receipt.');};
  const workflow=input.workflow;
  if(!Array.isArray(workflow))throw Error('Stateful service proof workflow is invalid.');
  const restartIndexes:number[]=workflow.flatMap((action,index)=>action && typeof action==='object' && (action as {kind?:unknown}).kind==='restart'?[index]:[]);
  if(!restartIndexes.length)return;
  const evidence=input.adapterEvidence as {session?:any;cleanup?:any;outputDigest?:unknown;sourceExecution?:unknown;sourceTrace?:unknown;sourceObservationSegments?:unknown;traceId?:unknown}|null;
  const session=evidence?.session, binding=session?.stateBinding, checkpoints=session?.stateCheckpoints;
  const output=input.output as {steps?:unknown[];status?:unknown}|null,steps=output?.steps;
  if(!Array.isArray(steps))fail();
  const orderedSteps=steps as unknown[];
  if(orderedSteps.length!==workflow.length)fail();
  const mount=session?.stateMountObservation;
  const sessionValid=session?.kind==='WorldsRepositoryServiceSession'
    &&session.version===1
    &&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(session.id??'')
    &&session.revision===input.revision&&session.status==='running'&&session.networkPolicy==='deny-egress'
    &&session.network===`pw-${session.id}`&&session.stateVolume===`pw-${session.id}-state`
    &&session.checkpointVolume===`pw-${session.id}-checkpoint`&&/^sha256:[a-f0-9]{64}$/u.test(session.image??'');
  const bindingValid=binding?.kind==='WorldsServiceStateBinding'&&binding.version===1
    &&binding.image===session?.image&&binding.isolation==='read-only-root-private-volume-deny-egress'
    &&/^sha256:[a-f0-9]{64}$/u.test(binding.evidenceDigest??'')
    &&/^sha256:[a-f0-9]{64}$/u.test(binding.helpDigest??'')
    &&Array.isArray(session?.launchArguments)
    &&session.launchArguments.includes(`--${binding.flag}=${binding.directory}`);
  const mountValid=mount?.kind==='WorldsServiceStateMountObservation'&&mount.version===1
    &&/^sha256:[a-f0-9]{64}$/u.test(mount.digest??'')&&/^[a-f0-9]{64}$/u.test(mount.container??'')
    &&mount.image===session?.image&&mount.volume===session?.stateVolume&&mount.directory===binding?.directory
    &&mount.network===session?.network&&mount.readOnlyRoot===true&&mount.volumeWritable===true;
  const lifecycleValid=Array.isArray(checkpoints)&&checkpoints.length===restartIndexes.length
    &&evidence?.cleanup?.kind==='WorldsServiceCleanupReceipt'&&evidence.cleanup.status==='closed'
    &&evidence.cleanup.id===session?.id&&evidence.cleanup.revision===input.revision;
  if(!sessionValid||!bindingValid||!mountValid||!lifecycleValid)fail();
  if((input.serviceInput as {goCoverage?:unknown}|undefined)?.goCoverage===true
    &&(evidence?.sourceTrace===undefined||evidence.sourceExecution===undefined||evidence.sourceObservationSegments===undefined))fail();
  for(const [offset,index] of restartIndexes.entries()){
    const checkpoint=checkpoints[offset], step=orderedSteps[index] as any;
    const nextRestart=restartIndexes[offset+1]??workflow.length;
    const after=workflow.slice(index+1,nextRestart).findIndex(action=>action && typeof action==='object' && (action as {method?:unknown}).method==='GET');
    if(after<0||Object.keys(workflow[index]).length!==1||step?.kind!=='restart'||!same(step.stateCheckpoint,checkpoint)||checkpoint?.kind!=='WorldsServiceStateCheckpoint'||checkpoint.version!==1||checkpoint.revision!==input.revision||checkpoint.image!==session.image||checkpoint.stateBindingDigest!==binding.evidenceDigest||!/^sha256:[a-f0-9]{64}$/u.test(checkpoint.sourceDigest??'')||checkpoint.restoration!=='copy-from-private-checkpoint-volume')fail();
    const original=checkpoint.checkpoint,restored=checkpoint.restored;
    if(original?.kind!=='WorldsStoppedServiceStateCopy'||restored?.kind!=='WorldsStoppedServiceStateCopy'||original.version!==1||restored.version!==1||!Number.isSafeInteger(original.files)||original.files<1||original.files>65536||!Number.isSafeInteger(original.bytes)||original.bytes<1||original.bytes>512*1024*1024||original.files!==restored.files||original.bytes!==restored.bytes||!/^sha256:[a-f0-9]{64}$/u.test(original.manifestDigest??'')||original.manifestDigest!==restored.manifestDigest)fail();
    const read=orderedSteps[index+1+after] as any;
    if(!Number.isSafeInteger(read?.status)||read.status<200||read.status>=300)fail();
  }
  if(evidence?.sourceTrace!==undefined||evidence?.sourceExecution!==undefined){
    const traceId=evidence.traceId;
    if(!input.serviceInput||typeof input.serviceInput!=='object'||!evidence.sourceObservationSegments||typeof traceId!=='string')fail();
    verifyGoServiceObservationSegments(evidence.sourceObservationSegments,{workflow,session,output,revision:input.revision,traceId:traceId as string,requestDigest:serviceObservationRequestDigest(input.serviceInput as Parameters<typeof serviceObservationRequestDigest>[0]),finalTrace:evidence.sourceTrace,finalExecution:evidence.sourceExecution});
  }
}

function same(left:unknown,right:unknown):boolean {return canonicalAssuranceJson(left)===canonicalAssuranceJson(right);}
