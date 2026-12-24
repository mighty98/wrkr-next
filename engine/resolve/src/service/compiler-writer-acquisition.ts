import {markAnalysisPreparationFailure} from './analysis-work-failure.js';
import {hasGoCoordinateCatalog} from '../evidence/go-historical-coordinates.js';
import {admitGoWriterDirectory} from "../evidence/go-writer-directory.js";
import {assuranceDigest,canonicalAssuranceJson,verifyAssuranceProofIntent} from '@thewrkr/worlds';
import {mkdir,readFile,open,link,unlink,stat,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {AssuranceEvidenceStore} from './assurance-evidence-store.js';
import type {AssuranceProofNodeResult} from './assurance-spine-jobs.js';
import type {AssuranceAnalysisStore} from './resolve-worlds-executor.js';
import type {StaticAcquisitionRequest} from './resolve-worlds-executor.js';
import {compilerWriterAuthorityKey,createCompilerSupplementBaselineValidator,validateCompilerEvidenceUnit} from '@thewrkr/worlds/compiler-evidence-supplement';
import {validateCompilerSupplementOrClosureManifest} from '@thewrkr/worlds/compiler-evidence-closure';
import {getGoUnreadWriterCandidates,goCompilerEffectRegistry,hasGoPhysicalCoordinates,hasGoCarrierFlow} from '../evidence/go-compiler-calls.js';
import type {NerveEvaluationSupplementInput} from '../runtime/nerve-graph.js';
import type {RetainedCompilerBaseline} from './compiler-evidence-store.js';
import type {AssuranceSpineAnalysisRequest,AssuranceSpineAnalysisResult} from './assurance-spine.js';
import type {WorldsDaemonExecutionPort} from './resolve-worlds-executor.js';
import {validateAttemptLease,type AttemptLease} from './attempt-lease.js';
import {compileNerveWorldsObservationClosure} from '../runtime/nerve-worlds-closure.js';
import {syncDirectory} from '../host-platform.js';

export interface StaticAcquisitionGeneration {version:1;implementationDigest:string}
export interface NativeImplementationRepair {previousRequestId:string;previousResultDigest:string}
export function validateStaticAcquisitionGeneration(value:unknown):StaticAcquisitionGeneration {
 const v=value as StaticAcquisitionGeneration;
 if(!v||Object.keys(v).sort().join(',')!=='implementationDigest,version'||v.version!==1||!/^sha256:[a-f0-9]{64}$/.test(v.implementationDigest))throw Error('Static acquisition generation is invalid.');
 return {version:1,implementationDigest:v.implementationDigest};
}
/** Repair authorization is durable metadata, not part of work identity. All
 * failed predecessors converge on one exact demand per implementation. */
export function acquisitionIdentityBasis(descriptor:AcquisitionDescriptor){const {version:_version,request:_request,implementationRepair:_repair,...basis}=descriptor;return basis;}
export interface NativeResourceRetry {attempt:number;previousRequestId:string;previousResultDigest:string}
export const nativeResourceRetryPolicy=Object.freeze({maxRetries:3,baseDelayMs:30000,maxDelayMs:120000});
const nativeRetryDelay=(attempt:number)=>Math.min(nativeResourceRetryPolicy.maxDelayMs,nativeResourceRetryPolicy.baseDelayMs*2**attempt);
export interface DirectoryRetry {attempt:number;previousRequestId:string;previousResultDigest:string}
export const compilerDirectoryRetryPolicy=Object.freeze({maxRetries:3,baseDelayMs:30000,maxDelayMs:120000});
const retryDelay=(attempt:number)=>Math.min(compilerDirectoryRetryPolicy.maxDelayMs,compilerDirectoryRetryPolicy.baseDelayMs*2**attempt);
export interface CompilerWriterAcquisitionPlan {
 baseline:RetainedCompilerBaseline; owners:string[]; catalog?:true; effectRoots?:string[]; directory?:{offset:number;pageCount:number}; retry?:DirectoryRetry; demandDigest:string;
 progress:{indexedOwners:number;availableOwners:number;unattemptedOwners:number;blockedOwners:number;nativeOmittedOwners:number;nativeOmittedSites:number;directoryComplete:boolean;directoryOwners:number|null;writerSearchComplete:false};
}
export interface CarrierOwnerDescriptor {source:'compiler'|'dependency-effects'|'repository-effects';owner:string;path:string;fileDigest:string;entryId:string|null}
export interface CarrierAcquisitionPlan {baseline:RetainedCompilerBaseline;owners:[];carrierOwners:CarrierOwnerDescriptor[]}
const ownerKey=(owner:string)=>compilerWriterAuthorityKey('compiler',{kind:'GoCompilerOwnerAuthority',version:1,symbol:{id:owner}});
const effectRootKey=(target:string)=>compilerWriterAuthorityKey('repository-effects',{kind:'GoEffectRootAuthority',version:1,target});
const shardKey=(owner:string,digest:string)=>compilerWriterAuthorityKey('compiler',{kind:'GoBindingShardAuthority',version:1,owner,digest});
const order=(a:string,b:string)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const carrierKey=(unit:CarrierOwnerDescriptor)=>`@carrier:${assuranceDigest(unit)}`;
const carrierIdentity=(source:string,unit:{owner:string;path:string;fileDigest:string;entryId:string|null})=>assuranceDigest({source,owner:unit.owner,path:unit.path,fileDigest:unit.fileDigest,entryId:unit.entryId});
function carrierDescriptor(value:unknown):value is CarrierOwnerDescriptor{
 const unit=value as CarrierOwnerDescriptor;
 return !!unit&&typeof unit==='object'&&!Array.isArray(unit)&&Object.keys(unit).sort().join(',')==='entryId,fileDigest,owner,path,source'
  &&['compiler','dependency-effects','repository-effects'].includes(unit.source)&&typeof unit.owner==='string'&&!!unit.owner&&unit.owner.includes('#')&&Buffer.byteLength(unit.owner)<=2048&&!/[\x00\r\n]/u.test(unit.owner)
  &&typeof unit.path==='string'&&!!unit.path&&Buffer.byteLength(unit.path)<=2048&&!/[\x00\r\n\\]/u.test(unit.path)&&!unit.path.startsWith('/')&&!unit.path.split('/').some(part=>!part||part==='.'||part==='..')
  &&/^sha256:[a-f0-9]{64}$/u.test(unit.fileDigest)&&(unit.source==='compiler'?typeof unit.entryId==='string'&&/^[a-f0-9]{64}$/u.test(unit.entryId):unit.entryId===null);
}

/** Carrier requests are scheduling only. A missing projected unit is selected
 * from a sealed native demand receipt, then Worlds rechecks its original
 * artifact and Resolve physically admits any returned unit before graph use. */
export function planCarrierAcquisition(baseline:RetainedCompilerBaseline,inputs:readonly NerveEvaluationSupplementInput[],blocked:ReadonlySet<string>):CarrierAcquisitionPlan|null{
 const evidence=baseline.evidence as {carrierAcquisition?:{request?:{units?:unknown[]};receipts?:Array<{outcomes?:Array<{status?:string;unit?:unknown}>}>}};
 const request=evidence.carrierAcquisition?.request?.units;if(!Array.isArray(request)||!request.length||request.length>32||!request.every(carrierDescriptor))return null;
 const nominated=new Map(request.map(unit=>[carrierIdentity(unit.source,unit),unit]));if(nominated.size!==request.length)return null;
 const admitted=new Set<string>();for(const receipt of evidence.carrierAcquisition?.receipts??[])for(const outcome of receipt.outcomes??[])if(outcome.status==='admitted'&&carrierDescriptor(outcome.unit)){
  const id=carrierIdentity(outcome.unit.source,outcome.unit);if(nominated.has(id))admitted.add(id);
 }
 const present=new Set<string>();for(const source of hasGoCarrierFlow(baseline.facts)?baseline.facts.carrierFlow.sources:[])for(const unit of source.units)present.add(carrierIdentity(source.source,unit));
 for(const input of inputs){if(assuranceDigest(input.baselineEvidence)!==baseline.evidenceDigest)continue;for(const batch of input.carrierSupplements??[]){
  const manifest=validateCompilerSupplementOrClosureManifest(batch.manifest),verify=createCompilerSupplementBaselineValidator(baseline.evidence);verify(manifest.binding);
  const descriptors=new Map(manifest.units.map(unit=>[unit.unitKey,unit]));for(const row of batch.units){if(row.family!=='carrier')continue;const unit=validateCompilerEvidenceUnit(row,manifest.binding.nativeIdentity),descriptor=descriptors.get(unit.unitKey);if(!descriptor||descriptor.payloadDigest!==assuranceDigest(unit))throw Error('Retained carrier unit lacks exact manifest membership.');const value=unit.value as {owner?:unknown;path?:unknown;fileDigest?:unknown;entryId?:unknown};const owner={source:unit.source,owner:value.owner,path:value.path,fileDigest:value.fileDigest,entryId:value.entryId};if(carrierDescriptor(owner))present.add(carrierIdentity(owner.source,owner));}
 }}
 const missing=[...nominated.entries()].filter(([id,unit])=>admitted.has(id)&&!present.has(id)&&!blocked.has(carrierKey(unit))).map(([,unit])=>unit).sort((a,b)=>order(carrierKey(a),carrierKey(b)));
 return missing.length?{baseline,owners:[],carrierOwners:missing.slice(0,32)}:null;
}

/** Scheduling only. Retained transport membership may prevent duplicate reads;
 * it never grants a source write, excludes a writer, or discharges a frontier.
 * The graph repeats typed/source admission after acquisition. No ordinal cursor
 * survives independently of the exact baseline and authenticated manifests. */
export function planCompilerWriterAcquisition(baseline:RetainedCompilerBaseline,inputs:readonly NerveEvaluationSupplementInput[],deliveryBlocked:ReadonlySet<string>=new Set(),deferDirectory=false,directoryRetry?:DirectoryRetry,deferredOffset?:number,catalogNeeded=false,boundedProof=false):CompilerWriterAcquisitionPlan|null {
 const facts=baseline.facts;if(!hasGoPhysicalCoordinates(facts)||facts.dependencyInventory.buildIdentityScope!=='complete-original-source-build-v2')return null;
 // A complete compiler index already accounts for every possible package-root
 // writer of the selected proof cone. Acquiring unrelated owners cannot close
 // that cone; it only makes a bounded customer proof wait for the whole repo.
 // If the index omits anything, retain the ordinary exhaustive schedule and
 // the graph's blocking omission uncertainty instead of inferring absence.
 const selected=new Set(facts.symbols.map(symbol=>symbol.id));
 const boundedIndex=boundedProof&&!facts.callBindingShards.index.truncated&&!facts.callBindingShards.index.writerIndexTruncated&&!facts.callBindingShards.index.omittedOwners&&!facts.callBindingShards.index.omittedSites;
 const baselineEffects=boundedIndex?goCompilerEffectRegistry(facts):undefined;
 if((facts.coordinateGaps?.length||catalogNeeded)&&!hasGoCoordinateCatalog(facts)&&!deliveryBlocked.has('@catalog'))return {baseline,owners:[],catalog:true,demandDigest:assuranceDigest({baseline:baseline.evidenceDigest,node:baseline.nodeReceiptDigest,catalog:true}),progress:{indexedOwners:facts.callBindingShards.index.owners.length,availableOwners:0,unattemptedOwners:0,blockedOwners:0,nativeOmittedOwners:facts.callBindingShards.index.omittedOwners,nativeOmittedSites:facts.callBindingShards.index.omittedSites,directoryComplete:false,directoryOwners:null,writerSearchComplete:false}};
 const verifyBinding=createCompilerSupplementBaselineValidator(baseline.evidence);
 const members=new Map<string,string>(),attempted=new Set<string>(),singletonBlocked=new Set<string>(),retry=new Set<string>();
 const progressDigests=new Set<string>(),providerSites=new Map<string,number>(),providerOccurrences=new Set<string>();
 const nominateProviders=(calls:ReadonlyArray<{kind:string;target?:string|undefined;owner:string;path:string;line:number;column:number}>)=>{
  for(const call of calls){
   if(call.kind!=='direct'||!call.target)continue;
   if(boundedIndex&&!selected.has(call.owner))continue;
   if(baselineEffects?.target(call.target)?.effect.status==='verified')continue;
   const occurrence=canonicalAssuranceJson([call.owner,call.path,call.line,call.column,call.target]);
   if(providerOccurrences.has(occurrence))continue;providerOccurrences.add(occurrence);
   providerSites.set(call.target,(providerSites.get(call.target)??0)+1);
  }
 };
 // Inline owners may already be fully delivered and therefore never need an
 // owner supplement. Their authenticated direct calls still nominate providers.
 nominateProviders(facts.calls);
 for(const input of inputs){
  if(assuranceDigest(input.baselineEvidence)!==baseline.evidenceDigest)continue;
  for(const batch of input.writerSupplements??[]){
   // The retained store exposes only complete closure-page groups. Their
   // members are authority just like ordinary writer units, but a closure
   // page has no request outcomes. Rejecting it here stranded an admitted
   // paged effect root and made each frontier retry the same acquisition.
   const manifest=validateCompilerSupplementOrClosureManifest(batch.manifest);verifyBinding(manifest.binding);progressDigests.add(assuranceDigest(manifest));
   const descriptors=new Map(manifest.units.map(unit=>[unit.unitKey,unit]));
   for(const value of batch.units){
    const unit=validateCompilerEvidenceUnit(value,manifest.binding.nativeIdentity),descriptor=descriptors.get(unit.unitKey),hash=assuranceDigest(unit);
    if(!descriptor||descriptor.payloadDigest!==hash)throw Error('Writer planning unit lacks retained manifest membership.');
    const previous=members.get(unit.unitKey);if(previous&&previous!==hash)throw Error('Writer planning sees conflicting native units.');members.set(unit.unitKey,hash);
    if(!previous&&(unit.value as {kind?:string}).kind==='GoCompilerOwnerAuthority')nominateProviders((unit.value as {calls:Array<{kind:string;target?:string|undefined;owner:string;path:string;line:number;column:number}>}).calls);
   }
   if(manifest.kind!=='GoCompilerEvidenceClosurePage')for(const outcome of manifest.outcomes){
    attempted.add(outcome.unitKey);
    if(outcome.status==='admitted'&&!members.has(outcome.unitKey))throw Error('Writer planning admission lacks its complete unit.');
    if(['byte-budget','closure-bound'].includes(outcome.status)&&manifest.request.unitKeys.length>1)retry.add(outcome.unitKey);
    else if(outcome.status!=='admitted')singletonBlocked.add(outcome.unitKey);
   }
  }
 }
 const matching=inputs.filter(input=>assuranceDigest(input.baselineEvidence)===baseline.evidenceDigest);
 const directory=admitGoWriterDirectory({baselineEvidence:baseline.evidence,revision:facts.revision,traceIds:baseline.traceIds,batches:matching.flatMap(input=>input.directorySupplements??[])});
 const sameDirectoryOffset=deferredOffset===undefined||deferredOffset===(directory?.nextOffset??0);
 if(!boundedIndex&&!directory?.complete&&(!deferDirectory||!sameDirectoryOffset||directoryRetry)){
  const request={offset:directory?.nextOffset??0,pageCount:256};
  return {baseline,owners:[],directory:request,...(sameDirectoryOffset&&directoryRetry?{retry:directoryRetry}:{}),demandDigest:assuranceDigest({baseline:baseline.evidenceDigest,node:baseline.nodeReceiptDigest,directory:request}),progress:{indexedOwners:facts.callBindingShards.index.owners.length,availableOwners:0,unattemptedOwners:0,blockedOwners:0,nativeOmittedOwners:facts.callBindingShards.index.omittedOwners,nativeOmittedSites:facts.callBindingShards.index.omittedSites,directoryComplete:false,directoryOwners:directory?.totalOwners??null,writerSearchComplete:false}};
 }
 const loaded=new Set(facts.callBindingShards.loaded.map(member=>member.digest)),inline=new Set(facts.symbols.map(symbol=>symbol.id));
 const priority=new Set(getGoUnreadWriterCandidates(facts).map(item=>item.owner));
 const available=new Set<string>(),unattempted:string[]=[],retryOwners:string[]=[],blocked:string[]=[];
 const indexed=new Map(facts.callBindingShards.index.owners.map(owner=>[owner.owner,owner]));
 for(const id of [...new Set([...indexed.keys(),...(directory?.owners??[])])].sort(order)){
  if(boundedIndex&&!selected.has(id)&&!priority.has(id))continue;
  const owner=indexed.get(id)??{owner:id,shards:[]};
  const key=ownerKey(owner.owner),shardsPresent=owner.shards.every(shard=>loaded.has(shard.digest)||members.has(shardKey(owner.owner,shard.digest)));
  if((inline.has(owner.owner)||members.has(key))&&shardsPresent){available.add(owner.owner);continue;}
  if(deliveryBlocked.has(owner.owner))blocked.push(owner.owner);
  else if(!attempted.has(key))unattempted.push(owner.owner);
  else if(retry.has(key)&&!singletonBlocked.has(key))retryOwners.push(owner.owner);
  else blocked.push(owner.owner);
 }
 const sort=(a:string,b:string)=>Number(priority.has(b))-Number(priority.has(a))||order(a,b);unattempted.sort(sort);retryOwners.sort(sort);
 // Retry batch pressure alone as a singleton; intrinsic singleton failure is
 // retained as an explicit frontier, not replayed without changed native input.
 const owners=unattempted.length?unattempted.slice(0,32):retryOwners.slice(0,1);
 const providerUnattempted=[...providerSites.keys()].filter(target=>!members.has(effectRootKey(target))&&!attempted.has(effectRootKey(target))&&!deliveryBlocked.has(effectRootKey(target))).sort((a,b)=>(providerSites.get(b)??0)-(providerSites.get(a)??0)||order(a,b));
 const providerRetry=[...providerSites.keys()].filter(target=>!members.has(effectRootKey(target))&&retry.has(effectRootKey(target))&&!singletonBlocked.has(effectRootKey(target))&&!deliveryBlocked.has(effectRootKey(target))).sort(order);
 const ownerAttempts=[...new Set([...indexed.keys(),...(directory?.owners??[])])].filter(owner=>attempted.has(ownerKey(owner))).length,providerAttempts=[...providerSites.keys()].filter(target=>attempted.has(effectRootKey(target))).length;
 const effectRoots=providerUnattempted.length?providerUnattempted.slice(0,32):providerRetry.slice(0,1);
 if(effectRoots.length&&(!owners.length||providerAttempts<ownerAttempts))return {baseline,owners:[],effectRoots,demandDigest:assuranceDigest({baseline:baseline.evidenceDigest,node:baseline.nodeReceiptDigest,effectRoots,progress:[...progressDigests].sort(order)}),progress:{indexedOwners:facts.callBindingShards.index.owners.length,availableOwners:available.size,unattemptedOwners:unattempted.length,blockedOwners:blocked.length,nativeOmittedOwners:facts.callBindingShards.index.omittedOwners,nativeOmittedSites:facts.callBindingShards.index.omittedSites,directoryComplete:directory?.complete??false,directoryOwners:directory?.totalOwners??null,writerSearchComplete:false}};
 if(!owners.length)return null;
 return {baseline,owners,demandDigest:assuranceDigest({baseline:baseline.evidenceDigest,node:baseline.nodeReceiptDigest,owners,progress:[...progressDigests].sort(order)}),progress:{indexedOwners:facts.callBindingShards.index.owners.length,availableOwners:available.size,unattemptedOwners:unattempted.length,blockedOwners:blocked.length,nativeOmittedOwners:facts.callBindingShards.index.omittedOwners,nativeOmittedSites:facts.callBindingShards.index.omittedSites,directoryComplete:directory?.complete??false,directoryOwners:directory?.totalOwners??null,writerSearchComplete:false}};
}

export interface NativeEvaluationAcquisitionPlan {
 baseline: Pick<RetainedCompilerBaseline,'evidenceDigest'|'nodeReceiptDigest'>;
 owners: [];
 evaluationDemand: {version?:3;actuals:unknown[];summaries:unknown[]};
 catalog?:never;effectRoots?:never;directory?:never;retry?:never;resourceRetry?:NativeResourceRetry;staticAcquisitionGeneration?:StaticAcquisitionGeneration;implementationRepair?:NativeImplementationRepair;
}
export interface CompilerWriterDelivery {status:'retained'|'pending'|'index-pending'|'blocked'|'no-new-delivery';requestedOwners:number;requestedEvaluationUnits?:number;requestedDirectoryPages?:number;requestedEffectRoots?:number;proofSatisfied:false}
export interface CompilerWriterAcquisitionRecovery {
 directory:string; analyses:AssuranceAnalysisStore; evidenceStore?:AssuranceEvidenceStore;
 sourceAuthority?:(request:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string})=>Promise<StaticAcquisitionRequest['sourceAuthority']>;
 reconcile(input:{requestId:string;tenantId:string;repositoryId:string},signal?:AbortSignal):Promise<unknown>;
}
export interface AcquisitionDescriptor {version:1;scope:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string};sourceAuthority?:NonNullable<StaticAcquisitionRequest['sourceAuthority']>;executionDeadline?:string;fundingMode?:'paid'|'operator';baselineEvidenceDigest:string;baselineNodeDigest:string;owners:string[];evaluationDemand?:{version?:3;actuals:unknown[];summaries:unknown[]};catalog?:true;effectRoots?:string[];carrierOwners?:CarrierOwnerDescriptor[];directory?:{offset:number;pageCount:number};retry?:DirectoryRetry;resourceRetry?:NativeResourceRetry;staticAcquisitionGeneration?:StaticAcquisitionGeneration;implementationRepair?:NativeImplementationRepair;request:StaticAcquisitionRequest}

