import {createGoEffectRegistry} from '@thewrkr/worlds-worker/go/go-repository-effects';
import {goCallableDeclarationAuthority,goCallableInstanceKey,validateGoCallInstantiationIndex,validateGoNativeInstanceContext} from '../../../worlds-contracts/src/go-call-instantiation.mjs';
import {goInstantiatedDeclarationRecords} from '../../../worlds-contracts/src/go-instantiated-effects.mjs';
import {validateGoNativeCompilerAuthority} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import {createHash} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {compilerEvidenceUnitKey} from '@thewrkr/worlds-contracts/compiler-evidence-supplement';
import {goEvaluationPolicyDigest} from '@thewrkr/worlds-worker/go/go-source-trace';
import {normalizeGoEvaluationDemand,goEvaluationDemandActualKey,goEvaluationDemandSummaryKey,validateGoEvaluationDemandReceipts} from '@thewrkr/worlds-worker/go/go-evaluation-demand';
import {goEvaluationNominationView} from '@thewrkr/worlds-worker/go/go-evaluation-nominations';
import {validateGoEvaluationDemandSummary} from '@thewrkr/worlds-contracts/go-evaluation-demand';
import {visitInitializationRetainedEvidence,GoInitializationSelectionStore,initializationLineageScope} from '@thewrkr/worlds-worker/go/go-initialization-selection-store';
const hash=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const fail=()=>{throw Error('Evaluation scheduling lacks authenticated source-bound actuals');};
function basis(e,source,input){const c=(e?.compilerAuthority?validateGoNativeCompilerAuthority(e.compilerAuthority):e?.compilerCalls),d=c?.dependencyInventory;if(e?.source!==source.revision||e.sourcePath!==input.sourcePath||(e.entrypoint?.path??e.sourcePath)!==(input.entrypointPath??input.sourcePath)||c?.revision!==source.revision||(e?.kind==='GoNativeEvaluationObservation'?c?.kind!=='GoNativeCompilerAuthority'||c.version!==1:![8,9,10].includes(c.version))||c.sourceCoordinates?.scope!=='physical-file-utf8-v1'||d?.buildIdentityScope!=='complete-original-source-build-v2'||!c.sourceDigests)return;return {revision:source.revision,compiler:c.compiler,target:d.target,buildDigest:d.buildDigest,sourceInventoryDigest:hash(JSON.stringify(Object.entries(c.sourceDigests).sort(([a],[b])=>Buffer.compare(Buffer.from(a),Buffer.from(b))))),policyDigest:goEvaluationPolicyDigest};}
export function goEvaluationSchedulingBasis(evidence){const value=basis(evidence,{revision:evidence?.source},{sourcePath:evidence?.sourcePath,entrypointPath:evidence?.entrypoint?.path});if(!value)fail();return value;}
function actualInventory(e){
 const c=(e.compilerAuthority?validateGoNativeCompilerAuthority(e.compilerAuthority):e.compilerCalls),index=c.callBindingShards?.index,descriptors=new Map((index?.owners??[]).flatMap(o=>o.shards.map(s=>[s.digest,{...s,owner:o.owner,path:o.path,fileDigest:o.sourceDigest}]))),symbols=new Map(c.symbols.map(s=>[s.id,s])),result=new Map(),instances=goEvaluationInstanceSummaryInventory(c),byId=new Map([...instances.units.values()].map(s=>[s.instance.instanceId,s.instance]));let bytes=0;result.unavailableInstanceBindings=0;
 for(const member of c.callBindingShards?.loaded??[]){const d=descriptors.get(member.digest);if(!d||typeof member.json!=='string'||hash(member.json)!==member.digest||Buffer.byteLength(member.json)!==d.bytes||(bytes+=d.bytes)>16777216)fail();const s=JSON.parse(member.json);if(s.owner!==d.owner||s.path!==d.path||s.sourceDigest!==d.fileDigest||c.sourceDigests[s.path]!==s.sourceDigest||s.sites.length!==d.sites)fail();for(const site of s.sites){const symbol=symbols.get(site.owner);if(!symbol||symbol.path!==site.path)continue;let instanceContext;if(site.nativeInstanceContext!==undefined){const witness=validateGoNativeInstanceContext(site.nativeInstanceContext,site,c.callInstantiationIndex),callee=witness.calleeNonGeneric?null:byId.get(witness.calleeInstanceId);if(callee===undefined){result.unavailableInstanceBindings+=site.actuals.length;continue;}instanceContext={caller:null,callee};}for(let actualIndex=0;actualIndex<site.actuals.length;actualIndex++){const a={owner:site.owner,path:site.path,fileDigest:s.sourceDigest,target:site.target,startOffset:site.startOffset,endOffset:site.endOffset,actualIndex,...(instanceContext===undefined?{}:{instanceContext})};const key=goEvaluationDemandActualKey(a);if(result.has(key)&&assuranceDigest(result.get(key))!==assuranceDigest(a))fail();result.set(key,a);}}}
 return result;
}
export function goEvaluationInstanceSummaryInventory(compiler,registry=createGoEffectRegistry(compiler.dependencyInventory.effects,compiler.repositoryEffects)){
 if(compiler.dependencyInventory?.buildIdentityScope!=='complete-original-source-build-v2')fail();
 const instanceSummaries=new Map(),result=new Map();let unavailable=0;
 if(compiler.callInstantiationIndex){
  const declarations=goInstantiatedDeclarationRecords(compiler),authority={compiler:compiler.compiler,target:compiler.dependencyInventory.target,buildDigest:compiler.dependencyInventory.buildDigest,sourceInventoryDigest:assuranceDigest(Object.entries(compiler.sourceDigests).sort(([a],[b])=>a<b?-1:a>b?1:0)),sourceDigests:compiler.sourceDigests};
  validateGoCallInstantiationIndex(compiler.callInstantiationIndex,authority);
  for(const entry of compiler.callInstantiationIndex.instances){if(entry.instance.symbolic){unavailable++;continue;}const bound=registry.target(entry.instance.origin),ref=bound?.ref,r=ref&&declarations.get(JSON.stringify([ref.domain,ref.authority,ref.function]));if(!r){unavailable++;continue;}const declarationAuthorityDigest=goCallableDeclarationAuthority(ref,r),instance={instanceId:entry.id,declarationAuthorityDigest,instanceDigest:goCallableInstanceKey(entry,authority,{domain:ref.domain,authority:declarationAuthorityDigest,function:ref.function})};const item=validateGoEvaluationDemandSummary({ref,path:r.path,fileDigest:r.fileDigest,bodyDigest:r.bodyDigest,startOffset:r.startOffset,endOffset:r.endOffset,instance},3);instanceSummaries.set(instance.instanceDigest,item);result.set(goEvaluationDemandSummaryKey(item),item);}
 }
 return {units:result,byInstance:instanceSummaries,unavailable};
}
/** Only existing qualified effect choices reached by delivered typed evaluation
 * call nodes nominate forest work. Bare function names never select authority. */
