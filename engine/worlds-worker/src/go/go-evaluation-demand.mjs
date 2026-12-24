import {validateGoNativeInstanceContext} from '../../../worlds-contracts/src/go-call-instantiation.mjs';
import {createGoEffectRegistry} from '@thewrkr/worlds-worker/go/go-repository-effects';
import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {normalizeGoEvaluationDemand,goEvaluationDemandActualKey,goEvaluationDemandSummaryKey,validateGoEvaluationDemandReceipts,validateGoEvaluationDemandInstance} from '@thewrkr/worlds-contracts/go-evaluation-demand';
export {normalizeGoEvaluationDemand,goEvaluationDemandActualKey,goEvaluationDemandSummaryKey,validateGoEvaluationDemandReceipts,validateGoEvaluationDemandInstance} from '@thewrkr/worlds-contracts/go-evaluation-demand';
const hash=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const fail=()=>{throw Error('Go evaluation demand lacks exact source/build/call membership');};
export function goEvaluationSummaryDemandReceipts(normalized,{facts,dependency,repository}){
 const specialized=facts.instantiatedEvaluationSummaryDemandReceipts;
 if(normalized.request.version===3){if(!Array.isArray(specialized)||specialized.length!==2)fail();return specialized;}
 if(specialized!==undefined)fail();return [dependency.effects?.evaluationSummaryDemand,repository?.evaluationSummaryDemand];
}
export function assertGoEvaluationDemandBinding(normalized,{facts,dependency,repository,imageLabel}){
 const receipt=facts?.evaluationDemand;
 if(normalized===undefined){if(receipt!==undefined||facts?.instantiatedEvaluationSummaryDemandReceipts!==undefined||dependency?.effects?.evaluationSummaryDemand!==undefined||repository?.evaluationSummaryDemand!==undefined||imageLabel!==undefined)fail();return;}
 const {kind,version,...input}=normalized.request??{},checked=normalizeGoEvaluationDemand({...input,...(version===3?{version:3}:{})}),r=checked.request;
 if(kind!=='GoEvaluationDemand'||version!==checked.request.version||checked.raw!==normalized.raw||checked.digest!==normalized.digest||imageLabel!==checked.digest||facts.compiler!==r.compiler||facts.target!==r.target||dependency.compiler!==r.compiler||dependency.target!==r.target||dependency.buildIdentityScope!=='complete-original-source-build-v2'||dependency.buildDigest!==r.buildDigest||hash(JSON.stringify(Object.entries(facts.sourceDigests??{}).sort(([a],[b])=>Buffer.compare(Buffer.from(a),Buffer.from(b)))))!==r.sourceInventoryDigest||facts.evaluationProvenance?.policyDigest!==r.policyDigest)fail();
 const actuals=r.actuals;validateGoEvaluationDemandReceipts(checked,{receipt,...(r.version>=2?{summaryReceipts:goEvaluationSummaryDemandReceipts(checked,{facts,dependency,repository})}:{})});
 if(r.version===1&&(dependency.effects?.evaluationSummaryDemand!==undefined||repository?.evaluationSummaryDemand!==undefined))fail();
 if(r.version===3){
  // Qualified body work is bound to the native instance record, never the
  // declaration-only summary emitted by older demand implementations.
  const context={compiler:facts.compiler,sourceDigests:facts.sourceDigests,callInstantiationIndex:facts.callInstantiationIndex,dependencyInventory:dependency,repositoryEffects:repository};
  const registry=createGoEffectRegistry(dependency.effects,repository),physicalKey=a=>goEvaluationDemandActualKey({owner:a.owner,path:a.path,target:a.target,startOffset:a.startOffset,endOffset:a.endOffset,actualIndex:a.actualIndex});
  const expressions=new Map((facts.evaluationProvenance?.expressions??[]).map(e=>[physicalKey({...e.call,actualIndex:e.actualIndex}),e]));
  for(let i=0;i<r.actuals.length;i++){const requested=r.actuals[i],outcome=receipt.outcomes[i],expression=expressions.get(physicalKey(requested));if(facts.sourceDigests[requested.path]!==requested.fileDigest)fail();if(outcome.status!=='admitted'){if(expression)fail();continue;}if(!expression||expression.sourceDigest!==requested.fileDigest||requested.instanceContext.caller!==null)fail();
   const witness=validateGoNativeInstanceContext(expression.nativeInstanceContext,expression.call,facts.callInstantiationIndex),selector=requested.instanceContext.callee;
   if(witness.calleeNonGeneric){if(selector!==null||expression.call.instanceId!==undefined)fail();}else{const ref=registry.target(requested.target)?.ref;if(!selector||!ref||selector.instanceId!==witness.calleeInstanceId||expression.call.instanceId!==witness.calleeInstanceId)fail();validateGoEvaluationDemandInstance(selector,ref,context);}
  }
  for(const stage of goEvaluationSummaryDemandReceipts(checked,{facts,dependency,repository}))for(const outcome of stage.outcomes){const requested=outcome.summary;if(requested.instance===null)fail();validateGoEvaluationDemandInstance(requested.instance,requested.ref,context);
   const row=(facts.instantiatedEffects?.records??[]).find(row=>row.instanceId===requested.instance.instanceId&&assuranceDigest(row.ref)===assuranceDigest(requested.ref));const summary=row?.evaluation;
   if(summary&&(['path','fileDigest','bodyDigest','startOffset','endOffset'].some(key=>summary[key]!==requested[key])||summary.ref?.instanceId!==requested.instance.instanceId||['domain','authority','function'].some(key=>summary.ref[key]!==requested.ref[key])))fail();
   if(outcome.status==='admitted'?!summary:summary!==undefined&&summary!==null)fail();
  }
  return checked;
 }

 const expressions=new Map((facts.evaluationProvenance?.expressions??[]).map(e=>[goEvaluationDemandActualKey({...e.call,actualIndex:e.actualIndex}),e]));
 for(let i=0;i<actuals.length;i++){
  const a=actuals[i];if(facts.sourceDigests[a.path]!==a.fileDigest)fail();const o=receipt.outcomes[i],e=expressions.get(goEvaluationDemandActualKey(a));
  if(!exact(o,['actual','status','reason'])||assuranceDigest(o.actual)!==assuranceDigest(a)||!['admitted','binding-unavailable','budget-unattempted','native-delivery-omitted'].includes(o.status)||(o.status==='admitted'?(o.reason!==null||!e||e.sourceDigest!==a.fileDigest):(typeof o.reason!=='string'||!/^evaluation-demand-[a-z0-9-]{1,100}$/u.test(o.reason)||e!==undefined)))fail();
 }
 if(r.version>=2){
  for(const [authority,cap,records,stageReceipt]of [['dependency-effects',dependency.effects.evaluationProvenance,dependency.effects.functions,dependency.effects.evaluationSummaryDemand],['repository-effects',repository.evaluationProvenance,[...repository.functions,...repository.dependencyExtensions],repository.evaluationSummaryDemand]]){
   if(cap?.policyDigest!==r.policyDigest)fail();
   const summaries=new Map(cap.summaries.map(s=>[goEvaluationDemandSummaryKey(s),s])),recordMap=new Map(records.map(record=>[goEvaluationDemandSummaryKey({ref:{domain:authority==='dependency-effects'?'dependency':record.domain,authority,function:record.id}}),record]));
   for(const o of stageReceipt.outcomes){const requested=o.summary,key=goEvaluationDemandSummaryKey(requested),record=recordMap.get(key),s=summaries.get(key);
    if(record&&['path','fileDigest','bodyDigest','startOffset','endOffset'].some(k=>record[k]!==requested[k]))fail();
    if(o.status==='admitted'&&(!record||!s||['path','fileDigest','bodyDigest','startOffset','endOffset'].some(k=>s[k]!==requested[k]))||o.status!=='admitted'&&s!==undefined)fail();
   }
  }
 }
 return checked;
}

