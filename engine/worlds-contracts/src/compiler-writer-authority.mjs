import {assuranceDigest} from './assurance-json.mjs';
const exact=(v,ks)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===ks.length&&ks.every(k=>Object.hasOwn(v,k));
const hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/.test(v);
const text=v=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=4096;
const count=v=>Number.isSafeInteger(v)&&v>=0;
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
const fail=()=>{throw Error('Invalid compiler writer acquisition authority');};
export const writerAuthorityKinds=Object.freeze(['GoCompilerOwnerAuthority','GoBindingShardAuthority','GoEffectRecordAuthority','GoEffectPackageAuthority','GoEffectRootAuthority']);
export function compilerWriterAuthorityKey(source,value){
 if(!writerAuthorityKinds.includes(value?.kind)||value.version!==1)fail();
 let id;
 if(value.kind==='GoCompilerOwnerAuthority')id=value.symbol?.id;
 else if(value.kind==='GoBindingShardAuthority')id=value.digest;
 else if(value.kind==='GoEffectRecordAuthority')id=value.ref;
 else if(value.kind==='GoEffectPackageAuthority')id=[value.domain,value.package?.importPath];
 else id=value.target;
 if(id===undefined)fail();
 return assuranceDigest(['writer-authority',source,value.kind,id]);
}
export function validateCompilerWriterAuthority(source,value){
 if(!writerAuthorityKinds.includes(value?.kind)||value.version!==1)fail();
 if(value.kind==='GoCompilerOwnerAuthority'){
  if(source!=='compiler'||!exact(value,['kind','version','symbol','fileDigest','calls','directAccesses','directAliases','directGaps','gaps'])||!object(value.symbol)||!text(value.symbol.id)||!hash(value.fileDigest)||!['calls','directAccesses','directAliases','directGaps','gaps'].every(k=>Array.isArray(value[k]))||value.calls.some(v=>v.owner!==value.symbol.id)||value.directAccesses.some(v=>v.owner!==value.symbol.id)||value.directAliases.some(v=>v.owner!==value.symbol.id)||value.directGaps.some(v=>v.owner!==value.symbol.id)||value.gaps.some(v=>v.owner!==value.symbol.id))fail();
 }else if(value.kind==='GoBindingShardAuthority'){
  if(source!=='compiler'||!exact(value,['kind','version','owner','digest','json'])||!text(value.owner)||!hash(value.digest)||typeof value.json!=='string'||Buffer.byteLength(value.json)>262144)fail();
 }else if(value.kind==='GoEffectRecordAuthority'){
  if(source==='compiler'||!exact(value,['kind','version','ref','record'])||!object(value.ref)||value.ref.authority!==source||!object(value.record)||value.ref.function!==value.record.id)fail();
 }else if(value.kind==='GoEffectPackageAuthority'){
  if(source==='compiler'||!exact(value,['kind','version','domain','package','archive'])||!['repository','dependency'].includes(value.domain)||!object(value.package)||!text(value.package.importPath)||value.archive!==null&&(!object(value.archive)||value.archive.importPath!==value.package.importPath))fail();
 }else if(source!=='repository-effects'||!exact(value,['kind','version','target','ref'])||!text(value.target)||!object(value.ref)||value.target!==value.ref.function)fail();
 return value;
}
export function validateGoNativeAcquisitionReceipt(value,identity){
 if(!exact(value,['kind','version','image','compilerFactsDigest','dependencyInventoryDigest','repositoryInventoryDigest','capabilities','dependencyPolicy','repositoryPolicy'])||value.kind!=='GoNativeAcquisitionReceipt'||value.version!==1||!hash(value.image)||!['compilerFactsDigest','dependencyInventoryDigest','repositoryInventoryDigest'].every(k=>value[k]===identity[k])||assuranceDigest(value.capabilities)!==assuranceDigest(identity.policies))fail();
 const d=value.dependencyPolicy,r=value.repositoryPolicy;
 if(!exact(d,['version','policy','policyDigest'])||d.version!==3||d.policy!=='go-input-effects-v3'||!hash(d.policyDigest)||!exact(r,['version','policy','policyDigest','adapterDigest'])||r.version!==1||r.policy!=='go-repository-effects-v1'||!hash(r.policyDigest)||!hash(r.adapterDigest))fail();
 return value;
}
export function validateCompilerWriterHeader(source,header){
 if(!exact(header,['kind','version','source','nativeHeader','counts'])||header.kind!=='GoWriterAuthorityHeader'||header.version!==1||header.source!==source||!object(header.nativeHeader)||!exact(header.counts,['owners','shards','effects','packages','rootRefs'])||!Object.values(header.counts).every(count))fail();
 const c=header.counts;
 if(Object.values(c).reduce((n,v)=>n+v,0)>8388608)fail();
 return header;
}
