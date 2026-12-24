import {validateGoNominatedInstanceRoots} from './go-nominated-instance-roots.mjs';
import {validateGoDeclarationIdentities} from './go-declaration-identities.mjs';
import {validateGoLiteralCallables} from './go-literal-callables.mjs';
import {validateGoInstantiatedEffects} from './go-instantiated-effects.mjs';
import {validateGoCallInstantiationIndex} from './go-call-instantiation.mjs';
import {validateCompilerEvidenceIdentity} from './compiler-evidence-supplement.mjs';
import {createHash} from 'node:crypto';
import {gzipSync,gunzipSync,inflateRawSync} from 'node:zlib';
import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
import {normalizeGoEvaluationDemand,validateGoEvaluationDemandReceipts,validateGoEvaluationDemandDescriptors} from './go-evaluation-demand.mjs';
import {sourceBuildReceiptIdentity} from './go-application-build-premise.mjs';
import {adapterEvidenceLimits} from './adapter-evidence.mjs';
import {validateBuildInputRecord,requireBuildInputSources} from './build-input-record.mjs';
const fail=()=>{throw Error('Invalid static native evaluation observation');};
const hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const authorityKeys=['kind','version','scope','causalCompleteness','revision','image','compiler','target','sourceCoordinates','sourceDigests','inventoryDigest','executionModes','selectedOwners','symbols','calls','gaps','directState','callBindingShards','inputCallWrites','resultCallWrites','unresolvedCallIndices','dependencyInventory','repositoryEffects'];
/** Nomination syntax only; source/build/policy authority is derived in PW. */
export function validateGoNativeEvaluationInput(v){
 if(!exact(v,['revision','baselineNodeDigest','evaluationDemand',...(v?.staticAcquisitionGeneration===undefined?[]:['staticAcquisitionGeneration'])])||!/^([a-f0-9]{40}|[a-f0-9]{64})$/u.test(v.revision??'')||!hash(v.baselineNodeDigest)||!exact(v.evaluationDemand,['actuals','summaries',...(v.evaluationDemand?.version===3?['version']:[])]))fail();
 if(v.staticAcquisitionGeneration!==undefined&&(!exact(v.staticAcquisitionGeneration,['version','implementationDigest'])||v.staticAcquisitionGeneration.version!==1||!hash(v.staticAcquisitionGeneration.implementationDigest)))fail();
 validateGoEvaluationDemandDescriptors(v.evaluationDemand);
 return v;
}
/** Transport validation only. Source/effect/shard semantics still require the
 * ordinary independent source verifiers and exact signed parent membership. */
const authorityWireBytes=8388608,authorityDecodedBytes=adapterEvidenceLimits.payloadBytes;
const rawDigest=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
/** Lossless wire representation. The existing adapter transport independently
 * addresses its chunks; expansion stays bounded before JSON parsing. */
