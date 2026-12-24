import {validateGoCallableReturns} from "@thewrkr/worlds/go-callable-return";
import {goCallableRequiresInstantiation} from "@thewrkr/worlds/go-call-instantiation";
import {verifyGoEvaluationControlFlow} from "@thewrkr/worlds/go-evaluation-control-flow";
import {z} from "zod";
import {assuranceDigest} from "@thewrkr/worlds";
import {goCallableDeclarationAuthority,goCallableInstanceKey} from "@thewrkr/worlds/go-call-instantiation";
import {goCompilerInstantiationRegistry} from "./go-call-instantiation.js";
import {goCommonFunctionEffectSchema,goCallableReferenceSchema,goEffectReferenceSchema,goEffectReferenceKey,goEffectRegistry,verifyGoEffectRegistryClosure,type GoEffectView} from "./go-repository-effects.js";
import {goFunctionEvaluationSummarySchema,verifyGoEvaluationSummary} from "./go-evaluation-provenance.js";
import type {GoCompilerSemanticFacts} from "./go-compiler-calls.js";
const digest=z.string().regex(/^sha256:[a-f0-9]{64}$/u),text=z.string().min(1);
const effect=goCommonFunctionEffectSchema.extend({
 calls:z.array(goCallableReferenceSchema),
 inputWrites:goCommonFunctionEffectSchema.shape.inputWrites.extend({writes:z.array(goCommonFunctionEffectSchema.shape.inputWrites.shape.writes.element.extend({via:goCallableReferenceSchema.extend({writeIndex:z.number().int().nonnegative()}).strict().optional()}).strict()).max(256)}).strict(),
 resultAliases:goCommonFunctionEffectSchema.shape.resultAliases.extend({aliases:z.array(goCommonFunctionEffectSchema.shape.resultAliases.shape.aliases.element.extend({via:goCallableReferenceSchema.extend({aliasIndex:z.number().int().nonnegative()}).strict().optional()}).strict()).max(256)}).strict(),
}).strict();
export const goInstantiatedEffectsSchema=z.object({kind:z.literal("GoInstantiatedEffects"),version:z.literal(1),compiler:text,target:text,buildDigest:digest,sourceInventoryDigest:digest,instanceIndexDigest:digest,records:z.array(z.object({ref:goEffectReferenceSchema,instanceId:digest,instanceDigest:digest,declarationAuthorityDigest:digest,typeEnvironmentDigest:digest,effect,evaluation:goFunctionEvaluationSummarySchema.extend({signatureTypeKeys:z.object({receiver:digest.nullable(),parameters:z.array(digest).max(64),results:z.array(digest).max(64),variadic:z.boolean()}).strict()}).strict().nullable()}).strict()).max(2048),omittedInstances:z.array(digest).max(4096),unknowns:z.array(text).max(256)}).strict();
export type GoInstantiatedEffects=z.infer<typeof goInstantiatedEffectsSchema>;
const fail=():never=>{throw Error("Go instantiated effects differ from exact compiler instance and declaration authority.");};
/** A separate overlay registry. Missing instance effects never resolve to the
 * generic declaration, even if another specialization has the same target. */