export function assertGoEvaluationDemandPublishedInstances(normalized,authority,summaryReceipts){
 if(normalized.request.version!==3)return;
 for(const receipt of summaryReceipts)for(const outcome of receipt.outcomes){if(outcome.status!=='admitted')continue;const requested=outcome.summary,selector=requested.instance;if(!selector)fail();const row=authority.instantiatedEffects?.records.find(r=>r.instanceId===selector.instanceId&&r.instanceDigest===selector.instanceDigest&&r.declarationAuthorityDigest===selector.declarationAuthorityDigest&&assuranceDigest(r.ref)===assuranceDigest(requested.ref));if(!row?.evaluation||['path','fileDigest','bodyDigest','startOffset','endOffset'].some(k=>row.evaluation[k]!==requested[k]))fail();}
}

/** Native receipt and projected delivery are distinct. Missing projected roots
 * remain requested, so the publisher records unavailable delivery explicitly. */
export function goEvaluationDemandPublishedActuals(normalized,authority,receipt,expressions){
 if(normalized.request.version!==3)return [];
 const byPhysical=new Map(expressions.map(e=>[goEvaluationDemandActualKey({owner:e.call.owner,path:e.call.path,target:e.call.target,startOffset:e.call.startOffset,endOffset:e.call.endOffset,actualIndex:e.actualIndex}),e]));
 if(byPhysical.size!==expressions.length)fail();
 const physical=a=>({owner:a.owner,path:a.path,target:a.target,startOffset:a.startOffset,endOffset:a.endOffset,actualIndex:a.actualIndex});
 const registry=createGoEffectRegistry(authority.dependencyInventory.effects,authority.repositoryEffects);
 return normalized.request.actuals.flatMap((requested,i)=>{if(receipt.outcomes[i]?.status!=='admitted')return [];
  if(authority.sourceDigests[requested.path]!==requested.fileDigest)fail();
  const {actualIndex,...call}=physical(requested),context=requested.instanceContext;
  if(context.caller!==null)fail();
  if(context.callee!==null){const ref=registry.target(requested.target)?.ref;if(!ref)fail();validateGoEvaluationDemandInstance(context.callee,ref,authority);call.instanceDigest=context.callee.instanceDigest;}
  const expression=byPhysical.get(goEvaluationDemandActualKey(physical(requested)));
  if(expression){if(assuranceDigest(expression.call)!==assuranceDigest(call)||expression.sourceDigest!==requested.fileDigest)fail();const witness=validateGoNativeInstanceContext(expression.nativeInstanceContext,expression.call,authority.callInstantiationIndex);if(context.callee===null?!witness.calleeNonGeneric:witness.calleeNonGeneric||witness.calleeInstanceId!==context.callee.instanceId)fail();}
  return [{call,actualIndex,expression}];
 });
}
