import type {NerveGraph} from '../runtime/nerve-graph.js';
import {assuranceDigest} from '@thewrkr/worlds';
import {requirePythonSourceExpressionOverlay,type PythonSourceExpressionOverlay} from './python-source-expression.js';
import {createHash} from 'node:crypto';
import {validatePythonAttributeResultFlow,type PythonAttributeResultFlow} from '@thewrkr/worlds/python-attribute-result-flow';
import {readRetainedBuildObservation} from './retained-build-observation.js';
import type {BuildMembershipDescriptor,BuildMembershipReadContext} from '../service/retained-build-membership-store.js';

/** A finite attribute domain is usable only when a sealed run recorded a
 * presence check for every source-declared candidate.  `getattr` observations
 * alone prove selected values, not that absent peers were considered. */
export function derivePythonFiniteAttributeDomain(value: unknown, source: Buffer, path: string): { path:string; sourceDigest:string; candidates:string[]; present:string[]; absent:string[]; resolutions:string[] } | null {
 const packet=value as {version?:unknown;events?:Array<{site?:{path?:unknown;fileDigest?:unknown;span?:unknown;selectorCandidates?:unknown};attribute?:unknown;presence?:unknown;outcome?:{kind?:unknown;type?:unknown}}>};
 if(packet.version!==3)return null;
 if(!Array.isArray(packet?.events)||!Buffer.isBuffer(source)||!path)return null;
 const sourceDigest='sha256:'+createHash('sha256').update(source).digest('hex'), lines=source.toString('utf8').split('\n');
 const calls=new Map<string,'hasattr'|'getattr'>();
 for(const event of packet.events){const site=event.site;if(site?.path!==path||site.fileDigest!==sourceDigest||!Array.isArray(site.span)||site.span.length!==4||!site.span.every(Number.isSafeInteger))continue;const [line=0,column=0]=site.span as number[];const text=Buffer.from(lines[line-1]??'').subarray(column).toString('utf8');const kind=/^hasattr\s*\(/u.test(text)?'hasattr':/^getattr\s*\(/u.test(text)?'getattr':null;if(!kind||typeof event.attribute!=='string'||!event.attribute)continue;calls.set(`${kind}\0${event.attribute}`,kind);}
 const groups=new Map<string,{candidates:string[];checks:Map<string,boolean>;resolutions:Set<string>}>();
 for(const event of packet.events){const site=event.site;if(site?.path!==path||site.fileDigest!==sourceDigest||!Array.isArray(site.selectorCandidates)||site.selectorCandidates.length<2||site.selectorCandidates.some(value=>typeof value!=='string'||!value)||typeof event.attribute!=='string')continue;const candidates=[...new Set(site.selectorCandidates as string[])].sort();const key=JSON.stringify(candidates),group=groups.get(key)??{candidates,checks:new Map(),resolutions:new Set()};groups.set(key,group);if(calls.has(`hasattr\0${event.attribute}`)&&typeof event.presence==='boolean'){const previous=group.checks.get(event.attribute);if(previous!==undefined&&previous!==event.presence)return null;group.checks.set(event.attribute,event.presence);}if(calls.has(`getattr\0${event.attribute}`))group.resolutions.add(event.attribute);}
 if(groups.size!==1)return null;const group=[...groups.values()][0]!;if(group.checks.size!==group.candidates.length||group.candidates.some(value=>!group.checks.has(value))||[...group.resolutions].some(value=>group.checks.get(value)!==true)||group.candidates.some(value=>group.checks.get(value)===true&&!group.resolutions.has(value)))return null;
 return {path,sourceDigest,candidates:group.candidates,present:group.candidates.filter(value=>group.checks.get(value)===true),absent:group.candidates.filter(value=>group.checks.get(value)===false),resolutions:[...group.resolutions].sort()};
}
/** Pure verification is not authenticated runtime admission. Code bytes and line
 * tables remain selected-interpreter reports, matched to recompiled source upstream. */
export async function verifyPythonAttributeResultFlowSources(value:unknown,entrypointDigest:string,source:(path:string,maxBytes:number)=>Promise<Buffer>):Promise<PythonAttributeResultFlow>{
 const packet=validatePythonAttributeResultFlow(value,entrypointDigest),files=new Map<string,Buffer>();let total=0;
 for(const code of packet.codes){let bytes=files.get(code.source.path);if(!bytes){bytes=await source(code.source.path,1048576);if(bytes.length>1048576||(total+=bytes.length)>16777216)throw Error('Python occurrence source budget');files.set(code.source.path,bytes);}if('sha256:'+createHash('sha256').update(bytes).digest('hex')!==code.source.fileDigest)throw Error('Python occurrence source mismatch');}
 for(const edge of packet.edges){const bytes=files.get(edge.source.path)!;const lines=bytes.toString('utf8').split('\n'),[line,column,endLine,endColumn]=edge.span;if(line>lines.length||endLine>lines.length||column>Buffer.byteLength(lines[line-1]!)||endColumn>Buffer.byteLength(lines[endLine-1]!)||!/^getattr\s*\(/u.test(Buffer.from(lines[line-1]!).subarray(column).toString('utf8')))throw Error('Python occurrence source span mismatch');}
 return packet;
}
const admitted=new WeakMap<object,{revision:string;nodeReceiptDigest:string;packet:PythonAttributeResultFlow}>();
/** The evidence read capability must originate in authenticated source-granted
 * node admission. This does not certify receiver state or transitive effects. */
export async function readPythonAttributeResultFlow(descriptor:BuildMembershipDescriptor,context:BuildMembershipReadContext&{source:(path:string,maxBytes:number)=>Promise<Buffer>}){
 const raw=await readRetainedBuildObservation(descriptor,context);const selected=raw.source as {revision?:string;repositoryId?:string}|undefined;
 if(raw.kind!=='WorldsRepositoryExecutionEvidence'||raw.version!==1||(typeof raw.runtimeId!=='string'||!raw.runtimeId.startsWith('python:'))||selected?.revision!==context.revision||selected.repositoryId!==context.repositoryId||typeof raw.entrypointDigest!=='string')throw Error('Python occurrence runtime differs');
 const packet=await verifyPythonAttributeResultFlowSources(raw.attributeResultFlow,raw.entrypointDigest,context.source);
 const result=Object.freeze({kind:'ObservedPythonAttributeOccurrences' as const,revision:context.revision,nodeReceiptDigest:descriptor.nodeReceiptDigest,packet:JSON.parse(JSON.stringify(packet)) as PythonAttributeResultFlow,causalCompleteness:false as const,valueIdentity:'unproven' as const,fieldState:'unproven' as const,transitiveEffects:'unproven' as const});admitted.set(result,{revision:context.revision,nodeReceiptDigest:descriptor.nodeReceiptDigest,packet:structuredClone(packet)});return result;
}

/** Selected-run MAY edges only. No storage identity, descriptor effects, or
 * exhaustion of other inputs follows from this projection. */
export function projectPythonOccurrenceDataflow(handle:Awaited<ReturnType<typeof readPythonAttributeResultFlow>>,overlays:readonly PythonSourceExpressionOverlay[],graph:NerveGraph){
 const saved=admitted.get(handle);if(!saved)throw Error('Python occurrence handle not admitted');if(graph.sourceCoordinate.revision!==saved.revision)throw Error('Python occurrence graph revision differs');
 const sources=new Map<string,PythonSourceExpressionOverlay>();for(const value of overlays){const overlay=requirePythonSourceExpressionOverlay(value);if(sources.has(overlay.path))throw Error('Ambiguous Python source overlay');const receipts=graph.fileReceipts.filter(r=>r.path===overlay.path);const owners=graph.nodes.filter(n=>n.kind==='file'&&n.evidencePaths.length===1&&n.evidencePaths[0]===overlay.path);if(receipts.length!==1||'sha256:'+receipts[0]!.sha256!==overlay.sourceDigest||owners.length!==1)throw Error('Python occurrence graph source identity differs');sources.set(overlay.path,overlay);}
 const nodes=new Map<string,{id:string;kind:'call'|'dict-comprehension';path:string;sourceDigest:string;span:readonly number[];sliceDigest:string}>();
 const edges:Array<{from:string;to:string;kind:'may-value';occurrenceId:string;runId:string;nodeReceiptDigest:string}>=[];
 for(const event of saved.packet.edges){const source=sources.get(event.source.path);if(!source||source.sourceDigest!==event.source.fileDigest)throw Error('Python occurrence overlay source differs');const matches=source.pairs.filter(p=>JSON.stringify(p.call.span)===JSON.stringify(event.span));if(matches.length!==1)throw Error('Python occurrence source pairing missing or ambiguous');const pair=matches[0]!;const ids=[];for(const [kind,location] of [['call',pair.call],['dict-comprehension',pair.consumer]] as const){const id='sha256:'+createHash('sha256').update(JSON.stringify({path:source.path,sourceDigest:source.sourceDigest,kind,location})).digest('hex');nodes.set(id,{id,kind,path:source.path,sourceDigest:source.sourceDigest,span:location.span,sliceDigest:location.digest});ids.push(id);}edges.push({from:ids[0]!,to:ids[1]!,kind:'may-value',occurrenceId:event.occurrenceId,runId:saved.packet.runId,nodeReceiptDigest:saved.nodeReceiptDigest});}
 return {kind:'ObservedPythonExpressionDataflow' as const,version:1,revision:saved.revision,sourceGraphDigest:assuranceDigest(graph),nodes:[...nodes.values()],edges,causalCompleteness:false as const,unknowns:['descriptor-effects-unproven','container-storage-identity-unproven','transitive-effects-unproven','other-executions-unobserved']};
}
