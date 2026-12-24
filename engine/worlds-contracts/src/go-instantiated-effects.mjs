import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
import {validateGoCallInstantiationIndex,goCallableDeclarationAuthority,goCallableInstanceKey} from './go-call-instantiation.mjs';
const fail=()=>{throw Error('Invalid source-bound Go instantiated effects');};
const hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const referenceKey=ref=>canonicalAssuranceJson([ref.domain,ref.authority,ref.function]);
const physicalFields=['path','fileDigest','bodyDigest','startOffset','endOffset'];
/** A specialization is still an observation of the original declaration body.
 * Keep the physical witness check here, before an overlay is ever published.
 * This is deliberately narrower than effect semantics: consumers continue to
 * verify calls and state separately. */
function assertSpecializedPhysicalWitness(effect,evaluation,record,instanceDigest){
 if(!effect||typeof effect!=='object'||Array.isArray(effect))fail();
 for(const field of physicalFields)if(!Object.hasOwn(effect,field)||effect[field]!==record[field])fail();
 if(evaluation===null)return;
 if(!evaluation||typeof evaluation!=='object'||Array.isArray(evaluation)||!evaluation.ref||typeof evaluation.ref!=='object'||Array.isArray(evaluation.ref))fail();
 for(const field of physicalFields)if(!Object.hasOwn(evaluation,field)||evaluation[field]!==record[field])fail();
 if(!exact(evaluation.ref,['domain','authority','function','instanceDigest'])||evaluation.ref.domain!==record.domain||typeof evaluation.ref.authority!=='string'||!evaluation.ref.authority||evaluation.ref.function!==record.id||evaluation.ref.instanceDigest!==instanceDigest)fail();
}
function authorityFor(context){const d=context.dependencyInventory;if(d?.buildIdentityScope!=='complete-original-source-build-v2')fail();return {compiler:context.compiler,target:d.target,buildDigest:d.buildDigest,sourceInventoryDigest:assuranceDigest(Object.entries(context.sourceDigests).sort(([a],[b])=>a<b?-1:a>b?1:0)),sourceDigests:context.sourceDigests};}
/** Same declaration normalization used by Resolve's qualified effect registry. */
export function goInstantiatedDeclarationRecords(context){
 const records=new Map(),ref=id=>({domain:'dependency',authority:'dependency-effects',function:id});
 for(const item of context.dependencyInventory?.effects?.functions??[]){const record={...item,calls:item.calls.map(ref),inputWrites:{...item.inputWrites,writes:item.inputWrites.writes.map(w=>({...w,via:w.via?{...ref(w.via.function),writeIndex:w.via.writeIndex}:undefined}))},resultAliases:{...item.resultAliases,aliases:item.resultAliases.aliases.map(a=>({...a,via:a.via?{...ref(a.via.function),aliasIndex:a.via.aliasIndex}:undefined}))}};records.set(referenceKey(ref(item.id)),record);}
 for(const item of [...context.repositoryEffects?.functions??[],...context.repositoryEffects?.dependencyExtensions??[]]){const r={domain:item.domain,authority:'repository-effects',function:item.id},key=referenceKey(r);if(records.has(key))fail();records.set(key,item);}
 return records;
}
/** A sealed sidecar may extend the type/instance inventory, never rewrite the
 * compiler's original call memberships or declarations. */