export function goEvaluationSummaryInventory(evidence,batches=[],closureGroups=[]){
 const view=goEvaluationNominationView(evidence,batches,closureGroups),registry=view.registry,result=new Map(),pending=[];let unavailable=view.unavailableInstanceSummaries??0,work=0;
 let deliveredExpressions=view.deliveredExpressions.filter(r=>r.policyDigest===goEvaluationPolicyDigest).map(r=>r.value),deliveredSummaries=view.deliveredSummaries.filter(r=>r.policyDigest===goEvaluationPolicyDigest).map(r=>r.value);
 const compiler=evidence.compilerAuthority?validateGoNativeCompilerAuthority(evidence.compilerAuthority):evidence.compilerCalls;
 const instanceInventory=goEvaluationInstanceSummaryInventory(compiler,registry),instanceSummaries=instanceInventory.byInstance;unavailable+=instanceInventory.unavailable;for(const [key,item]of instanceInventory.units)result.set(key,item);
 const byNativeId=new Map([...instanceSummaries.values()].map(s=>[s.instance.instanceId,s.instance])),deliveredActualKeys=[];
 for(const expression of deliveredExpressions){let instanceContext;if(expression.nativeInstanceContext!==undefined){const witness=validateGoNativeInstanceContext(expression.nativeInstanceContext,expression.call,compiler.callInstantiationIndex),callee=witness.calleeNonGeneric?null:byNativeId.get(witness.calleeInstanceId);if(callee===undefined||expression.call.callerInstanceDigest!==undefined||witness.calleeNonGeneric&&expression.call.instanceDigest!==undefined||!witness.calleeNonGeneric&&expression.call.instanceDigest!==callee?.instanceDigest){unavailable++;continue;}instanceContext={caller:null,callee};}deliveredActualKeys.push(goEvaluationDemandActualKey({...expression.call,actualIndex:expression.actualIndex,...(instanceContext===undefined?{}:{instanceContext})}));}
 deliveredSummaries=deliveredSummaries.flatMap(row=>{if(!row.ref.instanceDigest)return [row];const item=instanceSummaries.get(row.ref.instanceDigest);return item?[{...row,ref:item.ref,instance:item.instance}]:[];});
 const nominate=bound=>{if(!bound?.record||!bound.ref){unavailable++;return;}const r=bound.record;if(!r.path||!r.bodyDigest||!Number.isSafeInteger(r.startOffset)||!Number.isSafeInteger(r.endOffset)||r.endOffset<=r.startOffset){unavailable++;return;}
  const s=validateGoEvaluationDemandSummary({ref:bound.ref,path:r.path,fileDigest:r.fileDigest,bodyDigest:r.bodyDigest,startOffset:r.startOffset,endOffset:r.endOffset}),key=goEvaluationDemandSummaryKey(s);if(!result.has(key)){if(result.size>=4096){unavailable++;return;}result.set(key,s);pending.push({ref:s.ref,record:r});}};
 for(const nodes of view.forests)for(const n of nodes){if(++work>65536)return {units:result,publicationOutcomes:view.outcomes,deliveredExpressions,deliveredActualKeys,deliveredSummaries,unavailable:unavailable+1,bounded:true};if(n.kind==='call-result'&&n.dispatch==='direct'&&n.call?.target)nominate(registry.target(n.call.target));}
 // Child authority is carried by each admitted parent effect record. Dependency
 // records use dependency children; repository records carry qualified refs.
 for(let i=0;i<pending.length;i++){const parent=pending[i];for(const child of parent.record.calls??[]){if(++work>65536)return {units:result,publicationOutcomes:view.outcomes,deliveredExpressions,deliveredActualKeys,deliveredSummaries,unavailable:unavailable+1,bounded:true};const ref=parent.ref.authority==='dependency-effects'?{domain:'dependency',authority:'dependency-effects',function:child}:child;nominate({ref,record:registry.resolve(ref)});}}
 return {units:result,publicationOutcomes:view.outcomes,deliveredExpressions,deliveredActualKeys,deliveredSummaries,unavailable,bounded:false};
}
const summaryProgressKey=s=>'summary:'+goEvaluationDemandSummaryKey(s);
export function validateGoEvaluationDemandInput(v){if(!v||typeof v!=='object'||Array.isArray(v)||!['actuals,baselineNodeDigest','actuals,baselineNodeDigest,summaries','actuals,baselineNodeDigest,summaries,version'].includes(Object.keys(v).sort().join(','))||!/^sha256:[a-f0-9]{64}$/u.test(v.baselineNodeDigest)||Object.hasOwn(v,'version')&&v.version!==3)fail();normalizeGoEvaluationDemand({...(v.version===3?{version:3}:{}),revision:'0'.repeat(40),compiler:'validation',target:'.',buildDigest:'sha256:'+'0'.repeat(64),sourceInventoryDigest:'sha256:'+'0'.repeat(64),policyDigest:'sha256:'+'0'.repeat(64),actuals:v.actuals,...(Object.hasOwn(v,'summaries')?{summaries:v.summaries}:{})});return v;}
/** Retained successful node bytes nominate new bounded native work only. No
 * scheduling hint or old-policy output confers proof or suppresses work. */
