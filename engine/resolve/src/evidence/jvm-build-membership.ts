import {validateJvmOperationResult} from '@thewrkr/worlds/jvm-operation-result';
import {validateJvmOwnedInvocation} from '@thewrkr/worlds/jvm-owned-invocation';
import type {NerveGraph} from '../runtime/nerve-graph.js';
import {createHash} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds';
import type {AdapterEvidenceReference} from '@thewrkr/worlds/adapter-evidence';
import {readRetainedBuildObservation} from './retained-build-observation.js';
import {validateJvmObservedBuildMembership,type JvmObservedBuildMembership} from '@thewrkr/worlds/jvm-build-membership';
export interface ObservedJvmSourceMembership {
 kind:'ObservedJvmSourceMembership';version:1;revision:string;tree:string;projectPath:string;buildFile:string;sourceSet:'main';
 image:string;modelReceiptDigest:string;nodeReceiptDigest:string;adapterEvidenceDigest:string;
 sources:ReadonlyArray<{path:string;digest:string}>;unmappedSources:ReadonlyArray<{path:string;digest:string}>;
 authority:'repository-build-reported-with-independent-file-corroboration';causalCompleteness:false;codeAuthority:'none';unknowns:readonly string[];
}
const admitted=new WeakSet<ObservedJvmSourceMembership>();
const fail=():never=>{throw Error('Observed JVM membership differs from authenticated node or pinned source.');};
const stable=(value:unknown)=>canonicalAssuranceJson(value);
/** Pure source verification is not signed admission. The caller must retain
 * the original node/adapter membership; generated files are not repo owners. */
export async function verifyJvmBuildMembershipSources(value:unknown,context:{revision:string;tree:string;source:(path:string,maxBytes:number)=>Promise<Buffer>}):Promise<JvmObservedBuildMembership> {
 const packet=validateJvmObservedBuildMembership(value);
 if(packet.selection.revision!==context.revision||packet.selection.tree!==context.tree)fail();
 const selection=packet.selection as typeof packet.selection&{root?:unknown;settingsFile?:unknown;gradle?:{wrapper?:unknown};jdk?:{declaration?:unknown};evidence?:unknown};
 const premises=[selection.buildFile,selection.settingsFile,selection.gradle?.wrapper,selection.jdk?.declaration];
 if((selection.root!=='.'&&typeof selection.root!=='string')||premises.some(path=>typeof path!=='string')||!Array.isArray(selection.evidence)||selection.evidence.length<premises.length||selection.evidence.length>16)fail();
 const evidence=selection.evidence as {path:string;digest:string}[];
 if(evidence.some(row=>!row||typeof row.path!=='string'||typeof row.digest!=='string')||premises.some(path=>!evidence.some(row=>row.path===path)))fail();
 const declared=new Map(evidence.map(row=>[row.path,row.digest]));
 for(const row of packet.modelReceipt.corroboration.sources)if(row.origin==='committed'&&declared.has(row.path.slice(5))&&declared.get(row.path.slice(5))!==row.digest)fail();
 // The selected Gradle build/settings/toolchain declarations and the compiled
 // source rows are all checked against the exact pinned checkout. The packet's
 // self-digest and the worker's source build do not substitute for this read.
 await verifyJvmCommittedSourceRows(evidence.map(row=>({path:'/src/'+row.path,digest:row.digest})),context.source);
 await verifyJvmCommittedSourceRows(packet.modelReceipt.corroboration.sources.filter(row=>row.origin==='committed'),context.source);
 return packet;
}
/** Source-byte check only; this creates no authenticated membership handle. */
export async function verifyJvmCommittedSourceRows(rows:readonly {path:string;digest:string}[],source:(path:string,maxBytes:number)=>Promise<Buffer>):Promise<void> {
 if(!Array.isArray(rows)||rows.length>4096)fail();let bytes=0;const seen=new Set<string>();
 for(const row of rows){if(typeof row.path!=="string"||!row.path.startsWith('/src/')||row.path.includes("\\")||row.path.includes("\0")||row.path.slice(5).split('/').some(part=>!part||part==='.'||part==='..')||!/^sha256:[a-f0-9]{64}$/u.test(row.digest)||seen.has(row.path))fail();seen.add(row.path);const body=await source(row.path.slice(5),Math.min(16*1024*1024,64*1024*1024-bytes));bytes+=body.length;if(bytes>64*1024*1024||'sha256:'+createHash('sha256').update(body).digest('hex')!==row.digest)fail();}
}
/** read must be the source-granted authenticated Worlds evidence port,
 * never a general unauthenticated object-store callback. */