export function mergeGoInstantiationSidecar(facts,sidecar){
 if(!exact(sidecar,['callInstantiationIndex','instantiatedEffects',...(sidecar?.literalCallables===undefined?[]:['literalCallables']),...(sidecar?.evaluationSummaryDemandReceipts===undefined?[]:['evaluationSummaryDemandReceipts'])])||!facts.callInstantiationIndex||!exact(sidecar.instantiatedEffects,['kind','version','compiler','target','records','omittedInstances','unknowns'])||sidecar.instantiatedEffects.kind!=='GoNativeInstantiatedEffects'||sidecar.instantiatedEffects.version!==1)fail();
 const original=facts.callInstantiationIndex,next=sidecar.callInstantiationIndex;
 if(next?.kind!==original.kind||next.version!==original.version||next.compiler!==original.compiler||next.target!==original.target||!Array.isArray(next.types)||!Array.isArray(next.instances)||!Array.isArray(next.memberships)||next.omittedCalls<original.omittedCalls)fail();
 for(const key of ['types','instances']){const values=new Map(next[key].map(x=>[x.id,x]));if(values.size!==next[key].length)fail();for(const row of original[key])if(!same(values.get(row.id),row))fail();}
 const memberships=new Set(next.memberships.map(canonicalAssuranceJson));for(const row of original.memberships)if(!memberships.has(canonicalAssuranceJson(row)))fail();
 if(sidecar.evaluationSummaryDemandReceipts!==undefined&&(!Array.isArray(sidecar.evaluationSummaryDemandReceipts)||sidecar.evaluationSummaryDemandReceipts.length!==2))fail();
 return {...facts,callInstantiationIndex:next,instantiatedEffects:sidecar.instantiatedEffects,...(sidecar.literalCallables===undefined?{}:{literalCallables:sidecar.literalCallables}),...(sidecar.evaluationSummaryDemandReceipts===undefined?{}:{instantiatedEvaluationSummaryDemandReceipts:sidecar.evaluationSummaryDemandReceipts})};
}
/** Normalize only actual compiler-produced records. Projection loss is explicit;
 * no declaration effect is copied to fill a missing specialization. */
export function normalizeGoInstantiatedEffects(raw,context){
 const authority=authorityFor(context),index=validateGoCallInstantiationIndex(context.callInstantiationIndex,authority);
 if(!exact(raw,['kind','version','compiler','target','records','omittedInstances','unknowns'])||raw.kind!=='GoNativeInstantiatedEffects'||raw.version!==1||raw.compiler!==authority.compiler||raw.target!==authority.target||!Array.isArray(raw.records)||raw.records.length>2048||!Array.isArray(raw.omittedInstances)||raw.omittedInstances.length>4096||!Array.isArray(raw.unknowns)||raw.unknowns.length>256||raw.unknowns.some(x=>typeof x!=='string'||!x)||Buffer.byteLength(canonicalAssuranceJson(raw))>8388608)fail();
 const instances=new Map(index.instances.map(x=>[x.id,x])),declarations=goInstantiatedDeclarationRecords(context),identities=new Map(),prepared=[],omitted=new Set(raw.omittedInstances.filter(id=>instances.has(id))),seen=new Set();
 if(raw.omittedInstances.some(id=>!hash(id)))fail();
 for(const row of raw.records){if(!exact(row,['ref','instanceId','effect','evaluation'])||!hash(row.instanceId)||seen.has(row.instanceId))fail();seen.add(row.instanceId);const instance=instances.get(row.instanceId),record=declarations.get(referenceKey(row.ref));if(!instance)continue;if(!record){omitted.add(row.instanceId);continue;}
  const declarationAuthorityDigest=goCallableDeclarationAuthority(row.ref,record),instanceDigest=goCallableInstanceKey(instance,authority,{domain:row.ref.domain,authority:declarationAuthorityDigest,function:row.ref.function});identities.set(row.instanceId,instanceDigest);prepared.push({row,instance,record,declarationAuthorityDigest,instanceDigest});
 }
 const missing=Symbol('missing-instance');
 const remap=(value,depth=0)=>{if(depth>64)fail();if(Array.isArray(value))return value.map(v=>remap(v,depth+1));if(value===null||typeof value!=='object')return value;const out={};for(const [key,v]of Object.entries(value)){if(key==='instanceId'||key==='callerInstanceId'){if(!hash(v))fail();const digest=identities.get(v);if(!digest)throw missing;out[key==='instanceId'?'instanceDigest':'callerInstanceDigest']=digest;}else out[key]=remap(v,depth+1);}return out;};
 const records=[];
 for(const {row,instance,record,declarationAuthorityDigest,instanceDigest}of prepared){try{
  if(!row.effect||typeof row.effect!=='object')fail();const {domain:_domain,symbol:_symbol,baseline:_baseline,...nativeEffect}=row.effect,effect=remap(nativeEffect);
  for(const key of ['id','package','packageSourceDigest','path','fileDigest','bodyDigest','startOffset','endOffset','startLine','endLine','receiver','parameterCount','resultCount'])if(!same(effect[key],record[key]))fail();
  let evaluation=row.evaluation===null?null:remap(row.evaluation);if(evaluation){if(!same(evaluation.signatureTypeKeys,instance.instance.signature)||referenceKey(evaluation.ref)!==referenceKey(row.ref)||evaluation.ref.instanceDigest!==instanceDigest)fail();}
  assertSpecializedPhysicalWitness(effect,evaluation,record,instanceDigest);
  records.push({ref:row.ref,instanceId:row.instanceId,instanceDigest,declarationAuthorityDigest,typeEnvironmentDigest:assuranceDigest({instanceId:row.instanceId,bindings:instance.instance.bindings}),effect,evaluation});
 }catch(error){if(error!==missing)throw error;omitted.add(row.instanceId);}}
 // Removing an unavailable specialization never lets its callers inherit the
 // declaration. Keep only the closed published overlay reference subgraph.
 let changed=true;while(changed){changed=false;const retained=new Set(records.map(r=>r.instanceDigest));for(let i=records.length-1;i>=0;i--){const references=[];const scan=v=>{if(!v||typeof v!=='object')return;if(Array.isArray(v)){v.forEach(scan);return;}if(v.instanceDigest)references.push(v.instanceDigest);Object.values(v).forEach(scan);};scan(records[i].effect);scan(records[i].evaluation);if(references.some(id=>!retained.has(id))){omitted.add(records[i].instanceId);records.splice(i,1);changed=true;}}}
 // A source-projected index is a closed inventory. Every retained instance is
 // therefore either published above or named as unavailable; omission may not
 // become an unobservable third state when a native producer is partial.
 const published=new Set(records.map(row=>row.instanceId));
 let unaccounted=false;for(const id of instances.keys())if(!published.has(id)&&!omitted.has(id)){omitted.add(id);unaccounted=true;}
 const value={kind:'GoInstantiatedEffects',version:1,compiler:authority.compiler,target:authority.target,buildDigest:authority.buildDigest,sourceInventoryDigest:authority.sourceInventoryDigest,instanceIndexDigest:assuranceDigest(index),records,omittedInstances:[...omitted].sort(),unknowns:[...raw.unknowns,...(omitted.size?['instance-projection-retains-omitted-authority']:[]),...(unaccounted?['instance-projection-unpublished-authority']:[])]};
 return validateGoInstantiatedEffects(value,context);
}
/** Transport/source-identity validation; Resolve independently verifies effects,
 * physical witnesses, typed forests and exact-instance invocation closure. */
