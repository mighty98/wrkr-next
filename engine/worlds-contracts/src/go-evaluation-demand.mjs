import {goInstantiatedDeclarationRecords} from './go-instantiated-effects.mjs';
import {validateGoCallInstantiationIndex,goCallableDeclarationAuthority,goCallableInstanceKey} from './go-call-instantiation.mjs';
import {createHash} from 'node:crypto';
import {assuranceDigest} from './assurance-json.mjs';
const hash=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const digest=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
const text=v=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=2048&&!/[\0\r\n]/u.test(v);
const fail=()=>{throw Error('Go evaluation demand lacks exact source/build/call membership');};
const selectorKey=s=>s===null?null:[s.instanceId,s.instanceDigest,s.declarationAuthorityDigest];
const validateSelector=s=>{if(s!==null&&(!exact(s,['instanceId','instanceDigest','declarationAuthorityDigest'])||!Object.values(s).every(digest)))fail();return s===null?null:{instanceId:s.instanceId,instanceDigest:s.instanceDigest,declarationAuthorityDigest:s.declarationAuthorityDigest};};
export const goEvaluationDemandActualKey=a=>JSON.stringify([a.owner,a.path,a.target,a.startOffset,a.endOffset,a.actualIndex,...(Object.hasOwn(a,'instanceContext')?['instance-v3',selectorKey(a.instanceContext.caller),selectorKey(a.instanceContext.callee)]:[])]);
export const goEvaluationDemandSummaryKey=s=>JSON.stringify([s.ref.domain,s.ref.authority,s.ref.function,...(Object.hasOwn(s,'instance')?['instance-v3',selectorKey(s.instance)]:[])]);
export function validateGoEvaluationDemandSummary(s,version=2){
 if(!exact(s,['ref','path','fileDigest','bodyDigest','startOffset','endOffset',...(version===3?['instance']:[])])||!exact(s.ref,['domain','authority','function'])||!text(s.ref.function)||!s.ref.function.includes('#')||!(s.ref.domain==='repository'&&s.ref.authority==='repository-effects'||s.ref.domain==='dependency'&&['dependency-effects','repository-effects'].includes(s.ref.authority))||!text(s.path)||s.path.startsWith('/')||s.path.includes('\\')||s.path.split('/').some(p=>!p||p==='.'||p==='..')||![s.fileDigest,s.bodyDigest].every(digest)||!Number.isSafeInteger(s.startOffset)||!Number.isSafeInteger(s.endOffset)||s.startOffset<0||s.endOffset<=s.startOffset)fail();
 return {ref:{domain:s.ref.domain,authority:s.ref.authority,function:s.ref.function},path:s.path,fileDigest:s.fileDigest,bodyDigest:s.bodyDigest,startOffset:s.startOffset,endOffset:s.endOffset,...(version===3?{instance:validateSelector(s.instance)}:{})};
}
export function validateGoEvaluationDemandDescriptors(value){
 const v3=value?.version===3,v2=v3||Object.hasOwn(value??{},'summaries');
 if(!exact(value,[...(v3?['version']:[]),'actuals',...(v2?['summaries']:[])])||!Array.isArray(value.actuals)||value.actuals.length>32||(!v2&&!value.actuals.length)||v2&&(!Array.isArray(value.summaries)||value.actuals.length+value.summaries.length<1||value.actuals.length+value.summaries.length>32))fail();
 const seen=new Set(),actuals=value.actuals.map(a=>{
  if(!exact(a,['owner','path','fileDigest','target','startOffset','endOffset','actualIndex',...(v3?['instanceContext']:[])])||!text(a.owner)||!a.owner.includes('#')||!(a.target===null||text(a.target))||!text(a.path)||a.path.startsWith('/')||a.path.includes('\\')||a.path.split('/').some(p=>!p||p==='.'||p==='..')||!digest(a.fileDigest)||![a.startOffset,a.endOffset,a.actualIndex].every(Number.isSafeInteger)||a.startOffset<0||a.endOffset<=a.startOffset||a.actualIndex<0||a.actualIndex>4095)fail();
  if(v3&&!exact(a.instanceContext,['caller','callee']))fail();const instanceContext=v3?{caller:validateSelector(a.instanceContext.caller),callee:validateSelector(a.instanceContext.callee)}:undefined;
  const key=goEvaluationDemandActualKey(a);if(seen.has(key))fail();seen.add(key);return {owner:a.owner,path:a.path,fileDigest:a.fileDigest,target:a.target,startOffset:a.startOffset,endOffset:a.endOffset,actualIndex:a.actualIndex,...(v3?{instanceContext}:{})};
 }).sort((a,b)=>Buffer.compare(Buffer.from(goEvaluationDemandActualKey(a)),Buffer.from(goEvaluationDemandActualKey(b))));
 const summaryKeys=new Set(),summaries=v2?value.summaries.map(s=>{const item=validateGoEvaluationDemandSummary(s,v3?3:2),key=goEvaluationDemandSummaryKey(item);if(summaryKeys.has(key))fail();summaryKeys.add(key);return item;}).sort((a,b)=>Buffer.compare(Buffer.from(goEvaluationDemandSummaryKey(a)),Buffer.from(goEvaluationDemandSummaryKey(b)))):undefined;
 return {...(v3?{version:3}:{}),actuals,...(v2?{summaries}:{})};
}
export function normalizeGoEvaluationDemand(value){
 const v3=value?.version===3,v2=v3||Object.hasOwn(value??{},'summaries');
 if(!exact(value,[...(v3?['version']:[]),'revision','compiler','target','buildDigest','sourceInventoryDigest','policyDigest','actuals',...(v2?['summaries']:[])])||!(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u).test(value.revision)||!text(value.compiler)||!text(value.target)||![value.buildDigest,value.sourceInventoryDigest,value.policyDigest].every(digest)||!Array.isArray(value.actuals)||value.actuals.length>32||(!v2&&!value.actuals.length)||v2&&(!Array.isArray(value.summaries)||value.actuals.length+value.summaries.length<1||value.actuals.length+value.summaries.length>32))fail();
 const {actuals,summaries}=validateGoEvaluationDemandDescriptors({...(v3?{version:3}:{}),actuals:value.actuals,...(v2?{summaries:value.summaries}:{})});
 const request={kind:'GoEvaluationDemand',version:v3?3:v2?2:1,revision:value.revision,compiler:value.compiler,target:value.target,buildDigest:value.buildDigest,sourceInventoryDigest:value.sourceInventoryDigest,policyDigest:value.policyDigest,actuals,...(v2?{summaries}:{})};
 const raw=JSON.stringify(request);if(Buffer.byteLength(raw)>262144)fail();return Object.freeze({request,raw,digest:hash(raw)});
}

