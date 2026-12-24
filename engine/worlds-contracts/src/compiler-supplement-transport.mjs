import {validateGoSourceBytes,validateGoCompilerSourceFile} from './go-compiler-source-file.mjs';
import {validateCompilerClosurePage} from './compiler-evidence-closure.mjs';
import {assuranceDigest,canonicalAssuranceJson} from './assurance-json.mjs';
import {prepareAdapterEvidence,preparedAdapterEvidenceReference,sealPreparedAdapterEvidence,readAdapterEvidence,adapterEvidenceLimits} from './adapter-evidence.mjs';
import {compilerSupplementLimits,validateCompilerSupplementManifest,validateCompilerEvidenceUnit,validateCompilerEvidenceSourceHeader} from './compiler-evidence-supplement.mjs';

// A closure page authenticates membership only; consumers must assemble the
// entire group before any source or semantic admission. Legacy rules are intact.
const validateManifest=value=>value?.kind==='GoCompilerEvidenceClosurePage'?validateCompilerClosurePage(value):validateCompilerSupplementManifest(value);
const size=value=>Buffer.byteLength(canonicalAssuranceJson(value));
const same=(a,b)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const fail=()=>{throw Error('Compiler supplement object membership or binding differs');};

function verifyMember(object,row,manifest,header){
  if(assuranceDigest(object)!==row.payloadDigest||size(object)!==row.payloadBytes)fail();
  if(header){
    validateCompilerEvidenceSourceHeader(object,manifest.binding.nativeIdentity);
    if(object.nativeUnitCount!==row.nativeUnitCount)fail();
  }else{
    validateCompilerEvidenceUnit(object,manifest.binding.nativeIdentity);
    if(object.unitKey!==row.unitKey||object.capabilityVersion!==row.capabilityVersion||!same(object.requires,row.requires))fail();
  }
  if(object.family!==row.family||object.source!==row.source)fail();
}

/** Store reusable objects first, then publish their complete membership manifest.
 * An interrupted publication never produces a completed supplement reference.
 * Typed/source authority is checked separately by the existing family readers. */
export async function publishCompilerEvidenceSupplement(plan,{seal,signal}){
  signal?.throwIfAborted();
  const manifest=structuredClone(validateManifest(plan.manifest));
  if(!Array.isArray(plan.objects)||plan.objects.length!==manifest.headers.length+manifest.units.length)fail();
  const objects=new Map();
  for(const object of plan.objects){const digest=assuranceDigest(object);if(objects.has(digest))fail();objects.set(digest,object);}
  // Verify the entire batch before any storage mutation, including membership.
  const prepared=[];
  for(const [rows,header]of [[manifest.headers,true],[manifest.units,false]])for(const row of rows){
    const object=objects.get(row.payloadDigest);if(!object)fail();
    verifyMember(object,row,manifest,header);
    prepared.push({row,payload:prepareAdapterEvidence(object,row.payloadDigest)});
  }
  const sourceObjects=new Map((plan.sourceObjects??[]).map(value=>[assuranceDigest(value),value])),sourcePrepared=new Map();
  if(sourceObjects.size!==(plan.sourceObjects??[]).length)fail();
  let totalBytes=size(manifest)+[...manifest.headers,...manifest.units].reduce((n,row)=>n+row.payloadBytes,0);
  for(const object of objects.values())if(object.kind==='GoCompilerEvidenceUnit'&&object.family==='source-file'){
    const value=validateGoCompilerSourceFile(object.value),digest=value.sourceReference.adapterEvidenceDigest,payload=sourceObjects.get(digest);if(!payload)fail();validateGoSourceBytes(payload,value);
    const item=prepareAdapterEvidence(payload,digest);if(!same(preparedAdapterEvidenceReference(item),value.sourceReference))fail();if(!sourcePrepared.has(digest)){totalBytes+=value.payloadBytes;sourcePrepared.set(digest,item);}
  }
  if(sourcePrepared.size!==sourceObjects.size||totalBytes>compilerSupplementLimits.maxBatchBytes)fail();
  for(const [digest,item]of sourcePrepared){const reference=await sealPreparedAdapterEvidence(item,seal,signal);if(!same(reference,preparedAdapterEvidenceReference(item)))fail();}
  for(const item of prepared){
    signal?.throwIfAborted();
    item.row.reference=await sealPreparedAdapterEvidence(item.payload,seal,signal);
  }
  validateManifest(manifest);
  return sealPreparedAdapterEvidence(prepareAdapterEvidence(manifest),seal,signal);
}

/** Read only objects named by the authenticated manifest. The caller supplies
 * the exact expected signed node/baseline binding and a membership-scoped reader.
 * Returned objects still require typed/source verification before graph use. */
export async function readCompilerEvidenceSupplement(reference,{read,signal,expectedBinding,timeoutMs=120000}){
  if(typeof read!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)fail();
  // A supplement manifest fits in one small object; accepting a chunked
  // manifest would permit unnecessary large reads before membership admission.
  if(reference?.adapterEvidenceTransport!==undefined)fail();
  const deadline=AbortSignal.timeout(timeoutMs),active=signal?AbortSignal.any([signal,deadline]):deadline;
  const fetch=(digest,readSignal)=>read(digest,readSignal,adapterEvidenceLimits.objectBytes);
  const manifest=validateManifest(await readAdapterEvidence(reference,{read:fetch,signal:active,timeoutMs}));
  if(!same(manifest.binding,expectedBinding))fail();
  const headers=[],units=[];
  for(const [rows,output,header]of [[manifest.headers,headers,true],[manifest.units,units,false]])for(const row of rows){
    active.throwIfAborted();
    const object=await readAdapterEvidence(row.reference,{
      signal:active,timeoutMs,
      read:async(digest,readSignal)=>{
        const value=await fetch(digest,readSignal);
        if(digest===row.reference.adapterEvidenceTransport?.manifestDigest
          &&(value?.payloadBytes!==row.payloadBytes||value.payloadBytes>compilerSupplementLimits.maxUnitBytes))fail();
        return value;
      },
    });
    verifyMember(object,row,manifest,header);output.push(object);
  }
  const sourceFiles=[],sourceCache=new Map();let totalBytes=size(manifest)+[...manifest.headers,...manifest.units].reduce((n,row)=>n+row.payloadBytes,0);
  for(const unit of units)if(unit.family==='source-file'){
    const value=validateGoCompilerSourceFile(unit.value),digest=value.sourceReference.adapterEvidenceDigest;let source=sourceCache.get(digest);
    if(!source){totalBytes+=value.payloadBytes;if(totalBytes>compilerSupplementLimits.maxBatchBytes)fail();source=await readAdapterEvidence(value.sourceReference,{signal:active,timeoutMs,read:async(id,readSignal)=>{const object=await fetch(id,readSignal);if(id===value.sourceReference.adapterEvidenceTransport?.manifestDigest&&object?.payloadBytes!==value.payloadBytes)fail();return object;}});validateGoSourceBytes(source,value);sourceCache.set(digest,source);}else validateGoSourceBytes(source,value);
    sourceFiles.push({unitKey:unit.unitKey,value,source});
  }
  active.throwIfAborted();
  return {manifest,headers,units,...(sourceFiles.length?{sourceFiles}:{} )};
}