export function validateGoInstantiatedEffects(value,context){
 const authority=authorityFor(context),index=validateGoCallInstantiationIndex(context.callInstantiationIndex,authority),instances=new Map(index.instances.map(x=>[x.id,x])),declarations=goInstantiatedDeclarationRecords(context);
 if(!exact(value,['kind','version','compiler','target','buildDigest','sourceInventoryDigest','instanceIndexDigest','records','omittedInstances','unknowns'])||value.kind!=='GoInstantiatedEffects'||value.version!==1||value.compiler!==authority.compiler||value.target!==authority.target||value.buildDigest!==authority.buildDigest||value.sourceInventoryDigest!==authority.sourceInventoryDigest||value.instanceIndexDigest!==assuranceDigest(index)||!Array.isArray(value.records)||value.records.length>2048||!Array.isArray(value.omittedInstances)||value.omittedInstances.length>4096||!Array.isArray(value.unknowns)||value.unknowns.length>256||value.unknowns.some(x=>typeof x!=='string'||!x)||Buffer.byteLength(canonicalAssuranceJson(value))>8388608)fail();
 const seen=new Set();for(const row of value.records){if(!exact(row,['ref','instanceId','instanceDigest','declarationAuthorityDigest','typeEnvironmentDigest','effect','evaluation']))fail();const entry=instances.get(row.instanceId),record=declarations.get(referenceKey(row.ref));if(!entry||!record||seen.has(row.instanceId))fail();seen.add(row.instanceId);const declarationAuthorityDigest=goCallableDeclarationAuthority(row.ref,record);if(row.declarationAuthorityDigest!==declarationAuthorityDigest||row.instanceDigest!==goCallableInstanceKey(entry,authority,{...row.ref,authority:declarationAuthorityDigest})||row.typeEnvironmentDigest!==assuranceDigest({instanceId:row.instanceId,bindings:entry.instance.bindings}))fail();assertSpecializedPhysicalWitness(row.effect,row.evaluation,record,row.instanceDigest);}
 if(new Set(value.omittedInstances).size!==value.omittedInstances.length||value.omittedInstances.some(id=>!instances.has(id)||seen.has(id)))fail();
 if(seen.size+value.omittedInstances.length!==instances.size)fail();
 return value;
}

