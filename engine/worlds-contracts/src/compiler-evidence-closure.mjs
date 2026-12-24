import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
import {compilerSupplementLimits,validateCompilerEvidenceIdentity,validateCompilerEvidenceUnit,validateCompilerEvidenceSourceHeader,validateCompilerSupplementManifest} from './compiler-evidence-supplement.mjs';
const fail=()=>{throw Error('Invalid atomic compiler prerequisite closure');};
const exact=(x,ks)=>x!==null&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===ks.length&&ks.every(k=>Object.hasOwn(x,k));
const hash=x=>typeof x==='string'&&/^sha256:[a-f0-9]{64}$/.test(x),count=x=>Number.isSafeInteger(x)&&x>=0;
const bytes=x=>Buffer.byteLength(canonicalAssuranceJson(x)),same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const sorted=xs=>Array.isArray(xs)&&xs.every((x,i)=>hash(x)&&(i===0||xs[i-1]<x));
const family=x=>['evaluation','carrier','writer-authority'].includes(x),source=x=>['compiler','dependency-effects','repository-effects'].includes(x);
const withoutReference=({reference,...row})=>row;
export const compilerClosureLimits=Object.freeze({maxPages:32,maxUnits:8192,maxBytes:33554432});
export const compilerClosurePageMembershipDigest=units=>assuranceDigest(units.map(withoutReference));
export const compilerClosureHeadersDigest=headers=>assuranceDigest(headers.map(withoutReference));
function binding(b){
 if(!(b?.observationKind==='static-native-acquisition'?exact(b,['observationKind','nativeIdentity','baselineEvidenceDigest','baselineCompilerProjectionDigest','image','requestDigest']):exact(b,['nativeIdentity','baselineEvidenceDigest','baselineCompilerProjectionDigest','image','requestDigest','traceId','sessionId'])&&typeof b.traceId==='string'&&/^[a-f0-9]{32}$/.test(b.traceId)&&typeof b.sessionId==='string'&&b.sessionId&&Buffer.byteLength(b.sessionId)<=4096)||!['baselineEvidenceDigest','baselineCompilerProjectionDigest','image','requestDigest'].every(k=>hash(b[k])))fail();
 validateCompilerEvidenceIdentity(b.nativeIdentity);if(b.nativeIdentity.version!==2||b.nativeIdentity.acquisition.image!==b.image)fail();
}
function reference(r,digest,length){
 if(!exact(r,r?.adapterEvidenceTransport===undefined?['adapterEvidenceDigest','adapterEvidenceStored']:['adapterEvidenceDigest','adapterEvidenceStored','adapterEvidenceTransport'])||r.adapterEvidenceDigest!==digest||r.adapterEvidenceStored!==true||(length>1048576)!==(r.adapterEvidenceTransport!==undefined))fail();
 if(r.adapterEvidenceTransport!==undefined&&(!exact(r.adapterEvidenceTransport,['kind','manifestDigest'])||r.adapterEvidenceTransport.kind!=='chunked-json-v1'||!hash(r.adapterEvidenceTransport.manifestDigest)))fail();
}
export function validateCompilerClosureGroup(g,b){
 binding(b);if(!exact(g,['kind','version','bindingDigest','rootUnitKeys','unitCount','unitPayloadBytes','headersDigest','pages'])||g.kind!=='GoCompilerEvidenceClosureGroup'||g.version!==1||g.bindingDigest!==assuranceDigest(b)||!sorted(g.rootUnitKeys)||!g.rootUnitKeys.length||g.rootUnitKeys.length>32||!count(g.unitCount)||!g.unitCount||g.unitCount>compilerClosureLimits.maxUnits||!count(g.unitPayloadBytes)||g.unitPayloadBytes<1||g.unitPayloadBytes>compilerClosureLimits.maxBytes||!hash(g.headersDigest)||!Array.isArray(g.pages)||!g.pages.length||g.pages.length>32)fail();
 let units=0,payload=0;for(const [i,p]of g.pages.entries()){if(!exact(p,['index','unitCount','unitPayloadBytes','membershipDigest'])||p.index!==i||!count(p.unitCount)||!p.unitCount||p.unitCount>256||!count(p.unitPayloadBytes)||p.unitPayloadBytes<1||p.unitPayloadBytes>8388608||!hash(p.membershipDigest))fail();units+=p.unitCount;payload+=p.unitPayloadBytes;}
 if(units!==g.unitCount||payload!==g.unitPayloadBytes)fail();return g;
}
/** Page admission establishes bounded object membership, never positive effects. */
export function validateCompilerClosurePage(v){
 if(!exact(v,['kind','version','complete','binding','group','groupDigest','pageIndex','headers','units'])||v.kind!=='GoCompilerEvidenceClosurePage'||v.version!==1||v.complete!==false||bytes(v)>compilerSupplementLimits.maxManifestBytes)fail();
 const g=validateCompilerClosureGroup(v.group,v.binding);if(v.groupDigest!==assuranceDigest(g)||!count(v.pageIndex)||v.pageIndex>=g.pages.length||!Array.isArray(v.units)||v.units.length!==g.pages[v.pageIndex].unitCount||v.units.length>256||!Array.isArray(v.headers)||!v.headers.length||v.headers.length>6||compilerClosureHeadersDigest(v.headers)!==g.headersDigest)fail();
 let payload=0,previous='';const headers=new Map();
 for(const h of v.headers){const name=JSON.stringify([h.family,h.source]);if(!exact(h,['family','source','payloadDigest','payloadBytes','nativeUnitCount','eligibleUnitCount','admittedUnitCount','omittedEligibleUnitCount','reference'])||!family(h.family)||!source(h.source)||name<=previous||!hash(h.payloadDigest)||!count(h.payloadBytes)||!h.payloadBytes||h.payloadBytes>2097152||!['nativeUnitCount','eligibleUnitCount','admittedUnitCount','omittedEligibleUnitCount'].every(k=>count(h[k]))||h.nativeUnitCount<h.eligibleUnitCount||h.eligibleUnitCount!==h.admittedUnitCount+h.omittedEligibleUnitCount)fail();previous=name;reference(h.reference,h.payloadDigest,h.payloadBytes);headers.set(name,h);payload+=h.payloadBytes;}
 previous='';let unitBytes=0;for(const u of v.units){const policy=u.family==='carrier'?v.binding.nativeIdentity.policies.carrier?.version:u.family==='evaluation'?v.binding.nativeIdentity.policies.evaluation?.version:1;if(!exact(u,['unitKey','family','source','capabilityVersion','payloadDigest','payloadBytes','requires','reference'])||!hash(u.unitKey)||u.unitKey<=previous||!family(u.family)||!source(u.source)||u.capabilityVersion!==policy||!hash(u.payloadDigest)||!count(u.payloadBytes)||!u.payloadBytes||u.payloadBytes>2097152||!sorted(u.requires)||u.requires.length>256||u.requires.includes(u.unitKey)||!headers.has(JSON.stringify([u.family,u.source])))fail();previous=u.unitKey;reference(u.reference,u.payloadDigest,u.payloadBytes);unitBytes+=u.payloadBytes;}
 if(unitBytes!==g.pages[v.pageIndex].unitPayloadBytes||compilerClosurePageMembershipDigest(v.units)!==g.pages[v.pageIndex].membershipDigest||payload+unitBytes+bytes(v)>8388608||payload+g.unitPayloadBytes>compilerClosureLimits.maxBytes)fail();return v;
}
export function validateCompilerSupplementOrClosureManifest(v){return v?.kind==='GoCompilerEvidenceClosurePage'?validateCompilerClosurePage(v):validateCompilerSupplementManifest(v);}
const complete=new WeakMap();
const immutable=value=>{const pending=[value],seen=new WeakSet();while(pending.length){const x=pending.pop();if(!x||typeof x!=='object'||seen.has(x))continue;seen.add(x);pending.push(...Object.values(x));Object.freeze(x);}return value;};
/** Input batches have authenticated parent membership supplied by the caller.
 * This function independently checks every member and whole-group closure. */
