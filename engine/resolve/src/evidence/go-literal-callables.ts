import {validateGoSliceValues} from "@thewrkr/worlds/go-slice-values";
import {verifyGoSliceValuesSource} from "./go-slice-values-source.js";
import {validateGoCallableReturns} from "@thewrkr/worlds/go-callable-return";
import {verifyGoCallableReturnSources} from "./go-callable-return-source.js";
import {z} from 'zod';
import {createHash} from 'node:crypto';
import {goLiteralCallableIdentityParents,validateGoLiteralCallables as validateLiteralIdentity} from '@thewrkr/worlds/go-literal-callables';
import {goCallableRequiresInstantiation} from '@thewrkr/worlds/go-call-instantiation';
import {verifyGoEvaluationControlFlow} from '@thewrkr/worlds/go-evaluation-control-flow';
import {validateGoReceiverAdjustment} from '@thewrkr/worlds/go-receiver-adjustment';
import {validateGoStorageAssignments} from '@thewrkr/worlds/go-storage-assignment';
import type {GoClosureCaptures} from '@thewrkr/worlds/go-closure-captures';
import type {GoCompilerSemanticFacts} from './go-compiler-calls.js';
import {goFunctionEvaluationSummarySchema,verifyGoEvaluationForest,verifyGoEvaluationSources,goEvaluationSummaryNodeRoots,type GoLiteralEvaluationSourceForest} from './go-evaluation-provenance.js';
import {verifyGoEvaluationControlBlock} from './go-evaluation-control-source.js';
import {goSourceFormalVerifier} from './go-source-formals.js';
const digest=z.string().regex(/^sha256:[a-f0-9]{64}$/u),text=z.string().min(1),extent=z.object({startOffset:z.number().int().nonnegative(),endOffset:z.number().int().positive(),digest}).strict();
export const goLiteralEvaluationSchema=goFunctionEvaluationSummarySchema.omit({ref:true,path:true,fileDigest:true,bodyDigest:true,startOffset:true,endOffset:true,receiver:true,receiverType:true}).extend({evaluationVersion:z.literal(5),controlFlow:goFunctionEvaluationSummarySchema.shape.controlFlow.unwrap(),storageAssignments:goFunctionEvaluationSummarySchema.shape.storageAssignments.unwrap(),signatureTypeKeys:goFunctionEvaluationSummarySchema.shape.signatureTypeKeys.unwrap()}).strict();
const record=z.object({literalId:digest,parentInstanceId:digest,parentInstanceDigest:digest,literalDigest:digest,package:text,packageSourceDigest:digest,path:text,fileDigest:digest,literal:extent,body:extent,signatureTypeKey:digest,signatureTypeKeys:goFunctionEvaluationSummarySchema.shape.signatureTypeKeys.unwrap(),captureDigest:digest,captures:z.custom<GoClosureCaptures>(v=>v!==null&&typeof v==='object'),evaluation:goLiteralEvaluationSchema}).strict();
export const goLiteralCallablesSchema=z.object({kind:z.literal('GoLiteralCallables'),version:z.literal(1),buildDigest:digest,sourceInventoryDigest:digest,records:z.array(record).max(2048),omitted:z.array(digest).max(4096),unknowns:z.array(text).max(256)}).strict();
export type GoLiteralCallables=z.infer<typeof goLiteralCallablesSchema>;
export type GoLiteralCallable=GoLiteralCallables['records'][number];
const fail=():never=>{throw Error('Go literal callable differs from its original typed body authority.');};
const literalParents=(facts:GoCompilerSemanticFacts)=>goLiteralCallableIdentityParents({...facts,callInstantiationIndex:facts.callInstantiationIndex!,instantiatedEffects:facts.instantiatedEffects!,dependencyInventory:facts.dependencyInventory!,...("evaluationProvenance" in facts&&facts.evaluationProvenance?{evaluationProvenance:facts.evaluationProvenance}:{})});
/** Literal forests grant candidate dependencies only; they never inherit a
 * named declaration's purity, alias closure, or exhaustive dispatch status. */
