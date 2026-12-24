import {validateGoNativeCompilerAuthority} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {createGoNativeEvaluationBinding} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds-contracts/assurance-json';
import {compilerEvidenceUnitKey,createCompilerSupplementBaselineValidator,createGoEvaluationSupplementView} from '@thewrkr/worlds-contracts/compiler-evidence-supplement';
import {createGoEffectRegistry} from '@thewrkr/worlds-worker/go/go-repository-effects';
import {prepareGoCompilerSupplement,prepareGoCompilerClosure} from '@thewrkr/worlds-worker/go/go-compiler-evidence-supplement';

/** Request-local publication only: no new inference, native acquisition or
 * persistent scheduler. Baseline units stay intact and the total evaluation
 * view retains its existing 2 MiB ceiling. */
export async function* prepareGoEvaluationSupplementPublication({index,evidence,adapterReference,signal}){
 signal?.throwIfAborted();
 if(!index){yield {delivery:{version:1,status:'unavailable',reason:'native-index-unavailable'}};return;}
 if(!evidence.compilerCalls?.evaluationProvenance){yield* publishWithoutInlineEvaluation({index,evidence,adapterReference,signal});return;}
 const baseline=evidence.compilerCalls,view=structuredClone(baseline.evaluationProvenance);
 const binding={nativeIdentity:index.identity,baselineEvidenceDigest:adapterReference.adapterEvidenceDigest,baselineCompilerProjectionDigest:assuranceDigest(baseline),image:baseline.image,requestDigest:baseline.requestDigest,traceId:baseline.traceId,sessionId:baseline.sessionId};
 const validateBinding=createCompilerSupplementBaselineValidator(evidence);validateBinding(binding);
 const sourceRows=new Map(),registry=createGoEffectRegistry(baseline.dependencyInventory.effects,baseline.repositoryEffects),siteKey=c=>JSON.stringify([c.owner,c.path,c.target,c.startOffset,c.endOffset]),baselineSites=new Map(baseline.callBindingShards.loaded.flatMap(s=>JSON.parse(s.json).sites).map(s=>[siteKey(s),s]));
 const expressions=new Map(view.expressions.map(v=>[compilerEvidenceUnitKey('evaluation','compiler',v),v])),summaries=new Map(view.summaries.map(v=>[compilerEvidenceUnitKey('evaluation',v.ref.authority,v),v]));
 const writerMembers=new Map();
 const requested=[...new Set([...(index.requestedSourceFileKeys??[]),...index.catalog.filter(row=>row.family==='evaluation'&&row.source==='compiler'&&!expressions.has(row.unitKey)).map(row=>row.unitKey),...(index.requestedEvaluationActualKeys??[]).filter(key=>!expressions.has(key)),...(index.requestedEvaluationSummaryKeys??[]).filter(key=>!summaries.has(key))])];
 let published=0,complete=!(index.sourceFileOmissions>0);const closureRoots=new Set();
 const requestedSummaries=new Set(index.requestedEvaluationSummaryKeys??[]),pages=[];
 // Source evidence has its own atomic admission path. Never combine it with
 // evaluation/writer units in one manifest merely because their page fits.
 const sourceKeys=new Set(index.requestedSourceFileKeys??[]);
 for(const group of [requested.filter(key=>sourceKeys.has(key)),requested.filter(key=>!sourceKeys.has(key))])for(let offset=0;offset<group.length;offset+=32)pages.push(group.slice(offset,offset+32));
 for(let pageIndex=0;pageIndex<pages.length;pageIndex++){
  signal?.throwIfAborted();if(published===32){complete=false;break;}
  const plan=prepareGoCompilerSupplement(index,{binding,unitKeys:pages[pageIndex],coveredUnitKeys:[...expressions.keys(),...summaries.keys()]});
  for(const outcome of plan.manifest.outcomes)if((outcome.status==='closure-bound'||outcome.status==='byte-budget'&&pages[pageIndex].length===1)&&requestedSummaries.has(outcome.unitKey))closureRoots.add(outcome.unitKey);
  if(pages[pageIndex].length>1)for(const outcome of plan.manifest.outcomes)if(outcome.status==='byte-budget'&&(requestedSummaries.has(outcome.unitKey)||(index.requestedSourceFileKeys??[]).includes(outcome.unitKey)))pages.push([outcome.unitKey]);
  // Preserve the original whole plan. The consumer jointly admits writer
  // prerequisites before evaluating any dependent observations.
  if(plan.manifest.units.some(unit=>!['evaluation','writer-authority','source-file'].includes(unit.family))||plan.manifest.headers.some(header=>!['evaluation','writer-authority','source-file'].includes(header.family))){complete=false;continue;}
  if(plan.manifest.units.length&&plan.manifest.units.every(unit=>unit.family==='source-file')){if(plan.manifest.outcomes.some(outcome=>outcome.status!=='admitted'))complete=false;yield {plan};published++;continue;}
  const nextWriters=new Map(writerMembers);for(const object of plan.objects)if(object.family==='writer-authority')nextWriters.set(assuranceDigest(object),object);
  if(nextWriters.size>16384||[...nextWriters.values()].reduce((n,value)=>n+Buffer.byteLength(canonicalAssuranceJson(value)),0)>33554432){complete=false;break;}
  const nextExpressions=new Map(expressions),nextSummaries=new Map(summaries);
  for(const unit of plan.objects)if(unit.kind==='GoCompilerEvidenceUnit'&&unit.family==='evaluation'){
   (unit.source==='compiler'?nextExpressions:nextSummaries).set(unit.unitKey,unit.value);
  }
  const nextSources=new Map(sourceRows);for(const object of plan.objects)if(object.kind==='GoCompilerEvidenceSourceHeader'&&object.family==='evaluation'){const row=plan.manifest.headers.find(h=>h.family===object.family&&h.source===object.source);nextSources.set(object.source,{object,eligibleUnitCount:row.eligibleUnitCount});}
  const additionalEligibleUnitKeys=[...[...nextExpressions].filter(([,e])=>{const a=baselineSites.get(siteKey(e.call))?.actuals[e.actualIndex];return !a||a.type!==e.type||a.startOffset!==e.nodes[e.rootNode].source.startOffset||a.endOffset!==e.nodes[e.rootNode].source.endOffset;}).map(([k])=>k),...[...nextSummaries].filter(([,s])=>registry.resolve(s.ref)?.bodyDigest!==s.bodyDigest).map(([k])=>k)];
  if(additionalEligibleUnitKeys.length&&!nextWriters.size){complete=false;break;}
  const candidate=createGoEvaluationSupplementView({base:view,identity:index.identity,sources:[...nextSources.values()],expressions:[...nextExpressions.values()],summaries:[...nextSummaries.values()],additionalEligibleUnitKeys});
  if(Buffer.byteLength(canonicalAssuranceJson(candidate))>2097152){complete=false;break;}
  if(plan.manifest.outcomes.some(outcome=>outcome.status!=='admitted'))complete=false;
  if(plan.manifest.units.length||plan.manifest.request.unitKeys.some(key=>requestedSummaries.has(key)||(index.requestedEvaluationActualKeys??[]).includes(key)||(index.requestedSourceFileKeys??[]).includes(key))){yield {plan};published++;for(const[k,v]of nextSources)sourceRows.set(k,v);for(const[k,v]of nextWriters)writerMembers.set(k,v);for(const [k,v]of nextExpressions)expressions.set(k,v);for(const[k,v]of nextSummaries)summaries.set(k,v);}
 }
 const closure=preparePublicationClosures({index,binding,roots:closureRoots,published,baseline,base:view,expressions,summaries,sources:sourceRows,writerMembers,signal});
 for(const plan of closure.pages){signal?.throwIfAborted();yield {plan};published++;}
 if(closure.deferred.length)complete=false;
 yield {delivery:{version:1,status:complete?'complete':'partial',...(!complete?{reason:'selection-bound'}:{})}};
}