export async function scheduleGoEvaluationDemand({source,input,retainedEvidence,signal}){
 signal?.throwIfAborted();
 if(input.evaluationDemand!==undefined){const request=validateGoEvaluationDemandInput(input.evaluationDemand);if(!retainedEvidence?.available||typeof retainedEvidence.readBaseline!=='function')fail();const prior=await retainedEvidence.readBaseline(request.baselineNodeDigest,signal),identity=basis(prior.evidence,source,input);if(!identity||prior.nodeReceiptDigest!==request.baselineNodeDigest||prior.adapterReference?.adapterEvidenceStored!==true||prior.adapterReference.adapterEvidenceDigest!==prior.sealedEvidenceDigest)fail();const inventory=actualInventory(prior.evidence);for(const a of request.actuals)if(assuranceDigest(inventory.get(goEvaluationDemandActualKey(a))??null)!==assuranceDigest(a))fail();if(request.summaries!==undefined){if(typeof retainedEvidence.readEvaluationSupplements!=='function')fail();const retained=await retainedEvidence.readEvaluationSupplements(request.baselineNodeDigest,prior.adapterReference.adapterEvidenceDigest,signal);const summaries=goEvaluationSummaryInventory(prior.evidence,retained.batches,retained.closureGroups??[]).units;for(const s of request.summaries)if(assuranceDigest(summaries.get(goEvaluationDemandSummaryKey(s))??null)!==assuranceDigest(s))fail();}const demand=normalizeGoEvaluationDemand({...identity,...(request.version===3?{version:3}:{}),actuals:request.actuals,...(request.summaries!==undefined?{summaries:request.summaries}:{})});return {demand,outcome:{version:demand.request.version,status:'requested',mode:'explicit',baselineNodeDigest:request.baselineNodeDigest,requested:request.actuals.length+(request.summaries?.length??0),complete:false}};}
 let identity,identityDigest,baselineNodeDigest,selected;const summaryUnits=new Map(),publicationOutcomes=new Map(),nativeAdmittedSummaries=new Map();const pendingClosureGroups=new Map();let summaryBytes=0,summaryUnavailable=0,summaryBounded=false;const delivered=new Set(),attemptCounts=new Map(),countedNodes=new Set();
 const sameBasis=request=>{const {kind,version,actuals,summaries,...scope}=request??{};return kind==='GoEvaluationDemand'&&[1,2,3].includes(version)&&assuranceDigest(scope)===identityDigest;};
 const recordAttempt=(nodeReceiptDigest,acquisition)=>{
  if(!sameBasis(acquisition?.request)||countedNodes.has(nodeReceiptDigest))return;
  if(!/^sha256:[a-f0-9]{64}$/u.test(nodeReceiptDigest??''))fail();
  const {kind,version,...input}=acquisition.request,checked=normalizeGoEvaluationDemand({...input,...(version===3?{version:3}:{})});
  if(checked.digest!==acquisition.digest)fail();validateGoEvaluationDemandReceipts(checked,{receipt:acquisition.receipt,...(checked.request.version>=2?{summaryReceipts:acquisition.summaryReceipts}:{})});
  countedNodes.add(nodeReceiptDigest);for(const row of [...acquisition.receipt.outcomes,...(acquisition.summaryReceipts??[]).flatMap(r=>r.outcomes)]){const key=row.summary?summaryProgressKey(row.summary):goEvaluationDemandActualKey(row.actual);attemptCounts.set(key,(attemptCounts.get(key)??0)+1);
   // Native inclusion is not publication. Summary work remains pending until
   // an authenticated retained forest and its provider closure are delivered.
   if(!row.summary&&row.status==='admitted')delivered.add(key);
   if(row.summary){if(row.status==='admitted'&&!nativeAdmittedSummaries.has(key))nativeAdmittedSummaries.set(key,nodeReceiptDigest);const k=goEvaluationDemandSummaryKey(row.summary),prior=summaryUnits.get(k);if(prior&&assuranceDigest(prior)!==assuranceDigest(row.summary))fail();if(summaryUnits.size<4096||prior)summaryUnits.set(k,row.summary);else summaryBounded=true;}
  }

 };
 const history=await visitInitializationRetainedEvidence({source,input,retainedEvidence,signal,visit:async({evidence,nodeReceiptDigest},activeSignal)=>{
  const current=basis(evidence,source,input);if(!current||!/^sha256:[a-f0-9]{64}$/u.test(nodeReceiptDigest??''))return;const key=assuranceDigest(current);if(identityDigest&&identityDigest!==key)return;if(!selected){selected=evidence;identity=current;identityDigest=key;baselineNodeDigest=nodeReceiptDigest;}
  const acquisition=evidence.evaluationAcquisition;if([1,2,3].includes(acquisition?.version))recordAttempt(nodeReceiptDigest,acquisition);
  let batches=[],closureGroups=[];
  if(summaryBytes<16777216&&typeof retainedEvidence.readEvaluationSupplements==='function'){
   const retained=await retainedEvidence.readEvaluationSupplements(nodeReceiptDigest,assuranceDigest(evidence),activeSignal);
   if(summaryBytes+retained.bytes<=16777216){summaryBytes+=retained.bytes;batches=retained.batches;closureGroups=retained.closureGroups??[];for(const pending of retained.pendingClosures??[])pendingClosureGroups.set(pending.groupDigest,{...pending,baselineNodeDigest:nodeReceiptDigest});}else summaryBounded=true;
   if(retained.status==='partial')summaryBounded=true;
  }else summaryBounded=true;
  const nominations=goEvaluationSummaryInventory(evidence,batches,closureGroups);for(const [key,row]of nominations.publicationOutcomes)if(!publicationOutcomes.has(key))publicationOutcomes.set(key,{...row,baselineNodeDigest:nodeReceiptDigest});for(const key of nominations.deliveredActualKeys)delivered.add(key);for(const s of nominations.deliveredSummaries)delivered.add(summaryProgressKey(s));summaryUnavailable+=nominations.unavailable;summaryBounded ||= nominations.bounded;
  for(const [key,value]of nominations.units){if(summaryUnits.has(key)&&assuranceDigest(summaryUnits.get(key))!==assuranceDigest(value))fail();if(summaryUnits.size>=4096&&!summaryUnits.has(key)){summaryBounded=true;continue;}summaryUnits.set(key,value);}

 }});
 if(!selected)return {demand:undefined,outcome:{version:1,status:'discovery',mode:'retained',requested:0,history,complete:false}};
 const attemptHistory=await visitGoEvaluationAttempts({source,input,retainedEvidence,signal,seenNodeDigests:countedNodes,include:({evaluationAttempts:index})=>sameBasis(index.request),visit:({nodeReceiptDigest,evaluationAttempts:index})=>recordAttempt(nodeReceiptDigest,index)});
 // Independently authenticated prefix records remain useful when later hints
 // are missing or the bounded metadata window is deferred. No coverage claim.

 for(const pending of pendingClosureGroups.values())for(const unitKey of pending.rootUnitKeys??[]){const prior=publicationOutcomes.get(unitKey);if(!prior||prior.baselineNodeDigest===pending.baselineNodeDigest&&prior.status!=='admitted')publicationOutcomes.set(unitKey,{unitKey,status:'closure-pages-pending',groupDigest:pending.groupDigest,bindingDigest:pending.bindingDigest,missingPages:pending.missingPages,baselineNodeDigest:pending.baselineNodeDigest});}
 const {deferredSummaries,publicationBlocked,deferredSummaryCount,deferredSummaryDescriptorsOmitted}=classifyGoEvaluationSummaryDelivery({units:summaryUnits,delivered,nativeAdmittedSummaries,publicationOutcomes});
 const {actuals,summaries,...progress}=selectGoEvaluationDemandUnits({evidence:selected,input,delivered,attemptCounts,publicationBlocked,summaryInventory:{units:summaryUnits,unavailable:summaryUnavailable,bounded:summaryBounded}});const requested=actuals.length+summaries.length;return {demand:requested?normalizeGoEvaluationDemand({...identity,...(progress.version===3?{version:3}:{}),actuals,...(summaries.length||progress.version===3?{summaries}:{})}):undefined,outcome:{version:progress.version===3?3:summaries.length?2:1,status:requested?'requested':deferredSummaries.length?'deferred':'discovery',mode:'retained',baselineNodeDigest,requested,...progress,deferredSummaries,deferredSummaryCount,deferredSummaryDescriptorsOmitted,pendingClosures:[...pendingClosureGroups.values()].slice(0,32),pendingClosureCount:pendingClosureGroups.size,history,attemptHistory}};
}

