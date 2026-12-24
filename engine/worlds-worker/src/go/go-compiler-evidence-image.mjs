import {validateGoNativeEvaluationObservation} from '@thewrkr/worlds-contracts/go-native-evaluation-observation';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {MaterializationCache,validCacheableSourceReceipt} from '@thewrkr/worlds-store/core/materialization-cache';
import {sourceBuildReceiptIdentity} from '@thewrkr/worlds-contracts/go-application-build-premise';
import {goCompilerEvidenceReadImage} from '@thewrkr/worlds-contracts/go-compiler-evidence-image';
import {acquireAssuranceImageLease} from '@thewrkr/worlds-worker/assurance/assurance-image-lease';
import {restoreSourceBuildImage} from '@thewrkr/worlds-worker/build/source-build-artifact';
import {resolveRepositoryBuildStorageOptions} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';

const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const hash=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
const same=(a,b)=>digest(a)===digest(b);
function restoreIdentity(baseline,source,image){
 if(baseline?.kind==='GoNativeEvaluationObservation'){
  const native=validateGoNativeEvaluationObservation(baseline);
  if(native.image!==image||native.source!==source.revision)fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Native observation differs from requested source/image');
  return {capsuleDigest:native.executionCapsule.digest,sourceReceiptDigest:sourceBuildReceiptIdentity(native.sourceBuildReceipt)};
 }
 // A service proof's evidence image is nominated by its sealed binding, which
 // names the exact evidence capsule and source receipt; never by the reader.
 if(baseline?.compilerEvidenceImage!==undefined&&image!==baseline.compilerCalls?.image){
  if(goCompilerEvidenceReadImage(baseline)!==image||baseline.source!==source.revision||baseline.compilerEvidenceImage.revision!==source.revision)fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Evidence image differs from its authenticated service binding');
  return {capsuleDigest:baseline.compilerEvidenceImage.capsuleDigest,sourceReceiptDigest:baseline.compilerEvidenceImage.sourceReceiptDigest};
 }
 if(baseline?.compilerCalls?.image!==image||baseline.session?.image!==image||baseline.session.revision!==source.revision||baseline.source!==source.revision||!hash(baseline.session.capsuleDigest))fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Static restore requires authenticated source/image/capsule identity');
 const sourceReceiptDigest=baseline.applicationBuildPremise?.sourceBuild?.sourceReceiptDigest;
 if(baseline.applicationBuildPremise&&!hash(sourceReceiptDigest))fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Application build premise lacks its source receipt identity');
 return {capsuleDigest:baseline.session.capsuleDigest,sourceReceiptDigest};
}
function join(entry,source,binding,image){
 const capsule=entry.executionCapsule,receipt=entry.sourceBuildReceipt;
 if(!capsule||!receipt)fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Retained source capsule missing');
 const {digest:declared,...body}=capsule;
 if(capsule.kind!=='ExecutionCapsule'||capsule.version!==1||declared!==digest(body)||declared!==binding.capsuleDigest||capsule.source?.commit!==source.revision||capsule.runtime?.runtime!=='go'||entry.identity.sourceCommit!==source.revision||receipt.image!==image||!validCacheableSourceReceipt(receipt,entry.identity))fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Retained source capsule differs from authenticated baseline');
 const receiptDigest=sourceBuildReceiptIdentity(receipt),nested=receipt.executionCapsule;
 if(!nested)fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Retained image capsule missing');
 const {digest:nestedDigest,...nestedBody}=nested;
 if(nestedDigest!==digest(nestedBody)||capsule.sourceReceiptDigest!==receiptDigest||nested.sourceReceiptDigest!==receiptDigest||!same(capsule.outputs,nested.outputs)||!same(capsule.materializations,nested.materializations)||!capsule.outputs.some(x=>x.kind==='container-image'&&x.identity===image)||binding.sourceReceiptDigest!==undefined&&binding.sourceReceiptDigest!==receiptDigest)fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Retained source build receipt differs');
 const refs=capsule.materializations.filter(x=>x.kind==='oci-archive-v1'&&x.image===image);
 if(refs.length!==1)fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Exact retained image artifact unavailable');
 return refs[0];
}

/** A prior authenticated observation nominates its exact capsule, never an
 * archive path. Hold the existing cache entry until the engine image has its
 * own live lease. No source build or registry fallback is permitted. */