// Missing inline optional metadata must not suppress an authenticated native
// family. Whole units and their prerequisites still use the same bounded plan.
async function* publishWithoutInlineEvaluation({index,evidence,adapterReference,signal}){
 if(index.identity.version!==2||!index.identity.policies.evaluation){yield {delivery:{version:1,status:'unavailable',reason:'native-evaluation-authority-unavailable'}};return;}
 const baseline=(evidence.compilerAuthority?validateGoNativeCompilerAuthority(evidence.compilerAuthority):evidence.compilerCalls),binding=evidence.kind==='GoNativeEvaluationObservation'?createGoNativeEvaluationBinding(evidence,index.identity):{nativeIdentity:index.identity,baselineEvidenceDigest:adapterReference.adapterEvidenceDigest,baselineCompilerProjectionDigest:assuranceDigest(baseline),image:baseline.image,requestDigest:baseline.requestDigest,traceId:baseline.traceId,sessionId:baseline.sessionId};
 createCompilerSupplementBaselineValidator(evidence)(binding);
 const expressions=new Map(),summaries=new Map(),sources=new Map();let published=0,complete=!(index.sourceFileOmissions>0);const closureRoots=new Set();
 const writerMembers=new Map();
 const requested=[...new Set([...(index.requestedSourceFileKeys??[]),...index.catalog.filter(row=>row.family==='evaluation'&&row.source==='compiler').map(row=>row.unitKey),...(index.requestedEvaluationActualKeys??[]),...(index.requestedEvaluationSummaryKeys??[])])];
 const requestedSummaries=new Set(index.requestedEvaluationSummaryKeys??[]),pages=[];
 // Source evidence has its own atomic admission path. Never combine it with
 // evaluation/writer units in one manifest merely because their page fits.
 const sourceKeys=new Set(index.requestedSourceFileKeys??[]);
 for(const group of [requested.filter(key=>sourceKeys.has(key)),requested.filter(key=>!sourceKeys.has(key))])for(let offset=0;offset<group.length;offset+=32)pages.push(group.slice(offset,offset+32));
 for(let pageIndex=0;pageIndex<pages.length;pageIndex++){
  signal?.throwIfAborted();if(published===32){complete=false;break;}
  const plan=prepareGoCompilerSupplement(index,{binding,unitKeys:pages[pageIndex],coveredUnitKeys:[...expressions.keys(),...summaries.keys()]});
  for(const outcome of plan.manifest.outcomes)if((outcome.status==='closure-bound'||outcome.status==='byte-budget'&&pages[pageIndex].length===1)&&requestedSummaries.has(outcome.unitKey))closureRoots.add(outcome.unitKey);
  if(pages[pageIndex].length>1)for(const outcome of plan.manifest.outcomes)if(outcome.status==='byte-budget'&&(requestedSummaries.has(outcome.unitKey)||(index.requestedSourceFileKeys??[]).includes(outcome.unitKey)))pages.push([outcome.unitKey]);
  // Preserve the original whole plan. The consumer jointly admits writer
  // prerequisites before evaluating any dependent observations.
  if(plan.manifest.units.some(unit=>!['evaluation','writer-authority','source-file'].includes(unit.family))||plan.manifest.headers.some(header=>!['evaluation','writer-authority','source-file'].includes(header.family))){complete=false;continue;}
  if(plan.manifest.units.length&&plan.manifest.units.every(unit=>unit.family==='source-file')){if(plan.manifest.outcomes.some(outcome=>outcome.status!=='admitted'))complete=false;yield {plan};published++;continue;}
  const nextWriters=new Map(writerMembers);for(const object of plan.objects)if(object.family==='writer-authority')nextWriters.set(assuranceDigest(object),object);
  if(nextWriters.size>16384||[...nextWriters.values()].reduce((n,value)=>n+Buffer.byteLength(canonicalAssuranceJson(value)),0)>33554432){complete=false;break;}
  if(plan.manifest.outcomes.some(outcome=>outcome.status!=='admitted'))complete=false;
  if(!plan.manifest.units.length){if(plan.manifest.request.unitKeys.some(key=>requestedSummaries.has(key)||(index.requestedEvaluationActualKeys??[]).includes(key)||(index.requestedSourceFileKeys??[]).includes(key))){yield {plan};published++;}continue;}
  const nextExpressions=new Map(expressions),nextSummaries=new Map(summaries),nextSources=new Map(sources);
  for(const object of plan.objects){
   if(object.family!=='evaluation')continue;
   if(object.kind==='GoCompilerEvidenceSourceHeader'){const row=plan.manifest.headers.find(h=>h.source===object.source&&h.family===object.family);nextSources.set(object.source,{object,eligibleUnitCount:row.eligibleUnitCount});}
   else (object.source==='compiler'?nextExpressions:nextSummaries).set(object.unitKey,object.value);
  }
  const view=createGoEvaluationSupplementView({identity:index.identity,sources:[...nextSources.values()],expressions:[...nextExpressions.values()],summaries:[...nextSummaries.values()]});
  if(Buffer.byteLength(canonicalAssuranceJson(view))>2097152){complete=false;break;}
  yield {plan};published++;for(const[k,v]of nextWriters)writerMembers.set(k,v);for(const[k,v]of nextExpressions)expressions.set(k,v);for(const[k,v]of nextSummaries)summaries.set(k,v);for(const[k,v]of nextSources)sources.set(k,v);
 }
 const closure=preparePublicationClosures({index,binding,roots:closureRoots,published,baseline,expressions,summaries,sources,writerMembers,signal});
 for(const plan of closure.pages){signal?.throwIfAborted();yield {plan};published++;}
 if(closure.deferred.length)complete=false;
 yield {delivery:{version:1,status:complete?'complete':'partial',...(!complete?{reason:'selection-bound'}:{})}};
}


