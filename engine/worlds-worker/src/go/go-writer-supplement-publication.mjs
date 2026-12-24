import {createGoNativeEvaluationBinding} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {createCompilerSupplementBaselineValidator} from '@thewrkr/worlds-contracts/compiler-evidence-supplement';
import {prepareGoCompilerSupplement,prepareGoCompilerClosure} from '@thewrkr/worlds-worker/go/go-compiler-evidence-supplement';

/** Deliver requested current-native authority. A smaller retry is useful only
 * for aggregation byte/unit pressure: intrinsic missing/oversized closures remain
 * explicit. This schedules no analysis and never claims exhaustive search. */
export async function* prepareGoWriterSupplementPublication({index,evidence,adapterReference,unitKeys,signal}){
 signal?.throwIfAborted();
 if(!index||index.identity.version!==2){yield {delivery:{version:1,status:'unavailable',reason:'writer-native-index-unavailable'}};return;}
 const baseline=evidence.compilerCalls,binding=evidence.kind==='GoNativeEvaluationObservation'?createGoNativeEvaluationBinding(evidence,index.identity):{nativeIdentity:index.identity,baselineEvidenceDigest:assuranceDigest(evidence),baselineCompilerProjectionDigest:assuranceDigest(baseline),image:baseline.image,requestDigest:baseline.requestDigest,traceId:baseline.traceId,sessionId:baseline.sessionId};
 createCompilerSupplementBaselineValidator(evidence)(binding);
 const initial=prepareGoCompilerSupplement(index,{binding,unitKeys});
 let published=0;
 const admitted=new Set(initial.manifest.outcomes.filter(o=>o.status==='admitted').map(o=>o.unitKey));
 // Even an unavailable request has a bounded, signed outcome manifest.
 yield {plan:initial};published++;
 for(const outcome of initial.manifest.outcomes){
  signal?.throwIfAborted();
  if(!['byte-budget','closure-bound'].includes(outcome.status))continue;
  if(published===32)break;
  const closure=prepareGoCompilerClosure(index,{binding,unitKeys:[outcome.unitKey]});
  if(closure.status==='ready'&&closure.pages.length<=32-published){
   for(const page of closure.pages){signal?.throwIfAborted();yield {plan:page};published++;}
   admitted.add(outcome.unitKey);
   continue;
  }
  if(unitKeys.length===1)continue;
  const retry=prepareGoCompilerSupplement(index,{binding,unitKeys:[outcome.unitKey]});
  // A grouped unit-count refusal can also be aggregation pressure. Only a
  // singleton that actually fits is redelivered; intrinsic refusals remain.
  if(retry.manifest.outcomes[0].status!=='admitted')continue;
  yield {plan:retry};published++;
  if(retry.manifest.outcomes[0].status==='admitted')admitted.add(outcome.unitKey);
 }
 const complete=admitted.size===initial.manifest.request.unitKeys.length;
 yield {delivery:{version:1,status:complete?'complete':'partial',...(!complete?{reason:'writer-demand-frontier'}:{})}};
}
