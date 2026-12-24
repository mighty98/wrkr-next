import {validateGoCompilerSourceFile,goCompilerSourceFileKey} from './go-compiler-source-file.mjs';
import {createGoNativeEvaluationBinding} from './go-native-evaluation-observation.mjs';
import {compilerOwnerDirectoryKey,validateGoCompilerOwnerDirectoryHeader} from './compiler-owner-directory.mjs';
import {compilerWriterAuthorityKey,validateCompilerWriterAuthority,validateGoNativeAcquisitionReceipt,validateCompilerWriterHeader} from './compiler-writer-authority.mjs';
import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';

export const compilerSupplementLimits=Object.freeze({maxRoots:32,maxUnits:256,maxManifestBytes:65536,maxUnitBytes:2097152,maxBatchBytes:8388608});
const hash=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x);
const text=x=>typeof x==='string'&&x.length>0&&Buffer.byteLength(x)<=4096;
const exact=(x,keys)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k));
const count=x=>Number.isSafeInteger(x)&&x>=0;
const bytes=x=>Buffer.byteLength(canonicalAssuranceJson(x));
const fail=()=>{throw Error('Invalid bounded compiler evidence supplement');};
const ordered=xs=>Array.isArray(xs)&&xs.every((x,i)=>hash(x)&&(i===0||xs[i-1]<x));
/** Stable typed unit identity; payload authority is still checked by family readers. */
export function compilerEvidenceUnitKey(family,source,value){
 if(!value||typeof value!=='object'||!['evaluation','carrier','writer-authority','writer-directory','argument-copy','source-file'].includes(family)||!['compiler','dependency-effects','repository-effects'].includes(source))fail();
 if(family==='source-file'){if(source!=='dependency-effects')fail();return goCompilerSourceFileKey(value);}
 if(family==='argument-copy'){if(source!=='compiler')fail();validateGoArgumentCopyWitness(value);return goArgumentCopyUnitKey(value,value.actualIndex);}
 if(family==='writer-directory'){if(source!=='compiler')fail();return compilerOwnerDirectoryKey(value);}
 if(family==='writer-authority'){validateCompilerWriterAuthority(source,value);return compilerWriterAuthorityKey(source,value);}
 const identity=family==='evaluation'?(source==='compiler'?[value.call,value.actualIndex]:value.ref):JSON.stringify([value.ref?.domain??'repository',value.ref?.authority??'compiler',value.owner]);
 if(family==='evaluation'&&(source==='compiler'?(!value.call||!count(value.actualIndex)):!value.ref)||family==='carrier'&&typeof value.owner!=='string')fail();
 return assuranceDigest([family,source,identity]);
}
export function validateCompilerEvidenceIdentity(value){
 if(!exact(value,['kind','version','revision','compiler','target','buildIdentityScope','buildDigest','sourceInventoryDigest','sourceCoordinates','compilerFactsDigest','dependencyInventoryDigest','repositoryInventoryDigest','policies',...(value?.version===2?['acquisition']:[])])||value.kind!=='GoCompilerEvidenceIdentity'||![1,2].includes(value.version)||value.buildIdentityScope!=='complete-original-source-build-v2'||!text(value.compiler)||!text(value.target)||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(value.revision)||!['buildDigest','sourceInventoryDigest','compilerFactsDigest','dependencyInventoryDigest','repositoryInventoryDigest'].every(k=>hash(value[k])))fail();
 if(!exact(value.sourceCoordinates,['kind','version','scope'])||value.sourceCoordinates.kind!=='GoSourceCoordinates'||value.sourceCoordinates.version!==1||value.sourceCoordinates.scope!=='physical-file-utf8-v1'||!exact(value.policies,['evaluation','carrier']))fail();
 for(const family of ['evaluation','carrier']){const p=value.policies[family];if(p!==null&&(!exact(p,['version','policyDigest'])||!hash(p.policyDigest)||!(family==='evaluation'?[1,2,3,4,5]:[1,2,3,4,5,6,7,8]).includes(p.version)))fail();}
 if(value.version===2)validateGoNativeAcquisitionReceipt(value.acquisition,value);
 return value;
}
const versionFor=(identity,family,source)=>['writer-authority','writer-directory','argument-copy','source-file'].includes(family)?(identity.version===2?1:undefined):family==='evaluation'&&identity.policies.evaluation?.version>=4&&source!=='compiler'?3:identity.policies[family]?.version;
export function validateCompilerEvidenceUnit(value,identity){
 validateCompilerEvidenceIdentity(identity);
 if(!exact(value,['kind','version','nativeIdentityDigest','family','source','capabilityVersion','unitKey','requires','value'])||value.kind!=='GoCompilerEvidenceUnit'||value.version!==1||value.nativeIdentityDigest!==assuranceDigest(identity)||!['evaluation','carrier','writer-authority','writer-directory','argument-copy','source-file'].includes(value.family)||!['compiler','dependency-effects','repository-effects'].includes(value.source)||!hash(value.unitKey)||!ordered(value.requires)||value.requires.length>compilerSupplementLimits.maxUnits||value.requires.includes(value.unitKey)||!value.value||typeof value.value!=='object'||Array.isArray(value.value)||bytes(value)>compilerSupplementLimits.maxUnitBytes)fail();
 if(versionFor(identity,value.family,value.source)!==value.capabilityVersion||value.unitKey!==compilerEvidenceUnitKey(value.family,value.source,value.value))fail();
 // Family/source validation belongs to the existing native/Resolve validators.
 // This envelope establishes membership and bounds, never typed proof itself.
 return value;
}
export function validateCompilerEvidenceSourceHeader(value,identity){
 validateCompilerEvidenceIdentity(identity);
 if(!exact(value,['kind','version','nativeIdentityDigest','family','source','capabilityVersion','nativeUnitCount','header'])||value.kind!=='GoCompilerEvidenceSourceHeader'||value.version!==1||value.nativeIdentityDigest!==assuranceDigest(identity)||!['evaluation','carrier','writer-authority','writer-directory','argument-copy','source-file'].includes(value.family)||!['compiler','dependency-effects','repository-effects'].includes(value.source)||value.capabilityVersion!==versionFor(identity,value.family,value.source)||!count(value.nativeUnitCount)||value.nativeUnitCount>(['writer-authority','writer-directory'].includes(value.family)?8388608:value.family==='carrier'?256:value.source==='compiler'?8192:2048)||!value.header||typeof value.header!=='object'||Array.isArray(value.header)||(!['writer-authority','writer-directory','argument-copy','source-file'].includes(value.family)&&(value.header.policyDigest!==identity.policies[value.family]?.policyDigest||value.header.version!==value.capabilityVersion))||['expressions','summaries','units'].some(key=>Object.hasOwn(value.header,key))||bytes(value)>compilerSupplementLimits.maxUnitBytes)fail();
 if(value.family==='source-file'){if(value.source!=='dependency-effects'||!exact(value.header,['kind','version'])||value.header.kind!=='GoCompilerSourceFiles'||value.header.version!==1)fail();}
 if(value.family==='writer-directory'){if(value.source!=='compiler'||value.nativeUnitCount!==value.header.pageCount)fail();validateGoCompilerOwnerDirectoryHeader(value.header,identity);}
 if(value.family==='argument-copy'){if(value.source!=='compiler')fail();validateGoArgumentCopySourceHeader(value.header,value.nativeUnitCount);}
 if(value.family==='writer-authority')validateCompilerWriterHeader(value.source,value.header);
 return value;
}
export function validateCompilerSupplementManifest(value){
 if(!exact(value,['kind','version','complete','binding','limits','request','headers','units','outcomes'])||value.kind!=='GoCompilerEvidenceSupplement'||![1,2,3,4].includes(value.version)||(value.version>=3?value.binding?.nativeIdentity?.version!==2:value.version!==value.binding?.nativeIdentity?.version)||value.complete!==false||canonicalAssuranceJson(value.limits)!==canonicalAssuranceJson(compilerSupplementLimits)||bytes(value)>compilerSupplementLimits.maxManifestBytes)fail();
 const b=value.binding,staticNative=b?.observationKind==='static-native-acquisition';if(!(staticNative?exact(b,['observationKind','nativeIdentity','baselineEvidenceDigest','baselineCompilerProjectionDigest','image','requestDigest'])&&b.nativeIdentity?.version===2:exact(b,['nativeIdentity','baselineEvidenceDigest','baselineCompilerProjectionDigest','image','requestDigest','traceId','sessionId'])&&/^[a-f0-9]{32}$/.test(b.traceId)&&text(b.sessionId))||!['baselineEvidenceDigest','baselineCompilerProjectionDigest','image','requestDigest'].every(k=>hash(b[k])))fail();validateCompilerEvidenceIdentity(b.nativeIdentity);
 const r=value.request;if(!exact(r,['kind','version','nativeIdentityDigest','unitKeys','digest'])||r.kind!=='GoCompilerSupplementDemand'||r.version!==1||r.nativeIdentityDigest!==assuranceDigest(b.nativeIdentity)||!ordered(r.unitKeys)||r.unitKeys.length>compilerSupplementLimits.maxRoots||!r.unitKeys.length)fail();const{digest,...body}=r;if(digest!==assuranceDigest(body))fail();
 if(!Array.isArray(value.headers)||value.headers.length>(value.version===4?7:6)||!Array.isArray(value.units)||value.units.length>compilerSupplementLimits.maxUnits||!Array.isArray(value.outcomes)||value.outcomes.length!==r.unitKeys.length)fail();
 if(value.version<3&&[...value.headers,...value.units].some(row=>row.family==='argument-copy'))fail();
 if(value.version!==4&&[...value.headers,...value.units].some(row=>row.family==='source-file'))fail();
 const members=new Map();let payloadBytes=0,prior='';
 for(const u of value.units){if(!exact(u,['unitKey','family','source','capabilityVersion','payloadDigest','payloadBytes','requires','reference'])||!['evaluation','carrier','writer-authority','writer-directory','argument-copy','source-file'].includes(u.family)||!['compiler','dependency-effects','repository-effects'].includes(u.source)||u.capabilityVersion!==versionFor(b.nativeIdentity,u.family,u.source)||!hash(u.unitKey)||u.unitKey<=prior||!hash(u.payloadDigest)||!count(u.payloadBytes)||u.payloadBytes<1||u.payloadBytes>compilerSupplementLimits.maxUnitBytes||!ordered(u.requires)||u.requires.length>compilerSupplementLimits.maxUnits||u.requires.includes(u.unitKey))fail();prior=u.unitKey;
  const ref=u.reference;if(!exact(ref,ref?.adapterEvidenceTransport===undefined?['adapterEvidenceDigest','adapterEvidenceStored']:['adapterEvidenceDigest','adapterEvidenceStored','adapterEvidenceTransport'])||ref.adapterEvidenceDigest!==u.payloadDigest||ref.adapterEvidenceStored!==true)fail();
  if((u.payloadBytes>1048576)!==(ref.adapterEvidenceTransport!==undefined))fail();
  if(ref.adapterEvidenceTransport!==undefined&&(!exact(ref.adapterEvidenceTransport,['kind','manifestDigest'])||ref.adapterEvidenceTransport.kind!=='chunked-json-v1'||!hash(ref.adapterEvidenceTransport.manifestDigest)))fail();
  members.set(u.unitKey,u);payloadBytes+=u.payloadBytes;
 }
 const sources=new Map();let priorHeader='';
 for(const h of value.headers){const name=JSON.stringify([h.family,h.source]);if(!exact(h,['family','source','payloadDigest','payloadBytes','nativeUnitCount','eligibleUnitCount','admittedUnitCount','omittedEligibleUnitCount','reference'])||name<=priorHeader||!['evaluation','carrier','writer-authority','writer-directory','argument-copy','source-file'].includes(h.family)||!['compiler','dependency-effects','repository-effects'].includes(h.source)||!hash(h.payloadDigest)||!count(h.payloadBytes)||h.payloadBytes<1||h.payloadBytes>compilerSupplementLimits.maxUnitBytes||!['nativeUnitCount','eligibleUnitCount','admittedUnitCount','omittedEligibleUnitCount'].every(k=>count(h[k]))||h.nativeUnitCount<h.eligibleUnitCount||h.eligibleUnitCount!==h.admittedUnitCount+h.omittedEligibleUnitCount||h.admittedUnitCount!==value.units.filter(u=>u.family===h.family&&u.source===h.source).length||h.admittedUnitCount===0&&!(h.family==='evaluation'&&h.source==='compiler'&&h.nativeUnitCount===0&&h.eligibleUnitCount===0&&h.omittedEligibleUnitCount===0&&value.units.some(unit=>unit.family==='evaluation'&&unit.source!=='compiler')))fail();priorHeader=name;
 const ref=h.reference;if(!exact(ref,ref?.adapterEvidenceTransport===undefined?['adapterEvidenceDigest','adapterEvidenceStored']:['adapterEvidenceDigest','adapterEvidenceStored','adapterEvidenceTransport'])||ref.adapterEvidenceDigest!==h.payloadDigest||ref.adapterEvidenceStored!==true||(h.payloadBytes>1048576)!==(ref.adapterEvidenceTransport!==undefined))fail();if(ref.adapterEvidenceTransport!==undefined&&(!exact(ref.adapterEvidenceTransport,['kind','manifestDigest'])||ref.adapterEvidenceTransport.kind!=='chunked-json-v1'||!hash(ref.adapterEvidenceTransport.manifestDigest)))fail();sources.set(name,h);payloadBytes+=h.payloadBytes;
 }
 if(value.units.some(u=>!sources.has(JSON.stringify([u.family,u.source]))))fail();
 if(payloadBytes+bytes(value)>compilerSupplementLimits.maxBatchBytes)fail();
 const needed=new Set(),pending=[];
 for(let i=0;i<value.outcomes.length;i++){const o=value.outcomes[i];if(!exact(o,['unitKey','status'])||o.unitKey!==r.unitKeys[i]||!['admitted','native-unavailable','authority-unavailable','byte-budget','closure-bound'].includes(o.status))fail();if(o.status==='admitted'){if(!members.has(o.unitKey))fail();pending.push(o.unitKey);}}
 while(pending.length){const k=pending.pop();if(needed.has(k))continue;needed.add(k);const unit=members.get(k);if(!unit)fail();pending.push(...unit.requires);}
 if(needed.size!==members.size)fail();
 return value;
}