// Stage all required pages only after the same expression/writer union bounds
// pass. This plans delivery, never admits an effect or treats a prefix as proof.
function preparePublicationClosures({index,binding,roots,published,baseline,base,expressions,summaries,sources,writerMembers,signal}){
 const pages=[],deferred=[],registry=createGoEffectRegistry(baseline.dependencyInventory.effects,baseline.repositoryEffects),siteKey=c=>JSON.stringify([c.owner,c.path,c.target,c.startOffset,c.endOffset]),sites=new Map(baseline.callBindingShards.loaded.flatMap(s=>JSON.parse(s.json).sites).map(s=>[siteKey(s),s]));
 for(const unitKey of [...roots].sort()){
  signal?.throwIfAborted();const closure=prepareGoCompilerClosure(index,{binding,unitKeys:[unitKey]});
  if(closure.status!=='ready'){deferred.push({unitKey,reason:closure.reason});continue;}
  if(published+pages.length+closure.pages.length>32){deferred.push({unitKey,reason:'closure-publication-page-bound'});continue;}
  const objects=new Map(closure.pages.flatMap(p=>p.objects).map(o=>[assuranceDigest(o),o])),nextWriters=new Map(writerMembers),nextExpressions=new Map(expressions),nextSummaries=new Map(summaries),nextSources=new Map(sources);
  for(const [digest,object]of objects){if(object.family==='writer-authority')nextWriters.set(digest,object);if(object.family!=='evaluation')continue;if(object.kind==='GoCompilerEvidenceSourceHeader'){const row=closure.pages[0].manifest.headers.find(h=>h.family===object.family&&h.source===object.source);nextSources.set(object.source,{object,eligibleUnitCount:row.eligibleUnitCount});}else(object.source==='compiler'?nextExpressions:nextSummaries).set(object.unitKey,object.value);}
  if(nextWriters.size>16384||[...nextWriters.values()].reduce((n,o)=>n+Buffer.byteLength(canonicalAssuranceJson(o)),0)>33554432){deferred.push({unitKey,reason:'closure-writer-union-bound'});continue;}
  const additionalEligibleUnitKeys=base?[...[...nextExpressions].filter(([,e])=>{const a=sites.get(siteKey(e.call))?.actuals[e.actualIndex];return !a||a.type!==e.type||a.startOffset!==e.nodes[e.rootNode].source.startOffset||a.endOffset!==e.nodes[e.rootNode].source.endOffset;}).map(([k])=>k),...[...nextSummaries].filter(([,s])=>registry.resolve(s.ref)?.bodyDigest!==s.bodyDigest).map(([k])=>k)]:[];
  const candidate=createGoEvaluationSupplementView({...(base?{base}:{}),identity:index.identity,sources:[...nextSources.values()],expressions:[...nextExpressions.values()],summaries:[...nextSummaries.values()],additionalEligibleUnitKeys});
  if(Buffer.byteLength(canonicalAssuranceJson(candidate))>2097152){deferred.push({unitKey,reason:'closure-evaluation-union-bound'});continue;}
  pages.push(...closure.pages);for(const[k,v]of nextWriters)writerMembers.set(k,v);for(const[k,v]of nextExpressions)expressions.set(k,v);for(const[k,v]of nextSummaries)summaries.set(k,v);for(const[k,v]of nextSources)sources.set(k,v);
 }
 return {pages,deferred};
}
