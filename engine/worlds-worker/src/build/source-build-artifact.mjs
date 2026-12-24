import {syncDirectoryAsync} from '@thewrkr/worlds-core/core/host-platform';
import {lstatIdentityAsync} from '@thewrkr/worlds-store/core/file-identity';
import {sanitizedImageTag} from '@thewrkr/worlds-worker/container/owned-image-tag';
import {runOwnedImageWrite,isImageWriteOperationalError,isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-write-operation';
export {isImageWriteOperationalError,isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-write-operation';
import fs from 'node:fs/promises';
import {constants,createReadStream} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {currentAssuranceRequestScope,registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import {randomUUID} from 'node:crypto';
import {atomicWrite,digest} from '@thewrkr/worlds-store/core/persistence';
import {assertNoRetainedPrivateKeyBytes,assertNoRetainedPrivateKeyOciArchiveFile,assertReusableArtifactMetadata,rawPrivateKeyBlocksArePublishedSelfTestVectors} from '@thewrkr/worlds-core/core/secrets';

const imageId=/^sha256:[a-f0-9]{64}$/;
const archiveName='image.oci.tar';
const manifestName='artifact.json';
const retentionName='retention.json';
export const DEFAULT_SOURCE_IMAGE_ARTIFACT_MAX_BYTES=1024*1024*1024;
// The default is deliberately conservative.  Repositories that declare a
// heavyweight local runtime may request more retention capacity, but cannot
// bypass this worker-wide ceiling merely by supplying a larger number.
export const MAX_SOURCE_IMAGE_ARTIFACT_MAX_BYTES=8*1024*1024*1024;

function ownedDirectory(value){
  if(typeof value!=='string'||!path.isAbsolute(value))throw new Error('Source image artifact directory must be absolute');
  return path.resolve(value);
}
function image(value){if(!imageId.test(value))throw new Error('Source image artifact requires content-pinned image');return value;}
/** Derive a safe launch image when the retention audit identifies exact image
 * files containing private keys. The original image is never published; the
 * derived image is re-audited before it can enter a reusable capsule. */
export async function sanitizeRetainedSourceImage({backend,image:sourceImage,memberPath,memberPaths=memberPath?[memberPath]:[],signal}={}) {
  if(!backend?.run||!backend?.resolve)throw new Error('OCI backend required for source image sanitization');image(sourceImage);
  if(!Array.isArray(memberPaths)||!memberPaths.length||memberPaths.length>1024||memberPaths.some(member=>typeof member!=='string'||!member||member.startsWith('/')||member.includes('\0')||member.split('/').some(part=>!part||part==='.'||part==='..')))throw new Error('Private-key artifact member paths are invalid');
  signal?.throwIfAborted();
  memberPaths=[...new Set(memberPaths)].sort();
  const name=`worlds-sanitize-${randomUUID()}`,tag=sanitizedImageTag(digest({image:sourceImage,memberPaths}),randomUUID()),rootfsDirectory=path.join(os.tmpdir(),`worlds-sanitized-${randomUUID()}`),rootfs=path.join(rootfsDirectory,'rootfs.tar');let created=false,directoryCreated=false,importStarted=false,derived;
  try {
    const label={key:'dev.worlds.request-resource',value:randomUUID()};
    const engineId=currentAssuranceRequestScope()?(await backend.identity()).id:undefined;
    if(typeof backend.importContainerRootfs!=='function'){
      await fs.mkdir(rootfsDirectory,{mode:0o700});directoryCreated=true;
      const directoryStat=await lstatIdentityAsync(rootfsDirectory);
      registerAssuranceResource({kind:'temporary-directory',path:rootfsDirectory,device:directoryStat.device,inode:directoryStat.inode});
    }
    const inspected=JSON.parse(await backend.run(['image','inspect',sourceImage],{signal}))?.[0]?.Config??{};
    const changes=[];
    for(const env of inspected.Env??[])if(typeof env==='string'&&!env.includes('\0'))changes.push('--change',`ENV ${env}`);
    // Export/import intentionally flattens layer history, but Docker does not
    // carry config labels across that operation. Preserve safe OCI labels so
    // the derived artifact remains bound to the pinned source revision and
    // worker recipe just like the original source-built image.
    for(const [key,value] of Object.entries(inspected.Labels??{}))if(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(key)&&typeof value==='string'&&!/[\r\n\0]/.test(value))changes.push('--change',`LABEL ${key}=${JSON.stringify(value)}`);
    for(const [instruction,value] of [['WORKDIR',inspected.WorkingDir],['USER',inspected.User]])if(typeof value==='string'&&value&&!value.includes('\0'))changes.push('--change',`${instruction} ${value}`);
    for(const [instruction,value] of [['ENTRYPOINT',inspected.Entrypoint],['CMD',inspected.Cmd]])if(Array.isArray(value)&&value.length&&value.every(item=>typeof item==='string'&&!item.includes('\0')))changes.push('--change',`${instruction} ${JSON.stringify(value)}`);
    for(const port of Object.keys(inspected.ExposedPorts??{})) { if(!/^\d+\/(?:tcp|udp|sctp)$/.test(port))throw new Error('Invalid source image exposed port');changes.push('--change',`EXPOSE ${port}`); }
    registerAssuranceResource({kind:'docker-container',name,engineId,label});
    created=true;
    await backend.run(['create','--name',name,'--label',`${label.key}=${label.value}`,'--network','none','--user','0:0','--entrypoint','/bin/sh',sourceImage,'-ec','for member do rm -f -- "/$member"; done','worlds-sanitize',...memberPaths],{signal});
    await backend.run(['start','-a',name],{timeout:180000,signal});
    // A committed layer only adds a whiteout: the old private-key bytes remain
    // in its parent layer. Export/import creates one sanitized rootfs layer.
    // Stream it on Docker backends to avoid a second full rootfs on host disk.
    if(typeof backend.importContainerRootfs!=='function')await backend.run(['export','--output',rootfs,name],{timeout:1800000,signal});
    registerAssuranceResource({kind:'docker-image',tag,engineId,label});
    changes.push('--change',`LABEL ${label.key}=${label.value}`);
    importStarted=true;
    if(typeof backend.importContainerRootfs==='function')await backend.importContainerRootfs(name,changes,tag,{timeout:1800000,signal});
    else await backend.run(['image','import',...changes,rootfs,tag],{timeout:1800000,signal});
    derived=await backend.resolve(tag);signal?.throwIfAborted();
    if(!imageId.test(derived??''))throw new Error('Sanitized source image identity unavailable');
    await backend.run(['rm','-f',name]);created=false;
    return {image:derived,tag,kind:'WorldsPrivateKeyArtifactSanitization',version:1,removed:memberPaths,sourceImage,derivationDigest:digest({sourceImage,image:derived,removed:memberPaths})};
  } catch(error) { if(created)await backend.run(['rm','-f',name]).catch(()=>{});if(importStarted&&!derived)derived=await backend.resolve(tag).catch(()=>null);if(derived&&await backend.resolve(tag).catch(()=>null)===derived)await backend.run(['image','rm','-f',tag]).catch(()=>{});throw error; }
  finally { if(directoryCreated)await fs.rm(rootfsDirectory,{recursive:true,force:true}).catch(()=>{}); }
}
function bytes(value){if(!Number.isSafeInteger(value)||value<1||value>MAX_SOURCE_IMAGE_ARTIFACT_MAX_BYTES)throw new Error('Invalid source image artifact capacity');return value;}
function artifactBody({image:artifactImage,archiveDigest,archiveBytes,sourceReceiptDigest}){
  if(!imageId.test(artifactImage)||!imageId.test(archiveDigest)||!Number.isSafeInteger(archiveBytes)||archiveBytes<1||!imageId.test(sourceReceiptDigest))throw new Error('Invalid source image artifact body');
  return {kind:'SourceBuildImageArtifact',version:1,image:artifactImage,archive:archiveName,archiveDigest,archiveBytes,sourceReceiptDigest};
}
function validateManifest(value,expectedDigest){
  const {digest:declared,...body}=value??{};
  if(!imageId.test(expectedDigest)||declared!==expectedDigest||digest(body)!==expectedDigest)throw new Error('Source image artifact manifest identity mismatch');
  artifactBody(body);if(body.audit){const {digest:declaredAudit,...audit}=body.audit;if(audit.kind!=='SourceImageArchiveAudit'||audit.archiveDigest!==body.archiveDigest||audit.archiveBytes!==body.archiveBytes||declaredAudit!==digest(audit))throw new Error('Source image archive audit identity mismatch');}return value;
}
const fsyncDirectory=syncDirectoryAsync;
async function exactFile(file,maximum){
  const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try { const stat=await handle.stat(); if(!stat.isFile()||stat.size<1||stat.size>maximum)throw new Error('Source image artifact archive bounds'); return stat.size; }
  finally { await handle.close(); }
}
const successfulArchiveAudits=new Map();
// v3: binary members whose only private-key PEM blocks are published
// self-test vectors (GnuTLS power-on self-test keys) are admitted and listed.
export const archiveAuditPolicy='oci-private-key-audit-v3';
/** Reuse only this process's completed audit of the exact archive bytes.
 * Portable metadata is evidence, never authority to bypass the first audit. */
export async function auditSourceBuildImageArchive(file,{maxBytes=DEFAULT_SOURCE_IMAGE_ARTIFACT_MAX_BYTES,label='retained source image OCI archive',signal}={}) {
  bytes(maxBytes);signal?.throwIfAborted();
  const before=await fs.lstat(file,{bigint:true});
  if(!before.isFile()||before.size<1n||before.size>BigInt(maxBytes))throw new Error('Source image artifact archive bounds');
  const {createHash}=await import('node:crypto');const hash=createHash('sha256');
  let tail=Buffer.alloc(0),count=0,rawError,rawExplained=true;
  for await(const chunk of createReadStream(file,{flags:constants.O_RDONLY|constants.O_NOFOLLOW})){
    signal?.throwIfAborted();count+=chunk.length;if(count>maxBytes)throw new Error('Source image artifact archive bounds');hash.update(chunk);
    const window=tail.length?Buffer.concat([tail,chunk]):chunk;
    try{assertNoRetainedPrivateKeyBytes(window,{label});}catch(error){rawError??=error;if(rawExplained&&!rawPrivateKeyBlocksArePublishedSelfTestVectors([window]))rawExplained=false;}
    tail=window.subarray(Math.max(0,window.length-96));
  }
  const archiveDigest='sha256:'+hash.digest('hex'),key=archiveAuditPolicy+':'+archiveDigest;
  let audit=successfulArchiveAudits.get(key);
  if(!audit){
    // Keep the detailed member-path error used by owned sanitization; a raw
    // archive header detection must not hide the structured layer diagnostic.
    signal?.throwIfAborted();const members=await assertNoRetainedPrivateKeyOciArchiveFile(file,{label,maxBytes,signal});signal?.throwIfAborted();
    // The whole-archive raw scan cannot see member boundaries (an uncompressed
    // `docker image save` layer exposes library bytes to it). A raw hit is
    // explained only when the member audit admitted binary members AND every
    // block the raw scan saw is a published self-test vector.
    const admitted=members?.admittedBinaryPemMembers??[];
    if(rawError&&!(admitted.length&&rawExplained))throw rawError;
    // Excluded material is listed by member identity only (path, file digest,
    // admission basis, public vector names), never by key bytes.
    const body={kind:'SourceImageArchiveAudit',policyVersion:archiveAuditPolicy,archiveDigest,archiveBytes:count,...(admitted.length?{admittedBinaryPemMembers:admitted}:{})};
    audit={...body,digest:digest(body)};
  }
  const after=await fs.lstat(file,{bigint:true});
  if(['dev','ino','size','mtimeNs','ctimeNs'].some(key=>before[key]!==after[key])||BigInt(count)!==before.size)throw new Error('Source image archive changed during audit');
  if(!successfulArchiveAudits.has(key)){if(successfulArchiveAudits.size>=64)successfulArchiveAudits.delete(successfulArchiveAudits.keys().next().value);successfulArchiveAudits.set(key,audit);}
  return {...audit};
}

function receiptIdentity(receipt){
  if(receipt?.kind!=='SourceBuildReceipt')throw new Error('Source build receipt required for artifact retention');
  if(!imageId.test(receipt?.dockerfileDigest)||!Array.isArray(receipt?.baseImages)||receipt.baseImages.some(reference=>typeof reference!=='string')||receipt.baseImagesPinned!==true)throw new Error('Source build receipt lacks immutable recipe provenance');
  return digest({kind:receipt.kind,revision:receipt.revision,sourceDigest:receipt.sourceDigest,patchDigest:receipt.patchDigest,dockerfileDigest:receipt.dockerfileDigest,baseImages:[...receipt.baseImages].sort(),baseImagesPinned:true,effectiveSourceDigest:receipt.effectiveSourceDigest,image:receipt.image});
}

/** Export one OCI worker materialization of a backend-neutral execution capsule.
 * The capsule remains the public source-build output. OCI archives are only one
 * materialization; MicroVM rootfs, language caches and registry references can
 * be added without changing the repository-discovery contract. */
export async function retainSourceBuildImage({backend,receipt,directory,maxBytes=DEFAULT_SOURCE_IMAGE_ARTIFACT_MAX_BYTES,physicalFence,prebuiltArchive}={}){
  if(!backend?.run||!backend?.resolve)throw new Error('OCI backend required for source image retention');
  directory=ownedDirectory(directory);bytes(maxBytes);const expected=image(receipt?.image);const sourceReceiptDigest=receiptIdentity(receipt);
  if(physicalFence!==undefined&&typeof physicalFence.withAdmissionAsync!=='function')throw new Error('Source image artifact fence must support async admission');
  const supplied=prebuiltArchive===undefined?null:path.resolve(prebuiltArchive);
  if(supplied!==null&&supplied!==path.join(directory,'.build-output.oci.tar'))throw new Error('Prebuilt source image archive must be owned by artifact directory');
  if(supplied===null){try { await fs.mkdir(directory,{mode:0o700}); } catch(error) { if(error.code==='EEXIST')throw new Error('Source image artifact directory must be fresh');throw error; }}
  else { const stat=await fs.stat(directory); if(!stat.isDirectory())throw new Error('Source image artifact directory missing'); }
  const archive=path.join(directory,archiveName),temporary=path.join(directory,'.'+randomUUID()+'.oci.tmp');
  try {
    if(supplied===null){const save=()=>backend.run(['image','save','--output',temporary,expected],{timeout:1800000});if(physicalFence)await physicalFence.withAdmissionAsync({writer:'source-build-image-archive',maximumWriteBytes:maxBytes},save);else await save();}
    const candidate=supplied??temporary,archiveBytes=await exactFile(candidate,maxBytes),audit=await auditSourceBuildImageArchive(candidate,{maxBytes}),archiveDigest=audit.archiveDigest;
    await fs.rename(candidate,archive);await fsyncDirectory(directory);
    const body={...artifactBody({image:expected,archiveDigest,archiveBytes,sourceReceiptDigest}),audit},manifest={...body,digest:digest(body)};
    assertReusableArtifactMetadata(manifest,{label:'retained source image manifest'});
    atomicWrite(path.join(directory,manifestName),manifest);await fsyncDirectory(directory);
    const retention={kind:'SourceBuildImageRetention',version:1,artifactDigest:manifest.digest,status:'retained',archive:archiveName,archiveDigest,archiveBytes};
    atomicWrite(path.join(directory,retentionName),retention);await fsyncDirectory(directory);
    const materialization={kind:'oci-archive-v1',directory,digest:manifest.digest,image:expected,archiveDigest,archiveBytes,maxBytes};
    const capsuleBody={kind:'ExecutionCapsule',version:1,sourceReceiptDigest,outputs:[{id:'primary',kind:'container-image',identity:expected}],materializations:[materialization]};
    return {...materialization,executionCapsule:{...capsuleBody,digest:digest(capsuleBody)}};
  } catch(error) { await fs.rm(directory,{recursive:true,force:true});throw error; }
}

export async function readSourceBuildImageArtifact(reference,{maxBytes=reference?.maxBytes??DEFAULT_SOURCE_IMAGE_ARTIFACT_MAX_BYTES,signal}={}){
  const directory=ownedDirectory(reference?.directory);bytes(maxBytes);
  if(!imageId.test(reference?.digest)||!imageId.test(reference?.image)||!imageId.test(reference?.archiveDigest)||!Number.isSafeInteger(reference?.archiveBytes))throw new Error('Invalid source image artifact reference');
  const manifest=validateManifest(JSON.parse(await fs.readFile(path.join(directory,manifestName),'utf8')),reference.digest);assertReusableArtifactMetadata(manifest,{label:'retained source image manifest'});
  if(manifest.image!==reference.image||manifest.archiveDigest!==reference.archiveDigest||manifest.archiveBytes!==reference.archiveBytes)throw new Error('Source image artifact receipt mismatch');
  const retention=JSON.parse(await fs.readFile(path.join(directory,retentionName),'utf8'));
  if(retention?.kind!=='SourceBuildImageRetention'||retention.version!==1||retention.artifactDigest!==reference.digest||retention.status!=='retained'||retention.archiveDigest!==manifest.archiveDigest||retention.archiveBytes!==manifest.archiveBytes)throw new Error('Source image artifact is not retained');
  const archive=path.join(directory,manifest.archive),audit=await auditSourceBuildImageArchive(archive,{maxBytes,signal});if(await exactFile(archive,maxBytes)!==manifest.archiveBytes||audit.archiveDigest!==manifest.archiveDigest)throw new Error('Source image artifact archive identity mismatch');
  return {directory,manifest,retention,archive,audit};
}

/** Ensure an exact source-built image exists on this engine. It never pulls a
 * mutable reference: a missing image can only be loaded from the retained OCI
 * archive whose manifest is bound into the source-build receipt/plan. */
export async function restoreSourceBuildImage({backend,reference,signal,storagePolicy,scheduler,schedulerOwner,timeoutMs}={}){
  if(!backend?.run||!backend?.resolve)throw new Error('OCI backend required for source image restoration');
  if(timeoutMs!==undefined&&(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>1800000))throw new Error('Invalid source image restoration timeout');
  signal?.throwIfAborted();const retained=await readSourceBuildImageArtifact(reference,{signal});
  try {
    const existing=await backend.resolve(retained.manifest.image);
    signal?.throwIfAborted();
    if(existing!==retained.manifest.image)throw new Error('Existing source image content identity mismatch');
    return {restored:false,image:retained.manifest.image,artifactDigest:reference.digest};
  } catch(cause) {
    signal?.throwIfAborted();
    // A failed connection, permission check, or identity check is not evidence
    // that an image is absent. Only the daemon's exact missing-image response
    // authorizes a load, which may write substantial data to the engine.
    if(!isMissingDockerImageError(cause,retained.manifest.image))throw Object.assign(new Error('Owned image engine could not inspect the verified source artifact',{cause}),{code:'SOURCE_IMAGE_ENGINE_UNAVAILABLE'});
  }
  signal?.throwIfAborted();
  try {if(storagePolicy)await runOwnedImageWrite({backend,operation:{kind:'load',archive:retained.archive,expectedImage:retained.manifest.image},storagePolicy,scheduler,schedulerOwner,signal,...(timeoutMs===undefined?{}:{timeoutMs})});else await backend.run(['image','load','--input',retained.archive],{timeout:timeoutMs??1800000,signal});signal?.throwIfAborted();if(await backend.resolve(retained.manifest.image)!==retained.manifest.image)throw new Error('Restored source image content identity mismatch');}
  catch(cause){if(isImageWriteOperationalError(cause))throw cause;signal?.throwIfAborted();throw Object.assign(new Error('Owned image engine could not restore the verified source artifact',{cause}),{code:'SOURCE_IMAGE_ENGINE_UNAVAILABLE'});}
  return {restored:true,image:retained.manifest.image,artifactDigest:reference.digest};
}

async function releaseIntent(reference){
  const directory=ownedDirectory(reference?.directory);const retention=JSON.parse(await fs.readFile(path.join(directory,retentionName),'utf8'));
  if(retention?.kind!=='SourceBuildImageRetention'||retention.version!==1||retention.artifactDigest!==reference.digest||retention.archive!==archiveName||retention.archiveDigest!==reference.archiveDigest||retention.archiveBytes!==reference.archiveBytes||!['releasing','released'].includes(retention.status))throw new Error('Source image artifact release intent mismatch');
  return {directory,retention,archive:path.join(directory,archiveName)};
}
/** Releasing a retained image archive is an explicit terminal action. It never
 * removes the engine image, which may be owned by an active world. A durable
 * `releasing` intent lets the exact same reference finish cleanup after a crash. */
export async function releaseSourceBuildImageArtifact({reference}={}){
  let retained;try{retained=await readSourceBuildImageArtifact(reference);}catch(error){
    let intent;try{intent=await releaseIntent(reference);}catch{throw error;}
    await fs.rm(intent.archive,{force:true});await fs.rm(path.join(intent.directory,manifestName),{force:true});
    const retention={...intent.retention,status:'released',releasedAt:intent.retention.releasedAt??new Date().toISOString()};
    atomicWrite(path.join(intent.directory,retentionName),retention);await fsyncDirectory(intent.directory);
    return {released:true,recovered:true,directory:intent.directory,artifactDigest:reference.digest};
  }
  const releasing={...retained.retention,status:'releasing',releaseStartedAt:new Date().toISOString()};
  atomicWrite(path.join(retained.directory,retentionName),releasing);await fsyncDirectory(retained.directory);
  await fs.rm(retained.archive,{force:true});await fs.rm(path.join(retained.directory,manifestName),{force:true});
  const retention={...releasing,status:'released',releasedAt:new Date().toISOString()};
  atomicWrite(path.join(retained.directory,retentionName),retention);await fsyncDirectory(retained.directory);
  return {released:true,recovered:false,directory:retained.directory,artifactDigest:reference.digest};
}
