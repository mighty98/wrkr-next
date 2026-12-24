import {createHash} from "node:crypto";
import {assuranceDigest} from "@thewrkr/worlds";
import {validateGoNativeEvaluationObservation,type GoNativeEvaluationObservation} from "@thewrkr/worlds/go-native-evaluation-observation";
import {decodeGoNativeCompilerAuthority,verifyGoCompilerCallEvidence,type GoCompilerSemanticFacts} from "./go-compiler-calls.js";
import {verifyGoCompilerPhysicalSources,type GoCompilerSource} from "./go-compiler-physical-source.js";
import type {GoDependencySourceRequest} from "./go-dependency-source.js";
import {goSourceFormalVerifier} from "./go-source-formals.js";
import {inheritedGoSourceWorld} from "./go-source-world.js";

export {decodeGoNativeCompilerAuthority} from "./go-compiler-calls.js";
export type GoNativeCompilerFacts=Extract<GoCompilerSemanticFacts,{version:8}>;
export interface GoNativeCompilerContext {revision:string;traceIds:readonly string[];nomination?:{nodeReceiptDigest:string;adapterEvidenceDigest:string}}
const fail=():never=>{throw Error("Static native compiler authority differs from its source acquisition.");};
export const isGoNativeCompilerEvidence=(value:unknown):boolean=>Boolean(value&&typeof value==="object"&&(value as {kind?:unknown}).kind==="GoNativeEvaluationObservation");
export function compilerEvidenceAuthorityPayload(value:unknown):unknown {if(!value||typeof value!=="object")return undefined;return isGoNativeCompilerEvidence(value)?(value as {compilerAuthority?:unknown}).compilerAuthority:(value as {compilerCalls?:unknown}).compilerCalls;}
export function verifyGoCompilerEvidence(value:unknown,revision:string,traceIds:readonly string[]):GoCompilerSemanticFacts|null {return isGoNativeCompilerEvidence(value)?verifyGoNativeCompilerEvidence(value,{revision,traceIds}).facts:verifyGoCompilerCallEvidence(value,revision,traceIds);}
export function verifyGoNativeCompilerOutput(value:unknown,output:unknown):void {
 const evidence=validateGoNativeEvaluationObservation(value);
 const expected={kind:"GoNativeEvaluationDelivery",version:1,image:evidence.image,requestDigest:evidence.evaluationAcquisition.digest,nativeInventories:evidence.evaluationAcquisition.nativeInventories,runtimeExecutionObserved:false,causalCompleteness:false};
 if(assuranceDigest(output)!==assuranceDigest(expected))fail();
}
/** Structural/build verification is also used before retained storage. It does
 * not create source authority or turn a static acquisition into an execution. */
export function verifyGoNativeCompilerEvidence(value:unknown,context:GoNativeCompilerContext):{evidence:GoNativeEvaluationObservation;facts:GoNativeCompilerFacts} {
 const evidence=validateGoNativeEvaluationObservation(value);
 if(!Array.isArray(context.traceIds)||context.traceIds.length||context.nomination&&(evidence.nomination.nodeReceiptDigest!==context.nomination.nodeReceiptDigest||evidence.nomination.adapterEvidenceDigest!==context.nomination.adapterEvidenceDigest))fail();
 const facts=decodeGoNativeCompilerAuthority(evidence.compilerAuthority,evidence.sourcePath);
 // Another revision's build speaks here only under a proven build-input grant.
 // The evidence and its facts keep their own revision as provenance.
 if(evidence.source!==context.revision&&!inheritedGoSourceWorld(evidence.source,context.revision,facts.dependencyInventory?.buildDigest))fail();
 return {evidence,facts};
}

/** Recoverable absence is distinct from corrupt or unauthenticated source. */
export class GoDependencySourceUnavailableError extends Error {
 readonly requests:readonly GoDependencySourceRequest[];
 constructor(requests:readonly GoDependencySourceRequest[]){super("Native compiler dependency source delivery is incomplete.");this.name="GoDependencySourceUnavailableError";this.requests=Object.freeze(requests.map(request=>Object.freeze({...request})));}
}

export interface AdmittedGoNativeCompilerAuthority {
 readonly kind:"AdmittedGoNativeCompilerAuthority";readonly version:1;
 readonly evidenceDigest:string;readonly authorityDigest:string;readonly revision:string;
 readonly sourceVerified:true;readonly runtimeExecutionObserved:false;
}
const admitted=new WeakMap<AdmittedGoNativeCompilerAuthority,{evidence:GoNativeEvaluationObservation;facts:GoNativeCompilerFacts;dependencySources:Map<string,GoCompilerSource>}>();
const freeze=<T>(value:T):T=>{if(value&&typeof value==="object"){Object.freeze(value);for(const child of Object.values(value))freeze(child);}return value;};
/** Exact repository bytes are mandatory before this opaque handle can enter a
 * graph. Package/build receipt validation is shared with runtime admission. */
