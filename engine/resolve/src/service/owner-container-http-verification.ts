import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds';
import {admitOwnerContainerHttp,ownerContainerHttpRequestDigest} from '@thewrkr/worlds/owner-container-http';

const imageId=(value:unknown):value is string=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const containerId=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/u.test(value);
const same=(left:unknown,right:unknown)=>canonicalAssuranceJson(left)===canonicalAssuranceJson(right);

/** A response through the owned gateway is delivery evidence, not a source
 * route/read witness. Resolve rechecks every retained identity before grading. */
export function verifyOwnerContainerHttpExecution(input:{requested:unknown;evidence:unknown;output:unknown;revision:string;entryPath:string}):string {
  const request=admitOwnerContainerHttp(input.requested);
  const evidence=input.evidence as Record<string,unknown>|null;
  const output=input.output as {status?:unknown;body?:unknown}|null;
  if(!evidence||evidence.kind!=='WorldsOwnerContainerHttpEvidence'||evidence.version!==1
    ||!/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/u.test(input.entryPath)
    ||evidence.sourcePath!==input.entryPath||evidence.runtimeId!==`container:${input.entryPath}`
    ||(evidence.source as {revision?:unknown}|undefined)?.revision!==input.revision
    ||!imageId(evidence.image)||!imageId(evidence.entrypointDigest)||evidence.sourceDigest!==evidence.entrypointDigest
    ||!same(evidence.request,request)||evidence.requestDigest!==ownerContainerHttpRequestDigest(request)
    ||evidence.determinismRuns!==2||!Array.isArray(evidence.receipts)||evidence.receipts.length!==2
    ||evidence.sourceExecution!==undefined||evidence.sourceTrace!==undefined||evidence.serviceSourceObservation!==undefined)
    throw new Error('Owner HTTP evidence lacks the reviewed request, pinned Dockerfile, image, and two fresh deliveries.');
  const imageConfig=evidence.imageConfig as {Entrypoint?:string[]|null;Cmd?:string[]|null}|null;
  const command=[...(imageConfig?.Entrypoint??[]),...(imageConfig?.Cmd??[])];
  if(!command.length||command.some(value=>typeof value!=='string'||!value||value.includes('\0'))||evidence.invocationDigest!==assuranceDigest(command))throw new Error('Owner HTTP image entry was not bound to its observed command.');
  const caseDigest=assuranceDigest({request,source:input.revision,sourcePath:input.entryPath,entrypointDigest:evidence.entrypointDigest,image:evidence.image,invocationDigest:evidence.invocationDigest});
  if(evidence.caseDigest!==caseDigest)throw new Error('Owner HTTP case digest differs from the reviewed invocation.');
  if(!output||!Number.isInteger(output.status)||(output.status as number)<100||(output.status as number)>599
    ||typeof output.body!=='string'||Buffer.from(output.body,'base64').length>1024*1024||Buffer.from(output.body,'base64').toString('base64')!==output.body)
    throw new Error('Owner HTTP output is not a bounded response.');
  const containers=new Set<string>(),sessions=new Set<string>();
  for(const raw of evidence.receipts){
    const receipt=raw as Record<string,unknown>;
    const session=receipt.session as Record<string,unknown>|undefined;
    const startup=session?.startupPremise as Record<string,unknown>|undefined;
    const cleanup=receipt.cleanup as Record<string,unknown>|undefined;
    if(receipt.kind!=='OwnerContainerHttpDeliveryReceipt'||receipt.version!==1||receipt.caseDigest!==caseDigest||receipt.requestDigest!==evidence.requestDigest
      ||receipt.revision!==input.revision||receipt.sourcePath!==input.entryPath||receipt.entrypointDigest!==evidence.entrypointDigest
      ||receipt.image!==evidence.image||!containerId(receipt.containerId)||containers.has(receipt.containerId)
      ||!same(receipt.actualCommand,command)||receipt.invocationDigest!==evidence.invocationDigest
      ||receipt.port!==request.port||receipt.networkPolicy!=='deny-egress'||receipt.transport!=='owned-exec-tcp-gateway'
      ||typeof receipt.sessionId!=='string'||sessions.has(receipt.sessionId)
      ||!session||session.id!==receipt.sessionId||session.image!==evidence.image||session.revision!==input.revision
      ||session.port!==request.port||session.networkPolicy!=='deny-egress'||session.status!=='running'
      ||session.telemetry!==false||session.discoverListener!==false||session.launchDiscovery!==undefined||session.launchArguments!==undefined
      ||session.name!==`pw-service-${receipt.sessionId}`||session.network!==`pw-${receipt.sessionId}`
      ||!/^http:\/\/127\.0\.0\.1:\d+$/u.test(String(session.baseUrl))
      ||startup?.kind!=='WorldsStartupPremiseReceipt'||startup.version!==3
      ||startup.sessionId!==receipt.sessionId||startup.containerId!==receipt.containerId
      ||startup.image!==evidence.image||startup.revision!==input.revision
      ||startup.digest!==assuranceDigest(Object.fromEntries(Object.entries(startup).filter(([key])=>key!=='digest')))
      ||session.digest!==receipt.sessionDigest||assuranceDigest(Object.fromEntries(Object.entries(session).filter(([key])=>key!=='digest')))!==session.digest
      ||cleanup?.id!==receipt.sessionId||cleanup.status!=='closed'
      ||!same(receipt.output,output)||receipt.outputDigest!==assuranceDigest(output)
      ||receipt.delivered!=='http-response-observed'||receipt.observedRead!=='unknown')
      throw new Error('Owner HTTP delivery was not witnessed in two distinct cleaned-up containers.');
    containers.add(receipt.containerId);sessions.add(receipt.sessionId);
  }
  return evidence.entrypointDigest;
}