export function validateGoEvaluationDemandReceipts(normalized,{receipt,summaryReceipts}={}){
 const {kind,version,...input}=normalized.request??{},checked=normalizeGoEvaluationDemand({...input,...(version===3?{version:3}:{})}),r=checked.request;
 if(kind!==r.kind||version!==r.version||checked.raw!==normalized.raw||checked.digest!==normalized.digest)fail();
 const {actuals,summaries,kind:_kind,version:_version,...scope}=r;
 const outcomes=(v,units,key)=>{
  if(v.digest!==checked.digest||assuranceDigest(v.scope)!==assuranceDigest(scope)||v.requested!==units.length||!Number.isSafeInteger(v.unrequestedCount)||v.unrequestedCount<0||v.omittedOutcomeCount!==0||!Array.isArray(v.outcomes)||v.outcomes.length!==units.length)fail();
  for(let i=0;i<units.length;i++){const o=v.outcomes[i];if(!exact(o,[key,'status','reason'])||assuranceDigest(o[key])!==assuranceDigest(units[i])||!['admitted','binding-unavailable','budget-unattempted','native-delivery-omitted'].includes(o.status)||(o.status==='admitted'?o.reason!==null:typeof o.reason!=='string'||!/^evaluation-demand-[a-z0-9-]{1,100}$/u.test(o.reason)))fail();}
 };
 if(!exact(receipt,['kind','version','digest','scope','requested','unrequestedCount','outcomes','omittedOutcomeCount'])||receipt.kind!=='GoEvaluationDemandReceipt'||receipt.version!==1)fail();outcomes(receipt,actuals,'actual');
 if(r.version===1){if(summaryReceipts!==undefined)fail();}
 else {if(!Array.isArray(summaryReceipts)||summaryReceipts.length!==2)fail();for(const [i,authority]of ['dependency-effects','repository-effects'].entries()){const v=summaryReceipts[i];if(!exact(v,['kind','version','authority','digest','scope','requested','unrequestedCount','outcomes','omittedOutcomeCount'])||v.kind!=='GoEvaluationSummaryDemandReceipt'||v.version!==1||v.authority!==authority)fail();outcomes(v,summaries.filter(s=>s.ref.authority===authority),'summary');}}
 return checked;
}

/** Caller and callee selectors are independently source/build/declaration bound.
 * Null is deliberately not accepted here: its nongeneric proof belongs to the
 * native membership admission, never inference from a missing index entry. */
export function validateGoEvaluationDemandInstance(selector,ref,context){
 const value=validateSelector(selector);if(value===null||context?.dependencyInventory?.buildIdentityScope!=='complete-original-source-build-v2')fail();
 const authority={compiler:context.compiler,target:context.dependencyInventory.target,buildDigest:context.dependencyInventory.buildDigest,sourceInventoryDigest:assuranceDigest(Object.entries(context.sourceDigests).sort(([a],[b])=>a<b?-1:a>b?1:0)),sourceDigests:context.sourceDigests};
 const index=validateGoCallInstantiationIndex(context.callInstantiationIndex,authority),entry=index.instances.find(i=>i.id===value.instanceId),record=goInstantiatedDeclarationRecords(context).get(JSON.stringify([ref.domain,ref.authority,ref.function]));
 if(!entry||!record||entry.instance.origin!==ref.function||goCallableDeclarationAuthority(ref,record)!==value.declarationAuthorityDigest||goCallableInstanceKey(entry,authority,{domain:ref.domain,authority:value.declarationAuthorityDigest,function:ref.function})!==value.instanceDigest)fail();
 return entry;
}