export function verifyGoLiteralCallables(facts:GoCompilerSemanticFacts,value:GoLiteralCallables):ReadonlyMap<string,GoLiteralCallable>{
 const index=facts.callInstantiationIndex,instantiatedEffects=facts.instantiatedEffects,dependencyInventory=facts.dependencyInventory;if(!index||!instantiatedEffects||!dependencyInventory)fail();validateLiteralIdentity(value,{...facts,callInstantiationIndex:index!,instantiatedEffects:instantiatedEffects!,dependencyInventory:dependencyInventory!,...("evaluationProvenance" in facts&&facts.evaluationProvenance?{evaluationProvenance:facts.evaluationProvenance}:{})});
 const types=new Set(index!.types.map(row=>row.id)),parents=literalParents(facts),generic=new Set(index!.instances.filter(row=>goCallableRequiresInstantiation(row.instance)).map(row=>row.instance.origin)),result=new Map<string,GoLiteralCallable>();
 for(const row of value.records){const parent=parents.get(row.parentInstanceId);if(!parent||result.has(row.literalDigest))fail();const e=row.evaluation,captures=new Set(row.captures.captures.map(c=>c.object.id));
  verifyGoEvaluationForest(e.nodes,goEvaluationSummaryNodeRoots(e),parent!.ref.function,row.body,5,{digest:row.literalDigest,captures},index!.types);verifyGoEvaluationControlFlow(e,index!.types);if(e.sliceValues)validateGoSliceValues(e.sliceValues,e,index!.types,parent!.ref.function);if(e.callableReturns)validateGoCallableReturns(e.callableReturns,e,index!.types,dependencyInventory,facts);validateGoStorageAssignments(e.storageAssignments,e,index!.types);
  const typeRecords=new Map(index!.types.map(row=>[row.id,row.type]));for(const guard of e.controlFlow.guards)if(guard.kind==='predicate'){const type=typeRecords.get(e.nodes[guard.node]!.typeKey!);if(type?.kind!=='basic'||!['bool','untyped bool'].includes(String(type.name)))fail();}
  for(const node of e.nodes){if(node.typeKey?!types.has(node.typeKey):node.type!=='unknown'||!node.unknowns.length)fail();if(node.kind==='object-read'&&node.object.kind==='formal'){if(node.object.formalKind!=='argument'||node.object.index===undefined||node.typeKey!==row.signatureTypeKeys.parameters[node.object.index])fail();}
   if(node.kind==='operation'&&node.addressTarget){const target=node.addressTarget;if(!target.targetTypeKey||!types.has(target.targetTypeKey))fail();if(target.object.kind==='formal'&&!target.steps.length&&(target.object.formalKind!=='argument'||target.object.index===undefined||target.targetTypeKey!==row.signatureTypeKeys.parameters[target.object.index]))fail();}
   if(node.kind==='call-result'){if(node.receiverAdjustment)validateGoReceiverAdjustment(node.receiverAdjustment,{types:index!.types});if(node.call.callerLiteralDigest!==row.literalDigest||node.call.callerInstanceDigest!==undefined||node.call.owner!==parent!.ref.function)fail();if(node.dispatch==='direct'&&node.call.target&&generic.has(node.call.target)&&!node.call.instanceDigest)fail();if(node.resultTypes&&(!node.resultTypeKeys||node.resultTypeKeys.length!==node.resultTypes.length||node.resultTypeKeys.some(key=>!types.has(key))))fail();}
  }
  result.set(row.literalDigest,row);
 }
 return result;
}
export function verifyGoLiteralPhysicalSources(facts:GoCompilerSemanticFacts,value:GoLiteralCallables,context:Parameters<typeof verifyGoEvaluationSources>[1]):void{
 const records=verifyGoLiteralCallables(facts,value),parents=literalParents(facts),forests:GoLiteralEvaluationSourceForest[]=[];
 for(const row of records.values()){const source=context.sourceDigest(row.path)===row.fileDigest?context.source(row.path):context.sourceForDependency?.(row.package,row.path,row.fileDigest);if(!source||`sha256:${createHash('sha256').update(source.content).digest('hex')}`!==row.fileDigest)fail();
  for(const extent of [row.literal,row.body])if(extent.endOffset>source!.bytes||`sha256:${createHash('sha256').update(source!.content.subarray(extent.startOffset,extent.endOffset)).digest('hex')}`!==extent.digest)fail();
  const header=goSourceFormalVerifier(source!.content,row.path).functionLiteral(row.literal.startOffset,row.literal.endOffset);if(!header||header.bodyOffset!==row.body.startOffset||header.endOffset!==row.body.endOffset||header.parameters.length!==row.signatureTypeKeys.parameters.length||header.results.length!==row.signatureTypeKeys.results.length)fail();
  verifyGoSliceValuesSource(row.evaluation,parents.get(row.parentInstanceId)!.ref.function,row.path,row.fileDigest,row.body,source!);
  verifyGoCallableReturnSources(row.evaluation,facts.callInstantiationIndex!.types,context);
  const parent=parents.get(row.parentInstanceId)!;verifyGoEvaluationControlBlock({...row.evaluation,path:row.path,startOffset:row.body.startOffset,endOffset:row.body.endOffset},source!.content,row.body.startOffset,`literal ${row.literalDigest}`,facts.callInstantiationIndex!.types);
  forests.push({owner:parent.ref.function,path:row.path,fileDigest:row.fileDigest,packageName:row.package,nodes:row.evaluation.nodes,body:row.body,literal:row.literal,captures:row.captures.captures,parameters:header!.parameters});
 }
 verifyGoEvaluationSources({expressions:[],summaries:[]},context,forests);
}
