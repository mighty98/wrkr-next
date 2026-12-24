import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
import {validateCompilerWriterHeader} from './compiler-writer-authority.mjs';
const exact=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const hash=v=>typeof v==='string'&&/^sha256:[a-f0-9]{64}$/.test(v);
const owner=v=>typeof v==='string'&&v.length>0&&Buffer.byteLength(v)<=2048&&!/[\x00\r\n]/u.test(v);
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const fail=()=>{throw Error('Invalid authenticated compiler owner directory');};
export const compilerOwnerDirectoryLimits=Object.freeze({pageSize:32,maxPagesPerAcquisition:256,maxAcquisitionBytes:2097152});
export function validateGoCompilerOwnerDirectoryHeader(value,identity){
 if(!exact(value,['kind','version','compilerFactsDigest','totalOwners','pageSize','pageCount','directoryDigest','compilerHeader'])||value.kind!=='GoCompilerOwnerDirectory'||value.version!==1||!hash(value.compilerFactsDigest)||identity&&value.compilerFactsDigest!==identity.compilerFactsDigest||!integer(value.totalOwners)||value.totalOwners>8388608||value.pageSize!==32||value.pageCount!==Math.ceil(value.totalOwners/32)||!hash(value.directoryDigest))fail();
 const header=validateCompilerWriterHeader('compiler',value.compilerHeader);
 if(header.counts.owners!==value.totalOwners||header.nativeHeader.kind!=='GoCompilerSourceFacts'||header.nativeHeader.version!==4||identity&&(header.nativeHeader.compiler!==identity.compiler||header.nativeHeader.target!==identity.target||canonicalAssuranceJson(header.nativeHeader.sourceCoordinates)!==canonicalAssuranceJson(identity.sourceCoordinates)))fail();
 return value;
}
export function validateGoCompilerOwnerDirectoryPage(value,header){
 if(!exact(value,['kind','version','directoryDigest','totalOwners','offset','owners'])||value.kind!=='GoCompilerOwnerDirectoryPage'||value.version!==1||!hash(value.directoryDigest)||!integer(value.totalOwners)||value.totalOwners>8388608||!integer(value.offset)||value.offset%32!==0||value.offset>=value.totalOwners||!Array.isArray(value.owners)||value.owners.length!==Math.min(32,value.totalOwners-value.offset)||value.owners.some((id,i)=>!owner(id)||i>0&&compare(value.owners[i-1],id)>=0))fail();
 if(header&&(value.directoryDigest!==header.directoryDigest||value.totalOwners!==header.totalOwners))fail();return value;
}
export function compilerOwnerDirectoryKey(value){validateGoCompilerOwnerDirectoryPage(value);return assuranceDigest(['writer-directory','compiler',value.directoryDigest,value.offset]);}
/** Only exact raw-native acquisition callers may publish this derived catalog.
 * ID enumeration supplies scheduling membership, never writes or absence. */
export function deriveGoCompilerOwnerDirectory(facts,compilerHeader,compilerFactsDigest){
 if(facts?.version!==4||!Array.isArray(facts.symbols))fail();
 const owners=facts.symbols.map(symbol=>symbol.id).sort(compare);if(owners.some((id,i)=>!owner(id)||i>0&&owners[i-1]===id))fail();
 const header=validateGoCompilerOwnerDirectoryHeader({kind:'GoCompilerOwnerDirectory',version:1,compilerFactsDigest,totalOwners:owners.length,pageSize:32,pageCount:Math.ceil(owners.length/32),directoryDigest:assuranceDigest(owners),compilerHeader});
 const pages=[];for(let offset=0;offset<owners.length;offset+=32)pages.push(validateGoCompilerOwnerDirectoryPage({kind:'GoCompilerOwnerDirectoryPage',version:1,directoryDigest:header.directoryDigest,totalOwners:owners.length,offset,owners:owners.slice(offset,offset+32)},header));
 return {header,pages};
}