export function verifyGoInstantiatedEffects(facts:GoCompilerSemanticFacts,value:GoInstantiatedEffects):{views:GoEffectView[];summaries:NonNullable<GoInstantiatedEffects["records"][number]["evaluation"]>[]} {
 const instances=goCompilerInstantiationRegistry(facts);if(!instances||!facts.dependencyInventory)fail();
 const {authority,index}=instances!,base=goEffectRegistry(facts.dependencyInventory!,"repositoryEffects" in facts?facts.repositoryEffects:undefined);
 if(value.compiler!==authority.compiler||value.target!==authority.target||value.buildDigest!==authority.buildDigest||value.sourceInventoryDigest!==authority.sourceInventoryDigest||value.instanceIndexDigest!==assuranceDigest(index)||Buffer.byteLength(JSON.stringify(value))>8*1024*1024)fail();
 const typeKeys=new Set(index.types.map(entry=>entry.id)),seen=new Set<string>(),instanceIds=new Set<string>(),genericOrigins=new Set(index.instances.filter(entry=>goCallableRequiresInstantiation(entry.instance)).map(entry=>entry.instance.origin)),views:GoEffectView[]=[],summaries:NonNullable<GoInstantiatedEffects["records"][number]["evaluation"]>[]=[];
 for(const row of value.records){
  const instance=instances!.instance(row.instanceId),declaration=base.get(row.ref);if(!instance||!declaration||row.ref.function!==instance.instance.origin)fail();
  const declarationAuthority=goCallableDeclarationAuthority(row.ref,declaration!.effect),expected=goCallableInstanceKey(instance!,authority,{domain:row.ref.domain,authority:declarationAuthority,function:row.ref.function});
  if(instanceIds.has(row.instanceId)||seen.has(expected)||row.instanceDigest!==expected||row.declarationAuthorityDigest!==declarationAuthority||row.typeEnvironmentDigest!==assuranceDigest({instanceId:row.instanceId,bindings:instance!.instance.bindings}))fail();seen.add(expected);instanceIds.add(row.instanceId);
  const current=row.effect,original=declaration!.effect;
  for(const key of ["id","package","packageSourceDigest","path","fileDigest","bodyDigest","startOffset","endOffset","startLine","endLine","receiver","parameterCount","resultCount"] as const)if(current[key]!==original[key])fail();
  if(!current.path||!current.bodyDigest||current.startOffset===undefined||current.endOffset===undefined||current.endOffset<=current.startOffset||current.parameterCount!==instance!.instance.signature.parameters.length||current.resultCount!==instance!.instance.signature.results.length||current.receiver!==(instance!.instance.signature.receiver!==null))fail();
  if(current.inputWrites.writes.length&&current.status!=="unknown")fail();
  if(instance!.instance.symbolic&&current.status==="verified")fail();
  if(current.status==="verified"?(current.nonlocalState==="unknown"||current.reasons.length>0):(current.nonlocalState!=="unknown"||!current.reasons.length))fail();
  const witness=(w:{startOffset:number;endOffset:number;startLine:number;endLine:number})=>{if(w.startOffset<current.startOffset!||w.endOffset>current.endOffset!||w.endOffset<=w.startOffset||w.startLine<current.startLine!||w.endLine>current.endLine!)fail();};
  for(const write of current.inputWrites.writes){witness(write.witness);if(write.root.kind==="receiver"?!current.receiver:write.root.index>=current.parameterCount)fail();}
  for(const alias of current.resultAliases.aliases){witness(alias.witness);if(alias.resultIndex>=current.resultCount!||(alias.root.kind==="receiver"?!current.receiver:alias.root.index>=current.parameterCount))fail();}
  const ref={...row.ref,instanceDigest:expected};views.push({...declaration!,ref,effect:current});
  if(row.evaluation){const summary=row.evaluation;if(assuranceDigest(summary.signatureTypeKeys)!==assuranceDigest(instance!.instance.signature)||instance!.instance.symbolic&&!summary.unknowns.length)fail();if(goEffectReferenceKey(summary.ref)!==goEffectReferenceKey(ref)||summary.path!==current.path||summary.fileDigest!==current.fileDigest||summary.bodyDigest!==current.bodyDigest||summary.startOffset!==current.startOffset||summary.endOffset!==current.endOffset||summary.receiver!==current.receiver||summary.parameterTypes.length!==current.parameterCount||summary.resultTypes.length!==current.resultCount)fail();if(summary.syntaxCoverage==="partial"&&!summary.unknowns.length)fail();for(const node of summary.nodes){if(node.typeKey?!typeKeys.has(node.typeKey):node.type!=="unknown"||!node.unknowns.length)fail();if(node.kind==="operation"&&node.addressTarget&&(!node.addressTarget.targetTypeKey||!typeKeys.has(node.addressTarget.targetTypeKey)))fail();if(node.kind==="call-result"&&(node.call.callerInstanceDigest!==expected||node.resultTypes&&(!node.resultTypeKeys||node.resultTypes.length!==node.resultTypeKeys.length||node.resultTypeKeys.some(key=>!typeKeys.has(key)))))fail();}summaries.push(summary);}
 }
 const registry=goEffectRegistry(facts.dependencyInventory!,"repositoryEffects" in facts?facts.repositoryEffects:undefined,views);
 for(const view of views){const current=view.effect;for(const call of current.calls){if(genericOrigins.has(call.function)&&!(call as {instanceDigest?:string}).instanceDigest)fail();if(!registry.get(call)&&current.status!=="unknown")fail();}for(const write of current.inputWrites.writes)if(write.via&&(!current.calls.some(call=>goEffectReferenceKey(call)===goEffectReferenceKey(write.via!))||!registry.get(write.via)?.effect.inputWrites.writes[write.via.writeIndex]))fail();for(const alias of current.resultAliases.aliases)if(alias.via&&(!current.calls.some(call=>goEffectReferenceKey(call)===goEffectReferenceKey(alias.via!))||!registry.get(alias.via)?.effect.resultAliases.aliases[alias.via.aliasIndex]))fail();}
 for(const summary of summaries){if(summary.callableReturns)validateGoCallableReturns(summary.callableReturns,summary,index.types,facts.dependencyInventory,facts);if(summary.evaluationVersion===5)verifyGoEvaluationControlFlow(summary,index.types);verifyGoEvaluationSummary(summary,registry.get,summary.evaluationVersion??4,index.types);}
 verifyGoEffectRegistryClosure(registry);
 if(new Set(value.omittedInstances).size!==value.omittedInstances.length||value.omittedInstances.some(id=>instanceIds.has(id)||!instances!.instance(id)))fail();
 return {views,summaries};
}