/** Join metadata to the unchanged baseline object. This is binding admission,
 * not the compiler/source verifier and not a replacement for signed membership. */
export function createCompilerSupplementBaselineValidator(baselineEvidence){
 if(baselineEvidence?.kind==='GoNativeEvaluationObservation'){
  const snapshot=JSON.parse(canonicalAssuranceJson(baselineEvidence));
  return binding=>{validateCompilerEvidenceIdentity(binding?.nativeIdentity);const expected=createGoNativeEvaluationBinding(snapshot,binding.nativeIdentity);if(canonicalAssuranceJson(binding)!==canonicalAssuranceJson(expected))fail();return binding;};
 }
 const e=baselineEvidence,p=e?.compilerCalls,t=e?.sourceTrace;
 if(!p||!t)fail();
 const nativeIdentity={kind:'GoCompilerEvidenceIdentity',version:1,revision:p.revision,compiler:p.compiler,target:p.dependencyInventory?.target,
  buildIdentityScope:p.dependencyInventory?.buildIdentityScope,buildDigest:p.dependencyInventory?.buildDigest,sourceInventoryDigest:t.sourceInventoryDigest,
  sourceCoordinates:p.sourceCoordinates,compilerFactsDigest:p.inventoryDigest,dependencyInventoryDigest:p.dependencyInventory?.inventoryDigest,repositoryInventoryDigest:p.repositoryEffects?.inventoryDigest,
  policies:{evaluation:p.evaluationProvenance?{version:p.evaluationProvenance.version,policyDigest:p.evaluationProvenance.policyDigest}:null,carrier:p.carrierFlow?{version:p.carrierFlow.version,policyDigest:p.carrierFlow.policyDigest}:null}};
 validateCompilerEvidenceIdentity(nativeIdentity);
 const expected={nativeIdentity,baselineEvidenceDigest:assuranceDigest(e),baselineCompilerProjectionDigest:assuranceDigest(p),image:p.image,requestDigest:p.requestDigest,traceId:p.traceId,sessionId:p.sessionId};
 for(const field of ['image','requestDigest','traceId','sessionId'])if(expected[field]!==t[field])fail();
 if(e.source!==p.revision||t.revision!==p.revision||e.session?.revision!==p.revision||e.session?.image!==p.image||e.session?.id!==p.sessionId||e.traceId!==p.traceId)fail();
 // Snapshot scalars/digests once. A later mutation of the caller's evidence
 // cannot alter the binding admitted by this request-scoped validator.
 const canonicalExpected=canonicalAssuranceJson(expected);
 return binding=>{
  validateCompilerEvidenceIdentity(binding?.nativeIdentity);
  if(binding.nativeIdentity.version===1){if(canonicalAssuranceJson(binding)!==canonicalExpected)fail();return binding;}
  // V2 is admitted only through signed parent membership by the transport
  // caller. A missing inline optional family cannot refute its acquired native
  // header, but every available inline policy must still match exactly.
  const next=JSON.parse(canonicalAssuranceJson(binding)),claimed=next.nativeIdentity,receipt=claimed.acquisition;
  if(receipt.image!==expected.image||receipt.dependencyPolicy.policyDigest!==p.dependencyInventory.effects.policyDigest||receipt.repositoryPolicy.policyDigest!==p.repositoryEffects.policyDigest||receipt.repositoryPolicy.adapterDigest!==p.repositoryEffects.adapterDigest)fail();
  for(const family of ['evaluation','carrier'])if(nativeIdentity.policies[family]!==null&&canonicalAssuranceJson(nativeIdentity.policies[family])!==canonicalAssuranceJson(claimed.policies[family]))fail();
  claimed.version=1;delete claimed.acquisition;claimed.policies=nativeIdentity.policies;
  if(canonicalAssuranceJson(next)!==canonicalExpected)fail();return binding;
 };
}
export function validateCompilerSupplementBaselineBinding(binding,baselineEvidence){
 return createCompilerSupplementBaselineValidator(baselineEvidence)(binding);
}