/** Deterministic nomination planning only; the caller supplies progress exclusively from authenticated retained successful nodes. */
export function selectGoEvaluationDemandActuals({evidence,input,delivered=new Set(),attemptCounts=new Map()}){
 const c=(evidence.compilerAuthority?validateGoNativeCompilerAuthority(evidence.compilerAuthority):evidence.compilerCalls),inventory=actualInventory(evidence),symbols=new Map(c.symbols.map(s=>[s.id,s]));const roots=c.symbols.filter(s=>s.path===input.sourcePath).map(s=>s.id),queue=[...roots],owners=new Set(roots),direct=new Map();for(const call of c.calls??[])if(call.kind==='direct'){const xs=direct.get(call.owner)??[];xs.push(call.target);direct.set(call.owner,xs);}let omittedConeEdges=0;
 for(let i=0;i<queue.length;i++)for(const target of direct.get(queue[i])??[]){if(owners.has(target))continue;if(owners.size>=4096){omittedConeEdges++;continue;}owners.add(target);queue.push(target);}
 const rootSet=new Set(roots),pending=[...inventory].filter(([key,a])=>owners.has(a.owner)&&!delivered.has(key));pending.sort(([ka,a],[kb,b])=>(attemptCounts.get(ka)??0)-(attemptCounts.get(kb)??0)||Number(rootSet.has(b.owner))-Number(rootSet.has(a.owner))||Buffer.compare(Buffer.from(ka),Buffer.from(kb)));
 const actuals=pending.slice(0,32).map(([,a])=>a);return {actuals,unavailableActualInstanceBindings:inventory.unavailableInstanceBindings,remainingActuals:pending.length-actuals.length,previouslyAttemptedPending:pending.filter(([k])=>(attemptCounts.get(k)??0)>0).length,traversedOwners:owners.size,omittedConeEdges,complete:false};
}

