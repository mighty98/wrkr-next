import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {hostname} from 'node:os';
import {randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {atomicWrite,readJson,digest,exclusiveLock} from '@thewrkr/worlds-store/core/persistence';
import {pythonCommand} from '@thewrkr/worlds-core/core/host-platform';
import {readDockerEngineId,assertDockerEngineId} from '@thewrkr/worlds-worker/container/docker-engine-identity';
const imageId=/^sha256:[a-f0-9]{64}$/;
const safePath=value=>typeof value==='string'&&value.length<=4096&&!value.includes('\\')&&!/[\x00-\x1f]/.test(value)&&value.split('/').every(p=>p&&p!=='.'&&p!=='..');
async function readRegular(file,max){const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{const stat=await handle.stat();if(!stat.isFile()||stat.size>max)throw new Error('Artifact file size/type bound');const bytes=Buffer.alloc(stat.size+1);let count=0;while(count<bytes.length){const {bytesRead}=await handle.read(bytes,count,bytes.length-count,null);if(!bytesRead)break;count+=bytesRead;}if(count!==stat.size)throw new Error('Artifact file changed during read');return bytes.subarray(0,count);}finally{await handle.close();}}
function validateManifest(manifest,expected){
 const {digest:supplied,...body}=manifest??{};
 if(!imageId.test(expected)||supplied!==expected||digest(body)!==expected||manifest.kind!=='BuildArtifact'||manifest.version!==1||!imageId.test(manifest.image)||!Array.isArray(manifest.files)||!manifest.files.length||manifest.files.length>20000)throw new Error('Invalid build artifact manifest');
 let total=0;const names=new Set();for(const file of manifest.files){if(!safePath(file.path)||names.has(file.path)||!imageId.test(file.digest)||!Number.isSafeInteger(file.size)||file.size<0||file.size>16777216||!Number.isInteger(file.mode)||file.mode<0o600||(file.mode&~0o711)!==0)throw new Error('Invalid build artifact file');names.add(file.path);total+=file.size;}
 if(total>67108864||total!==manifest.totalBytes)throw new Error('Build artifact capacity exceeded');return manifest;
}
async function checkedFile(root,relative){let current=root;for(const [index,part]of relative.split('/').entries()){current=path.join(current,part);const info=await fs.lstat(current);if(info.isSymbolicLink()||(index===relative.split('/').length-1?!info.isFile():!info.isDirectory()))throw new Error('Artifact paths must contain regular files and directories');}return current;}
/** Copy only manifest-bound bytes into a private build stage; never trust a mutable input directory as a context. */
export async function materializeBuildArtifact({directory,digest:expected},destination,{maxBytes=67108864,physicalFence}={}){
 if(!Number.isSafeInteger(maxBytes)||maxBytes<0)throw new Error('Invalid artifact staging byte ceiling');
 if(physicalFence!==undefined&&typeof physicalFence.withAdmissionAsync!=='function')throw new Error('Artifact physical fence must support async admission');
 const bytes=await readRegular(path.join(directory,'artifact.json'),8388608);
 const manifest=validateManifest(JSON.parse(bytes),expected);if(manifest.totalBytes>maxBytes)throw Object.assign(new Error('Build artifact exceeds remaining staging quota'),{code:'BUILD_STAGING_FULL'});const source=path.join(directory,'files');if(!(await fs.lstat(source)).isDirectory())throw new Error('Artifact files directory required');
 const copy=async()=>{let created=false;try{await fs.mkdir(destination,{recursive:false,mode:0o700});created=true;for(const record of manifest.files){const file=await checkedFile(source,record.path),stat=await fs.stat(file);if(stat.size!==record.size)throw new Error('Artifact file size mismatch');const content=await readRegular(file,record.size);if(content.length!==record.size||digest(content)!==record.digest)throw new Error('Artifact content digest mismatch');const target=path.join(destination,record.path);await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});await fs.writeFile(target,content,{flag:'wx',mode:record.mode});}}catch(error){if(created)await fs.rm(destination,{recursive:true,force:true});throw error}}
 if(physicalFence)await physicalFence.withAdmissionAsync({writer:'build-artifact-copy',maximumWriteBytes:manifest.totalBytes},copy);else await copy()
 return {digest:manifest.digest,image:manifest.image,sourcePath:manifest.sourcePath,provenance:manifest.provenance,totalBytes:manifest.totalBytes,fileCount:manifest.files.length};
}
async function cleanup(backend,lease,save){
 let info;try{info=JSON.parse(await backend.run(['inspect',lease.name]))[0];}catch(error){if(!/No such|not found/.test(error.message))throw error;}
 if(info){if(info.Config.Labels?.['dev.worlds.build-artifact']!==lease.name||info.Image!==lease.image||lease.containerId&&lease.containerId!==info.Id||info.State.Running)throw new Error('Artifact container ownership/state mismatch');lease.volumes=(info.Mounts??[]).filter(m=>m.Type==='volume').map(m=>m.Name);if(lease.volumes.some(name=>!/^([a-f0-9]{64})$/.test(name)))throw new Error('Unexpected artifact volume ownership');save();await backend.run(['rm','-v',info.Id]);}
 const remaining=(await backend.run(['ps','-aq','--filter',`name=^/${lease.name}$`])).trim();if(remaining)throw new Error('Artifact container cleanup incomplete');for(const volume of lease.volumes??[]){if(!/^[a-f0-9]{64}$/.test(volume))throw new Error('Invalid artifact volume identity');if((await backend.run(['volume','ls','-q','--filter',`name=^${volume}$`])).trim())throw new Error('Artifact volume cleanup incomplete');}lease.cleanup={verified:true,volumes:lease.volumes??[]};save();
}
/** A crashed extraction may leave bytes that are not manifest-bound.  They are
 * neither reusable nor safe to retain: recovery owns exactly the literal
 * staging directory next to the lease and removes it only after Docker
 * ownership cleanup has been verified. */
