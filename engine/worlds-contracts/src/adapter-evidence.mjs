import { createHash } from 'node:crypto';
import { assuranceDigest, canonicalAssuranceJson } from './assurance-json.mjs';

export const adapterEvidenceLimits=Object.freeze({objectBytes:1024*1024,payloadBytes:16*1024*1024,chunkBytes:512*1024,maxChunks:32});
const preparedPayloads=new WeakMap();
const hash=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
const isDigest=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
const exact=(value,keys)=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
function checkedObject(value,expected){
  const json=canonicalAssuranceJson(value);
  if(typeof json!=='string'||Buffer.byteLength(json)>adapterEvidenceLimits.objectBytes||hash(json)!==expected)throw Error('Adapter evidence object exceeds its bound or differs from its digest');
  return value;
}

/** Prepare immutable canonical bytes before asynchronous publication. The
 * aggregate cap is independent of the unchanged one-MiB object/read cap. */
export function prepareAdapterEvidence(value,expectedDigest){
  const canonical=canonicalAssuranceJson(value);
  if(typeof canonical!=='string')throw Error('Adapter evidence is not JSON');
  const bytes=Buffer.byteLength(canonical);
  if(bytes>adapterEvidenceLimits.payloadBytes)throw Error('Adapter evidence exceeds the aggregate payload bound');
  if(canonicalAssuranceJson(JSON.parse(canonical))!==canonical)throw Error('Adapter evidence is not stable canonical JSON');
  const digest=hash(canonical);
  if(expectedDigest!==undefined&&(!isDigest(expectedDigest)||expectedDigest!==digest))throw Error('Adapter evidence digest differs from its canonical payload');
  const prepared=Object.freeze({digest,bytes,canonical});
  preparedPayloads.set(prepared,Buffer.from(canonical));
  return prepared;
}

function preparedChunkPlan(prepared){
 const payload=preparedPayloads.get(prepared);if(!payload)throw Error('Adapter evidence was not prepared by this publisher');
 if(payload.length<=adapterEvidenceLimits.objectBytes)return {objects:[JSON.parse(prepared.canonical)],reference:{adapterEvidenceDigest:prepared.digest,adapterEvidenceStored:true}};
 const objects=[],chunks=[];
 for(let offset=0;offset<payload.length;offset+=adapterEvidenceLimits.chunkBytes){const data=payload.subarray(offset,Math.min(payload.length,offset+adapterEvidenceLimits.chunkBytes)),chunk={kind:'WorldsAdapterEvidenceChunk',version:1,encoding:'base64',bytes:data.length,data:data.toString('base64')};objects.push(chunk);chunks.push({digest:assuranceDigest(chunk),bytes:data.length});}
 const manifest={kind:'WorldsAdapterEvidenceManifest',version:1,encoding:'canonical-json-utf8',payloadDigest:prepared.digest,payloadBytes:prepared.bytes,chunkBytes:adapterEvidenceLimits.chunkBytes,chunks};objects.push(manifest);
 return {objects,reference:{adapterEvidenceDigest:prepared.digest,adapterEvidenceStored:true,adapterEvidenceTransport:{kind:'chunked-json-v1',manifestDigest:assuranceDigest(manifest)}}};
}
/** Deterministic planned reference, not storage attestation. Publish it only after seal succeeds. */
export function preparedAdapterEvidenceReference(prepared){return preparedChunkPlan(prepared).reference;}

/** Publish chunks first and their manifest last. A node receipt can reference
 * this result only after every seal succeeds. Interrupted attempts can leave
 * reusable content-addressed objects, never a completed evidence reference. */
export async function sealPreparedAdapterEvidence(prepared,seal,signal){
  const payload=preparedPayloads.get(prepared);
  if(!payload||typeof seal!=='function')throw Error('Adapter evidence was not prepared by this publisher');
  const publish=async value=>{
    signal?.throwIfAborted();
    const expected=assuranceDigest(value);checkedObject(value,expected);
    const actual=await seal(value);
    signal?.throwIfAborted();
    if(actual!==expected)throw Error('Adapter evidence sealer returned another content digest');
    return actual;
  };
  const plan=preparedChunkPlan(prepared);for(const object of plan.objects)await publish(object);return plan.reference;
}

/** Recover one complete adapter payload through existing digest-addressed
 * reads. No partial value reaches source verification or persistent learning.
 * Duplicate content hashes are valid; ordered lengths bind their occurrences. */