export async function readObservedJvmSourceMembership(descriptor:{nodeReceiptDigest:string;adapterId:string;scope:{tenantId:string;repositoryId:string;sourceAccessRef:string};adapterReference:AdapterEvidenceReference},context:{tenantId:string;repositoryId:string;sourceAccessRef:string;revision:string;tree:string;read:(digest:string,signal:AbortSignal)=>Promise<unknown>;source:(path:string,maxBytes:number)=>Promise<Buffer>;signal:AbortSignal}):Promise<ObservedJvmSourceMembership> {
 const raw=await readRetainedBuildObservation(descriptor,context),reference=descriptor.adapterReference;
 const {digest,...body}=raw;if(raw.kind!=='JvmOperationObservation'||(raw.version!==1&&raw.version!==2&&raw.version!==3)||digest!==assuranceDigest(body)||(raw.version===1?raw.codeAuthority!=='none':raw.version===2?raw.codeAuthority!=='owned-compiled-product-operation':raw.codeAuthority!=='none'&&raw.codeAuthority!=='owned-compiled-product-operation')||raw.protocolAuthenticity!=='not-established'||raw.causalCompleteness!==false)fail();
 const packet=await verifyJvmBuildMembershipSources(raw.buildMembership,context), source=raw.source as {revision?:string;tree?:string};
 if(source?.revision!==context.revision||source.tree!==context.tree||raw.image!==packet.modelReceipt.image||raw.modelReceiptDigest!==packet.modelReceipt.digest)fail();
 const rows=packet.modelReceipt.corroboration.sources;
 if(raw.version===3){const output=raw.output as {result?:unknown}|undefined;validateJvmOperationResult(output?.result);if(raw.codeAuthority==='none'&&raw.invocation!==undefined)fail();}
 if(raw.version===2||raw.version===3&&raw.codeAuthority==='owned-compiled-product-operation'){if(typeof raw.image!=='string'||typeof raw.modelReceiptDigest!=='string'||typeof raw.operationPlanDigest!=='string'||typeof raw.runnerDigest!=='string')fail();validateJvmOwnedInvocation(raw.invocation,{revision:context.revision,image:raw.image as string,modelReceiptDigest:raw.modelReceiptDigest as string,operationPlanDigest:raw.operationPlanDigest as string,runnerDigest:raw.runnerDigest as string});}
 const membership:ObservedJvmSourceMembership=Object.freeze({kind:'ObservedJvmSourceMembership',version:1,revision:context.revision,tree:context.tree,projectPath:packet.selection.projectPath,buildFile:packet.selection.buildFile,sourceSet:'main',image:packet.modelReceipt.image,modelReceiptDigest:packet.modelReceipt.digest,nodeReceiptDigest:descriptor.nodeReceiptDigest,adapterEvidenceDigest:reference.adapterEvidenceDigest,sources:Object.freeze(rows.filter(row=>row.origin==='committed').map(row=>Object.freeze({path:row.path.slice(5),digest:row.digest}))),unmappedSources:Object.freeze(rows.filter(row=>row.origin!=='committed').map(row=>Object.freeze({path:row.path.slice(5),digest:row.digest}))),authority:'repository-build-reported-with-independent-file-corroboration',causalCompleteness:false,codeAuthority:'none',unknowns:Object.freeze([...packet.modelReceipt.unknowns,'unlisted-source-membership-not-established'])});
 admitted.add(membership);return membership;
}

export interface ObservedJvmMembershipSummary {kind:'ObservedJvmMembershipSummary';version:1;revision:string;digest:string;modelCount:number;sourceRows:number;unmappedRows:number;queryMemberships:ReadonlyArray<{path:string;digest:string;projectPath:string;buildFile:string}>;queryMembershipsComplete:boolean;codeAuthority:'none';causalCompleteness:false}
/** Constant-memory identity fold; store iteration is ordered by authenticated locator key. */
export function createObservedJvmMembershipAccumulator(revision:string,roots:readonly string[]){
 const hash=createHash('sha256');let modelCount=0,sourceRows=0,unmappedRows=0,complete=true;const selected=new Map<string,{path:string;digest:string;projectPath:string;buildFile:string}>();
 return {add(value:ObservedJvmSourceMembership){if(!admitted.has(value)||value.revision!==revision)fail();hash.update(stable({model:value.modelReceiptDigest,node:value.nodeReceiptDigest,adapter:value.adapterEvidenceDigest})+'\n');modelCount++;sourceRows+=value.sources.length;unmappedRows+=value.unmappedSources.length;
 for(const row of value.sources){if(roots.length&&!roots.some(root=>row.path===root||row.path.startsWith(root.replace(/\/$/u,'')+'/')))continue;const item={...row,projectPath:value.projectPath,buildFile:value.buildFile},key=stable(item);if(selected.has(key))continue;if(selected.size>=4096){complete=false;continue;}selected.set(key,item);}},
 finish(){const summary:ObservedJvmMembershipSummary=Object.freeze({kind:'ObservedJvmMembershipSummary',version:1,revision,digest:'sha256:'+hash.digest('hex'),modelCount,sourceRows,unmappedRows,queryMemberships:Object.freeze([...selected.values()].map(value=>Object.freeze(value))),queryMembershipsComplete:complete,codeAuthority:'none',causalCompleteness:false});summaries.add(summary);return summary;}};
}
const summaries=new WeakSet<ObservedJvmMembershipSummary>();
export function attachObservedJvmMembershipSummary(graph:NerveGraph,value:ObservedJvmMembershipSummary):void {
 if(!summaries.has(value)||value.revision!==graph.sourceCoordinate.revision)fail();if(!value.modelCount)return;graph.observedJvmMembership=value;
 const hash=(input:unknown)=>createHash('sha256').update(stable(input)).digest('hex');
 graph.sourceCoordinate.analysisContextSha256=hash({prior:graph.sourceCoordinate.analysisContextSha256,jvmMembership:value.digest});graph.graphId=hash({prior:graph.graphId,jvmMembership:value.digest});
 graph.uncertainties.push({id:'gap:'+value.digest.slice(7,31),kind:'analysis-incomplete',blocking:true,nodeId:null,evidencePath:value.queryMemberships[0]?.buildFile??'.',reason:'Observed JVM source grouping is build-reported; compiler invocation, model authenticity, generated inputs, unlisted membership and dependency/plugin effects remain unproven.'+(!value.queryMembershipsComplete?' Query membership display exceeds 4096 associations; remaining associations remain in retained evidence.':''),closure:'source-inspection'});graph.certifiable=false;
}
