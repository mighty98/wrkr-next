import {goEffectReferenceKey,type GoEffectView} from "./go-repository-effects.js";
import {verifyGoCompilerEvidence,compilerEvidenceAuthorityPayload} from "./go-native-compiler-authority.js";
import {validateCompilerSupplementOrClosureManifest,assertCompleteCompilerClosureBatches,type CompilerSupplementOrClosureManifest} from '@thewrkr/worlds/compiler-evidence-closure';
import {createHash} from "node:crypto";
import {z} from "zod";
import {assuranceDigest,canonicalAssuranceJson} from "@thewrkr/worlds";
import {createCompilerSupplementBaselineValidator,createGoEvaluationSupplementView,validateCompilerSupplementManifest,validateCompilerEvidenceSourceHeader,validateCompilerEvidenceUnit,compilerEvidenceUnitKey,type CompilerSupplementBinding,type CompilerSupplementManifest,type CompilerEvidenceSourceHeader,type CompilerEvidenceUnit} from "@thewrkr/worlds/compiler-evidence-supplement";
import {sameGoSourceBuild,hasGoEvaluationProvenance,getGoCallBindings,goCompilerEffectRegistry,goCompilerEvaluationInstanceResolver,type GoCompilerSemanticFacts} from "./go-compiler-calls.js";
import {goEvaluationProjectionSchema,goEvaluationLimitsSchema,goEvaluationExpressionKey,verifyGoEvaluationProjection,verifyGoEvaluationSources,materializeGoEvaluationProvenance,type GoEvaluationProjection} from "./go-evaluation-provenance.js";

import {admitGoWriterAuthoritySupplements,getAdmittedGoWriterAuthority,type AdmittedGoWriterAuthority,type WriterAuthorityBatch} from './go-writer-authority-supplement.js';
import {goSourceFormalVerifier} from './go-source-formals.js';

