import {createHash} from 'node:crypto';
import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';

export const goCompilerSourceFileLimits=Object.freeze({maxSourceBytes:4194304});
const fail=()=>{throw Error('Invalid compiler dependency source evidence');};
const hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/u.test(v);
const exact=(v,keys)=>v!==null&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const path=v=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=4096&&!v.startsWith('/')&&!/[\\\0\r\n]/u.test(v)&&v.split('/').every(p=>p!==''&&p!=='.'&&p!=='..');
const digest=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');

/** Content-only identity permits reuse across packages/builds. Membership is
 * established separately by the signed source-file unit and package inventory. */
export function createGoSourceBytes(bytes){
 if(!(bytes instanceof Uint8Array)||bytes.byteLength>goCompilerSourceFileLimits.maxSourceBytes)fail();
 return {kind:'GoSourceBytes',version:1,fileDigest:digest(bytes),encoding:'base64',data:Buffer.from(bytes).toString('base64')};
}
export function validateGoSourceBytes(value,expected){
 if(!exact(value,['kind','version','fileDigest','encoding','data'])||value.kind!=='GoSourceBytes'||value.version!==1||!hash(value.fileDigest)||value.encoding!=='base64'||typeof value.data!=='string'||value.data.length>Math.ceil(goCompilerSourceFileLimits.maxSourceBytes/3)*4)fail();
 const bytes=Buffer.from(value.data,'base64');
 if(bytes.length>goCompilerSourceFileLimits.maxSourceBytes||bytes.toString('base64')!==value.data||digest(bytes)!==value.fileDigest)fail();
 if(expected){validateGoCompilerSourceFile(expected);if(expected.fileDigest!==value.fileDigest||expected.bytes!==bytes.length||expected.payloadBytes!==Buffer.byteLength(canonicalAssuranceJson(value))||expected.sourceReference.adapterEvidenceDigest!==assuranceDigest(value))fail();}
 return bytes;
}
export function validateGoCompilerSourceFile(value,inventory){
 if(!exact(value,['kind','version','package','packageSourceDigest','path','fileDigest','bytes','payloadBytes','sourceReference'])||value.kind!=='GoCompilerSourceFile'||value.version!==1||!path(value.package)||!path(value.path)||!hash(value.packageSourceDigest)||!hash(value.fileDigest)||!Number.isSafeInteger(value.bytes)||value.bytes<0||value.bytes>goCompilerSourceFileLimits.maxSourceBytes||!Number.isSafeInteger(value.payloadBytes)||value.payloadBytes<1||value.payloadBytes>Math.ceil(goCompilerSourceFileLimits.maxSourceBytes/3)*4+512)fail();
 const ref=value.sourceReference;
 const encodedLength=Math.ceil(value.bytes/3)*4;
 const envelopeLength=Buffer.byteLength(canonicalAssuranceJson({kind:'GoSourceBytes',version:1,fileDigest:value.fileDigest,encoding:'base64',data:''}));
 if(value.payloadBytes!==envelopeLength+encodedLength)fail();
 if(!exact(ref,ref?.adapterEvidenceTransport===undefined?['adapterEvidenceDigest','adapterEvidenceStored']:['adapterEvidenceDigest','adapterEvidenceStored','adapterEvidenceTransport'])||!hash(ref.adapterEvidenceDigest)||ref.adapterEvidenceStored!==true||(value.payloadBytes>1048576)!==(ref.adapterEvidenceTransport!==undefined))fail();
 if(ref.adapterEvidenceTransport!==undefined&&(!exact(ref.adapterEvidenceTransport,['kind','manifestDigest'])||ref.adapterEvidenceTransport.kind!=='chunked-json-v1'||!hash(ref.adapterEvidenceTransport.manifestDigest)))fail();
 if(inventory){const matches=inventory.packages?.filter(p=>p.importPath===value.package);if(matches?.length!==1)fail();const pkg=matches[0];if(pkg.sourceDigest!==value.packageSourceDigest||pkg.files?.filter(f=>f.kind==='go'&&f.path===value.path&&f.digest===value.fileDigest).length!==1)fail();}
 return value;
}
export function goCompilerSourceFileKey(value){
 validateGoCompilerSourceFile(value);
 return goCompilerSourceFileIdentityKey(value);
}
/** Missing bytes still have a stable requested identity; this grants no source
 * authority and does not manufacture a storage reference for unavailable data. */
export function goCompilerSourceFileIdentityKey(value){
 if(!value||!path(value.package)||!path(value.path)||!hash(value.packageSourceDigest)||!hash(value.fileDigest))fail();
 return assuranceDigest(['source-file','dependency-effects',value.package,value.packageSourceDigest,value.path,value.fileDigest]);
}