/** Combined32-unit fair page. Existing actual ordering is unchanged when there
 * are no nominated summaries. Durable failed attempts rotate behind new work. */
export function selectGoEvaluationDemandUnits(options){
 const old=selectGoEvaluationDemandActuals(options),inventory=options.summaryInventory??goEvaluationSummaryInventory(options.evidence),delivered=options.delivered??new Set(),counts=options.attemptCounts??new Map();
 const summaries=[...inventory.units.values()].filter(s=>!delivered.has(summaryProgressKey(s))&&!options.publicationBlocked?.has(summaryProgressKey(s)));
 const candidates=[...old.actuals.map(actual=>({actual,key:goEvaluationDemandActualKey(actual),version:actual.instanceContext===undefined?2:3})),...summaries.map(summary=>({summary,key:summaryProgressKey(summary),version:summary.instance===undefined?2:3}))];
 candidates.sort((a,b)=>(counts.get(a.key)??0)-(counts.get(b.key)??0)||Number(Boolean(a.summary))-Number(Boolean(b.summary))||Buffer.compare(Buffer.from(a.key),Buffer.from(b.key)));
 const version=candidates[0]?.version??2,page=candidates.filter(row=>row.version===version).slice(0,32),actuals=page.filter(x=>x.actual).map(x=>x.actual),selected=page.filter(x=>x.summary).map(x=>x.summary);
 return {...old,...(version===3?{version:3}:{}),actuals,summaries:selected,remainingActuals:old.remainingActuals+old.actuals.length-actuals.length,remainingSummaries:summaries.length-selected.length,unavailableSummaryBindings:inventory.unavailable,summaryTraversalBounded:inventory.bounded,complete:false};
}