export function verifyNativeAcquisitionDescriptor(descriptor:AcquisitionDescriptor):void {
 const basis=acquisitionIdentityBasis(descriptor),request=descriptor.request;
 if(descriptor.version!==1||!descriptor.evaluationDemand||descriptor.carrierOwners||descriptor.owners.length||request.requestId!==`native-evaluation-${assuranceDigest(basis).slice(7)}`||request.tenantId!==descriptor.scope.tenantId||request.repositoryId!==descriptor.scope.repositoryId||request.revision!==descriptor.scope.revision||request.executionDeadline!==descriptor.executionDeadline||request.fundingMode!==descriptor.fundingMode||canonicalAssuranceJson(request.sourceAuthority??null)!==canonicalAssuranceJson(descriptor.sourceAuthority??null)||request.sourceAuthority?.sourceAccessRef!==undefined&&request.sourceAuthority.sourceAccessRef!==descriptor.scope.sourceAccessRef||request.obligationIds.length||canonicalAssuranceJson(request.proofNodeIds)!==canonicalAssuranceJson(['native-evaluation-acquisition']))throw Error('Native acquisition descriptor authorization differs.');
 verifyAssuranceProofIntent(request.proofIntent,request);
 const intent=request.proofIntent as {kind:string;nodes:Array<{id:string;driverId:string;input:unknown}>};
 const expected={revision:descriptor.scope.revision,baselineNodeDigest:descriptor.baselineNodeDigest,...(descriptor.staticAcquisitionGeneration?{staticAcquisitionGeneration:validateStaticAcquisitionGeneration(descriptor.staticAcquisitionGeneration)}:{}),evaluationDemand:descriptor.evaluationDemand};
 if(intent.kind!=='qa-evidence-acquisition-intent'||intent.nodes.length!==1||intent.nodes[0]!.id!=='native-evaluation-acquisition'||intent.nodes[0]!.driverId!=='go-native-evaluation'||canonicalAssuranceJson(intent.nodes[0]!.input)!==canonicalAssuranceJson(expected))throw Error('Native acquisition input differs from its retained descriptor.');
 if(descriptor.implementationRepair&&(Object.keys(descriptor.implementationRepair).sort().join(',')!=='previousRequestId,previousResultDigest'||!/^native-evaluation-[a-f0-9]{64}$/.test(descriptor.implementationRepair.previousRequestId)||!/^sha256:[a-f0-9]{64}$/.test(descriptor.implementationRepair.previousResultDigest)))throw Error('Native implementation authorization is invalid.');
}

