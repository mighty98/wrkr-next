import {assuranceDigest} from './assurance-json.mjs';
import {goCompilerSourceFileIdentityKey} from './go-compiler-source-file.mjs';
import {validateGoEvaluationDemandDescriptors,validateGoEvaluationDemandInstance,goEvaluationDemandSummaryKey} from './go-evaluation-demand.mjs';
import {validateGoNativeCompilerAuthority} from './go-native-evaluation-observation.mjs';
const fail=()=>{throw Error('Source repair nomination differs from retained compiler authority');};
const exact=(v,k)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===k.length&&k.every(x=>Object.hasOwn(v,x));
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
/** The caller must authenticate the containing retained evidence first. This
 * extracts scheduling input only; it does not admit a graph or source bytes. */
export function goCompilerSourceRepairContext(evidence){
 const value=evidence?.compilerAuthority??evidence?.compilerCalls;
 if(!value)fail();
 return value.kind==='GoNativeCompilerAuthority'?validateGoNativeCompilerAuthority(value):value;
}
/** Nominate one independently bound existing body per missing source file.
 * Rebuilding that body uses the existing native-only adapter and source capture.
 * Missing bytes/unsupported bodies remain explicit, never invented authority. */
export function planGoCompilerSourceRepair(context,requests){
 if(!Array.isArray(requests)||requests.length<1||requests.length>32||context?.dependencyInventory?.buildIdentityScope!=='complete-original-source-build-v2')fail();
 const seen=new Set(),outcomes=[],summaries=new Map();
 for(const request of requests){
  if(!exact(request,['package','packageSourceDigest','path','fileDigest']))fail();
  const unitKey=goCompilerSourceFileIdentityKey(request);if(seen.has(unitKey))fail();seen.add(unitKey);
  const packages=context.dependencyInventory.packages?.filter(p=>p.importPath===request.package);
  if(packages?.length!==1||packages[0].sourceDigest!==request.packageSourceDigest||packages[0].files?.filter(f=>f.kind==='go'&&f.path===request.path&&f.digest===request.fileDigest).length!==1)fail();
  const rows=(context.instantiatedEffects?.records??[]).filter(r=>r.ref.domain==='dependency'&&r.evaluation&&['package','packageSourceDigest','path','fileDigest'].every(k=>r.effect[k]===request[k])).sort((a,b)=>compare(a.instanceId,b.instanceId));
  if(!rows.length){outcomes.push({request,unitKey,status:'unavailable',reason:'retained-source-body-unavailable'});continue;}
  const row=rows[0],s=row.evaluation,instance={instanceId:row.instanceId,instanceDigest:row.instanceDigest,declarationAuthorityDigest:row.declarationAuthorityDigest};
  validateGoEvaluationDemandInstance(instance,row.ref,context);
  if(s.path!==request.path||s.fileDigest!==request.fileDigest||s.bodyDigest!==row.effect.bodyDigest||s.startOffset!==row.effect.startOffset||s.endOffset!==row.effect.endOffset||s.ref.instanceDigest!==row.instanceDigest)fail();
  const descriptor={ref:row.ref,path:s.path,fileDigest:s.fileDigest,bodyDigest:s.bodyDigest,startOffset:s.startOffset,endOffset:s.endOffset,instance};
  const validated=validateGoEvaluationDemandDescriptors({version:3,actuals:[],summaries:[descriptor]}).summaries[0];
  summaries.set(goEvaluationDemandSummaryKey(validated),validated);outcomes.push({request,unitKey,status:'nominated',summaryKey:goEvaluationDemandSummaryKey(validated)});
 }
 const evaluationDemand=summaries.size?validateGoEvaluationDemandDescriptors({version:3,actuals:[],summaries:[...summaries.values()]}):null;
 return {kind:'GoCompilerSourceRepairPlan',version:1,staticUnitKeys:[...seen].sort(compare),evaluationDemand,outcomes};
}

export function validateGoSourceRepairBasis(value){
 const keys=['kind','version','baselineNodeDigest','baselineEvidenceDigest','sourceRepairDigest','sourceFiles'];
 const digest=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
 if(!exact(value,keys)||value.kind!=='retained-native-prerequisite'||value.version!==1||![value.baselineNodeDigest,value.baselineEvidenceDigest,value.sourceRepairDigest].every(digest)||!Array.isArray(value.sourceFiles)||value.sourceFiles.length<1||value.sourceFiles.length>32)fail();
 const identities=value.sourceFiles.map(r=>{if(!exact(r,['package','packageSourceDigest','path','fileDigest']))fail();return goCompilerSourceFileIdentityKey(r);});
 if(new Set(identities).size!==identities.length||identities.some((k,i)=>i>0&&compare(identities[i-1],k)>=0)||assuranceDigest(value.sourceFiles)!==value.sourceRepairDigest)fail();
 return value;
}