function assemble(batches,retain){
 if(!Array.isArray(batches)||!batches.length||batches.length>32)fail();let group,bindingValue,headerRows;const pages=new Map(),objects=new Map(),headers=new Map(),digests=new Set();
 for(const batch of batches){const page=validateCompilerClosurePage(batch.manifest);if(group&&!same(group,page.group)||bindingValue&&!same(bindingValue,page.binding))fail();group=page.group;bindingValue=page.binding;headerRows??=page.headers;if(compilerClosureHeadersDigest(headerRows)!==compilerClosureHeadersDigest(page.headers))fail();
  if(!Array.isArray(batch.headers)||!Array.isArray(batch.units)||batch.headers.length!==page.headers.length||batch.units.length!==page.units.length)fail();
  const map=new Map();for(const object of [...batch.headers,...batch.units]){const digest=assuranceDigest(object);if(map.has(digest))fail();map.set(digest,object);}
  for(const [rows,isHeader]of [[page.headers,true],[page.units,false]])for(const row of rows){const object=map.get(row.payloadDigest);if(!object||bytes(object)!==row.payloadBytes||object.family!==row.family||object.source!==row.source)fail();
   if(isHeader){validateCompilerEvidenceSourceHeader(object,page.binding.nativeIdentity);if(object.nativeUnitCount!==row.nativeUnitCount)fail();const key=JSON.stringify([object.family,object.source]);if(headers.has(key)&&!same(headers.get(key),object))fail();headers.set(key,object);}
   else {validateCompilerEvidenceUnit(object,page.binding.nativeIdentity);if(object.unitKey!==row.unitKey||object.capabilityVersion!==row.capabilityVersion||!same(object.requires,row.requires))fail();if(objects.has(object.unitKey)&&!same(objects.get(object.unitKey),object))fail();objects.set(object.unitKey,object);}
   digests.add(row.payloadDigest);
  }
  const prior=pages.get(page.pageIndex);if(prior&&compilerClosurePageMembershipDigest(prior.units)!==compilerClosurePageMembershipDigest(page.units))fail();pages.set(page.pageIndex,page);digests.add(assuranceDigest(page));
 }
 const missingPages=group.pages.filter(p=>!pages.has(p.index)).map(p=>p.index);if(missingPages.length)return Object.freeze({status:'pending',groupDigest:assuranceDigest(group),missingPages:Object.freeze(missingPages),bindingDigest:group.bindingDigest,rootUnitKeys:Object.freeze([...group.rootUnitKeys])});
 if(objects.size!==group.unitCount||[...objects.values()].reduce((n,u)=>n+bytes(u),0)!==group.unitPayloadBytes)fail();
 if([...objects.values()].some(unit=>unit.family==='carrier')&&[...objects.values()].some(unit=>unit.family==='evaluation'))fail();
 for(const h of headerRows){const admitted=[...objects.values()].filter(u=>u.family===h.family&&u.source===h.source).length;if(h.admittedUnitCount!==admitted||!admitted&&!(h.family==='evaluation'&&h.source==='compiler'&&h.nativeUnitCount===0&&h.eligibleUnitCount===0&&h.omittedEligibleUnitCount===0&&[...objects.values()].some(u=>u.family==='evaluation'&&u.source!=='compiler')))fail();}
 const seen=new Set(),pending=[...group.rootUnitKeys];while(pending.length){const key=pending.pop();if(seen.has(key))continue;const u=objects.get(key);if(!u)fail();seen.add(key);pending.push(...u.requires);}if(seen.size!==objects.size)fail();
 const handle=Object.freeze({status:'complete',groupDigest:assuranceDigest(group)});if(retain)complete.set(handle,immutable(structuredClone({binding:bindingValue,group,headers:[...headers.values()],units:[...objects.values()],rootUnitKeys:group.rootUnitKeys,verifiedObjectDigests:[...digests].sort(),batches})));return handle;
}
export function assembleCompilerClosurePages(batches){return assemble(batches,true);}
export function completedCompilerClosure(handle){const value=complete.get(handle);if(!value)fail();return value;}
/** Semantic consumers call this before touching page values. Pending groups
 * must be retained by storage, never passed as an admitted semantic batch. */