/** Stream bounded host-sealed metadata, not hydrated adapter envelopes. Mutable
 * lineage rows are discovery hints; the executor reauthorizes every loaded node. */
export async function visitGoEvaluationAttempts({source,input,retainedEvidence,signal,visit,include=()=>true,seenNodeDigests=new Set()}){
 if(!retainedEvidence?.available||typeof retainedEvidence.loadEvaluationAttempts!=='function')return {status:'unavailable',reason:'evaluation-metadata-reader-unavailable',examinedRecords:0};
 if(typeof visit!=='function'||typeof include!=='function')throw TypeError('Evaluation metadata visitor is required');
 const callerSignal=signal;signal=AbortSignal.any([AbortSignal.timeout(120000),...(signal?[signal]:[])]);
 let examinedRecords=0,descriptors=0,metadataBytes=0,failedRecords=0,deferredRecords=0,duplicateRecords=0,excludedRecords=0,totalRecords=0,recordPending=false;
 const seen=new Set(seenNodeDigests),summary=reason=>({status:reason||failedRecords?'partial':totalRecords?'loaded':'missing',...(reason?{reason}:{}),examinedRecords,failedRecords,deferredRecords,duplicateRecords,excludedRecords,descriptors,metadataBytes});
 try{
  const scope=initializationLineageScope(source,input),index=new GoInitializationSelectionStore(source.cacheDirectory).read(scope);totalRecords=index.records.length;
  for(const row of index.records.slice(0,4096)){
   signal.throwIfAborted();recordPending=true;examinedRecords++;let retained;
   try{
    if(row.state==='pending')throw Error('evaluation-pending-unresolved');
    retained=await retainedEvidence.loadEvaluationAttempts(row.recordDigest,signal);
    if(!/^sha256:[a-f0-9]{64}$/u.test(retained.nodeReceiptDigest??'')||assuranceDigest(retained.selection?.scope)!==assuranceDigest(scope)||assuranceDigest({identity:retained.selection.identity,units:retained.selection.units})!==row.identityDigest)throw Error('evaluation-selection-mismatch');
   }catch(error){if(signal.aborted)throw error;failedRecords++;recordPending=false;continue;}
   if(retained.evaluationAttempts===null){recordPending=false;continue;}
   if(seen.has(retained.nodeReceiptDigest)){duplicateRecords++;recordPending=false;continue;}
   if(!include(retained)){excludedRecords++;recordPending=false;continue;}
   const nextDescriptors=retained.evaluationAttempts.receipt.outcomes.length+(retained.evaluationAttempts.summaryReceipts??[]).reduce((n,r)=>n+r.outcomes.length,0),nextBytes=Buffer.byteLength(JSON.stringify(retained.evaluationAttempts));
   if(descriptors+nextDescriptors>4096||metadataBytes+nextBytes>2097152){deferredRecords=totalRecords-examinedRecords+1;return summary('evaluation-metadata-bound');}
   // The callback commits this whole validated node atomically. A later bound
   // never erases earlier acquisitions or turns a failed key into coverage.
   await visit(retained,signal);seen.add(retained.nodeReceiptDigest);descriptors+=nextDescriptors;metadataBytes+=nextBytes;recordPending=false;signal.throwIfAborted();
  }
  deferredRecords=totalRecords-examinedRecords;return summary(deferredRecords?'evaluation-record-bound':undefined);
 }catch(error){if(callerSignal?.aborted)throw error;deferredRecords=Math.max(deferredRecords,totalRecords-examinedRecords+(recordPending?1:0));return summary(signal.aborted?'deadline':'evaluation-metadata-unavailable');}
}

/** Scheduling disposition only, from already authenticated native attempts and
 * retained publication outcomes. Deferred is explicitly not delivered. */
export function classifyGoEvaluationSummaryDelivery({units,delivered,nativeAdmittedSummaries,publicationOutcomes}){
 const deferredSummaries=[],publicationBlocked=new Set();
 for(const summary of units.values()){const key=summaryProgressKey(summary),unitKey=compilerEvidenceUnitKey('evaluation',summary.ref.authority,summary),outcome=publicationOutcomes.get(unitKey);if(!delivered.has(key)&&nativeAdmittedSummaries.has(key)&&outcome?.baselineNodeDigest===nativeAdmittedSummaries.get(key)&&['closure-bound','byte-budget','authority-unavailable','closure-pages-pending'].includes(outcome.status)){publicationBlocked.add(key);deferredSummaries.push({summary,...outcome,action:outcome.status==='closure-pages-pending'?'same-image-missing-closure-pages':'same-image-supplement-prerequisites'});}}
 return {deferredSummaries:deferredSummaries.slice(0,32),publicationBlocked,deferredSummaryCount:deferredSummaries.length,deferredSummaryDescriptorsOmitted:Math.max(0,deferredSummaries.length-32)};
}