export {compilerWriterAuthorityKey} from './compiler-writer-authority.mjs';

export {compilerOwnerDirectoryKey,validateGoCompilerOwnerDirectoryPage,validateGoCompilerOwnerDirectoryHeader,compilerOwnerDirectoryLimits} from './compiler-owner-directory.mjs';

/** Argument-copy metadata is meaningful only after signed native acquisition and
 * exact source/typed-site admission. It attests copying, never callee purity. */
export function validateGoArgumentCopyWitness(value){
 const kinds=['bool','int','int8','int16','int32','int64','uint','uint8','uint16','uint32','uint64','uintptr','float32','float64','complex64','complex128','string'];
 if(!exact(value,['owner','path','target','startOffset','endOffset','actualIndex','type','basicKind','evaluation'])||!['owner','path','target','type'].every(k=>text(value[k]))||Buffer.byteLength(value.type)>2048||!count(value.startOffset)||!count(value.endOffset)||value.endOffset<=value.startOffset||!count(value.actualIndex)||value.actualIndex>=64||!kinds.includes(value.basicKind)||!['constant','runtime'].includes(value.evaluation)||value.type==='unsafe.Pointer')fail();
 const builtin=new Map(kinds.map(k=>[k,k]).concat([['byte','uint8'],['rune','int32']]));
 if(builtin.has(value.type)&&builtin.get(value.type)!==value.basicKind)fail();
 return value;
}
export function validateGoArgumentCopySourceHeader(value,nativeUnitCount){
 if(!exact(value,['kind','version','imageCapability','native'])||value.kind!=='GoArgumentCopySourceHeader'||value.version!==1||value.imageCapability!=='1')fail();
 const n=value.native;
 if(!exact(n,['kind','version','scope','complete','limits','omittedWitnessCount','truncated'])||n.kind!=='GoArgumentCopies'||n.version!==1||n.scope!=='typed-basic-parameter-value-copy-v1'||n.complete!==false||!exact(n.limits,['maxWitnesses','maxBytes'])||n.limits.maxWitnesses!==8192||n.limits.maxBytes!==2097152||!count(n.omittedWitnessCount)||n.truncated!==(n.omittedWitnessCount>0)||!count(nativeUnitCount)||nativeUnitCount>8192)fail();
 return value;
}