export function assertCompleteCompilerClosureBatches(batches){
 const groups=new Map();for(const batch of batches){if(batch.manifest?.kind!=='GoCompilerEvidenceClosurePage')continue;const page=validateCompilerClosurePage(batch.manifest),xs=groups.get(page.groupDigest)??[];xs.push(batch);groups.set(page.groupDigest,xs);}
 for(const xs of groups.values())if(assemble(xs,false).status!=='complete')fail();return batches;
}

export function partitionCompilerClosureBatches(batches){
 if(!Array.isArray(batches)||batches.length>128)fail();const ordinary=[],groups=new Map(),closureGroups=[],pendingClosures=[];
 for(const batch of batches){if(batch.manifest?.kind!=='GoCompilerEvidenceClosurePage'){ordinary.push(batch);continue;}const page=validateCompilerClosurePage(batch.manifest),group=groups.get(page.groupDigest)??new Map(),old=group.get(page.pageIndex);if(old&&!same(old,batch))fail();group.set(page.pageIndex,batch);groups.set(page.groupDigest,group);}
 for(const pages of groups.values()){const value=assembleCompilerClosurePages([...pages.values()]);if(value.status==='complete')closureGroups.push(value);else pendingClosures.push(value);}
 return {batches:ordinary,closureGroups,pendingClosures};
}
