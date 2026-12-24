import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';

// This transport is deliberately byte-oriented. A page never claims partial
// compiler semantics: it is only an authenticated slice of one canonical
// projection. Consumers must reconstruct and validate the original projection
// before it can contribute any graph or proof authority.
// Page payload is base64 encoded inside a JSON evidence object. Keep raw bytes
// below 1 MiB so every page remains one independently sealed evidence object.
export const goCompilerProjectionPageLimits=Object.freeze({maxPageBytes:512*1024,maxPages:32,maxPayloadBytes:16*1024*1024});
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const fail=()=>{throw Error('Invalid paged Go compiler projection');};
const bytes=value=>Buffer.byteLength(canonicalAssuranceJson(value));

export function createGoCompilerProjectionPages(value){
 const raw=Buffer.from(canonicalAssuranceJson(value));
 if(raw.length<1||raw.length>goCompilerProjectionPageLimits.maxPayloadBytes)fail();
 const chunks=[];
 for(let offset=0;offset<raw.length;offset+=goCompilerProjectionPageLimits.maxPageBytes)chunks.push(raw.subarray(offset,Math.min(raw.length,offset+goCompilerProjectionPageLimits.maxPageBytes)));
 if(!chunks.length||chunks.length>goCompilerProjectionPageLimits.maxPages)fail();
 const pages=chunks.map((chunk,index)=>{
   const page={kind:'GoCompilerProjectionPage',version:1,index,bytes:chunk.length,digest:'sha256:'+awaitDigest(chunk),dataBase64:chunk.toString('base64')};
   return {...page,objectDigest:assuranceDigest(page)};
 });
 const body={kind:'GoCompilerProjectionPages',version:1,payloadDigest:assuranceDigest(value),payloadBytes:raw.length,pageBytes:goCompilerProjectionPageLimits.maxPageBytes,pages:pages.map(({index,bytes,digest,objectDigest})=>({index,bytes,digest,objectDigest}))};
 const manifest={...body,digest:assuranceDigest(body)};
 return {manifest,pages:pages.map(({objectDigest,...page})=>page)};
}

function awaitDigest(raw){
 // `assuranceDigest` hashes canonical JSON values; page bytes are raw UTF-8.
 // Encoding a buffer as base64 fixes its byte representation without allowing
 // platform text normalization.
 return assuranceDigest({encoding:'base64',data:raw.toString('base64')}).slice(7);
}

export function validateGoCompilerProjectionPages(manifest){
 if(!exact(manifest,['kind','version','payloadDigest','payloadBytes','pageBytes','pages','digest'])||manifest.kind!=='GoCompilerProjectionPages'||manifest.version!==1||!hash(manifest.payloadDigest)||!Number.isSafeInteger(manifest.payloadBytes)||manifest.payloadBytes<1||manifest.payloadBytes>goCompilerProjectionPageLimits.maxPayloadBytes||manifest.pageBytes!==goCompilerProjectionPageLimits.maxPageBytes||!Array.isArray(manifest.pages)||manifest.pages.length<1||manifest.pages.length>goCompilerProjectionPageLimits.maxPages||!hash(manifest.digest))fail();
 const {digest,...body}=manifest;if(digest!==assuranceDigest(body))fail();
 let total=0;
 for(const [index,page] of manifest.pages.entries()){
   if(!exact(page,['index','bytes','digest','objectDigest'])||page.index!==index||!Number.isSafeInteger(page.bytes)||page.bytes<1||page.bytes>manifest.pageBytes||!hash(page.digest)||!hash(page.objectDigest))fail();
   if(index<manifest.pages.length-1&&page.bytes!==manifest.pageBytes)fail(); total+=page.bytes;
 }
 if(total!==manifest.payloadBytes||Math.ceil(total/manifest.pageBytes)!==manifest.pages.length)fail();
 return manifest;
}

export function assembleGoCompilerProjectionPages(manifest,pages){
 manifest=validateGoCompilerProjectionPages(manifest);
 if(!Array.isArray(pages)||pages.length!==manifest.pages.length)fail();
 const chunks=[];
 for(const [index,page] of pages.entries()){
   const descriptor=manifest.pages[index];
   if(!exact(page,['kind','version','index','bytes','digest','dataBase64'])||page.kind!=='GoCompilerProjectionPage'||page.version!==1||page.index!==index||page.bytes!==descriptor.bytes||page.digest!==descriptor.digest||typeof page.dataBase64!=='string'||!hash(page.digest)||assuranceDigest(page)!==descriptor.objectDigest)fail();
   const raw=Buffer.from(page.dataBase64,'base64');
   if(raw.length!==page.bytes||'sha256:'+awaitDigest(raw)!==page.digest)fail();
   chunks.push(raw);
 }
 const raw=Buffer.concat(chunks);if(raw.length!==manifest.payloadBytes)fail();
 let value;try{value=JSON.parse(raw.toString('utf8'));}catch{fail();}
 if(canonicalAssuranceJson(value)!==raw.toString('utf8')||assuranceDigest(value)!==manifest.payloadDigest)fail();
 return value;
}