export async function readAdapterEvidence(reference,{read,signal,timeoutMs=120000}){
  if(!exact(reference,Object.hasOwn(reference??{},'adapterEvidenceTransport')?['adapterEvidenceDigest','adapterEvidenceStored','adapterEvidenceTransport']:['adapterEvidenceDigest','adapterEvidenceStored'])||reference.adapterEvidenceStored!==true||!isDigest(reference.adapterEvidenceDigest)||typeof read!=='function')throw Error('Invalid stored adapter evidence reference');
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>24*60*60*1000)throw Error('Invalid adapter evidence read deadline');
  const deadline=AbortSignal.timeout(timeoutMs),active=signal?AbortSignal.any([signal,deadline]):deadline;
  const fetchObject=async digest=>{
    active.throwIfAborted();
    let aborted;
    const stopped=new Promise((_,reject)=>{aborted=()=>reject(active.reason);active.addEventListener('abort',aborted,{once:true});});
    try {
      // The transport also receives cancellation, but a faulty/custom reader
      // must not keep this logical read alive beyond the aggregate deadline.
      const value=await Promise.race([Promise.resolve().then(()=>{active.throwIfAborted();return read(digest,active);}),stopped]);
      active.throwIfAborted();return checkedObject(value,digest);
    } finally {active.removeEventListener('abort',aborted);}
  };
  if(!Object.hasOwn(reference,'adapterEvidenceTransport'))return await fetchObject(reference.adapterEvidenceDigest);
  const transport=reference.adapterEvidenceTransport;
  if(!exact(transport,['kind','manifestDigest'])||transport.kind!=='chunked-json-v1'||!isDigest(transport.manifestDigest))throw Error('Unsupported adapter evidence transport');
  const manifest=await fetchObject(transport.manifestDigest);
  if(!exact(manifest,['kind','version','encoding','payloadDigest','payloadBytes','chunkBytes','chunks'])||manifest.kind!=='WorldsAdapterEvidenceManifest'||manifest.version!==1||manifest.encoding!=='canonical-json-utf8'||manifest.payloadDigest!==reference.adapterEvidenceDigest||!Number.isSafeInteger(manifest.payloadBytes)||manifest.payloadBytes<=adapterEvidenceLimits.objectBytes||manifest.payloadBytes>adapterEvidenceLimits.payloadBytes||manifest.chunkBytes!==adapterEvidenceLimits.chunkBytes||!Array.isArray(manifest.chunks)||manifest.chunks.length!==Math.ceil(manifest.payloadBytes/adapterEvidenceLimits.chunkBytes)||manifest.chunks.length>adapterEvidenceLimits.maxChunks)throw Error('Invalid adapter evidence manifest');
  let total=0;
  for(const [index,chunk] of manifest.chunks.entries()){
    const expected=Math.min(adapterEvidenceLimits.chunkBytes,manifest.payloadBytes-index*adapterEvidenceLimits.chunkBytes);
    if(!exact(chunk,['digest','bytes'])||!isDigest(chunk.digest)||chunk.bytes!==expected)throw Error('Invalid adapter evidence chunk descriptor');
    total+=chunk.bytes;
  }
  if(total!==manifest.payloadBytes)throw Error('Adapter evidence manifest length is inconsistent');
  const pieces=[],seen=new Map();let received=0;
  for(const descriptor of manifest.chunks){
    active.throwIfAborted();
    let bytes=seen.get(descriptor.digest);
    if(!bytes){
      const chunk=await fetchObject(descriptor.digest);
      if(!exact(chunk,['kind','version','encoding','bytes','data'])||chunk.kind!=='WorldsAdapterEvidenceChunk'||chunk.version!==1||chunk.encoding!=='base64'||chunk.bytes!==descriptor.bytes||typeof chunk.data!=='string'||chunk.data.length!==4*Math.ceil(descriptor.bytes/3)||!/^[A-Za-z0-9+/]*={0,2}$/.test(chunk.data))throw Error('Invalid adapter evidence chunk');
      bytes=Buffer.from(chunk.data,'base64');
      if(bytes.length!==descriptor.bytes||bytes.toString('base64')!==chunk.data)throw Error('Adapter evidence chunk bytes are not canonical');
      seen.set(descriptor.digest,bytes);
    }
    if(bytes.length!==descriptor.bytes)throw Error('Repeated adapter evidence chunk has inconsistent length');
    received+=bytes.length;if(received>manifest.payloadBytes)throw Error('Adapter evidence aggregate exceeds its declared length');
    pieces.push(bytes);
  }
  active.throwIfAborted();
  const payload=Buffer.concat(pieces,received);
  if(received!==manifest.payloadBytes||hash(payload)!==reference.adapterEvidenceDigest)throw Error('Reassembled adapter evidence differs from its original digest');
  const json=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(payload),value=JSON.parse(json);
  if(canonicalAssuranceJson(value)!==json)throw Error('Reassembled adapter evidence is not canonical JSON');
  active.throwIfAborted();
  return value;
}