function fail():never{throw Error("Evaluation supplement lacks exact baseline, native, typed or source authority");}
const same=(a:unknown,b:unknown)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const hash=(bytes:Buffer)=>`sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const size=(v:unknown)=>Buffer.byteLength(canonicalAssuranceJson(v));
const integer=z.number().int().nonnegative();
const work=z.object({visitedNodes:integer.max(65536),exhausted:z.boolean()}).strict();
const functionLimits=goEvaluationLimitsSchema.omit({maxExpressions:true,maxNodesPerExpression:true}).extend({maxSummaries:z.literal(2048),maxNodesPerSummary:z.literal(256),maxBytes:z.literal(1048576)}).strict();
const commonHeader={version:z.union([z.literal(1),z.literal(2),z.literal(3)]),complete:z.literal(false),policyDigest:z.string(),truncated:z.boolean(),work};
const callerHeader=z.object({...commonHeader,version:z.union([z.literal(1),z.literal(2),z.literal(3),z.literal(4),z.literal(5)]),kind:z.literal("GoEvaluationProvenance"),scope:z.literal("typed-call-actual-evaluation-v1"),limits:goEvaluationLimitsSchema,omittedExpressionCount:integer}).strict();
const functionHeader=z.object({...commonHeader,kind:z.literal("GoFunctionEvaluationProvenance"),scope:z.literal("typed-function-evaluation-v1"),limits:functionLimits,omittedSummaryCount:integer}).strict();
export interface EvaluationSupplementBatch {manifest:CompilerSupplementOrClosureManifest;headers:readonly CompilerEvidenceSourceHeader[];units:readonly CompilerEvidenceUnit[]}
export interface AdmittedGoEvaluationSupplement {
 readonly kind:"AdmittedGoEvaluationSupplement";readonly baselineEvidenceDigest:string;readonly baselineCompilerProjectionDigest:string;
 readonly cacheIdentity:string;readonly verifiedObjectDigests:readonly string[];readonly verifiedUnitKeys:readonly string[];
 readonly expressionCount:number;readonly summaryCount:number;readonly familyBytes:number;readonly writer:AdmittedGoWriterAuthority|undefined;
}
type SourceContext=Parameters<typeof verifyGoEvaluationSources>[1];
type MaterializerContext=Parameters<typeof materializeGoEvaluationProvenance>[1];
const admitted=new WeakMap<AdmittedGoEvaluationSupplement,{view:GoEvaluationProjection;facts:GoCompilerSemanticFacts;membership:Map<string,CompilerEvidenceUnit>}>();

/** Admission returns no emitted/complete membership. Only the existing
 * materializer can establish input coverage, after the whole union is present. */
export function admitGoEvaluationSupplements(input:{baselineEvidence:unknown;revision:string;traceIds:readonly string[];supplements:Iterable<EvaluationSupplementBatch>;writerSupplements?:readonly WriterAuthorityBatch[];sourceContext:SourceContext}):AdmittedGoEvaluationSupplement {
 const facts=verifyGoCompilerEvidence(input.baselineEvidence,input.revision,input.traceIds);if(!facts||![8,9,10].includes(facts.version)||!("repositoryEffects" in facts)||!("dependencyInventory" in facts)||facts.dependencyInventory.buildIdentityScope!=="complete-original-source-build-v2")fail();
 const envelope=input.baselineEvidence as {compilerCalls:unknown;sourceTrace:{sourceInventoryDigest:string}};
 const base=hasGoEvaluationProvenance(facts)?facts.evaluationProvenance:undefined,baselineEvidenceDigest=assuranceDigest(input.baselineEvidence),baselineCompilerProjectionDigest=assuranceDigest(compilerEvidenceAuthorityPayload(input.baselineEvidence));
 let view:GoEvaluationProjection|undefined=base?structuredClone(base):undefined;const expressions=new Map((base?.expressions??[]).map(e=>[compilerEvidenceUnitKey("evaluation","compiler",e),e])),summaries=new Map((base?.summaries??[]).map(s=>[compilerEvidenceUnitKey("evaluation",s.ref.authority as "dependency-effects"|"repository-effects",s),s]));
 const membership=new Map<string,CompilerEvidenceUnit>(),digests=new Set<string>(),headers=new Map<string,CompilerEvidenceSourceHeader>();const sourceRows=new Map<string,{object:CompilerEvidenceSourceHeader;eligibleUnitCount:number}>();let batches=0;const originalBatches:EvaluationSupplementBatch[]=[];const allMembers=new Map<string,CompilerEvidenceUnit>(),writerCharges=new Set<string>();let writerBytes=0;
 const chargeWriter=(digest:string,bytes:number)=>{if(writerCharges.has(digest))return;writerCharges.add(digest);writerBytes+=bytes;if(writerBytes>33554432||writerCharges.size>16384)fail();};
 const registry=goCompilerEffectRegistry(facts)!,siteKey=(c:{owner:string;path:string;target:string|null;startOffset:number;endOffset:number})=>canonicalAssuranceJson([c.owner,c.path,c.target,c.startOffset,c.endOffset]),baselineSites=new Map(getGoCallBindings(facts,true).sites.map(s=>[siteKey(s),s]));
 const eligibilityAdditions=()=>base?[...[...expressions].filter(([,e])=>{const a=baselineSites.get(siteKey(e.call))?.actuals[e.actualIndex];return !a||a.type!==e.type||a.startOffset!==e.nodes[e.rootNode]!.source.startOffset||a.endOffset!==e.nodes[e.rootNode]!.source.endOffset;}).map(([key])=>key),...[...summaries].filter(([,s])=>registry.get(s.ref)?.effect.bodyDigest!==s.bodyDigest).map(([key])=>key)]:[];
 const validateBinding=createCompilerSupplementBaselineValidator(input.baselineEvidence);
 const verifyBinding=(binding:CompilerSupplementBinding)=>{
  validateBinding(binding);
  if(!binding.nativeIdentity.policies.evaluation||!base&&binding.nativeIdentity.version!==2)fail();
 };
 for(const batch of assertCompleteCompilerClosureBatches([...input.supplements])){
  if(++batches>32)fail();originalBatches.push(batch);const manifest=validateCompilerSupplementOrClosureManifest(batch.manifest);verifyBinding(manifest.binding);
  if(batch.headers.length!==manifest.headers.length||batch.units.length!==manifest.units.length||manifest.units.some(u=>!["evaluation","writer-authority"].includes(u.family))||manifest.headers.some(h=>!["evaluation","writer-authority"].includes(h.family)))fail();
  const objects=new Map<string,CompilerEvidenceSourceHeader|CompilerEvidenceUnit>();for(const object of [...batch.headers,...batch.units]){const digest=assuranceDigest(object);if(objects.has(digest))fail();objects.set(digest,object);}
  for(const row of manifest.headers){
   const object=objects.get(row.payloadDigest);if(!object||object.kind!=="GoCompilerEvidenceSourceHeader"||size(object)!==row.payloadBytes)fail();const h=validateCompilerEvidenceSourceHeader(object,manifest.binding.nativeIdentity);
   if(h.family!==row.family||h.source!==row.source||h.nativeUnitCount!==row.nativeUnitCount)fail();if(h.family==='writer-authority'){chargeWriter(row.payloadDigest,row.payloadBytes);digests.add(row.payloadDigest);continue;}const previous=headers.get(h.source);if(previous&&!same(previous,h))fail();headers.set(h.source,h);digests.add(row.payloadDigest);const priorSource=sourceRows.get(h.source);if(priorSource&&priorSource.eligibleUnitCount!==row.eligibleUnitCount)fail();sourceRows.set(h.source,{object:h,eligibleUnitCount:row.eligibleUnitCount});
   if(h.source==="compiler"){
    const native=callerHeader.parse(h.header);if(native.truncated!==(native.omittedExpressionCount>0)||base&&(h.nativeUnitCount!==base.nativeExpressionCount||native.omittedExpressionCount!==base.nativeOmittedExpressionCount||!same(native.work,base.callerWork)))fail();
   }else{
    const native=functionHeader.parse(h.header),source=base?.functionSources.find(s=>s.authority===h.source);if(native.truncated!==(native.omittedSummaryCount>0)||base&&(!source||!source.available||h.nativeUnitCount!==source.nativeSummaryCount||native.omittedSummaryCount!==source.nativeOmittedSummaryCount||!same(native.work,source.work)))fail();
   }
  }
  for(const row of manifest.units){
   const object=objects.get(row.payloadDigest);if(!object||object.kind!=="GoCompilerEvidenceUnit"||size(object)!==row.payloadBytes)fail();const u=validateCompilerEvidenceUnit(object,manifest.binding.nativeIdentity);
   if(u.family!==row.family||u.source!==row.source||u.unitKey!==row.unitKey||u.capabilityVersion!==row.capabilityVersion||!same(u.requires,row.requires))fail();const priorMember=allMembers.get(u.unitKey);if(priorMember&&!same(priorMember,u))fail();allMembers.set(u.unitKey,u);if(allMembers.size>16384)fail();if(u.family==='writer-authority'){chargeWriter(row.payloadDigest,row.payloadBytes);digests.add(row.payloadDigest);continue;}const previous=membership.get(u.unitKey);if(previous&&!same(previous,u))fail();membership.set(u.unitKey,structuredClone(u));digests.add(row.payloadDigest);
   if(u.source==="compiler"){const e=goEvaluationProjectionSchema.shape.expressions.element.parse(u.value),old=expressions.get(u.unitKey);if(old&&!same(old,e))fail();expressions.set(u.unitKey,e);}
   else{const s=goEvaluationProjectionSchema.shape.summaries.element.parse(u.value),old=summaries.get(u.unitKey);if(s.ref.authority!==u.source||old&&!same(old,s))fail();summaries.set(u.unitKey,s);}
  }
  // The family bound is enforced while accumulating, before a whole sidecar
  // could grow beyond the existing native projection allowance.
  view=goEvaluationProjectionSchema.parse(createGoEvaluationSupplementView({...(base?{base}:{}),identity:manifest.binding.nativeIdentity,sources:[...sourceRows.values()],additionalEligibleUnitKeys:eligibilityAdditions(),expressions:[...expressions].sort(([a],[b])=>a<b?-1:1).map(([,v])=>v),summaries:[...summaries].sort(([a],[b])=>a<b?-1:1).map(([,v])=>v)}));
  goEvaluationProjectionSchema.parse(view);if(size(view)>2097152)fail();digests.add(assuranceDigest(manifest));
 }
 if(!batches||!view)fail();for(const unit of allMembers.values())for(const required of unit.requires)if(!allMembers.has(required))fail();
 const writerBatches=[...(input.writerSupplements??[]),...originalBatches.filter(batch=>batch.units.some(unit=>unit.family==='writer-authority'))];
 const writer=writerBatches.length?admitGoWriterAuthoritySupplements({baselineEvidence:input.baselineEvidence,revision:input.revision,traceIds:input.traceIds,supplements:writerBatches,source:path=>input.sourceContext.source(path)?.content,evaluationPrerequisites:true}):undefined;
 const writerView=writer?getAdmittedGoWriterAuthority(writer,baselineCompilerProjectionDigest):undefined;
 if(base){
  if(eligibilityAdditions().length&&!writerView)fail();
  for(const [source,row]of sourceRows){const old=source==='compiler'?base.expressions.length+base.omittedSelectedExpressionCount:base.summaries.filter(s=>s.ref.authority===source).length+base.functionSources.find(s=>s.authority===source)!.omittedSelectedSummaryCount;if(row.eligibleUnitCount<old||row.eligibleUnitCount!==old&&!writerView)fail();}
 }
 const sites=writerView?.sites??getGoCallBindings(facts,true).sites;
 verifyGoEvaluationProjection(view,{inventoryDigest:facts.inventoryDigest,dependencyInventoryDigest:facts.dependencyInventory.inventoryDigest,repositoryInventoryDigest:facts.repositoryEffects.inventoryDigest,sourceDigests:facts.sourceDigests,sites,getEffect:ref=>writerView?.effect(ref)??registry.get(ref),instanceForCall:goCompilerEvaluationInstanceResolver(facts,registry),...(facts.callInstantiationIndex?{typeKeys:new Set(facts.callInstantiationIndex.types.map(entry=>entry.id)),structuralTypes:facts.callInstantiationIndex.types}:{})});
 const checked=new Set<string>(),source=(path:string)=>{const bytes=input.sourceContext.source(path);if(!bytes)return undefined;if(!checked.has(path)){if(bytes.bytes!==bytes.content.length||hash(bytes.content)!==facts.sourceDigests[path]||input.sourceContext.sourceDigest(path)!==facts.sourceDigests[path])fail();const starts=[0];for(let i=0;i<bytes.content.length;i++)if(bytes.content[i]===10)starts.push(i+1);if(!same(starts,bytes.starts))fail();checked.add(path);}return bytes;};
 for(const summary of view.summaries)if(summary.ref.domain==="repository"){const bytes=source(summary.path);if(!bytes||hash(bytes.content.subarray(summary.startOffset,summary.endOffset))!==summary.bodyDigest)fail();}
 const extraOwners=new Map((writerView?.owners??[]).map(row=>[row.symbol.id,row.symbol])),formals=new Map<string,ReturnType<typeof goSourceFormalVerifier>>();
 const verifier=(path:string)=>{let fn=formals.get(path);if(!fn){const bytes=source(path);if(!bytes)fail();fn=goSourceFormalVerifier(bytes.content,path);formals.set(path,fn);}return fn;};
 verifyGoEvaluationSources(view,{...input.sourceContext,source,sourceDigest:path=>facts.sourceDigests[path],sites,
  ownerExtent:(id,path)=>{const symbol=extraOwners.get(id);return symbol&&symbol.path===path?verifier(path).ownerExtent(id,symbol.startLine,symbol.endLine,symbol.entryId):input.sourceContext.ownerExtent(id,path);},
  formal:(id,path,kind,index,offset)=>{const symbol=extraOwners.get(id);return symbol&&symbol.path===path?verifier(path)(id,symbol.startLine,symbol.endLine,kind,index,offset):input.sourceContext.formal(id,path,kind,index,offset);}});
 for(const digest of writer?.verifiedObjectDigests??[])digests.add(digest);
 const verifiedObjectDigests=Object.freeze([...digests].sort()),verifiedUnitKeys=Object.freeze([...membership.keys()].sort());
 const result:AdmittedGoEvaluationSupplement=Object.freeze({kind:"AdmittedGoEvaluationSupplement",baselineEvidenceDigest,baselineCompilerProjectionDigest,cacheIdentity:assuranceDigest([baselineEvidenceDigest,baselineCompilerProjectionDigest,verifiedObjectDigests]),verifiedObjectDigests,verifiedUnitKeys,expressionCount:view.expressions.length,summaryCount:view.summaries.length,familyBytes:size(view),writer});
 admitted.set(result,{view,facts,membership});return result;
}

/** Invoke once in place of the baseline family materializer. No caller can
 * manufacture an admitted handle or install an unverified replacement view. */
export function materializeAdmittedGoEvaluation(sidecar:AdmittedGoEvaluationSupplement,context:MaterializerContext,baselineCompilerProjectionDigest:string){
 const state=admitted.get(sidecar);if(!state||baselineCompilerProjectionDigest!==sidecar.baselineCompilerProjectionDigest)fail();
 const writer=sidecar.writer?getAdmittedGoWriterAuthority(sidecar.writer,baselineCompilerProjectionDigest):undefined;
 const targets=new Map(writer?.rootRefs.map(ref=>[ref.function,ref])??[]);
 const result=materializeGoEvaluationProvenance(state.view,{...context,sites:writer?.sites??context.sites,target:(id,instanceDigest)=>{if(instanceDigest)return context.target(id,instanceDigest);const ref=targets.get(id);return ref?writer!.effect(ref):context.target(id);}});
 const emitted=[...state.membership].filter(([,unit])=>unit.source==="compiler"&&result.accountedExpressions.has(goEvaluationExpressionKey(goEvaluationProjectionSchema.shape.expressions.element.parse(unit.value)))).map(([key])=>key).sort();
 return {...result,verifiedEmittedUnitKeys:emitted,cacheIdentity:sidecar.cacheIdentity};
}

/** Reuse independently admitted callee bodies across native acquisitions of the
 * same immutable source build. This does not transfer caller membership, runtime
 * observations, effect purity, or absence claims. Conflicting forests stay open. */
export function createAdmittedGoEvaluationSummaryResolver(facts:GoCompilerSemanticFacts,handles:readonly AdmittedGoEvaluationSupplement[]) {
 type Summary=GoEvaluationProjection["summaries"][number];
 const rows=new Map<string,{summary:Summary;digest:string;conflict:boolean}>();
 const immutable=(value:Summary):Summary=>{
  const copy=structuredClone(value);const freeze=(item:unknown):void=>{if(item&&typeof item==="object"){for(const child of Object.values(item))freeze(child);Object.freeze(item);}};freeze(copy);return copy;
 };
 let count=0,bytes=0,exhausted=false;
 for(const handle of handles){
  const state=admitted.get(handle);if(!state)fail();
  if(!("sourceCoordinates" in facts)||!("sourceCoordinates" in state.facts)||!sameGoSourceBuild(facts,state.facts)||facts.dependencyInventory?.target!==state.facts.dependencyInventory?.target||!same(facts.sourceCoordinates,state.facts.sourceCoordinates)||!same(facts.sourceDigests,state.facts.sourceDigests))continue;
  if(state.view.version!==2&&state.view.version!==3&&state.view.version!==4)continue;
  for(const summary of state.view.summaries){
   if(++count>16384){exhausted=true;break;}
   bytes+=size(summary);if(bytes>128*1024*1024){exhausted=true;break;}
   const key=goEffectReferenceKey(summary.ref),digest=assuranceDigest(summary),prior=rows.get(key);
   if(prior){if(prior.digest!==digest)prior.conflict=true;}else rows.set(key,{summary:immutable(summary),digest,conflict:false});
  }
  if(exhausted)break;
 }
 return (target:GoEffectView,version:number):Summary|undefined=>{
  if(exhausted||(version!==2&&version!==3&&version!==4))return undefined;
  // Both admitted schemas use the same tagged-node interpreter. Caller DAG
  // version and coverage stay unchanged; candidates retain their own validation.
  const row=rows.get(goEffectReferenceKey(target.ref));if(!row||row.conflict)return undefined;
  const s=row.summary,e=target.effect;
  if(e.path!==s.path||e.fileDigest!==s.fileDigest||e.bodyDigest!==s.bodyDigest||e.startOffset!==s.startOffset||e.endOffset!==s.endOffset||e.receiver!==s.receiver||e.parameterCount!==s.parameterTypes.length||e.resultCount!==s.resultTypes.length)return undefined;
  return s;
 };
}