function verifyWriterEffectDescriptor(descriptor:AcquisitionDescriptor):void {
 const basis=acquisitionIdentityBasis(descriptor),request=descriptor.request;
 if(descriptor.version!==1||descriptor.evaluationDemand||descriptor.catalog||descriptor.directory||descriptor.retry||descriptor.carrierOwners||descriptor.owners.length||!descriptor.effectRoots?.length||descriptor.effectRoots.length>32||new Set(descriptor.effectRoots).size!==descriptor.effectRoots.length||request.requestId!==`writer-${assuranceDigest(basis).slice(7)}`||request.tenantId!==descriptor.scope.tenantId||request.repositoryId!==descriptor.scope.repositoryId||request.revision!==descriptor.scope.revision||request.executionDeadline!==descriptor.executionDeadline||request.fundingMode!==descriptor.fundingMode||canonicalAssuranceJson(request.sourceAuthority??null)!==canonicalAssuranceJson(descriptor.sourceAuthority??null)||request.obligationIds.length||canonicalAssuranceJson(request.proofNodeIds)!==canonicalAssuranceJson(['compiler-writer-acquisition']))throw Error('Writer effect-root descriptor authorization differs.');
 verifyAssuranceProofIntent(request.proofIntent,request);
 const intent=request.proofIntent as {kind:string;nodes:Array<{id:string;driverId:string;input:unknown}>};
 const expected={revision:descriptor.scope.revision,baselineNodeDigest:descriptor.baselineNodeDigest,...(descriptor.staticAcquisitionGeneration?{staticAcquisitionGeneration:validateStaticAcquisitionGeneration(descriptor.staticAcquisitionGeneration)}:{}),effectRoots:descriptor.effectRoots};
 if(intent.kind!=='qa-evidence-acquisition-intent'||intent.nodes.length!==1||intent.nodes[0]!.id!=='compiler-writer-acquisition'||intent.nodes[0]!.driverId!=='go-compiler-evidence'||canonicalAssuranceJson(intent.nodes[0]!.input)!==canonicalAssuranceJson(expected))throw Error('Writer effect-root input differs from its retained descriptor.');
 if(descriptor.implementationRepair&&(Object.keys(descriptor.implementationRepair).sort().join(',')!=='previousRequestId,previousResultDigest'||!/^writer-[a-f0-9]{64}$/.test(descriptor.implementationRepair.previousRequestId)||!/^sha256:[a-f0-9]{64}$/.test(descriptor.implementationRepair.previousResultDigest)))throw Error('Writer implementation authorization is invalid.');
}

function verifyCarrierDescriptor(descriptor:AcquisitionDescriptor):void {
 const basis=acquisitionIdentityBasis(descriptor),request=descriptor.request,units=descriptor.carrierOwners;
 if(descriptor.version!==1||descriptor.evaluationDemand||descriptor.catalog||descriptor.effectRoots||descriptor.directory||descriptor.retry||descriptor.resourceRetry||descriptor.implementationRepair||descriptor.owners.length||!Array.isArray(units)||!units.length||units.length>32||!units.every(carrierDescriptor)||new Set(units.map(carrierKey)).size!==units.length||request.requestId!==`writer-${assuranceDigest(basis).slice(7)}`||request.tenantId!==descriptor.scope.tenantId||request.repositoryId!==descriptor.scope.repositoryId||request.revision!==descriptor.scope.revision||request.executionDeadline!==descriptor.executionDeadline||request.fundingMode!==descriptor.fundingMode||canonicalAssuranceJson(request.sourceAuthority??null)!==canonicalAssuranceJson(descriptor.sourceAuthority??null)||request.obligationIds.length||canonicalAssuranceJson(request.proofNodeIds)!==canonicalAssuranceJson(['compiler-writer-acquisition']))throw Error('Carrier acquisition descriptor authorization differs.');
 verifyAssuranceProofIntent(request.proofIntent,request);
 const intent=request.proofIntent as {kind:string;nodes:Array<{id:string;driverId:string;input:unknown}>};
 const expected={revision:descriptor.scope.revision,baselineNodeDigest:descriptor.baselineNodeDigest,...(descriptor.staticAcquisitionGeneration?{staticAcquisitionGeneration:validateStaticAcquisitionGeneration(descriptor.staticAcquisitionGeneration)}:{}),carrierOwners:units};
 if(intent.kind!=='qa-evidence-acquisition-intent'||intent.nodes.length!==1||intent.nodes[0]!.id!=='compiler-writer-acquisition'||intent.nodes[0]!.driverId!=='go-compiler-evidence'||canonicalAssuranceJson(intent.nodes[0]!.input)!==canonicalAssuranceJson(expected))throw Error('Carrier acquisition intent differs from retained owner selection.');
}

/** Terminal dispatch notes only prevent starvation of later work. They never
 * count as coverage; changing baseline identity creates a fresh work scope. */