export async function admitGoNativeCompilerAuthority(value:unknown,context:GoNativeCompilerContext&{source:(path:string)=>Promise<Buffer>;dependencySource?:(request:GoDependencySourceRequest)=>Buffer|undefined|Promise<Buffer|undefined>}):Promise<AdmittedGoNativeCompilerAuthority> {
 const {evidence,facts}=verifyGoNativeCompilerEvidence(value,context),sources=new Map<string,GoCompilerSource>(),verifiers=new Map<string,ReturnType<typeof goSourceFormalVerifier>>();let bytes=0;
 for(const [path,digest] of Object.entries(facts.sourceDigests)){
  const content=await context.source(path);bytes+=content.length;
  if(content.length>16_000_000||bytes>128*1024*1024||`sha256:${createHash("sha256").update(content).digest("hex")}`!==digest)fail();
  const starts=[0];for(let i=0;i<content.length;i++)if(content[i]===10)starts.push(i+1);
  sources.set(path,{content,bytes:content.length,starts});
 }
 const dependencies=new Map<string,GoCompilerSource>(),dependencyContent=new Map<string,GoCompilerSource>();let dependencyBytes=0;const missingSources=new Map<string,GoDependencySourceRequest>();
 const dependencyDeclarations=[...(facts.instantiatedEffects?.records??[]).flatMap(row=>row.evaluation?.evaluationVersion===5&&row.evaluation.ref.domain!=='repository'?[{package:row.evaluation.ref.function.split('#')[0]!,path:row.evaluation.path,fileDigest:row.evaluation.fileDigest}]:[]),...(facts.declarationIdentities?.records??[]).flatMap(({ref,record})=>ref.domain==='dependency'&&record.path&&record.fileDigest?[{package:record.package,path:record.path,fileDigest:record.fileDigest}]:[])];
 for(const summary of dependencyDeclarations){const packageName=summary.package,key=JSON.stringify([packageName,summary.path,summary.fileDigest]);if(dependencies.has(key))continue;
  const pkg=facts.dependencyInventory.packages.find(p=>p.importPath===packageName);if(!pkg||pkg.files.filter(f=>f.kind==='go'&&f.path===summary.path&&f.digest===summary.fileDigest).length!==1)fail();
  const request={package:packageName,packageSourceDigest:pkg!.sourceDigest,path:summary.path,fileDigest:summary.fileDigest};const content=await context.dependencySource?.(request);if(content===undefined){missingSources.set(key,request);continue;}if(content.length>4*1024*1024||`sha256:${createHash('sha256').update(content).digest('hex')}`!==summary.fileDigest)fail();let owned=dependencyContent.get(summary.fileDigest);if(!owned){bytes+=content!.length;dependencyBytes+=content!.length;if(bytes>128*1024*1024||dependencyBytes>32*1024*1024)fail();const copy=Buffer.from(content!),starts=[0];for(let i=0;i<copy.length;i++)if(copy[i]===10)starts.push(i+1);owned={content:copy,starts,bytes:copy.length};dependencyContent.set(summary.fileDigest,owned);}dependencies.set(key,owned);
 }
 if(missingSources.size)throw new GoDependencySourceUnavailableError([...missingSources.values()]);
 verifyGoCompilerPhysicalSources(facts,sources,verifiers,(packageName,path,digest)=>dependencies.get(JSON.stringify([packageName,path,digest])));
 for(const symbol of facts.symbols){if(symbol.sourceKind==="package-initializer")continue;let verifier=verifiers.get(symbol.path);if(!verifier){verifier=goSourceFormalVerifier(sources.get(symbol.path)!.content,symbol.path);verifiers.set(symbol.path,verifier);}if(!verifier.ownerExtent(symbol.id,symbol.startLine,symbol.endLine,symbol.entryId))fail();}
 const handle=Object.freeze({kind:"AdmittedGoNativeCompilerAuthority" as const,version:1 as const,evidenceDigest:assuranceDigest(evidence),authorityDigest:assuranceDigest(evidence.compilerAuthority),revision:evidence.source,sourceVerified:true as const,runtimeExecutionObserved:false as const});
 admitted.set(handle,{evidence:freeze(structuredClone(evidence)),facts:freeze(facts),dependencySources:dependencies});return handle;
}
export function getGoNativeCompilerAuthority(handle:AdmittedGoNativeCompilerAuthority){const value=admitted.get(handle);if(!value)return fail();return {evidence:value.evidence,facts:value.facts};}

/** Return caller-owned copies; mutable Buffers never escape the opaque handle. */
export function copyGoNativeCompilerDependencySources(handle:AdmittedGoNativeCompilerAuthority):Map<string,GoCompilerSource>{const value=admitted.get(handle);if(!value)return fail();const copies=new Map<GoCompilerSource,GoCompilerSource>();return new Map([...value.dependencySources].map(([key,source])=>{let copy=copies.get(source);if(!copy){copy={content:Buffer.from(source.content),starts:[...source.starts],bytes:source.bytes};copies.set(source,copy);}return [key,copy];}));}