/** Retain only specialization demand reachable from selected physical calls.
 * This expands structural inventory, never grants declaration/source authority. */
export function goInstantiatedProjectionRoots(index,raw,sourceDigests,owners,callerExpressions=[],extraInstanceIds=[],literalCallables){
 const selected=new Set(owners),instances=new Set(index.memberships.filter(m=>selected.has(m.owner)&&sourceDigests[m.path]===m.fileDigest).map(m=>m.instance).concat(extraInstanceIds)),types=new Set();
 const rows=new Map();for(const row of raw?.records??[]){if(rows.has(row.instanceId))fail();rows.set(row.instanceId,row);}
 const scan=(value,depth=0)=>{if(depth>64)fail();if(!value||typeof value!=='object')return;if(Array.isArray(value)){for(const v of value)scan(v,depth+1);return;}for(const [key,v]of Object.entries(value)){if((key==='instanceId'||key==='callerInstanceId')&&typeof v==='string')instances.add(v);else if(['valueTypeKey','resultTypeKey','signatureTypeKey','typeKey','targetTypeKey','sliceTypeKey','elementTypeKey','actualTypeKey','projectedTypeKey','receiverTypeKey','fromTypeKey','toTypeKey'].includes(key)&&typeof v==='string')types.add(v);else if(key==='resultTypeKeys'&&Array.isArray(v)){for(const id of v)if(typeof id==='string')types.add(id);else fail();}else scan(v,depth+1);}};
 for(const expression of callerExpressions)if(selected.has(expression.call.owner))scan(expression);
 // Ordinary requested callers have no generic physical membership. Nominate
 // their exact literal parent inventory only from selected source-bound forests;
 // final literal publication still requires independent retained anchor admission.
 for(const expression of callerExpressions){if(!selected.has(expression.call?.owner))continue;for(const literal of literalCallables?.records??[]){const parent=rows.get(literal.parentInstanceId);if(parent?.ref.function!==expression.call.owner||literal.path!==expression.call.path||literal.fileDigest!==expression.sourceDigest||sourceDigests[literal.path]!==literal.fileDigest)continue;for(const node of expression.nodes??[]){if(node.kind!=='stored-function'||node.source?.startOffset!==literal.literal.startOffset||node.source?.endOffset!==literal.literal.endOffset||node.typeKey!==literal.signatureTypeKey||!node.closure)continue;const {literalId,...captures}=node.closure;if(literalId!==undefined&&literalId!==literal.literalId)continue;if(canonicalAssuranceJson(captures)===canonicalAssuranceJson(literal.captures))instances.add(literal.parentInstanceId);}}}
 for(const id of instances){const row=rows.get(id);if(row){scan(row.effect);scan(row.evaluation);for(const literal of literalCallables?.records??[])if(literal.parentInstanceId===id)scan(literal.evaluation),scan(literal);}}
 return {instanceIds:[...instances],typeIds:[...types]};
}

/** Scheduling priority for existing source-verified declarations; no body or
 * effect authority is created for a descriptor without an emitted body. */
export function goInstantiatedDeclarationPriorityRoots(index,instanceIds,repository){
 const ids=new Set(instanceIds),origins=new Set((index?.instances??[]).filter(row=>ids.has(row.id)).map(row=>row.instance.origin));
 return new Set([...(repository?.functions??[]),...(repository?.dependencyExtensions??[])].filter(record=>origins.has(record.id)).map(record=>referenceKey({domain:record.domain,authority:'repository-effects',function:record.id})));
}
