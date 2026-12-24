import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {normalizeGoEvaluationDemand,validateGoEvaluationDemandReceipts} from '@thewrkr/worlds-contracts/go-evaluation-demand';
import {validateGoNativeEvaluationObservation,validateGoNativeCompilerAuthority} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';

const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const sha=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
const text=v=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=2048&&!/[\0\r\n]/u.test(v);
const scopeOf=source=>({tenantId:source.tenantId,repositoryId:source.repositoryId,sourceAccessRef:source.sourceAccessRef,...(source.grantGeneration===undefined?{}:{grantGeneration:source.grantGeneration})});
const validScope=value=>exact(value,['tenantId','repositoryId','sourceAccessRef',...(value?.grantGeneration===undefined?[]:['grantGeneration'])])&&['tenantId','repositoryId','sourceAccessRef'].every(key=>text(value[key]))&&(value.grantGeneration===undefined||Number.isSafeInteger(value.grantGeneration)&&value.grantGeneration>=1);
const fieldsByVersion=Object.freeze({1:[],2:['summaryReceipts','nativeInventories'],3:['summaryReceipts','nativeInventories']});
const fail=()=>{throw Error('Evaluation attempt metadata lacks sealed source and native acquisition authority');};

/** Native acquisition progress only; an admitted unit need not fit the inline
 * projection and this index never supplies graph or semantic authority. */
export function validateGoEvaluationAttemptIndex(value,{source,adapterId,selection}={}){
 if(!exact(value,['kind','version','adapterId','scope','revision','nativeInventoryDigest','request','digest','receipt',...(fieldsByVersion[value?.version]??[])])||value.kind!=='GoEvaluationAttemptIndex'||![1,2,3].includes(value.version)||!text(value.adapterId)||!validScope(value.scope)||!sha(value.nativeInventoryDigest)||Buffer.byteLength(JSON.stringify(value))>1048576)fail();
 const {kind,version,...input}=value.request??{};
 const normalized=normalizeGoEvaluationDemand({...input,...(version===3?{version:3}:{})}),request=normalized.request;
 if(kind!==request.kind||version!==request.version||normalized.digest!==value.digest||assuranceDigest(request)!==assuranceDigest(value.request)||value.revision!==request.revision)fail();
 if(value.version!==request.version)fail();
 validateGoEvaluationDemandReceipts(normalized,{receipt:value.receipt,...(value.version>=2?{summaryReceipts:value.summaryReceipts}:{})});
 if(value.version>=2&&(!exact(value.nativeInventories,['compiler','dependency','repository'])||!Object.values(value.nativeInventories).every(sha)||value.nativeInventories.compiler!==value.nativeInventoryDigest))fail();
 if(source&&(value.revision!==source.revision||assuranceDigest(value.scope)!==assuranceDigest(scopeOf(source))))fail();
 if(adapterId!==undefined&&adapterId!==value.adapterId)fail();
 if(selection){const id=selection.identity;if(id?.revision!==value.revision||id.compilerFactsDigest!==value.nativeInventoryDigest||id.sourceInventoryDigest!==request.sourceInventoryDigest||id.buildDigest!==request.buildDigest||['tenantId','repositoryId','sourceAccessRef','grantGeneration'].some(k=>selection.scope?.[k]!==value.scope[k]))fail();}
 return value;
}

/** Derive before sealing from the owned adapter result, never from mutable
 * scheduler hints. The worker has already verified native DAG membership. */
export function deriveGoEvaluationAttemptIndex(evidence,{source,adapterId}){
 const a=evidence?.evaluationAcquisition;if(a===undefined)return undefined;
 const native=evidence.kind==='GoNativeEvaluationObservation';
 if(native)validateGoNativeEvaluationObservation(evidence);
 const c=native?validateGoNativeCompilerAuthority(evidence.compilerAuthority):evidence.compilerCalls,d=c?.dependencyInventory,t=evidence.sourceTrace,s=evidence.session;
 if(!exact(a,['version','request','digest','receipt',...(fieldsByVersion[a?.version]??[])])||![1,2,3].includes(a.version)||evidence.source!==source.revision||c?.revision!==source.revision||!sha(c.inventoryDigest))fail();
 if(!native&&(s?.revision!==source.revision||s.id!==c.sessionId||s.image!==c.image||t?.sessionId!==s.id||t.image!==s.image||t.revision!==source.revision||t.traceId!==evidence.traceId||c.traceId!==evidence.traceId))fail();
 const value=validateGoEvaluationAttemptIndex({kind:'GoEvaluationAttemptIndex',version:a.version,adapterId,scope:scopeOf(source),revision:source.revision,nativeInventoryDigest:c.inventoryDigest,request:a.request,digest:a.digest,receipt:a.receipt,...(a.version>=2?{summaryReceipts:a.summaryReceipts,nativeInventories:a.nativeInventories}:{})},{source,adapterId});
 const r=value.request;
 if(value.version>=2&&(value.nativeInventories.dependency!==d?.inventoryDigest||value.nativeInventories.repository!==c.repositoryEffects?.inventoryDigest))fail();
 if(c.compiler!==r.compiler||d?.compiler!==r.compiler||d.target!==r.target||d.buildIdentityScope!=='complete-original-source-build-v2'||d.buildDigest!==r.buildDigest||!native&&t.sourceInventoryDigest!==r.sourceInventoryDigest)fail();
 for(const actual of r.actuals)if(c.sourceDigests?.[actual.path]!==actual.fileDigest)fail();
 return value;
}