async function reclaimIncompleteArtifactStaging(receiptFile){
 const directory=path.dirname(receiptFile),staging=path.join(directory,'files');
 let stat;try{stat=await fs.lstat(staging);}catch(error){if(error.code==='ENOENT')return {stagingDirectoryAbsent:true,reclaimedBytes:0};throw error;}
 const reclaimedBytes=stat.isDirectory()?await directoryBytes(staging):0;
 await fs.rm(staging,{recursive:true,force:true,maxRetries:3,retryDelay:25});
 try{await fs.lstat(staging);throw new Error('Incomplete artifact staging cleanup incomplete');}catch(error){if(error.code==='ENOENT')return {stagingDirectoryAbsent:true,reclaimedBytes};throw error;}
}
async function directoryBytes(root){
 let total=0;const entries=await fs.readdir(root,{withFileTypes:true});for(const entry of entries){const target=path.join(root,entry.name);if(entry.isDirectory())total+=await directoryBytes(target);else if(entry.isFile())total+=(await fs.lstat(target)).size;}return total;
}
export async function recoverBuildArtifactLease({backend,receiptFile,physicalFence}){
 if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('Artifact physical fence must support admission');
 const release=exclusiveLock(receiptFile+'.writer');try{const lease=readJson(receiptFile);if(lease?.kind!=='BuildArtifactLease'||!/^worlds-artifact-[a-f0-9-]{36}$/.test(lease.name)||!imageId.test(lease.image)||!Number.isSafeInteger(lease.ownerPid)||lease.ownerPid<1||lease.ownerHost!==hostname())throw new Error('Invalid artifact lease or host');let existingBytes;try{existingBytes=(await fs.lstat(receiptFile)).size;}catch(error){if(error.code==='ENOENT')existingBytes=0;else throw error;}const save=()=>{const bytes=Buffer.byteLength(JSON.stringify(lease,null,2)),publish=()=>atomicWrite(receiptFile,lease);if(physicalFence)physicalFence.withAdmission({writer:'build-artifact-recovery',maximumWriteBytes:bytes+existingBytes},publish);else publish();existingBytes=bytes;};if(lease.status==='complete'&&lease.cleanup?.verified)return lease;try{process.kill(lease.ownerPid,0);throw new Error('Artifact owner remains alive');}catch(error){if(error.code!=='ESRCH')throw error;}await assertDockerEngineId(backend,lease.engineId,'Artifact engine identity changed');if(lease.cleanup?.verified){const manifest=JSON.parse(await readRegular(path.join(path.dirname(receiptFile),'artifact.json'),8388608));validateManifest(manifest,manifest.digest);if(manifest.image!==lease.image||manifest.sourcePath!==lease.sourcePath)throw new Error('Recovered artifact manifest does not match lease');lease.status='recovered-complete';lease.artifactDigest=manifest.digest;lease.recovery={publication:'manifest',verified:true};save();return lease;}await cleanup(backend,lease,save);const staging=await reclaimIncompleteArtifactStaging(receiptFile);lease.status='recovered';lease.recovery={publication:'absent',verified:true,...staging};save();return lease;}finally{release();}
}
/** Reads a stopped content-pinned image. Python 3's standard tar parser is an explicit optional prerequisite. */
export async function exportBuildArtifact({backend,image,sourcePath,directory,fileSuffixes=[],sourceBuildReceipt,python,physicalFence}){
 if(!imageId.test(image)||!sourcePath?.startsWith('/')||!safePath(sourcePath.slice(1))||!Array.isArray(fileSuffixes)||fileSuffixes.length>16||fileSuffixes.some(s=>typeof s!=='string'||!s.startsWith('.')||s.length>64||/[\\/\x00-\x1f]/.test(s)))throw new Error('Invalid image artifact selection');
 if(physicalFence!==undefined&&(typeof physicalFence.withAdmission!=='function'||typeof physicalFence.withAdmissionAsync!=='function'))throw new Error('Artifact physical fence must support admission');
 directory=path.resolve(directory);await fs.mkdir(directory,{recursive:true,mode:0o700});const receiptFile=path.join(directory,'lease.json'),release=exclusiveLock(receiptFile+'.writer');
 let lease;try{
  if(readJson(receiptFile)||await fs.readdir(directory).then(names=>names.some(n=>n!=='lease.json.writer')))throw new Error('Artifact export requires a fresh directory');
  const info=JSON.parse(await backend.run(['image','inspect',image]))[0];if(info.Id!==image)throw new Error('Artifact image mismatch');
  let provenance=null;if(sourceBuildReceipt){if(sourceBuildReceipt.kind!=='SourceBuildReceipt'||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(sourceBuildReceipt.revision??'')||!imageId.test(sourceBuildReceipt.sourceDigest)||!imageId.test(sourceBuildReceipt.patchDigest)||!imageId.test(sourceBuildReceipt.effectiveSourceDigest)||!Array.isArray(sourceBuildReceipt.patches)||sourceBuildReceipt.patches.length>32||digest(sourceBuildReceipt.patches)!==sourceBuildReceipt.patchDigest||!imageId.test(sourceBuildReceipt.dockerfileDigest)||sourceBuildReceipt.baseImagesPinned!==true||!Array.isArray(sourceBuildReceipt.baseImages)||sourceBuildReceipt.baseImages.some(value=>typeof value!=='string'||(value!=='scratch'&&!/@sha256:[a-f0-9]{64}$/i.test(value)))||digest({sourceDigest:sourceBuildReceipt.sourceDigest,patchDigest:sourceBuildReceipt.patchDigest,dockerfileDigest:sourceBuildReceipt.dockerfileDigest,...(sourceBuildReceipt.artifactContexts?{artifactContexts:sourceBuildReceipt.artifactContexts}:{})})!==sourceBuildReceipt.effectiveSourceDigest||sourceBuildReceipt.image!==image||info.Config.Labels?.['org.opencontainers.image.revision']!==sourceBuildReceipt.revision||info.Config.Labels?.['dev.worlds.source']!==sourceBuildReceipt.effectiveSourceDigest)throw new Error('Artifact source receipt/image labels mismatch');provenance={receiptDigest:digest(sourceBuildReceipt),revision:sourceBuildReceipt.revision,effectiveSourceDigest:sourceBuildReceipt.effectiveSourceDigest};}
  lease={kind:'BuildArtifactLease',name:'worlds-artifact-'+randomUUID(),image,sourcePath,ownerPid:process.pid,ownerHost:hostname(),engineId:await readDockerEngineId(backend),status:'allocating',cleanup:{verified:false}};if(!lease.engineId)throw new Error('Artifact engine identity unavailable');const save=()=>{const existing=readJson(receiptFile);const publish=()=>atomicWrite(receiptFile,lease),maximumWriteBytes=Buffer.byteLength(JSON.stringify(lease,null,2))+(existing?Buffer.byteLength(JSON.stringify(existing,null,2)):0);return physicalFence?physicalFence.withAdmission({writer:'build-artifact-lease',maximumWriteBytes},publish).result:publish();};save();
  let result,failure;try{
   lease.containerId=(await backend.run(['create','--name',lease.name,'--network','none','--label',`dev.worlds.build-artifact=${lease.name}`,'--entrypoint','/bin/false',image])).trim();lease.status='extracting';save();
   if(process.env.WORLDS_ARTIFACT_CRASH_WITNESS){await fs.writeFile(process.env.WORLDS_ARTIFACT_CRASH_WITNESS,JSON.stringify({name:lease.name,containerId:lease.containerId,engineId:lease.engineId}),{flag:'wx',mode:0o600});await new Promise(()=>setInterval(()=>{},1000));}
   const extractor=fileURLToPath(new URL('./build-artifact-extract.py',import.meta.url));
   // An explicit interpreter wins; otherwise probe, since Windows' python3 may be a Store stub.
   const [interpreter,...interpreterArgs]=python?[python]:pythonCommand();
   const extract=()=>new Promise((resolve,reject)=>{
    const cpArgs=typeof backend.commandArgs==='function'?backend.commandArgs(['cp',lease.containerId+':'+sourcePath,'-']):['cp',lease.containerId+':'+sourcePath,'-'];
    const cp=spawn(backend.binary??'docker',cpArgs,{stdio:['ignore','pipe','pipe']}),py=spawn(interpreter,[...interpreterArgs,extractor,path.join(directory,'files'),path.posix.basename(sourcePath),JSON.stringify(fileSuffixes)],{stdio:['pipe','pipe','pipe']});
    let stdout='',stderr='',completed=0,failed=false;const timer=setTimeout(()=>fail(new Error('Artifact extraction timeout')),60000);
    function fail(error){if(failed)return;failed=true;clearTimeout(timer);cp.kill('SIGKILL');py.kill('SIGKILL');reject(error);}
    for(const child of [cp,py]){child.on('error',fail);child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-8192);});child.on('close',code=>{if(code!==0)return fail(new Error('Artifact extraction failed: '+stderr));if(++completed===2&&!failed){clearTimeout(timer);try{resolve(JSON.parse(stdout));}catch(error){fail(error);}}});}
    cp.stdout.pipe(py.stdin);py.stdin.on('error',fail);py.stdout.on('data',chunk=>{stdout+=chunk;if(stdout.length>8388608)fail(new Error('Artifact metadata capacity exceeded'));});
   });result=physicalFence?await physicalFence.withAdmissionAsync({writer:'build-artifact-extraction',maximumWriteBytes:67108864},extract).then(value=>value.result):await extract();
   if(process.env.WORLDS_ARTIFACT_EXTRACTED_CRASH_WITNESS){await fs.writeFile(process.env.WORLDS_ARTIFACT_EXTRACTED_CRASH_WITNESS,JSON.stringify({name:lease.name,containerId:lease.containerId,engineId:lease.engineId,totalBytes:result.totalBytes}),{flag:'wx',mode:0o600});await new Promise(()=>setInterval(()=>{},1000));}
  }catch(error){failure=error;}finally{try{await cleanup(backend,lease,save);}catch(error){failure??=error;}}
  if(failure){lease.status='failed';lease.error=failure.message;save();throw failure;}
  const body={kind:'BuildArtifact',version:1,image,sourcePath,fileSuffixes,provenance,...result};const manifest={...body,digest:digest(body)};validateManifest(manifest,manifest.digest);const manifestFile=path.join(directory,'artifact.json'),manifestPublish=()=>atomicWrite(manifestFile,manifest),manifestBytes=Buffer.byteLength(JSON.stringify(manifest,null,2));if(physicalFence)physicalFence.withAdmission({writer:'build-artifact-manifest',maximumWriteBytes:manifestBytes},manifestPublish);else manifestPublish();if(process.env.WORLDS_ARTIFACT_MANIFEST_CRASH_WITNESS){await fs.writeFile(process.env.WORLDS_ARTIFACT_MANIFEST_CRASH_WITNESS,JSON.stringify({name:lease.name,containerId:lease.containerId,engineId:lease.engineId,artifactDigest:manifest.digest}),{flag:'wx',mode:0o600});await new Promise(()=>setInterval(()=>{},1000));}lease.status='complete';lease.artifactDigest=manifest.digest;save();return {directory,...manifest,cleanup:lease.cleanup};
 }finally{release();}
}