function encodeAuthorityWithinBudget(value){
 const raw=canonicalAssuranceJson(value),bytes=Buffer.byteLength(raw);
 validateNativeAuthorityFields(value);
 if(bytes<=authorityWireBytes)return value;
 if(bytes>authorityDecodedBytes)return null;
 const wire={kind:'GoNativeCompilerAuthority',version:2,encoding:'canonical-json-gzip-base64-v1',decodedBytes:bytes,decodedDigest:rawDigest(raw),data:gzipSync(raw,{level:9}).toString('base64')};
 if(Buffer.byteLength(canonicalAssuranceJson(wire))>authorityWireBytes)return null;
 return wire;
}
export function goNativeCompilerAuthorityFits(value){return encodeAuthorityWithinBudget(value)!==null;}
export function encodeGoNativeCompilerAuthority(value){const result=encodeAuthorityWithinBudget(value);if(result===null)fail();return result;}
// Both validators below are pure predicates of an observation's JSON content
// that return their input unchanged, and analyses re-validate the same
// retained observations many times. Remember content that already passed,
// keyed by its exact plain-JSON wire; anything JSON would drop or coerce is
// never remembered and always validated in full.
const MAX_VALIDATED_WIRES=1024;
function plainJsonWire(value){
 let plain=true;
 const wire=JSON.stringify(value,function(key,item){
  const own=this[key],prototype=own!==null&&typeof own==='object'?Object.getPrototypeOf(own):null;
  if(own===undefined||typeof own==='function'||typeof own==='symbol'||typeof own==='bigint'||typeof own==='number'&&(!Number.isFinite(own)||Object.is(own,-0))||prototype!==null&&prototype!==Object.prototype&&prototype!==Array.prototype||prototype!==null&&Object.hasOwn(own,'toJSON'))plain=false;
  return item;
 });
 return plain&&typeof wire==='string'?wire:undefined;
}
function rememberValid(kind,validate){
 const passed=new Map();
 return value=>{
  let key;try{const wire=plainJsonWire(value);key=wire===undefined?undefined:createHash('sha256').update(kind).update('\0').update(wire).digest('hex');}catch{key=undefined;}
  if(key!==undefined&&passed.has(key)){passed.delete(key);passed.set(key,true);return value;}
  const result=validate(value);
  // Only an identity result can be returned again for equal content; a
  // validator that returns a decoded copy keeps validating every call.
  if(key!==undefined&&result===value){passed.set(key,true);if(passed.size>MAX_VALIDATED_WIRES)passed.delete(passed.keys().next().value);}
  return result;
 };
}
export const validateGoNativeCompilerAuthority=rememberValid('GoNativeCompilerAuthority',validateGoNativeCompilerAuthorityContent);
function validateGoNativeCompilerAuthorityContent(v){
 if(v?.version!==2){validateNativeAuthorityFields(v);if(Buffer.byteLength(canonicalAssuranceJson(v))>authorityWireBytes)fail();return v;}
 if(!exact(v,['kind','version','encoding','decodedBytes','decodedDigest','data'])||v.kind!=='GoNativeCompilerAuthority'||v.encoding!=='canonical-json-gzip-base64-v1'||!Number.isSafeInteger(v.decodedBytes)||v.decodedBytes<=authorityWireBytes||v.decodedBytes>authorityDecodedBytes||!hash(v.decodedDigest)||typeof v.data!=='string'||Buffer.byteLength(canonicalAssuranceJson(v))>authorityWireBytes)fail();
 const compressed=Buffer.from(v.data,'base64');if(compressed.toString('base64')!==v.data)fail();
 let raw,value;try{raw=gunzipSync(compressed,{maxOutputLength:v.decodedBytes});}catch{fail();}
 if(raw.length!==v.decodedBytes||rawDigest(raw)!==v.decodedDigest)fail();
 assertSingleGzipMember(compressed,v.decodedBytes);
 try{value=JSON.parse(raw.toString('utf8'));}catch{fail();}
 if(!Buffer.from(canonicalAssuranceJson(value)).equals(raw))fail();
 validateNativeAuthorityFields(value);return value;
}
// Locate the first DEFLATE stream independently of its compression settings.
// Gunzip above checks gzip checksums; this rejects extra members/trailing bytes.
function assertSingleGzipMember(data,maxOutputLength){
 if(data.length<18||data[0]!==31||data[1]!==139||data[2]!==8||(data[3]&224)!==0)fail();
 const flags=data[3];let offset=10;
 if(flags&4){if(offset+2>data.length)fail();offset+=2+data.readUInt16LE(offset);}
 for(const flag of [8,16])if(flags&flag){while(offset<data.length&&data[offset]!==0)offset++;offset++;}
 if(flags&2)offset+=2;
 if(offset>data.length-8)fail();
 let result;try{result=inflateRawSync(data.subarray(offset),{maxOutputLength,info:true});}catch{fail();}
 if(offset+result.engine.bytesWritten+8!==data.length)fail();
}
function validateNativeAuthorityFields(v){
 if(!exact(v,[...authorityKeys,...(v?.callInstantiationIndex===undefined?[]:["callInstantiationIndex"]),...(v?.instantiatedEffects===undefined?[]:["instantiatedEffects"]),...(v?.literalCallables===undefined?[]:["literalCallables"]),...(v?.evaluationProvenance===undefined?[]:["evaluationProvenance"]),...(v?.declarationIdentities===undefined?[]:["declarationIdentities"]),...(v?.nominatedInstanceRoots===undefined?[]:["nominatedInstanceRoots"])])||v.kind!=='GoNativeCompilerAuthority'||v.version!==1||v.scope!=='typed-source-facts-only'||v.causalCompleteness!==false||!/^([a-f0-9]{40}|[a-f0-9]{64})$/u.test(v.revision??'')||!hash(v.image)||!hash(v.inventoryDigest)||typeof v.compiler!=='string'||!v.compiler||typeof v.target!=='string'||!v.target||v.sourceCoordinates?.scope!=='physical-file-utf8-v1')fail();
 if(!v.sourceDigests||Array.isArray(v.sourceDigests)||!Object.keys(v.sourceDigests).length||Object.entries(v.sourceDigests).some(([p,d])=>!p||!hash(d))||!Array.isArray(v.selectedOwners)||v.selectedOwners.length>4096||new Set(v.selectedOwners).size!==v.selectedOwners.length||v.selectedOwners.some(o=>typeof o!=='string'||!v.symbols?.some(s=>s.id===o))||!['symbols','calls','gaps'].every(k=>Array.isArray(v[k]))||!v.directState||!exact(v.callBindingShards,['index','loaded','required','unread','unreadWriterCandidates','complete'])||!Array.isArray(v.callBindingShards.loaded)||v.callBindingShards.complete!==false||!['inputCallWrites','resultCallWrites','unresolvedCallIndices'].every(k=>Array.isArray(v[k])))fail();
 const symbolIds=new Set(v.symbols.map(s=>s.id)),expected=[];
 for(let i=0;i<v.calls.length;i++){const c=v.calls[i];if(c.kind!=='builtin'&&(c.kind!=='direct'||!symbolIds.has(c.target)))expected.push(i);}
 if(v.unresolvedCallIndices.length!==expected.length||v.unresolvedCallIndices.some((n,i)=>!Number.isSafeInteger(n)||n!==expected[i]))fail();
 const d=v.dependencyInventory,r=v.repositoryEffects;
 if(d?.buildIdentityScope!=='complete-original-source-build-v2'||d.compiler!==v.compiler||d.target!==v.target||!hash(d.buildDigest)||!hash(d.inventoryDigest)||!hash(r?.inventoryDigest))fail();
 if(v.callInstantiationIndex!==undefined)validateGoCallInstantiationIndex(v.callInstantiationIndex,{compiler:v.compiler,target:v.target,buildDigest:d.buildDigest,sourceInventoryDigest:assuranceDigest(Object.entries(v.sourceDigests).sort(([a],[b])=>a<b?-1:a>b?1:0)),sourceDigests:v.sourceDigests});
 if(v.instantiatedEffects!==undefined)validateGoInstantiatedEffects(v.instantiatedEffects,v);
 if(v.evaluationProvenance!==undefined){const e=v.evaluationProvenance;if(e.kind!=='GoEvaluationProjection'||e.version!==5||e.scope!=='typed-evaluation-provenance-v1'||e.complete!==false||e.compilerFactsDigest!==v.inventoryDigest||e.dependencyInventoryDigest!==d.inventoryDigest||e.repositoryInventoryDigest!==r.inventoryDigest||!Array.isArray(e.expressions)||e.expressions.length>8192||Buffer.byteLength(canonicalAssuranceJson(e))>2097152)fail();}
 if(v.declarationIdentities!==undefined)validateGoDeclarationIdentities(v.declarationIdentities,v);
 if(v.literalCallables!==undefined)validateGoLiteralCallables(v.literalCallables,v);
 if(v.nominatedInstanceRoots!==undefined)validateGoNominatedInstanceRoots(v.nominatedInstanceRoots,v);
 return v;
}
export const validateGoNativeEvaluationObservation=rememberValid('GoNativeEvaluationObservation',validateGoNativeEvaluationObservationContent);
function validateGoNativeEvaluationObservationContent(v){
 if(!exact(v,['kind','version','observationKind','source','sourcePath','entrypoint','nomination','image','executionCapsule','executionCapsuleJson','sourceBuildReceipt','materialization','nativeIdentity','compilerAuthority','evaluationAcquisition','session','cleanup','runtimeExecutionObserved','causalCompleteness',...(v?.buildInputs===undefined?[]:['buildInputs'])])||v.kind!=='GoNativeEvaluationObservation'||v.version!==1||v.observationKind!=='static-native-acquisition'||v.runtimeExecutionObserved!==false||v.causalCompleteness!==false||typeof v.sourcePath!=='string'||!v.sourcePath||!exact(v.nomination,['nodeReceiptDigest','adapterEvidenceDigest'])||!Object.values(v.nomination).every(hash))fail();
 if(v.entrypoint!==null&&(!exact(v.entrypoint,['path','digest'])||typeof v.entrypoint.path!=='string'||!v.entrypoint.path||!hash(v.entrypoint.digest)))fail();
 const a=validateGoNativeCompilerAuthority(v.compilerAuthority),c=v.executionCapsule,r=v.sourceBuildReceipt,q=v.evaluationAcquisition;
 if(v.source!==a.revision||v.image!==a.image||!c||!r||c.kind!=='ExecutionCapsule'||c.version!==1||r.kind!=='SourceBuildReceipt'||c.runtime?.runtime!=='go'||c.source?.commit!==v.source||r.revision!==v.source||r.image!==v.image)fail();
 if(typeof v.executionCapsuleJson!=='string'||Buffer.byteLength(v.executionCapsuleJson)>1048576)fail();
 let original;try{original=JSON.parse(v.executionCapsuleJson);}catch{fail();}
 if(JSON.stringify(original)!==v.executionCapsuleJson||!same(original,c))fail();
 const {digest,...body}=original;if(digest!=='sha256:'+createHash('sha256').update(JSON.stringify(body)).digest('hex')||c.sourceReceiptDigest!==sourceBuildReceiptIdentity(r)||!c.outputs?.some(o=>o.kind==='container-image'&&o.identity===v.image)||!same(c.outputs,r.executionCapsule?.outputs)||!same(c.materializations,r.executionCapsule?.materializations))fail();
 if(!q||!exact(q,['version','request','digest','receipt','summaryReceipts','nativeInventories'])||![2,3].includes(q.version)||q.request?.version!==q.version)fail();
 const {kind,version,...input}=q.request,normalized=normalizeGoEvaluationDemand({...input,...(version===3?{version:3}:{})});
 if(kind!=='GoEvaluationDemand'||normalized.digest!==q.digest||!same(normalized.request,q.request))fail();
 validateGoEvaluationDemandReceipts(normalized,{receipt:q.receipt,summaryReceipts:q.summaryReceipts});
 if(a.nominatedInstanceRoots!==undefined)validateGoNominatedInstanceRoots(a.nominatedInstanceRoots,a,q.request);
 // Optional: the complete repository input set of this exact build. Older
 // observations lack it and can never be inherited by another revision.
 if(v.buildInputs!==undefined){const b=validateBuildInputRecord(v.buildInputs);if(b.revision!==v.source||b.buildDigest!==a.dependencyInventory.buildDigest)fail();requireBuildInputSources(b,a.sourceDigests);}
 const i=validateCompilerEvidenceIdentity(v.nativeIdentity);
 if(i.version!==2||i.acquisition.image!==v.image||i.compilerFactsDigest!==a.inventoryDigest||i.dependencyInventoryDigest!==a.dependencyInventory.inventoryDigest||i.repositoryInventoryDigest!==a.repositoryEffects.inventoryDigest||i.compiler!==a.compiler||i.target!==a.target||i.revision!==a.revision||i.buildDigest!==a.dependencyInventory.buildDigest||i.sourceInventoryDigest!==q.request.sourceInventoryDigest||i.policies.evaluation?.policyDigest!==q.request.policyDigest)fail();
 const m=v.materialization;
 if(!exact(m,['purpose','applicationBuilt','applicationExecuted','evaluationDemandDigest','recipeDigest'])||m.purpose!=='go-native-evaluation'||m.applicationBuilt!==false||m.applicationExecuted!==false||m.evaluationDemandDigest!==q.digest||m.recipeDigest!==r.dockerfileDigest)fail();
 const sourceInventoryDigest='sha256:'+createHash('sha256').update(JSON.stringify(Object.entries(a.sourceDigests).sort(([a],[b])=>Buffer.compare(Buffer.from(a),Buffer.from(b))))).digest('hex');
 const s=q.request;
 if(s.sourceInventoryDigest!==sourceInventoryDigest||s.revision!==a.revision||s.compiler!==a.compiler||s.target!==a.target||s.buildDigest!==a.dependencyInventory.buildDigest||!exact(q.nativeInventories,['compiler','dependency','repository'])||q.nativeInventories.compiler!==a.inventoryDigest||q.nativeInventories.dependency!==a.dependencyInventory.inventoryDigest||q.nativeInventories.repository!==a.repositoryEffects.inventoryDigest)fail();
 if(!exact(v.cleanup,['kind','version','id','containerClosed','imageHoldReleased'])||!/^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/u.test(v.cleanup.id??'')||!exact(v.session,['kind','version','name','image','revision','engineId','command','network','readOnly','containerId'])||typeof v.session.engineId!=='string'||!v.session.engineId||! /^[a-f0-9]{64}$/u.test(v.session.containerId??'')||v.session?.version!==1||v.cleanup?.version!==1||v.session?.name!==`pw-assurance-go-evidence-${v.cleanup?.id}`||v.session?.kind!=='GoCompilerEvidenceSession'||v.session.image!==v.image||v.session.revision!==v.source||v.session.network!=='none'||v.session.readOnly!==true||!same(v.session.command,['/bin/sleep','90'])||v.cleanup?.kind!=='GoCompilerEvidenceCleanup'||v.cleanup.containerClosed!==true||v.cleanup.imageHoldReleased!==true)fail();
 return v;
}
export function createGoNativeEvaluationBinding(evidence,nativeIdentity){
 const e=validateGoNativeEvaluationObservation(evidence),p=validateGoNativeCompilerAuthority(e.compilerAuthority),i=nativeIdentity;
 if(!same(i,e.nativeIdentity)||i?.version!==2||i.revision!==p.revision||i.compiler!==p.compiler||i.target!==p.target||i.buildDigest!==p.dependencyInventory.buildDigest||i.compilerFactsDigest!==p.inventoryDigest||i.dependencyInventoryDigest!==p.dependencyInventory.inventoryDigest||i.repositoryInventoryDigest!==p.repositoryEffects.inventoryDigest||i.acquisition?.image!==p.image||i.sourceInventoryDigest!==e.evaluationAcquisition.request.sourceInventoryDigest||i.policies?.evaluation?.policyDigest!==e.evaluationAcquisition.request.policyDigest)fail();
 return {observationKind:'static-native-acquisition',nativeIdentity:i,baselineEvidenceDigest:assuranceDigest(e),baselineCompilerProjectionDigest:assuranceDigest(e.compilerAuthority),image:p.image,requestDigest:e.evaluationAcquisition.digest};
}
