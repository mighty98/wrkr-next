import {compileBuildStoragePolicy} from '@thewrkr/worlds-worker/build/build-storage-admission';
import {atomicWrite,digest} from '@thewrkr/worlds-store/core/persistence';
import {registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import {acquireKernelLease,kernelLeaseLive} from '@thewrkr/worlds-store/core/kernel-lease';
import {validFileIdPart} from '@thewrkr/worlds-store/core/file-identity';
import {withImageWriteEvictionProtection} from '@thewrkr/worlds-worker/container/image-write-operation';
import {ENGINE_STORAGE_WAIT_MS} from '@thewrkr/worlds-worker/storage/engine-storage-reservation';
import {setTimeout as delay} from 'node:timers/promises';
import {isOwnedImageTag} from '@thewrkr/worlds-worker/container/owned-image-tag';
import {readDockerEngineId,assertDockerEngineId} from '@thewrkr/worlds-worker/container/docker-engine-identity';
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
const sha=value=>createHash('sha256').update(value).digest('hex');
const imagePattern=/^sha256:[a-f0-9]{64}$/;
const absent=error=>/No such (?:image|object)/i.test(error?.message??'');
async function save(file,value){atomicWrite(file,value);}
async function inspect(backend,image){try{return JSON.parse(await backend.run(['image','inspect',image]))[0];}catch(error){if(absent(error))return null;throw error;}}
async function locked(directory,signal,action){
 await fs.mkdir(directory,{recursive:true,mode:0o700});
 try{await fs.lstat(path.join(directory,'.lock'));throw Object.assign(new Error('Legacy image coordination requires offline recovery: stop every old writer sharing this cache/engine, verify no retained launch is pending, then reconcile legacy lock and holds. No PID-based takeover is permitted.'),{code:'LEGACY_IMAGE_LEASE_RECOVERY_REQUIRED'});}catch(error){if(error.code!=='ENOENT')throw error;}
 const lease=await acquireKernelLease(path.join(directory,'coordination.sqlite'),{signal,timeoutMs:10000});try{return await action();}finally{lease.close();}
}

function valid(record,file){if(record.kind!=='AssuranceImageLease'||![1,2].includes(record.version)||!imagePattern.test(record.image)||file!==record.image.slice(7)+'.json'||!Array.isArray(record.holds)||!Number.isSafeInteger(record.bytes)||record.bytes<0||!Number.isSafeInteger(record.expiresAt)||!Array.isArray(record.tags)||record.tags.some(tag=>!isOwnedImageTag(tag)))throw Error('Invalid launch image ownership record');
 if(record.version===1&&record.holds.length)throw Object.assign(new Error('Legacy image holds require offline recovery after all old cache writers and pending launches are stopped'),{code:'LEGACY_IMAGE_LEASE_RECOVERY_REQUIRED'});
 for(const hold of record.holds)if(!/^[a-f0-9-]{36}$/.test(hold.id)||!hold.authority||typeof hold.authority.id!=='string'||!validFileIdPart(hold.authority.device)||!validFileIdPart(hold.authority.inode))throw Error('Invalid image hold authority');
 record.version=2;return record;}
async function liveHolds(record,directory){const retained=[];for(const hold of record.holds)if(await kernelLeaseLive(path.join(directory,'hold-'+hold.id+'.sqlite'),hold.authority))retained.push(hold);return retained;}
async function pruneAuthorities(directory,records){
 const referenced=new Set(records.flatMap(record=>record.removed?[]:record.holds.map(hold=>'hold-'+hold.id+'.sqlite')));
 for(const name of await fs.readdir(directory))if(/^hold-[a-f0-9-]{36}\.sqlite$/.test(name)&&!referenced.has(name)){
  let authority;try{authority=await acquireKernelLease(path.join(directory,name),{timeoutMs:0});}catch(error){if(error.code==='KERNEL_LEASE_BUSY')continue;throw error;}authority.close();await fs.rm(path.join(directory,name));
 }
}
async function removeIdleImage(backend,item){
 if(!item.owned)return true; // An observation/hold never confers deletion authority.
 if((await backend.run(['ps','-aq','--filter',`ancestor=${item.image}`])).trim())return false;
 const actual=await inspect(backend,item.image);if(!actual)return true;
 if((actual.RepoTags??[]).some(tag=>!item.tags.includes(tag)))return false;
 try{
  for(const tag of item.tags){const bound=await inspect(backend,tag);if(bound&&bound.Id!==item.image)throw Error('Launch image ownership tag changed');if(bound)await backend.run(['image','rm',tag]);}
  if(!(actual.RepoTags??[]).length&&item.owned)await backend.run(['image','rm',item.image]);
 }catch(error){if(/conflict|dependent child images|being used by|is in use/i.test(error?.message??''))return false;throw error;}
 return true;
}
/** Exact engine/image ownership, shared across scenarios. Active launches cannot
 * be evicted. A container consumer independently prevents image reclamation. */
export async function acquireAssuranceImageLease({backend,cacheDirectory,image,ownedTags=[],ownedImage,ttlMs=3600000,maxBytes=8*1024**3,signal,storagePolicy}){
 if(!imagePattern.test(image)||!path.isAbsolute(cacheDirectory)||!Number.isSafeInteger(ttlMs)||ttlMs<1000||ttlMs>86400000||!Number.isSafeInteger(maxBytes)||maxBytes<1)throw Error('Invalid assurance image lease policy');
 const engine=await readDockerEngineId(backend,{signal});
 const directory=path.join(cacheDirectory,'launch-image-leases',sha(engine));const file=path.join(directory,image.slice(7)+'.json');const hold={id:randomUUID()};let authority;
 const record=await locked(directory,signal,async()=>{
  const records=[];for(const name of (await fs.readdir(directory)).filter(name=>/^[a-f0-9]{64}\.json$/.test(name))){const value=valid(JSON.parse(await fs.readFile(path.join(directory,name),'utf8')),name);value.holds=await liveHolds(value,directory);records.push(value);}
  let current=records.find(item=>item.image===image);const metadata=await inspect(backend,image);const size=metadata?.Size??current?.bytes??0;
  // An image may have been restored after its first hold was acquired. Charge
  // the observed size before deciding which idle images to evict or whether
  // this image must be ephemeral; the persisted placeholder may be zero.
  if(current)current.bytes=size;
  for(const item of records.sort((a,b)=>a.expiresAt-b.expiresAt)){
   if(item.image===image||item.holds.length)continue;
   const total=records.reduce((sum,x)=>sum+(x.removed?0:x.bytes),0)+(current?0:size);
   if(item.expiresAt>Date.now()&&total<=maxBytes)continue;
   if(!await withImageWriteEvictionProtection({storagePolicy,engineId:engine},()=>removeIdleImage(backend,item)))continue;
   await fs.rm(path.join(directory,item.image.slice(7)+'.json'));item.removed=true;
  }
  const total=records.reduce((sum,x)=>sum+(x.removed?0:x.bytes),0)+(current?0:size);
  const ephemeral=total>maxBytes;
  current??={kind:'AssuranceImageLease',version:2,image,bytes:size,tags:[],holds:[],expiresAt:0};
  for(const tag of ownedTags){if(!isOwnedImageTag(tag))throw Error('Unsupported owned launch image tag');const actual=await inspect(backend,tag);if(actual&&actual.Id!==image)throw Error('Owned launch tag does not bind exact image');if(actual&&!current.tags.includes(tag))current.tags.push(tag);}
  current.owned ||= ownedImage===true||(ownedImage===undefined&&!metadata);current.ephemeral=ephemeral;current.bytes=size;current.expiresAt=ephemeral?0:Date.now()+ttlMs;for(const retained of records)if(!retained.removed)await save(path.join(directory,retained.image.slice(7)+'.json'),retained);
  await pruneAuthorities(directory,records);
  authority=await acquireKernelLease(path.join(directory,'hold-'+hold.id+'.sqlite'),{signal,timeoutMs:0});hold.authority=authority.identity;current.holds.push(hold);
  try{await save(file,current);}catch(error){authority.close();await fs.rm(path.join(directory,'hold-'+hold.id+'.sqlite'),{force:true});throw error;}return current;
 });
 let released=false;return {record,async release(){if(released)return;await locked(directory,undefined,async()=>{
  const current=valid(JSON.parse(await fs.readFile(file,'utf8')),path.basename(file));
  // A cancelled restore can finish loading before its caller observes the
  // cancellation. Cleanup must charge those bytes even when the caller never
  // reaches its post-restore acquire. Do not use the aborted request signal or
  // surrender the hold if the engine cannot establish the image's presence.
  const metadata=await inspect(backend,image);current.bytes=metadata?.Size??0;
  let total=0;
  for(const name of (await fs.readdir(directory)).filter(name=>/^[a-f0-9]{64}\.json$/.test(name))){
   const item=name===path.basename(file)?current:valid(JSON.parse(await fs.readFile(path.join(directory,name),'utf8')),name);total+=item.bytes;
  }
  current.ephemeral ||= total>maxBytes;
  current.holds=(await liveHolds(current,directory)).filter(item=>item.id!==hold.id);current.expiresAt=current.ephemeral?0:Date.now()+ttlMs;
  await save(file,current);authority.close();await fs.rm(path.join(directory,'hold-'+hold.id+'.sqlite'),{force:true});released=true;
  // A final release may be the last operation for this cache root. Reconcile
  // every owned idle image here as well as on acquire; otherwise expired
  // images and bytes above the bound persist indefinitely until another
  // request happens to use this exact cache directory.
  const records=[],removed=new Set();
  for(const name of (await fs.readdir(directory)).filter(name=>/^[a-f0-9]{64}\.json$/.test(name))){
   const item=valid(JSON.parse(await fs.readFile(path.join(directory,name),'utf8')),name);
   item.holds=await liveHolds(item,directory);
   records.push(item);
  }
  let retainedBytes=records.reduce((sum,item)=>sum+item.bytes,0);
  for(const item of records.sort((a,b)=>a.expiresAt-b.expiresAt)){
   if(item.holds.length||item.expiresAt>Date.now()&&retainedBytes<=maxBytes)continue;
   if(!await withImageWriteEvictionProtection({storagePolicy,engineId:engine},()=>removeIdleImage(backend,item)))continue;
   await fs.rm(path.join(directory,item.image.slice(7)+'.json'));
   removed.add(item.image);
   retainedBytes-=item.bytes;
  }
  // Persist each retained record's live-hold set before pruning authority
  // files, exactly as the acquire path does. liveHolds above dropped any hold
  // whose owner has died; pruneAuthorities would then delete that dead hold's
  // sqlite. If the record still referenced it on disk (never re-saved), every
  // later liveHolds for this image lstats a now-absent hold file and throws
  // ENOENT, wedging every future launch of that image. Writing the record
  // first keeps the json and the authority files consistent under the lock.
  for(const item of records)if(!removed.has(item.image))await save(path.join(directory,item.image.slice(7)+'.json'),item);
  await pruneAuthorities(directory,records.map(item=>({...item,removed:removed.has(item.image)})));
 });}};
}

// Source image custody survives the terminal load -> source publication gap.
// This journal owns cleanup, not the semantic authority of the source receipt.
const custodyMaxBytes=2*1024*1024;
async function readCustodyJson(file){const stat=await fs.lstat(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>custodyMaxBytes)throw Error('Invalid source image custody record');return JSON.parse(await fs.readFile(file,'utf8'));}
function checkCustody(record,file){
 if(record?.kind!=='SourceImageCustody'||record.version!==1||!/^source-image-[a-f0-9-]{36}$/.test(record.id)||file!==path.join(record.directory,'custody.json')||!path.isAbsolute(record.directory)||!path.isAbsolute(record.cacheDirectory)||!record.engineId||!imagePattern.test(record.sourceDigest)||!Array.isArray(record.tags)||record.tags.length>8)throw Error('Invalid source image custody identity');
 for(const tag of record.tags)if(!isOwnedImageTag(tag.tag)||!imagePattern.test(tag.image)||typeof tag.preexisting!=='boolean')throw Error('Invalid source image custody tag');
 if(record.operation){const op=record.operation;if(!/^pw-image-write-[a-f0-9-]{36}$/.test(op.id)||!path.isAbsolute(op.receiptFile)||path.basename(path.dirname(op.receiptFile))!==op.id||path.basename(op.receiptFile)!=='operation.json'||!imagePattern.test(op.inputDigest)||op.engineId!==record.engineId||!Array.isArray(op.priorImages)||op.priorImages.length>10000||new Set(op.priorImages).size!==op.priorImages.length||op.priorImages.some(x=>!imagePattern.test(x)))throw Error('Invalid source image load custody binding');}
 if(record.derived){const d=record.derived;if(!imagePattern.test(d.image)||!imagePattern.test(d.sourceImage)||!isOwnedImageTag(d.tag)||d.label?.key!=='dev.worlds.request-resource'||!/^[a-f0-9-]{36}$/.test(d.label.value))throw Error('Invalid derived source image custody');}
 return record;
}
export async function createSourceImageCustody({backend,directory,cacheDirectory,sourceDigest,signal,storagePolicy}){
 if(!path.isAbsolute(directory)||!path.isAbsolute(cacheDirectory)||!imagePattern.test(sourceDigest))throw Error('Invalid source image custody input');
 const engineId=await readDockerEngineId(backend,{signal});
 const id='source-image-'+randomUUID(),owned=path.join(directory,id);await fs.mkdir(directory,{recursive:true,mode:0o700});await fs.mkdir(owned,{mode:0o700});if(await fs.realpath(owned)!==owned)throw Error('Image custody directory must be physical');
 const authority=await acquireKernelLease(path.join(owned,'owner.sqlite'),{signal,timeoutMs:0}),file=path.join(owned,'custody.json');
 const record={kind:'SourceImageCustody',version:1,id,directory:owned,cacheDirectory,engineId,sourceDigest,storagePolicy:compileBuildStoragePolicy(storagePolicy),authority:authority.identity,tags:[],status:'prepared'};
 const persist=()=>atomicWrite(file,record,{maxBytes:custodyMaxBytes});
 try{persist();registerAssuranceResource({kind:'source-image-custody',recordFile:file,id,engineId});}catch(error){authority.close();throw error;}
 return {file,record,
  async linkOperation(operation){if(record.operation||operation.engineId!==engineId)throw Error('Image custody operation changed');record.operation=structuredClone(operation);checkCustody(record,file);persist();},
  async tagIntent({tag,image,preexisting}){const item={tag,image,preexisting};record.tags.push(item);checkCustody(record,file);persist();},
  async adoptSanitized({image,tag,sourceImage}){const actual=await inspect(backend,tag);if(record.derived||actual?.Id!==image||actual.Config?.Labels?.['dev.worlds.source']!==sourceDigest)throw Error('Sanitized image custody source differs');const label={key:'dev.worlds.request-resource',value:actual.Config.Labels['dev.worlds.request-resource']};record.derived={image,tag,sourceImage,label};record.tags.push({tag,image,preexisting:false});checkCustody(record,file);persist();},
  publicationIntent({receiptFile,receipt}){if(!path.isAbsolute(receiptFile)||receipt.kind!=='SourceBuildReceipt'||receipt.effectiveSourceDigest!==sourceDigest)throw Error('Invalid source image publication intent');record.publication={receiptFile,digest:digest(receipt),image:receipt.image};persist();},
  close(){authority.close();},
 };
}
/** Called only after the request owner is fenced and owned image writes have
 * settled. A published receipt is retained; unpublished new images are removed
 * only in the absence of other durable holds, containers and foreign tags. */
export async function recoverSourceImageCustody({backend,recordFile,storagePolicy,id,engineId,signal,protectionWaitMs=ENGINE_STORAGE_WAIT_MS}){
 if(!Number.isSafeInteger(protectionWaitMs)||protectionWaitMs<0||protectionWaitMs>86400000)throw Error('Invalid source image custody protection wait');
 recordFile=path.resolve(recordFile);const record=checkCustody(await readCustodyJson(recordFile),recordFile);
 if(id!==undefined&&id!==record.id||engineId!==undefined&&engineId!==record.engineId)throw Error('Source image custody request identity differs');
 storagePolicy??=record.storagePolicy;const policy=compileBuildStoragePolicy(storagePolicy);if(record.directory!==path.join(policy.leaseDirectory,'source-image-custody',record.id)||policy.leaseDirectory!==record.storagePolicy.leaseDirectory)throw Error('Source custody storage coordination changed');
 if(record.operation&&record.operation.receiptFile!==path.join(policy.leaseDirectory,'image-operations',record.operation.id,'operation.json'))throw Error('Source custody image operation root differs');
 if(await fs.realpath(record.directory)!==record.directory)throw Error('Image custody directory identity changed');
 if(await kernelLeaseLive(path.join(record.directory,'owner.sqlite'),record.authority))throw Error('Source image custody owner remains live');
 const owner=await acquireKernelLease(path.join(record.directory,'owner.sqlite'),{timeoutMs:0});
 try{
  await assertDockerEngineId(backend,record.engineId,'Source image custody engine changed');
  if(record.status==='closed')return {verified:true,id:record.id,disposition:record.disposition};
  let image;
  if(record.operation){
   const op=await readCustodyJson(record.operation.receiptFile);
   if(op.kind!=='OwnedImageWriteOperation'||op.id!==record.operation.id||op.engineId!==record.engineId||op.inputDigest!==record.operation.inputDigest||op.status!=='released'||op.cleanupVerified!==true)throw Error('Source image load has not reached its exact terminal receipt');
   if(op.accounting?.image){if(!imagePattern.test(op.accounting.image)||op.terminal?.inputDigest!==record.operation.inputDigest)throw Error('Source image terminal identity differs');image=op.accounting.image;}
   else if(op.terminal?.phase!=='not-dispatched'){try{await fs.stat(path.join(path.dirname(record.operation.receiptFile),'authorized.json'));throw Error('Source image load output remains unknown');}catch(error){if(error.code!=='ENOENT')throw error;}}
  }
  let published=false;
  if(record.publication){
   let receipt;try{receipt=await readCustodyJson(record.publication.receiptFile);}catch(error){if(error.code!=='ENOENT')throw error;}
   if(receipt){if(digest(receipt)!==record.publication.digest||receipt.kind!=='SourceBuildReceipt'||receipt.effectiveSourceDigest!==record.sourceDigest||receipt.image!==record.publication.image)throw Error('Source image publication receipt changed');published=true;}
  }
  const directory=path.join(record.cacheDirectory,'launch-image-leases',sha(record.engineId));
  const settle=()=>locked(directory,undefined,()=>withImageWriteEvictionProtection({storagePolicy,engineId:record.engineId},async()=>{
   if(published){
    const publishedImage=record.publication.image;
    if(publishedImage!==image&&publishedImage!==record.derived?.image)throw Error('Published source image is outside recorded custody');
    const actual=await inspect(backend,publishedImage);
    if(actual){
     const leaseFile=path.join(directory,publishedImage.slice(7)+'.json');
     let retained;try{retained=valid(await readCustodyJson(leaseFile),path.basename(leaseFile));}catch(error){if(error.code==='ENOENT')throw Error('Published source image has no durable launch custody');throw error;}
     retained.holds=await liveHolds(retained,directory);retained.bytes=actual.Size;
     for(const tag of record.tags.filter(t=>t.image===publishedImage&&!t.preexisting)){const bound=await inspect(backend,tag.tag);if(bound&&bound.Id!==publishedImage)throw Error('Published image tag authority changed');if(bound&&!retained.tags.includes(tag.tag))retained.tags.push(tag.tag);}
     retained.owned ||= !record.operation.priorImages.includes(publishedImage);
     await save(leaseFile,retained);
    }
    return 'published-receipt';
   }
   if(!image)return 'no-admitted-image';
   if(record.derived&&record.derived.sourceImage!==image)throw Error('Sanitized image predecessor differs');
   const dispositions=[];
   for(const currentImage of [...new Set([image,...(record.derived?[record.derived.image]:[])])]){
   const originalImage=image;image=currentImage;
   const cleanup=async()=>{
   let lease;try{lease=valid(await readCustodyJson(path.join(directory,image.slice(7)+'.json')),image.slice(7)+'.json');}catch(error){if(error.code!=='ENOENT')throw error;}
   if(lease&&(await liveHolds(lease,directory)).length){
    const actual=await inspect(backend,image);if(!actual)throw Error('Live image hold lacks settled image');
    if(record.derived?.image===image&&actual.Config?.Labels?.[record.derived.label.key]!==record.derived.label.value)throw Error('Sanitized image transfer label differs');
    for(const tag of record.tags.filter(t=>t.image===image&&!t.preexisting)){const bound=await inspect(backend,tag.tag);if(bound&&bound.Id!==image)throw Error('Source custody transfer tag changed');if(bound&&!lease.tags.includes(tag.tag))lease.tags.push(tag.tag);}
    lease.owned ||= !record.operation.priorImages.includes(image);lease.bytes=actual.Size;
    await save(path.join(directory,image.slice(7)+'.json'),lease);
    record.transfer={image,leaseFile:path.join(directory,image.slice(7)+'.json'),owned:lease.owned,tags:[...lease.tags]};
    return 'transferred-live-image-lease';
   }
   if((await backend.run(['ps','-aq','--filter',`ancestor=${image}`])).trim())throw Error('Source custody image has an untransferred container consumer');
   const actual=await inspect(backend,image);if(!actual)return 'already-absent';
   if(record.derived?.image===image&&actual.Config?.Labels?.[record.derived.label.key]!==record.derived.label.value)throw Error('Sanitized image label authority changed');
   const tags=record.tags.filter(t=>t.image===image&&!t.preexisting);
   for(const tag of tags){const bound=await inspect(backend,tag.tag);if(bound&&bound.Id!==image)throw Error('Source custody tag changed identity');}
   // Remove only our added tags when a preexisting image keeps another tag.
   // Docker removes the image when its last tag is removed; do not destroy a
   // preexisting dangling image merely to make a cleanup count look complete.
   const foreign=(actual.RepoTags??[]).filter(tag=>!tags.some(t=>t.tag===tag));
   const prior=record.operation.priorImages.includes(image);
   if(prior){if(tags.length&&!foreign.length)throw Error('Preexisting image retains an added last tag; exact cleanup requires reconciliation');for(const tag of tags){if(await inspect(backend,tag.tag))await backend.run(['image','rm',tag.tag]);}return 'preexisting-image-preserved';}
   if(foreign.length)throw Error('New source image has foreign tags without custody transfer');
   for(const tag of tags){if(await inspect(backend,tag.tag))await backend.run(['image','rm',tag.tag]);}
   if(await inspect(backend,image))await backend.run(['image','rm',image]);
   if(await inspect(backend,image))throw Error('Source custody image remains after removal');
   return 'unpublished-image-removed';
   };dispositions.push(await cleanup());image=originalImage;
   }
   return dispositions.join(',');
  }));
  // Another execution's owned image write is pending on this engine (waiting,
  // FIFO, for engine storage, or loading). Its output is unknown until it
  // settles, so no custody image may be removed or retained under a guess.
  // Wait for it to settle, bounded and cancellable, outside the launch-image
  // lock so concurrent launches and the pending writer's caller keep moving.
  // Nothing the writer needs is held here: our own load has settled and only
  // our own custody owner lease remains.
  const deadline=Date.now()+protectionWaitMs;let result,pause=100;
  for(;;){
   result=await settle();if(result!==false)break;
   const remaining=deadline-Date.now();
   const refusal=cause=>Object.assign(Error('Source image custody remains protected by a pending image write',cause?{cause}:undefined),{code:'IMAGE_WRITE_PENDING'});
   if(remaining<=0||signal?.aborted)throw refusal(signal?.aborted?signal.reason:undefined);
   try{await delay(Math.min(pause,remaining),undefined,signal?{signal}:undefined);}catch(error){throw refusal(error);}
   pause=Math.min(pause*2,2000);
  }
  record.status='closed';record.disposition=result;record.closedAt=new Date().toISOString();atomicWrite(recordFile,record,{maxBytes:custodyMaxBytes});return {verified:true,id:record.id,disposition:result};
 }finally{owner.close();}
}