export async function readCompilerWriterBlockedOwners(directory:string,baseline:RetainedCompilerBaseline,scope:AcquisitionDescriptor['scope']&{sourceAuthority?:AcquisitionDescriptor['sourceAuthority']},signal?:AbortSignal):Promise<Set<string>>{
 const {sourceAuthority,...sourceScope}=scope;
 let names:string[];try{names=await readdir(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return new Set();throw error;}
 const blocked=new Set<string>();let total=0;
 for(const name of names.filter(n=>/^writer-[a-f0-9]{64}\.terminal\.json$/u.test(n)).sort()){
  signal?.throwIfAborted();const file=join(directory,name),size=(await stat(file)).size;total+=size;if(size>1024*1024||total>16*1024*1024)throw Error('Static acquisition scheduling window exceeded.');
  const note=JSON.parse(await readFile(file,{encoding:'utf8',signal}));
  if(note.version!==1||note.authority!=='scheduling-only'||!['blocked','no-new-delivery'].includes(note.status)||!Array.isArray(note.owners)||note.owners.length>32||note.owners.some((v:unknown)=>typeof v!=='string')||note.resultDigest!==null&&!/^sha256:[a-f0-9]{64}$/u.test(note.resultDigest))throw Error('Invalid static acquisition scheduling frontier.');
  if(note.directory!==undefined)continue;
  if(assuranceDigest(note.scope)!==assuranceDigest(sourceScope)||canonicalAssuranceJson(note.sourceAuthority??null)!==canonicalAssuranceJson(sourceAuthority??null)||note.baselineEvidenceDigest!==baseline.evidenceDigest||note.baselineNodeDigest!==baseline.nodeReceiptDigest)continue;
  if(note.effectRoots!==undefined&&(!Array.isArray(note.effectRoots)||note.effectRoots.length<1||note.effectRoots.length>32||new Set(note.effectRoots).size!==note.effectRoots.length||note.effectRoots.some((v:unknown)=>typeof v!=='string'||!v||Buffer.byteLength(v)>2048)||note.owners.length))throw Error('Invalid effect-root scheduling frontier.');
  if(note.carrierOwners!==undefined&&(!Array.isArray(note.carrierOwners)||!note.carrierOwners.length||note.carrierOwners.length>32||!note.carrierOwners.every(carrierDescriptor)||new Set(note.carrierOwners.map(carrierKey)).size!==note.carrierOwners.length||note.owners.length||note.effectRoots!==undefined||note.catalog!==undefined))throw Error('Invalid carrier scheduling frontier.');
  if(note.catalog!==undefined&&(note.catalog!==true||note.owners.length||note.effectRoots!==undefined))throw Error('Invalid catalog scheduling frontier.');
  const basis={scope:note.scope,...(note.sourceAuthority?{sourceAuthority:note.sourceAuthority}:{}),...(note.executionDeadline?{executionDeadline:note.executionDeadline}:{}),...(note.fundingMode?{fundingMode:note.fundingMode}:{}),baselineEvidenceDigest:note.baselineEvidenceDigest,baselineNodeDigest:note.baselineNodeDigest,owners:note.owners,...(note.catalog?{catalog:true}:{}),...(note.effectRoots?{effectRoots:note.effectRoots}:{}),...(note.carrierOwners?{carrierOwners:note.carrierOwners}:{}),...(note.staticAcquisitionGeneration?{staticAcquisitionGeneration:validateStaticAcquisitionGeneration(note.staticAcquisitionGeneration)}:{})};
  if(name!==`writer-${assuranceDigest(basis).slice(7)}.terminal.json`)throw Error('Static acquisition scheduling identity differs.');
  const descriptorPath=join(directory,name.replace('.terminal.json','.json'));if((await stat(descriptorPath)).size>1024*1024)throw Error('Static acquisition descriptor exceeds its bound.');
  const descriptor=JSON.parse(await readFile(descriptorPath,{encoding:'utf8',signal})) as AcquisitionDescriptor;
  if(assuranceDigest(descriptor)!==note.descriptorDigest||descriptor.request.requestId!==name.slice(0,-'.terminal.json'.length)||assuranceDigest(acquisitionIdentityBasis(descriptor))!==assuranceDigest(basis)||descriptor.request.executionDeadline!==note.executionDeadline||descriptor.request.fundingMode!==note.fundingMode||canonicalAssuranceJson(descriptor.request.sourceAuthority??null)!==canonicalAssuranceJson(note.sourceAuthority??null))throw Error('Static acquisition terminal descriptor differs.');
  if(note.carrierOwners)verifyCarrierDescriptor(descriptor);
  verifyAssuranceProofIntent(descriptor.request.proofIntent,descriptor.request);
  if(note.catalog)blocked.add('@catalog');
  for(const owner of note.owners)blocked.add(owner);for(const target of note.effectRoots??[])blocked.add(effectRootKey(target));
  for(const unit of note.carrierOwners??[])blocked.add(carrierKey(unit));
 }
 return blocked;
}

/** A failed directory request may defer enumeration, never known-owner work.
 * These local notes only affect fairness. They cannot certify directory coverage
 * or writer absence; a later retry must reconcile the exact prior request. */
export async function readCompilerWriterDirectorySchedule(directory:string,baseline:RetainedCompilerBaseline,scope:AcquisitionDescriptor['scope']&{sourceAuthority?:AcquisitionDescriptor['sourceAuthority']},signal?:AbortSignal):Promise<{deferred:boolean;offset?:number;retry?:DirectoryRetry;retryAt?:number}>{
 const {sourceAuthority,...sourceScope}=scope;
 let names:string[];try{names=await readdir(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {deferred:false};throw error;}
 let total=0,deferred=false,latest:{attempt:number;note:any;descriptor:AcquisitionDescriptor}|undefined;
 for(const name of names.filter(n=>/^writer-[a-f0-9]{64}\.terminal\.json$/u.test(n)).sort()){
  signal?.throwIfAborted();const file=join(directory,name),size=(await stat(file)).size;total+=size;if(size>1024*1024||total>16*1024*1024)throw Error('Static acquisition scheduling window exceeded.');
  const note=JSON.parse(await readFile(file,{encoding:'utf8',signal}));if(note.directory===undefined)continue;
  if(note.version!==1||note.authority!=='scheduling-only'||!['blocked','no-new-delivery'].includes(note.status)||!Array.isArray(note.owners)||note.owners.length||!note.directory||Object.keys(note.directory).sort().join(',')!=='offset,pageCount'||!Number.isSafeInteger(note.directory.offset)||note.directory.offset<0||note.directory.offset%32||!Number.isSafeInteger(note.directory.pageCount)||note.directory.pageCount<1||note.directory.pageCount>256||note.resultDigest!==null&&!/^sha256:[a-f0-9]{64}$/u.test(note.resultDigest))throw Error('Invalid directory scheduling frontier.');
  if(assuranceDigest(note.scope)!==assuranceDigest(sourceScope)||canonicalAssuranceJson(note.sourceAuthority??null)!==canonicalAssuranceJson(sourceAuthority??null)||note.baselineEvidenceDigest!==baseline.evidenceDigest||note.baselineNodeDigest!==baseline.nodeReceiptDigest)continue;
  const basis={scope:note.scope,...(note.sourceAuthority?{sourceAuthority:note.sourceAuthority}:{}),...(note.executionDeadline?{executionDeadline:note.executionDeadline}:{}),...(note.fundingMode?{fundingMode:note.fundingMode}:{}),baselineEvidenceDigest:note.baselineEvidenceDigest,baselineNodeDigest:note.baselineNodeDigest,owners:note.owners,directory:note.directory,...(note.retry?{retry:note.retry}:{}),...(note.staticAcquisitionGeneration?{staticAcquisitionGeneration:validateStaticAcquisitionGeneration(note.staticAcquisitionGeneration)}:{})};
  if(name!==`writer-${assuranceDigest(basis).slice(7)}.terminal.json`)throw Error('Directory scheduling identity differs.');
  const descriptorPath=join(directory,name.replace('.terminal.json','.json'));if((await stat(descriptorPath)).size>1024*1024)throw Error('Static acquisition descriptor exceeds its bound.');
  const descriptor=JSON.parse(await readFile(descriptorPath,{encoding:'utf8',signal}));
  if(assuranceDigest(descriptor)!==note.descriptorDigest||descriptor.request.requestId!==name.slice(0,-'.terminal.json'.length)||assuranceDigest(acquisitionIdentityBasis(descriptor))!==assuranceDigest(basis)||descriptor.request.executionDeadline!==note.executionDeadline||descriptor.request.fundingMode!==note.fundingMode||canonicalAssuranceJson(descriptor.request.sourceAuthority??null)!==canonicalAssuranceJson(note.sourceAuthority??null))throw Error('Directory terminal descriptor differs.');
  verifyAssuranceProofIntent(descriptor.request.proofIntent,descriptor.request);
  const nodes=descriptor.request.proofIntent.nodes;if(nodes.length!==1||nodes[0].driverId!=='go-compiler-evidence'||nodes[0].input.baselineNodeDigest!==baseline.nodeReceiptDigest||assuranceDigest(nodes[0].input.directory)!==assuranceDigest(note.directory))throw Error('Directory terminal request differs.');
  const attempt=descriptor.retry?.attempt??0;
  if(!Number.isSafeInteger(attempt)||attempt<0||attempt>compilerDirectoryRetryPolicy.maxRetries)throw Error('Directory retry generation is invalid.');
  if(descriptor.retry&&(!/^writer-[a-f0-9]{64}$/.test(descriptor.retry.previousRequestId)||!/^sha256:[a-f0-9]{64}$/.test(descriptor.retry.previousResultDigest)))throw Error('Directory retry predecessor is invalid.');
  if(!latest||note.directory.offset>latest.note.directory.offset||note.directory.offset===latest.note.directory.offset&&attempt>latest.attempt)latest={attempt,note,descriptor};
  deferred=true;
 }
 if(latest?.note.retryableFailure&&latest.attempt<compilerDirectoryRetryPolicy.maxRetries){
  const failure=latest.note.retryableFailure;
  if(!['GO_STATIC_IMAGE_READ_TIMEOUT','GO_STATIC_IMAGE_READ_CONNECTION'].includes(failure.code)||!Number.isFinite(Date.parse(failure.finishedAt))||latest.note.resultDigest===null)throw Error('Directory retry classification is invalid.');
  const retryAt=Date.parse(failure.finishedAt)+retryDelay(latest.attempt);
  if(Date.now()>=retryAt)return {deferred,offset:latest.note.directory.offset,retry:{attempt:latest.attempt+1,previousRequestId:latest.descriptor.request.requestId,previousResultDigest:latest.note.resultDigest}};
  return {deferred,offset:latest.note.directory.offset,retryAt};
 }
 return {deferred,...(latest?{offset:latest.note.directory.offset}:{})};
}

export async function readCompilerWriterDeferredDirectory(directory:string,baseline:RetainedCompilerBaseline,scope:AcquisitionDescriptor['scope'],signal?:AbortSignal):Promise<boolean>{return (await readCompilerWriterDirectorySchedule(directory,baseline,scope,signal)).deferred;}

async function classifiedDirectoryFailure(result:{operationStatus:string;finishedAt?:string;nodes?:AssuranceProofNodeResult[]},recovery:CompilerWriterAcquisitionRecovery):Promise<{code:string;finishedAt:string}|undefined>{
 if(result.operationStatus!=='blocked'||result.nodes?.length!==1||result.nodes[0]!.status!=='blocked'||!result.finishedAt||!Number.isFinite(Date.parse(result.finishedAt)))return undefined;
 const node=result.nodes[0]!;let output=node.output;
 if(node.retainedEvidence?.output){if(!recovery.evidenceStore)return undefined;output=await recovery.evidenceStore.read(node.retainedEvidence.output,1048576);}
 if(!node.outputDigest||output===undefined||assuranceDigest(output)!==node.outputDigest)return undefined;
 const failure=(output as {failure?:{kind?:unknown;code?:unknown}})?.failure;
 if(failure?.kind!=='adapter-error'||!['GO_STATIC_IMAGE_READ_TIMEOUT','GO_STATIC_IMAGE_READ_CONNECTION'].includes(String(failure.code)))return undefined;
 return {code:String(failure.code),finishedAt:result.finishedAt};
}

/** Only authenticated resource-admission refusals are retried. The daemon
 * settled flag is checked separately: pressure alone cannot prove cleanup. */
export async function classifiedNativeResourceFailure(result:{operationStatus:string;finishedAt?:string;nodes?:AssuranceProofNodeResult[]},recovery:Pick<CompilerWriterAcquisitionRecovery,'evidenceStore'>):Promise<{code:string;finishedAt:string}|undefined>{
 if(result.operationStatus!=='blocked'||result.nodes?.length!==1||result.nodes[0]!.status!=='blocked'||!result.finishedAt||!Number.isFinite(Date.parse(result.finishedAt)))return undefined;
 const node=result.nodes[0]!;let output=node.output;
 if(node.retainedEvidence?.output){if(!recovery.evidenceStore)return undefined;output=await recovery.evidenceStore.read(node.retainedEvidence.output,1048576);}
 if(!node.outputDigest||output===undefined||assuranceDigest(output)!==node.outputDigest)return undefined;
 const failure=(output as {failure?:{kind?:unknown;code?:unknown;diagnostic?:{retryable?:unknown;category?:unknown}}})?.failure;
 const category=failure?.code==='BUILD_MEMORY_PRESSURE'?'worker-memory-pressure':failure?.code==='BUILD_STORAGE_PRESSURE'?'worker-storage-pressure':undefined;
 if(failure?.kind!=='adapter-error'||!category||failure.diagnostic?.retryable!==true||failure.diagnostic.category!==category)return undefined;
 return {code:String(failure.code),finishedAt:result.finishedAt};
}

/** Historical notes lack a failure classification. Reconcile and authenticate
 * their original receipt instead of trusting or rewriting local scheduling notes. */
export async function eligibleNativeResourceRetry(descriptor:AcquisitionDescriptor,resultDigest:string|null,port:WorldsDaemonExecutionPort,recovery:CompilerWriterAcquisitionRecovery,signal:AbortSignal,forScheduling=false,currentGeneration?:StaticAcquisitionGeneration,onDeferred?:(retryAt:number)=>void):Promise<NativeResourceRetry|undefined>{
 const attempt=descriptor.resourceRetry?.attempt??0;
 if(!Number.isSafeInteger(attempt)||attempt<0||attempt>=nativeResourceRetryPolicy.maxRetries||!descriptor.evaluationDemand||!resultDigest)return undefined;
 verifyNativeAcquisitionDescriptor(descriptor);
 const prior=await recovery.reconcile({requestId:descriptor.request.requestId,tenantId:descriptor.scope.tenantId,repositoryId:descriptor.scope.repositoryId},signal) as {status?:string;executionSettled?:boolean;result?:unknown};
 if(prior.status!=='completed'||prior.executionSettled!==true||!prior.result)return undefined;
 const verified=await port.verifyAcquisitionResult(prior.result,descriptor.request,signal);
 if(verified.evidenceDigest!==resultDigest)throw Error('Native resource retry result identity differs.');
 const failure=await classifiedNativeResourceFailure(verified,recovery);
 if(!failure)return undefined;
 const retryAt=Date.parse(failure.finishedAt)+nativeRetryDelay(attempt);if(Date.now()<retryAt){onDeferred?.(retryAt);return undefined;}
 const retry={attempt:attempt+1,previousRequestId:descriptor.request.requestId,previousResultDigest:resultDigest};
 if(forScheduling){
  const {resourceRetry:_oldRetry,...originalBasis}=acquisitionIdentityBasis(descriptor);
  const basis={...originalBasis,...(currentGeneration?{staticAcquisitionGeneration:validateStaticAcquisitionGeneration(currentGeneration)}:{})};
  const requestId=`native-evaluation-${assuranceDigest({...basis,resourceRetry:retry}).slice(7)}`;
  try{await stat(join(recovery.directory,`${requestId}.terminal.json`));return undefined;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const next=await recovery.reconcile({requestId,tenantId:descriptor.scope.tenantId,repositoryId:descriptor.scope.repositoryId},signal) as {status?:string;executionSettled?:boolean;result?:unknown};
  if(next.status==='completed'&&next.executionSettled===true&&next.result){
   // A successful retry has no terminal failure note. Read its exact saved
   // authorization to avoid nominating the same completed generation forever.
   const savedFile=join(recovery.directory,`${requestId}.json`);if((await stat(savedFile)).size>1048576)throw Error('Native retry descriptor exceeds its bound.');
   const saved=JSON.parse(await readFile(savedFile,{encoding:'utf8',signal})) as AcquisitionDescriptor;
   const {version,request}=saved,savedBasis=acquisitionIdentityBasis(saved);
   if(version!==1||request.requestId!==requestId||assuranceDigest(savedBasis)!==assuranceDigest({...basis,resourceRetry:retry}))throw Error('Native retry completion descriptor differs.');
   const admitted=await port.verifyAcquisitionResult(next.result,request,signal);
   if(admitted.operationStatus==='passed'&&admitted.nodes?.some(node=>node.status==='passed'&&node.retainedEvidence?.nativeCompiler?.indexStatus==='retained'))return undefined;
  }
 }
 return retry;
}

function nativePublicationFailed(node:AssuranceProofNodeResult):boolean {
 const delivery=node.compilerSupplementDelivery;
 return node.status==='passed'&&delivery?.version===1&&delivery.status!=='complete'&&delivery.reason==='publication-failed';
}

/** An implementation change can repair a failed static reader. It never
 * retries semantic unavailability or runtime effects. A passed reader with an
 * authenticated publication failure remains incomplete delivery. */
export async function eligibleNativeImplementationRepair(descriptor:AcquisitionDescriptor,resultDigest:string|null,current:StaticAcquisitionGeneration,port:WorldsDaemonExecutionPort,recovery:CompilerWriterAcquisitionRecovery,signal:AbortSignal,forScheduling=false):Promise<NativeImplementationRepair|undefined>{
 validateStaticAcquisitionGeneration(current);
 verifyNativeAcquisitionDescriptor(descriptor);
 if(!descriptor.evaluationDemand||descriptor.staticAcquisitionGeneration&&assuranceDigest(validateStaticAcquisitionGeneration(descriptor.staticAcquisitionGeneration))===assuranceDigest(current))return undefined;
 const prior=await recovery.reconcile({requestId:descriptor.request.requestId,tenantId:descriptor.scope.tenantId,repositoryId:descriptor.scope.repositoryId},signal) as {status?:string;executionSettled?:boolean;result?:unknown};
 if(prior.status!=='completed'||prior.executionSettled!==true||!prior.result)return undefined;
 const verified=await port.verifyAcquisitionResult(prior.result,descriptor.request,signal);
 if(resultDigest!==null&&verified.evidenceDigest!==resultDigest)throw Error('Native implementation repair result differs.');
 resultDigest=verified.evidenceDigest;
 if(verified.nodes?.length!==1||verified.nodes[0]!.nodeId!=='native-evaluation-acquisition')return undefined;
 const node=verified.nodes[0]!;
 if(verified.operationStatus==='passed'){
  if(!nativePublicationFailed(node))return undefined;
 }else{
  if(verified.operationStatus!=='blocked'||node.status!=='blocked')return undefined;
  let output=node.output;
  if(node.retainedEvidence?.output){if(!recovery.evidenceStore)return undefined;output=await recovery.evidenceStore.read(node.retainedEvidence.output,1048576);}
  if(!node.outputDigest||output===undefined||assuranceDigest(output)!==node.outputDigest)return undefined;
  const failure=(output as {failure?:{kind?:unknown;code?:unknown}})?.failure;
  // A prior native-only build could be refused by the application-state gate
  // before the worker had a chance to collect compiler evidence. Revisit that
  // exact failed request only after the source-bound implementation generation
  // changes; the new attempt still has to pass normal physical verification.
  if(failure?.kind!=='adapter-error'||failure.code!=='EXECUTION_FAILED'&&failure.code!=='STATE_RUNTIME_UNAVAILABLE'&&!(failure.code==='STATIC_ACQUISITION_GENERATION_MISMATCH'&&descriptor.staticAcquisitionGeneration))return undefined;
 }
 const repair={previousRequestId:descriptor.request.requestId,previousResultDigest:resultDigest};
 if(forScheduling){
  const {resourceRetry:_retry,staticAcquisitionGeneration:_generation,...basis}=acquisitionIdentityBasis(descriptor),nextBasis={...basis,staticAcquisitionGeneration:current},requestId=`native-evaluation-${assuranceDigest(nextBasis).slice(7)}`;
  try{await stat(join(recovery.directory,`${requestId}.terminal.json`));return undefined;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const next=await recovery.reconcile({requestId,tenantId:descriptor.scope.tenantId,repositoryId:descriptor.scope.repositoryId},signal) as {status?:string;executionSettled?:boolean;result?:unknown};
  if(next.status==='completed'&&next.executionSettled===true&&next.result){
   const file=join(recovery.directory,`${requestId}.json`);if((await stat(file)).size>1048576)throw Error('Native repair descriptor exceeds its bound.');
   const saved=JSON.parse(await readFile(file,{encoding:'utf8',signal})) as AcquisitionDescriptor;
   if(saved.version!==1||saved.request.requestId!==requestId||assuranceDigest(acquisitionIdentityBasis(saved))!==assuranceDigest(nextBasis))throw Error('Native implementation completion descriptor differs.');
   const admitted=await port.verifyAcquisitionResult(next.result,saved.request,signal);
   if(admitted.operationStatus==='passed'&&admitted.nodes?.some(row=>row.status==='passed'&&row.retainedEvidence?.nativeCompiler?.indexStatus==='retained'))return undefined;
  }
 }
 return repair;
}

/** Only a changed owned reader implementation can revisit an authenticated,
 * cleanup-settled adapter failure. The old terminal note remains immutable. */
export async function eligibleWriterEffectImplementationRepair(descriptor:AcquisitionDescriptor,resultDigest:string,current:StaticAcquisitionGeneration,port:WorldsDaemonExecutionPort,recovery:CompilerWriterAcquisitionRecovery,signal:AbortSignal):Promise<NativeImplementationRepair|undefined>{
 verifyWriterEffectDescriptor(descriptor);validateStaticAcquisitionGeneration(current);
 if(descriptor.staticAcquisitionGeneration&&assuranceDigest(descriptor.staticAcquisitionGeneration)===assuranceDigest(current))return undefined;
 const terminalPath=join(recovery.directory,`${descriptor.request.requestId}.terminal.json`);if((await stat(terminalPath)).size>1048576)throw Error('Writer repair terminal exceeds its bound.');
 const note=JSON.parse(await readFile(terminalPath,{encoding:'utf8',signal}));
 const {version:_version,authority:_authority,status:_status,resultDigest:_result,descriptorDigest:_descriptor,retryableFailure:_failure,...noteBasis}=note;
 if(note.version!==1||note.authority!=='scheduling-only'||note.status!=='blocked'||note.resultDigest!==resultDigest||note.descriptorDigest!==assuranceDigest(descriptor)||note.executionDeadline!==descriptor.executionDeadline||note.fundingMode!==descriptor.fundingMode||assuranceDigest(acquisitionIdentityBasis(descriptor))!==assuranceDigest(noteBasis))throw Error('Writer repair predecessor terminal differs.');
 const prior=await recovery.reconcile({requestId:descriptor.request.requestId,tenantId:descriptor.scope.tenantId,repositoryId:descriptor.scope.repositoryId},signal) as {status?:string;executionSettled?:boolean;result?:unknown};
 if(prior.status!=='completed'||prior.executionSettled!==true||!prior.result)return undefined;
 const verified=await port.verifyAcquisitionResult(prior.result,descriptor.request,signal);
 if(verified.evidenceDigest!==resultDigest||verified.operationStatus!=='blocked'||verified.nodes?.length!==1||verified.nodes[0]!.nodeId!=='compiler-writer-acquisition'||verified.nodes[0]!.status!=='blocked')return undefined;
 const node=verified.nodes[0]!;let output=node.output;
 if(node.retainedEvidence?.output){if(!recovery.evidenceStore)return undefined;output=await recovery.evidenceStore.read(node.retainedEvidence.output,1048576);}
 if(!node.outputDigest||output===undefined||assuranceDigest(output)!==node.outputDigest)return undefined;
 const failure=(output as {failure?:{kind?:unknown;code?:unknown}})?.failure;
 if(failure?.kind!=='adapter-error'||typeof failure.code!=='string')return undefined;
 return {previousRequestId:descriptor.request.requestId,previousResultDigest:resultDigest};
}

export interface WriterEffectRepairPlan {baseline:Pick<RetainedCompilerBaseline,'evidenceDigest'|'nodeReceiptDigest'>;owners:[];effectRoots:string[];staticAcquisitionGeneration:StaticAcquisitionGeneration;implementationRepair:NativeImplementationRepair}
function deliveredWriterEffectRoots(baseline:RetainedCompilerBaseline,inputs:readonly NerveEvaluationSupplementInput[],roots:readonly string[]):boolean{
 const wanted=new Map(roots.map(root=>[effectRootKey(root),root])),found=new Set<string>(),verifyBinding=createCompilerSupplementBaselineValidator(baseline.evidence);
 for(const input of inputs){
  if(assuranceDigest(input.baselineEvidence)!==baseline.evidenceDigest)continue;
  for(const batch of input.writerSupplements??[]){
   const manifest=validateCompilerSupplementOrClosureManifest(batch.manifest);verifyBinding(manifest.binding);
   const descriptors=new Map(manifest.units.map(unit=>[unit.unitKey,unit]));
   for(const value of batch.units){
    if(!wanted.has(value.unitKey))continue;
    const unit=validateCompilerEvidenceUnit(value,manifest.binding.nativeIdentity),descriptor=descriptors.get(unit.unitKey);
    if(!descriptor||descriptor.payloadDigest!==assuranceDigest(unit))throw Error('Delivered writer effect root lacks retained manifest membership.');
    if((unit.value as {kind?:string;target?:string}).kind==='GoEffectRootAuthority'&&(unit.value as {target?:string}).target===wanted.get(unit.unitKey))found.add(unit.unitKey);
   }
  }
 }
 // Scheduling only. The graph independently checks complete page assembly,
 // typed source, and the effect semantics before certifying anything.
 return found.size===wanted.size;
}
export async function readCompilerWriterEffectRepair(directory:string,baseline:RetainedCompilerBaseline,inputs:readonly NerveEvaluationSupplementInput[],scope:AcquisitionDescriptor['scope']&{sourceAuthority?:AcquisitionDescriptor['sourceAuthority']},request:AcquisitionRequestScope,current:StaticAcquisitionGeneration,port:WorldsDaemonExecutionPort,recovery:CompilerWriterAcquisitionRecovery,signal:AbortSignal):Promise<WriterEffectRepairPlan|undefined>{
 await readCompilerWriterBlockedOwners(directory,baseline,scope,signal);
 let names:string[];try{names=await readdir(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
 for(const name of names.filter(n=>/^writer-[a-f0-9]{64}\.terminal\.json$/u.test(n)).sort()){
  signal.throwIfAborted();const path=join(directory,name),note=JSON.parse(await readFile(path,{encoding:'utf8',signal}));
  if(note.status!=='blocked'||!Array.isArray(note.effectRoots)||!note.effectRoots.length||!/^sha256:[a-f0-9]{64}$/.test(note.resultDigest??''))continue;
  if(assuranceDigest(note.scope)!==assuranceDigest({tenantId:scope.tenantId,repositoryId:scope.repositoryId,revision:scope.revision,sourceAccessRef:scope.sourceAccessRef})||canonicalAssuranceJson(note.sourceAuthority??null)!==canonicalAssuranceJson(scope.sourceAuthority??null)||note.fundingMode!==request.fundingMode||note.baselineEvidenceDigest!==baseline.evidenceDigest||note.baselineNodeDigest!==baseline.nodeReceiptDigest)continue;
  const file=join(directory,name.replace('.terminal.json','.json'));if((await stat(file)).size>1048576)throw Error('Writer repair predecessor exceeds its bound.');
  const descriptor=JSON.parse(await readFile(file,{encoding:'utf8',signal})) as AcquisitionDescriptor;
  verifyWriterEffectDescriptor(descriptor);
  if(assuranceDigest(descriptor)!==note.descriptorDigest||descriptor.request.requestId!==name.slice(0,-'.terminal.json'.length)||descriptor.request.executionDeadline!==note.executionDeadline||descriptor.request.fundingMode!==note.fundingMode)throw Error('Writer repair predecessor terminal identity differs.');
  if(deliveredWriterEffectRoots(baseline,inputs,descriptor.effectRoots!))continue;
  const repair=await eligibleWriterEffectImplementationRepair(descriptor,note.resultDigest,current,port,recovery,signal);
  if(!repair)continue;
  const {staticAcquisitionGeneration:_old,executionDeadline:_deadline,...basis}=acquisitionIdentityBasis(descriptor),nextDeadline=request.executionDeadline??request.attemptLease?.expiresAt,nextBasis={...basis,...(nextDeadline?{executionDeadline:nextDeadline}:{}),staticAcquisitionGeneration:current},nextId=`writer-${assuranceDigest(nextBasis).slice(7)}`;
  try{await stat(join(directory,`${nextId}.terminal.json`));continue;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  return {baseline,owners:[],effectRoots:descriptor.effectRoots!,staticAcquisitionGeneration:current,implementationRepair:repair};
 }
 return undefined;
}

/** A durable dispatch descriptor is scheduling metadata, not a proof job.
 * Reconcile precedes every dispatch. A changed analysis never changes the ID
 * or original signed analysis of the same baseline/owner acquisition. */
export interface PreparedCompilerWriterAcquisition {requestId:string;descriptorDigest:string;analysisDigest:string;scope:AcquisitionDescriptor['scope'];sourceAuthority?:AcquisitionDescriptor['sourceAuthority']}
type StaticAcquisitionPlan=Pick<AcquisitionDescriptor,'owners'|'evaluationDemand'|'catalog'|'effectRoots'|'carrierOwners'|'directory'|'retry'|'resourceRetry'|'staticAcquisitionGeneration'|'implementationRepair'>&{baseline:Pick<RetainedCompilerBaseline,'evidenceDigest'|'nodeReceiptDigest'>};
type AcquisitionRequestScope=Pick<AssuranceSpineAnalysisRequest,'tenantId'|'repositoryId'|'revision'|'sourceAccessRef'>&{sourceAuthority?:NonNullable<StaticAcquisitionRequest['sourceAuthority']>;attemptLease?:AttemptLease;executionDeadline?:string;fundingMode?:'paid'|'operator'};
export type PreparedCompilerWriterDelivery=CompilerWriterDelivery|{status:'absent';requestedOwners:number;proofSatisfied:false};
function preparedReference(saved:AcquisitionDescriptor):PreparedCompilerWriterAcquisition{return {requestId:saved.request.requestId,descriptorDigest:assuranceDigest(saved),analysisDigest:saved.request.analysisDigest,scope:structuredClone(saved.scope),...(saved.sourceAuthority?{sourceAuthority:structuredClone(saved.sourceAuthority)}:{})};}
async function prepareAcquisitionDescriptor(plan:StaticAcquisitionPlan,request:AcquisitionRequestScope,analysis:Pick<AssuranceSpineAnalysisResult,'digest'|'graphDigest'>,recovery:CompilerWriterAcquisitionRecovery,parentSignal?:AbortSignal){
 const timeout=AbortSignal.timeout(120000),signal=parentSignal?AbortSignal.any([parentSignal,timeout]):timeout;signal.throwIfAborted();
 const evaluationDemand='evaluationDemand' in plan?plan.evaluationDemand:undefined;
 if(evaluationDemand&&(plan.owners.length||plan.catalog!==undefined||plan.effectRoots!==undefined||plan.carrierOwners!==undefined||plan.directory!==undefined||plan.retry!==undefined))throw Error('Native evaluation acquisition cannot include writer selectors.');
 const resourceRetry='resourceRetry' in plan?plan.resourceRetry:undefined;
 const generation='staticAcquisitionGeneration' in plan&&plan.staticAcquisitionGeneration?validateStaticAcquisitionGeneration(plan.staticAcquisitionGeneration):undefined;
 const implementationRepair='implementationRepair' in plan?plan.implementationRepair:undefined;
 if((generation||implementationRepair)&&!evaluationDemand&&!plan.effectRoots&&!plan.carrierOwners||implementationRepair&&!generation)throw Error('Implementation repair needs a generation-bound static demand.');
 if(implementationRepair&&!evaluationDemand&&(plan.owners.length||!plan.effectRoots?.length||plan.catalog||plan.directory||plan.retry||resourceRetry))throw Error('Writer repair requires exact effect roots only.');
 if(plan.carrierOwners&&(plan.owners.length||plan.effectRoots||plan.catalog||plan.directory||plan.retry||resourceRetry||implementationRepair||!plan.carrierOwners.length||plan.carrierOwners.length>32||!plan.carrierOwners.every(carrierDescriptor)||new Set(plan.carrierOwners.map(carrierKey)).size!==plan.carrierOwners.length))throw Error('Carrier acquisition requires exact native owner descriptors.');
 const evaluationCount=evaluationDemand?{requestedEvaluationUnits:evaluationDemand.actuals.length+evaluationDemand.summaries.length}:{};
 const nodeId=evaluationDemand?'native-evaluation-acquisition':'compiler-writer-acquisition',scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision,sourceAccessRef:request.sourceAccessRef};
 const executionDeadline=request.executionDeadline??(request.attemptLease?validateAttemptLease(request.attemptLease,{...scope,grantGeneration:request.sourceAuthority?.grantGeneration??0}).expiresAt:undefined);
 const fundingMode=request.fundingMode;
 if(fundingMode==='paid'&&(!request.attemptLease&&!request.executionDeadline||!executionDeadline)||fundingMode==='operator'&&request.attemptLease||request.attemptLease&&fundingMode!=='paid')throw Error('Static acquisition funding mode differs from its lease.');
 if(executionDeadline!==undefined&&(typeof executionDeadline!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(executionDeadline)||new Date(executionDeadline).toISOString()!==executionDeadline))throw Error('Static acquisition execution deadline is invalid.');
 const basis={scope,...(request.sourceAuthority?{sourceAuthority:request.sourceAuthority}:{}),...(executionDeadline?{executionDeadline}:{}),...(fundingMode?{fundingMode}:{}),baselineEvidenceDigest:plan.baseline.evidenceDigest,baselineNodeDigest:plan.baseline.nodeReceiptDigest,owners:plan.owners,...(evaluationDemand?{evaluationDemand}:{}),...(plan.catalog?{catalog:true as const}:{}),...(plan.effectRoots?{effectRoots:plan.effectRoots}:{}),...(plan.carrierOwners?{carrierOwners:plan.carrierOwners}:{}),...(plan.directory?{directory:plan.directory}:{}),...(plan.retry?{retry:plan.retry}:{}),...(resourceRetry?{resourceRetry}:{}),...(generation?{staticAcquisitionGeneration:generation}:{})};
 const requestId=`${evaluationDemand?'native-evaluation':'writer'}-${assuranceDigest(basis).slice(7)}`;
 const body={schemaVersion:1,kind:'qa-evidence-acquisition-intent',graphDigest:`sha256:${analysis.graphDigest}`,revision:request.revision,nodes:[{id:nodeId,role:'observation',driverId:evaluationDemand?'go-native-evaluation':'go-compiler-evidence',component:'compiler-evidence',fidelity:'real',code:'extracted',dependsOn:[],input:{revision:request.revision,baselineNodeDigest:plan.baseline.nodeReceiptDigest,...(generation?{staticAcquisitionGeneration:generation}:{}),...(evaluationDemand?{evaluationDemand}:plan.catalog?{catalog:true}:plan.effectRoots?{effectRoots:plan.effectRoots}:plan.carrierOwners?{carrierOwners:plan.carrierOwners}:plan.directory?{directory:plan.directory}:{owners:plan.owners})}}]};
 const proofIntent={...body,digest:assuranceDigest(body)};
 verifyAssuranceProofIntent(proofIntent,{revision:request.revision,proofNodeIds:[nodeId]});
 const acquisition={schemaVersion:1 as const,requestId,tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision,...(request.sourceAuthority?{sourceAuthority:request.sourceAuthority}:{}),...(executionDeadline?{executionDeadline}:{}),...(fundingMode?{fundingMode}:{}),analysisDigest:analysis.digest,obligationIds:[],proofNodeIds:[nodeId],proofIntent};
 const descriptor:AcquisitionDescriptor={version:1,...basis,...(implementationRepair?{implementationRepair}:{}),request:acquisition},file=join(recovery.directory,`${requestId}.json`);
 if(descriptor.carrierOwners)verifyCarrierDescriptor(descriptor);
 await mkdir(recovery.directory,{recursive:true,mode:0o700});
 const bytes=canonicalAssuranceJson(descriptor);if(Buffer.byteLength(bytes)>1024*1024)throw Error('Static acquisition descriptor exceeds its bound.');
 const temp=`${file}.${randomUUID()}.tmp`,handle=await open(temp,'wx',0o600);
 try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}
 try{await link(temp,file);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}finally{await unlink(temp);}
 await syncDirectory(recovery.directory);
 signal.throwIfAborted();if((await stat(file)).size>1024*1024)throw Error('Retained static acquisition descriptor exceeds its bound.');
 const saved=JSON.parse(await readFile(file,{encoding:'utf8',signal})) as AcquisitionDescriptor;
 if(saved.version!==1||Object.keys(saved).sort().join(',')!==['baselineEvidenceDigest','baselineNodeDigest','owners','request','scope','version',...(request.sourceAuthority?['sourceAuthority']:[]),...(executionDeadline?['executionDeadline']:[]),...(fundingMode?['fundingMode']:[]),...(evaluationDemand?['evaluationDemand']:[]),...(plan.catalog?['catalog']:[]),...(plan.directory?['directory']:[]),...(plan.retry?['retry']:[]),...(resourceRetry?['resourceRetry']:[]),...(generation?['staticAcquisitionGeneration']:[]),...(saved.implementationRepair?['implementationRepair']:[]),...(plan.effectRoots?['effectRoots']:[]),...(plan.carrierOwners?['carrierOwners']:[])].sort().join(',')||Boolean(saved.implementationRepair)!==Boolean(implementationRepair)||assuranceDigest({scope:saved.scope,...(saved.sourceAuthority?{sourceAuthority:saved.sourceAuthority}:{}),...(saved.executionDeadline?{executionDeadline:saved.executionDeadline}:{}),...(saved.fundingMode?{fundingMode:saved.fundingMode}:{}),baselineEvidenceDigest:saved.baselineEvidenceDigest,baselineNodeDigest:saved.baselineNodeDigest,owners:saved.owners,...(saved.evaluationDemand?{evaluationDemand:saved.evaluationDemand}:{}),...(saved.catalog?{catalog:true}:{}),...(saved.effectRoots?{effectRoots:saved.effectRoots}:{}),...(saved.carrierOwners?{carrierOwners:saved.carrierOwners}:{}),...(saved.directory?{directory:saved.directory}:{}),...(saved.retry?{retry:saved.retry}:{}),...(saved.resourceRetry?{resourceRetry:saved.resourceRetry}:{}),...(saved.staticAcquisitionGeneration?{staticAcquisitionGeneration:saved.staticAcquisitionGeneration}:{})})!==assuranceDigest(basis)||saved.request.requestId!==requestId||saved.request.tenantId!==request.tenantId||saved.request.repositoryId!==request.repositoryId||saved.request.revision!==request.revision||saved.request.executionDeadline!==executionDeadline||saved.request.fundingMode!==fundingMode||canonicalAssuranceJson(saved.request.sourceAuthority??null)!==canonicalAssuranceJson(request.sourceAuthority??null)||saved.request.obligationIds.length||canonicalAssuranceJson(saved.request.proofNodeIds)!==canonicalAssuranceJson([nodeId]))throw Error('Retained static acquisition descriptor scope differs.');
 verifyAssuranceProofIntent(saved.request.proofIntent,saved.request);
 const intent=saved.request.proofIntent as typeof proofIntent;
 if(intent.kind!=='qa-evidence-acquisition-intent'||intent.nodes.length!==1||canonicalAssuranceJson(intent.nodes[0])!==canonicalAssuranceJson(body.nodes[0]))throw Error('Retained static acquisition descriptor intent differs.');

 return {saved,basis,requestId,nodeId,evaluationDemand,evaluationCount,generation,resourceRetry,intent};
}
/** Persists the exact immutable static request before any remote dispatch. */
export async function prepareCompilerWriterAcquisition(plan:CompilerWriterAcquisitionPlan|NativeEvaluationAcquisitionPlan|WriterEffectRepairPlan|CarrierAcquisitionPlan,request:AssuranceSpineAnalysisRequest,analysis:AssuranceSpineAnalysisResult,recovery:CompilerWriterAcquisitionRecovery,signal?:AbortSignal):Promise<PreparedCompilerWriterAcquisition>{
 return preparedReference((await prepareAcquisitionDescriptor(plan,request,analysis,recovery,signal)).saved);
}
export async function readPreparedCompilerWriterAcquisition(ref:PreparedCompilerWriterAcquisition,recovery:CompilerWriterAcquisitionRecovery,signal?:AbortSignal):Promise<AcquisitionDescriptor>{
 if(!ref||Object.keys(ref).sort().join(',')!==['analysisDigest','descriptorDigest','requestId','scope',...(ref.sourceAuthority?['sourceAuthority']:[])].sort().join(',')||!/^(?:writer|native-evaluation)-[a-f0-9]{64}$/u.test(ref.requestId)||!/^sha256:[a-f0-9]{64}$/u.test(ref.descriptorDigest)||!/^sha256:[a-f0-9]{64}$/u.test(ref.analysisDigest))throw Error('Invalid prepared static acquisition reference.');
 const file=join(recovery.directory,ref.requestId+'.json');if((await stat(file)).size>1048576)throw Error('Prepared static acquisition descriptor exceeds bound.');
 const saved=JSON.parse(await readFile(file,{encoding:'utf8',...(signal?{signal}:{})})) as AcquisitionDescriptor;
 if(canonicalAssuranceJson(preparedReference(saved))!==canonicalAssuranceJson(ref))throw Error('Prepared static acquisition reference differs from durable request.');
 return saved;
}
/** Legacy synchronous callers retain the same prepare/reconcile/execute order. */
export async function acquireCompilerWriters(plan:CompilerWriterAcquisitionPlan|NativeEvaluationAcquisitionPlan|WriterEffectRepairPlan|CarrierAcquisitionPlan,request:AssuranceSpineAnalysisRequest,analysis:AssuranceSpineAnalysisResult,port:WorldsDaemonExecutionPort,key:Uint8Array,recovery:CompilerWriterAcquisitionRecovery,parentSignal?:AbortSignal):Promise<CompilerWriterDelivery>{
 const timeout=AbortSignal.timeout(120000),signal=parentSignal?AbortSignal.any([parentSignal,timeout]):timeout;
 const ref=await prepareCompilerWriterAcquisition(plan,request,analysis,recovery,signal);
 const result=await executePreparedCompilerWriterAcquisition(ref,port,key,recovery,signal,{reusableAnalysis:analysis});
 if(result.status==='absent')throw Error('Static acquisition unexpectedly skipped dispatch.');return result;
}
/** A durable coordinator may reconcile this exact request without dispatch. */
export async function executePreparedCompilerWriterAcquisition(ref:PreparedCompilerWriterAcquisition,port:WorldsDaemonExecutionPort,key:Uint8Array,recovery:CompilerWriterAcquisitionRecovery,parentSignal?:AbortSignal,options:{allowDispatch?:boolean;reusableAnalysis?:AssuranceSpineAnalysisResult;asyncDispatch?:boolean}={}):Promise<PreparedCompilerWriterDelivery>{
 let diagnosticPhase='delivery-prepared-work';
 try{
 const timeout=AbortSignal.timeout(120000),signal=parentSignal?AbortSignal.any([parentSignal,timeout]):timeout;signal.throwIfAborted();
 const retained=await readPreparedCompilerWriterAcquisition(ref,recovery,signal),request={...retained.scope,...(retained.sourceAuthority?{sourceAuthority:retained.sourceAuthority}:{}),...(retained.executionDeadline?{executionDeadline:retained.executionDeadline}:{}),...(retained.fundingMode?{fundingMode:retained.fundingMode}:{})},scope=retained.scope;
 const assertCurrentAuthority=async()=>{
  if(retained.sourceAuthority&&!recovery.sourceAuthority)throw Error('Prepared acquisition lacks source-grant epoch verifier.');
  if(recovery.sourceAuthority&&canonicalAssuranceJson(await recovery.sourceAuthority(scope)??null)!==canonicalAssuranceJson(retained.sourceAuthority??null))throw Error('Prepared acquisition source-grant epoch changed.');
 };
 await assertCurrentAuthority();
 const graphDigest=(retained.request.proofIntent as {graphDigest?:unknown}).graphDigest;
 if(typeof graphDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(graphDigest))throw Error('Prepared acquisition graph identity is invalid.');
 const analysis={digest:ref.analysisDigest,graphDigest:graphDigest.slice(7)};
 const {version:_version,request:_request,scope:_scope,sourceAuthority:_authority,baselineEvidenceDigest,baselineNodeDigest,...selectors}=retained;
 const plan:StaticAcquisitionPlan={...selectors,baseline:{evidenceDigest:baselineEvidenceDigest,nodeReceiptDigest:baselineNodeDigest}};
 diagnosticPhase='delivery-descriptor';
 const {saved,basis,requestId,nodeId,evaluationDemand,evaluationCount,generation,resourceRetry,intent}=await prepareAcquisitionDescriptor(plan,request,analysis,recovery,signal);
 if(assuranceDigest(saved)!==ref.descriptorDigest)throw Error('Prepared static request changed before execution.');
 const terminal=async(status:'blocked'|'no-new-delivery',resultDigest:string|null,retryableFailure?:{code:string;finishedAt:string}):Promise<CompilerWriterDelivery>=>{
  const value={version:1,authority:'scheduling-only',...basis,descriptorDigest:assuranceDigest(saved),status,resultDigest,...(retryableFailure?{retryableFailure}:{})};
  const target=join(recovery.directory,`${requestId}.terminal.json`),temporary=`${target}.${randomUUID()}.tmp`,file=await open(temporary,'wx',0o600);
  try{await file.writeFile(canonicalAssuranceJson(value));await file.sync();}finally{await file.close();}
  try{await link(temporary,target);}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}finally{await unlink(temporary);}
  await syncDirectory(recovery.directory);
  return {status,requestedOwners:plan.owners.length,...evaluationCount,...(plan.effectRoots?{requestedEffectRoots:plan.effectRoots.length}:{}),...(plan.directory?{requestedDirectoryPages:plan.directory.pageCount}:{}),proofSatisfied:false};
 };
 diagnosticPhase='delivery-retry-authority';
 if(plan.retry){
  if(!plan.directory||!Number.isSafeInteger(plan.retry.attempt)||plan.retry.attempt<1||plan.retry.attempt>compilerDirectoryRetryPolicy.maxRetries||!/^writer-[a-f0-9]{64}$/.test(plan.retry.previousRequestId)||!/^sha256:[a-f0-9]{64}$/.test(plan.retry.previousResultDigest))throw Error('Directory retry exceeds its bounded generations.');
  const previousFile=join(recovery.directory,`${plan.retry.previousRequestId}.json`);if((await stat(previousFile)).size>1048576)throw Error('Directory retry predecessor exceeds its bound.');
  const previous=JSON.parse(await readFile(previousFile,{encoding:'utf8',signal})) as AcquisitionDescriptor;
  if(previous.request.requestId!==plan.retry.previousRequestId||assuranceDigest(previous.scope)!==assuranceDigest(scope)||previous.baselineEvidenceDigest!==plan.baseline.evidenceDigest||previous.baselineNodeDigest!==plan.baseline.nodeReceiptDigest||previous.owners.length||assuranceDigest(previous.directory)!==assuranceDigest(plan.directory)||(previous.retry?.attempt??0)+1!==plan.retry.attempt)throw Error('Directory retry predecessor binding differs.');
  const previousBasis={scope:previous.scope,...(previous.sourceAuthority?{sourceAuthority:previous.sourceAuthority}:{}),baselineEvidenceDigest:previous.baselineEvidenceDigest,baselineNodeDigest:previous.baselineNodeDigest,owners:previous.owners,directory:previous.directory,...(previous.retry?{retry:previous.retry}:{})};
  if(`writer-${assuranceDigest(previousBasis).slice(7)}`!==previous.request.requestId)throw Error('Directory retry predecessor identity differs.');
  verifyAssuranceProofIntent(previous.request.proofIntent,previous.request);
  const prior=await recovery.reconcile({requestId:previous.request.requestId,tenantId:request.tenantId,repositoryId:request.repositoryId},signal) as {status?:string;executionSettled?:boolean;result?:unknown};
  if((prior.status==='running'||prior.status==='cancelled')&&prior.executionSettled===false)return {status:'pending',requestedOwners:0,requestedDirectoryPages:plan.directory.pageCount,proofSatisfied:false};
  if(prior.status!=='completed'||prior.executionSettled!==true||!prior.result)throw Error('Directory retry predecessor is not settled.');
  const verified=await port.verifyAcquisitionResult(prior.result,previous.request,signal),failure=await classifiedDirectoryFailure(verified,recovery);
  if(verified.evidenceDigest!==plan.retry.previousResultDigest||!failure||Date.now()-Date.parse(failure.finishedAt)<retryDelay(plan.retry.attempt-1))throw Error('Directory retry lacks an authenticated eligible failure/backoff.');
 }
 if(resourceRetry){
  if(!evaluationDemand||!Number.isSafeInteger(resourceRetry.attempt)||resourceRetry.attempt<1||resourceRetry.attempt>nativeResourceRetryPolicy.maxRetries||!/^native-evaluation-[a-f0-9]{64}$/.test(resourceRetry.previousRequestId)||!/^sha256:[a-f0-9]{64}$/.test(resourceRetry.previousResultDigest))throw Error('Native resource retry generation is invalid.');
  const previousFile=join(recovery.directory,`${resourceRetry.previousRequestId}.json`);if((await stat(previousFile)).size>1048576)throw Error('Native retry predecessor exceeds its bound.');
  const previous=JSON.parse(await readFile(previousFile,{encoding:'utf8',signal})) as AcquisitionDescriptor;
  const {version:previousVersion,request:previousRequest}=previous,previousBasis=acquisitionIdentityBasis(previous);
  if(previousVersion!==1||previousRequest.requestId!==resourceRetry.previousRequestId||`native-evaluation-${assuranceDigest(previousBasis).slice(7)}`!==previousRequest.requestId||assuranceDigest(previous.scope)!==assuranceDigest(scope)||previous.baselineEvidenceDigest!==basis.baselineEvidenceDigest||previous.baselineNodeDigest!==basis.baselineNodeDigest||previous.owners.length||assuranceDigest(previous.evaluationDemand)!==assuranceDigest(evaluationDemand)||(previous.resourceRetry?.attempt??0)+1!==resourceRetry.attempt)throw Error('Native resource retry predecessor binding differs.');
  verifyNativeAcquisitionDescriptor(previous);
  const eligibility=await eligibleNativeResourceRetry(previous,resourceRetry.previousResultDigest,port,recovery,signal,false,generation);
  if(!eligibility||assuranceDigest(eligibility)!==assuranceDigest(resourceRetry))throw Error('Native resource retry lacks an authenticated settled failure/backoff.');
 }
 if(saved.implementationRepair){
  const repair=saved.implementationRepair;
  if(!generation||!new RegExp(`^${evaluationDemand?'native-evaluation':'writer'}-[a-f0-9]{64}$`).test(repair.previousRequestId)||!/^sha256:[a-f0-9]{64}$/.test(repair.previousResultDigest))throw Error('Implementation predecessor is invalid.');
  const previousFile=join(recovery.directory,`${repair.previousRequestId}.json`);if((await stat(previousFile)).size>1048576)throw Error('Native implementation predecessor exceeds its bound.');
  const previous=JSON.parse(await readFile(previousFile,{encoding:'utf8',signal})) as AcquisitionDescriptor,previousBasis=acquisitionIdentityBasis(previous);
  if(previous.version!==1||previous.request.requestId!==repair.previousRequestId||`${evaluationDemand?'native-evaluation':'writer'}-${assuranceDigest(previousBasis).slice(7)}`!==repair.previousRequestId||assuranceDigest(previous.scope)!==assuranceDigest(scope)||canonicalAssuranceJson(previous.sourceAuthority??null)!==canonicalAssuranceJson(saved.sourceAuthority??null)||previous.fundingMode!==saved.fundingMode||previous.baselineEvidenceDigest!==basis.baselineEvidenceDigest||previous.baselineNodeDigest!==basis.baselineNodeDigest||previous.owners.length||assuranceDigest(previous.evaluationDemand??null)!==assuranceDigest(evaluationDemand??null)||assuranceDigest(previous.effectRoots??null)!==assuranceDigest(saved.effectRoots??null))throw Error('Implementation predecessor source/demand differs.');
  if(evaluationDemand)verifyNativeAcquisitionDescriptor(previous);else verifyWriterEffectDescriptor(previous);
  const eligible=evaluationDemand?await eligibleNativeImplementationRepair(previous,repair.previousResultDigest,generation,port,recovery,signal):await eligibleWriterEffectImplementationRepair(previous,repair.previousResultDigest,generation,port,recovery,signal);
  if(!eligible||assuranceDigest(eligible)!==assuranceDigest(repair))throw Error('Implementation repair requires an authenticated settled prior failure.');
 }
 diagnosticPhase='delivery-original-analysis';
 const original=await recovery.analyses.get(saved.request.analysisDigest,options.reusableAnalysis);
 if(!original||original.digest!==saved.request.analysisDigest||original.repositoryId!==request.repositoryId||original.revision!==request.revision||`sha256:${original.graphDigest}`!==intent.graphDigest)throw Error('Static acquisition lost its original retained analysis.');
 diagnosticPhase='delivery-closure';
 const closure=compileNerveWorldsObservationClosure({graph:original.graph,receipt:original.receipt,key});
 diagnosticPhase='delivery-remote-state';
 await assertCurrentAuthority();
 let remote=await recovery.reconcile({requestId,tenantId:request.tenantId,repositoryId:request.repositoryId},signal) as {status?:string;executionSettled?:boolean;result?:unknown};
 let result;
 if(remote.status==='completed'&&remote.executionSettled===true&&remote.result){diagnosticPhase='delivery-receipt';result=await port.verifyAcquisitionResult(remote.result,saved.request,signal);}
 else if((remote.status==='running'||remote.status==='cancelled')&&remote.executionSettled===false)return {status:'pending',requestedOwners:plan.owners.length,...evaluationCount,...(plan.effectRoots?{requestedEffectRoots:plan.effectRoots.length}:{}),...(plan.directory?{requestedDirectoryPages:plan.directory.pageCount}:{}),proofSatisfied:false};
 else if(remote.status==='absent'){
  if(options.allowDispatch===false)return {status:'absent',requestedOwners:plan.owners.length,proofSatisfied:false};
  try{
   if(options.asyncDispatch){
    result=await port.submitEvidence({request:saved.request,analysis:original,closure,obligationIds:[],signal});
    if(result===null)return {status:'pending',requestedOwners:plan.owners.length,...evaluationCount,...(plan.effectRoots?{requestedEffectRoots:plan.effectRoots.length}:{}),...(plan.directory?{requestedDirectoryPages:plan.directory.pageCount}:{}),proofSatisfied:false};
   }else result=await port.acquireEvidence({request:saved.request,analysis:original,closure,obligationIds:[],signal});
  }
  catch(error){
   const conflict=error as {status?:number;code?:string};if(conflict.status!==409||conflict.code!=='CONFLICT')throw error;
   remote=await recovery.reconcile({requestId,tenantId:request.tenantId,repositoryId:request.repositoryId},signal) as typeof remote;
   if(remote.status==='completed'&&remote.executionSettled===true&&remote.result){diagnosticPhase='delivery-receipt';result=await port.verifyAcquisitionResult(remote.result,saved.request,signal);}
   else if((remote.status==='running'||remote.status==='cancelled')&&remote.executionSettled===false)return {status:'pending',requestedOwners:plan.owners.length,...evaluationCount,...(plan.effectRoots?{requestedEffectRoots:plan.effectRoots.length}:{}),...(plan.directory?{requestedDirectoryPages:plan.directory.pageCount}:{}),proofSatisfied:false};
   else throw error;
  }
 }
 else if(remote.status==='cancelled'&&remote.executionSettled===true)return terminal('blocked',null);
 else throw Error('Static acquisition returned an invalid recovery state.');
 await assertCurrentAuthority();
 diagnosticPhase='delivery-result-purpose';
 if(result.purpose!=='evidence-acquisition'||result.proofSatisfied!==false)throw Error('Static writer acquisition returned another execution purpose.');
 diagnosticPhase='delivery-retention';
 if(result.nodes?.some(node=>node.retainedEvidence?.compilerSupplements?.indexStatus==='pending'))return {status:'index-pending',requestedOwners:plan.owners.length,...evaluationCount,...(plan.effectRoots?{requestedEffectRoots:plan.effectRoots.length}:{}),...(plan.directory?{requestedDirectoryPages:plan.directory.pageCount}:{}),proofSatisfied:false};
 if(evaluationDemand&&result.nodes?.some(node=>node.nodeId===nodeId&&nativePublicationFailed(node)))return terminal('no-new-delivery',result.evidenceDigest);
 if(evaluationDemand&&result.nodes?.some(node=>node.nodeId===nodeId&&node.status==='passed'&&node.retainedEvidence?.nativeCompiler?.indexStatus==='retained'))return {status:'retained',requestedOwners:0,...evaluationCount,proofSatisfied:false};
 if(evaluationDemand)return terminal(result.operationStatus==='passed'?'no-new-delivery':'blocked',result.evidenceDigest);
 if(plan.catalog&&result.operationStatus==='passed')return {status:'retained',requestedOwners:0,proofSatisfied:false};
 if(result.nodes?.some(node=>node.retainedEvidence?.compilerSupplements?.indexStatus==='retained'&&node.retainedEvidence.compilerSupplements.references.length))return {status:'retained',requestedOwners:plan.owners.length,...evaluationCount,...(plan.effectRoots?{requestedEffectRoots:plan.effectRoots.length}:{}),...(plan.directory?{requestedDirectoryPages:plan.directory.pageCount}:{}),proofSatisfied:false};
 return terminal(result.operationStatus==='passed'?'no-new-delivery':'blocked',result.evidenceDigest,plan.directory?await classifiedDirectoryFailure(result,recovery):undefined);
 }catch(error){if(options.allowDispatch===false)markAnalysisPreparationFailure(error,diagnosticPhase);throw error;}
}