/** Advisory key derivation from an existing typed call site; no native witness
 * or positive copy authority is manufactured by requesting this key. */
export function goArgumentCopyUnitKey(site,actualIndex){
 if(!site||!['owner','path','target'].every(k=>text(site[k]))||!count(site.startOffset)||!count(site.endOffset)||site.endOffset<=site.startOffset||!count(actualIndex)||actualIndex>=64)fail();
 return assuranceDigest(['argument-copy','compiler',JSON.stringify([site.owner,site.path,site.target,site.startOffset,site.endOffset,actualIndex])]);
}

/** Reconstruct only the delivered evaluation view. Callers must authenticate
 * source headers and units first; absent headers mean unavailable evidence,
 * never an empty/no-effect function. This does not mutate the sealed baseline. */
export function createGoEvaluationSupplementView({base,identity,sources,expressions,summaries,additionalEligibleUnitKeys=[]}){
 validateCompilerEvidenceIdentity(identity);
 const policy=identity.policies.evaluation;if(!policy||!Array.isArray(sources)||sources.length>3||!Array.isArray(expressions)||!Array.isArray(summaries))fail();
 const rows=new Map();
 for(const row of sources){const object=validateCompilerEvidenceSourceHeader(row.object,identity);if(object.family!=='evaluation'||rows.has(object.source)||!count(row.eligibleUnitCount)||row.eligibleUnitCount>object.nativeUnitCount)fail();rows.set(object.source,row);}
 const additions=new Set(additionalEligibleUnitKeys);if(!Array.isArray(additionalEligibleUnitKeys)||additions.size!==additionalEligibleUnitKeys.length||additions.size>expressions.length+summaries.length||additions.size&&(!base||identity.version!==2))fail();
 const addedCounts=new Map([['compiler',0],['dependency-effects',0],['repository-effects',0]]),found=new Set();
 const priorKeys=new Set(base?[...base.expressions.map(e=>compilerEvidenceUnitKey('evaluation','compiler',e)),...base.summaries.map(s=>compilerEvidenceUnitKey('evaluation',s.ref.authority,s))]:[]);
 for(const [source,value]of [...expressions.map(value=>['compiler',value]),...summaries.map(value=>[value.ref.authority,value])]){const key=compilerEvidenceUnitKey('evaluation',source,value);if(additions.has(key)){if(priorKeys.has(key))fail();found.add(key);addedCounts.set(source,addedCounts.get(source)+1);}}
 if(found.size!==additions.size)fail();
 let view;
 if(base){if(base.version!==policy.version||base.policyDigest!==policy.policyDigest)fail();view=JSON.parse(canonicalAssuranceJson(base));}
 else{
  const caller=rows.get('compiler');if(!caller)fail();const h=caller.object.header;
  view={kind:'GoEvaluationProjection',version:policy.version,scope:'typed-evaluation-provenance-v1',complete:false,policyDigest:policy.policyDigest,compilerFactsDigest:identity.compilerFactsDigest,dependencyInventoryDigest:identity.dependencyInventoryDigest,repositoryInventoryDigest:identity.repositoryInventoryDigest,limits:h.limits,expressions:[],summaries:[],nativeExpressionCount:caller.object.nativeUnitCount,nativeOmittedExpressionCount:h.omittedExpressionCount,omittedSelectedExpressionCount:caller.eligibleUnitCount,callerWork:h.work,functionSources:['dependency-effects','repository-effects'].map(authority=>{const row=rows.get(authority);return{authority,available:!!row,nativeSummaryCount:row?.object.nativeUnitCount??0,nativeOmittedSummaryCount:row?.object.header.omittedSummaryCount??0,omittedSelectedSummaryCount:row?.eligibleUnitCount??0,work:row?.object.header.work??null};})};
 }
 view.expressions=expressions;view.summaries=summaries;
 view.omittedSelectedExpressionCount=(base?base.expressions.length+base.omittedSelectedExpressionCount+addedCounts.get('compiler'):rows.get('compiler').eligibleUnitCount)-expressions.length;
 for(const source of view.functionSources){const original=base?.functionSources.find(s=>s.authority===source.authority);source.omittedSelectedSummaryCount=(original?base.summaries.filter(s=>s.ref.authority===source.authority).length+original.omittedSelectedSummaryCount+addedCounts.get(source.authority):rows.get(source.authority)?.eligibleUnitCount??0)-summaries.filter(s=>s.ref.authority===source.authority).length;}
 const selectedCount=view.expressions.length+view.omittedSelectedExpressionCount;if(selectedCount>view.nativeExpressionCount||rows.has('compiler')&&selectedCount>rows.get('compiler').eligibleUnitCount)fail();
 for(const source of view.functionSources){const count=summaries.filter(s=>s.ref.authority===source.authority).length+source.omittedSelectedSummaryCount;if(count>source.nativeSummaryCount||rows.has(source.authority)&&count>rows.get(source.authority).eligibleUnitCount)fail();}
 if(view.omittedSelectedExpressionCount<0||view.functionSources.some(s=>s.omittedSelectedSummaryCount<0))fail();
 return view;
}