export async function restoreGoCompilerEvidenceImage({backend,source,baselineEvidence:baseline,image,signal,...options}){
 const originalBackend=backend;
 // Preserve engine transport configuration for the owned HTTP writer. Lease
 // cleanup deliberately supplies no request signal, but remains time bounded.
 backend=Object.assign(Object.create(originalBackend),{
  run:(args,opts={})=>originalBackend.run(args,{maxBuffer:256*1024,...opts,timeout:Math.min(opts.timeout??10000,10000)}),
  async resolve(reference){return (await this.run(['image','inspect','--format','{{.Id}}',reference])).trim();}
 });
 if(!hash(image)||!path.isAbsolute(source?.cacheDirectory??''))fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Static restore requires an owned cache and image identity');
 const binding=restoreIdentity(baseline,source,image);
 if(!options.storagePolicy)fail('GO_STATIC_IMAGE_RESTORE_UNCONFIGURED','Missing static image requires configured owned storage admission');
 const {storagePolicy,scheduler,schedulerOwner}=resolveRepositoryBuildStorageOptions(options);
 const root=path.join(source.cacheDirectory,'materialization-cache'),entries=path.join(root,'entries');
 const rootStat=await fs.lstat(root),entryStat=await fs.lstat(entries);
 if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||!entryStat.isDirectory()||entryStat.isSymbolicLink())fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Invalid owned materialization directory');
 let count=0,bytes=0;const candidates=[];
 const directory=await fs.opendir(entries);
 for await(const item of directory){
  signal?.throwIfAborted();if(++count>4096)fail('GO_STATIC_IMAGE_RESTORE_LOOKUP_BOUND','Materialization directory exceeds bounded lookup');
  if(!/^[a-f0-9]{64}\.json$/.test(item.name))continue;
  const file=path.join(entries,item.name),stat=await fs.lstat(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>8*1024**2||(bytes+=stat.size)>64*1024**2)fail('GO_STATIC_IMAGE_RESTORE_LOOKUP_BOUND','Materialization records exceed bounded lookup');
  const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);let entry;
  try{
   const opened=await handle.stat();
   if(!opened.isFile()||opened.dev!==stat.dev||opened.ino!==stat.ino||opened.size!==stat.size)fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Materialization record changed during lookup');
   const raw=Buffer.alloc(stat.size+1);let length=0;
   while(length<raw.length){const read=await handle.read(raw,length,raw.length-length,length);if(!read.bytesRead)break;length+=read.bytesRead;signal?.throwIfAborted();}
   if(length!==stat.size)fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Materialization record size changed during lookup');
   entry=JSON.parse(raw.subarray(0,length).toString('utf8'));
  }finally{await handle.close();}
  if(entry.executionCapsule?.digest!==binding.capsuleDigest)continue;
  if(entry.identity?.digest!=='sha256:'+item.name.slice(0,-5))fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Materialization filename differs from identity');
  join(entry,source,binding,image);candidates.push(entry.identity);
 }
 if(!candidates.length)fail('GO_STATIC_IMAGE_RESTORE_UNAVAILABLE','Exact authenticated materialization archive is not retained');
 candidates.sort((a,b)=>a.digest.localeCompare(b.digest));
 const cache=new MaterializationCache({directory:root}),retained=cache.retain(candidates[0]);
 if(retained.status!=='hit')fail('GO_STATIC_IMAGE_RESTORE_UNAVAILABLE','Exact materialization is missing or held by another operation');
 let hold,refreshedHold,cacheReleased=false;
 try{
  const reference=join(retained.entry,source,binding,image);
  if(path.resolve(reference.directory)!==cache.artifactDirectory(candidates[0]))fail('GO_STATIC_IMAGE_RESTORE_IDENTITY','Archive is outside its owned cache entry');
  // Omitted ownedImage preserves any image that appeared concurrently; a
  // genuinely absent image receives normal owned lease custody before load.
  hold=await acquireAssuranceImageLease({backend,cacheDirectory:source.cacheDirectory,image,signal,storagePolicy});
  const restoration=await restoreSourceBuildImage({backend,reference,signal,storagePolicy,scheduler,schedulerOwner,timeoutMs:60000});
  // The first lease can have zero bytes while the image is absent. Refresh
  // accounting before releasing it, without giving up the live image fence.
  refreshedHold=await acquireAssuranceImageLease({backend,cacheDirectory:source.cacheDirectory,image,ownedImage:false,signal,storagePolicy});
  await hold.release();hold=undefined;
  retained.release();cacheReleased=true;
  hold=refreshedHold;refreshedHold=undefined;
  return {hold,restoration};
 }catch(error){
  const errors=[error];
  for(const pending of [refreshedHold,hold])try{await pending?.release();}catch(cleanup){errors.push(cleanup);}
  if(errors.length>1)throw new AggregateError(errors,'Static restore and image hold cleanup failed');
  throw error;
 }finally{if(!cacheReleased)retained.release();}
}
