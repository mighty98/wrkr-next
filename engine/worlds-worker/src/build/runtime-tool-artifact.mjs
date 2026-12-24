import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {digest,exclusiveLock} from '@thewrkr/worlds-store/core/persistence';
import {createAssuranceSourceLease} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
const run=promisify(execFile),owned=new WeakMap();
export const PYTHON_TOOL=Object.freeze({provider:'python-build-standalone',catalogVersion:1,release:'20260901',releaseId:380696527,assetId:539915928,version:'3.12.14',platform:'linux/arm64',libc:'glibc',target:'aarch64-unknown-linux-gnu',archiveBytes:29199399,archiveDigest:'sha256:577b4bec0793ad1ff0cbff9adbd0df078eddde38a4c41bf5d83ad381a85ee39d',url:'https://github.com/astral-sh/python-build-standalone/releases/download/20260901/cpython-3.12.14%2B20260901-aarch64-unknown-linux-gnu-install_only_stripped.tar.gz'});
async function hashFile(file,max){const h=createHash('sha256');let bytes=0;const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);try{const s=await handle.stat();if(!s.isFile()||s.size>max)throw Error('Runtime tool file type/size differs');for await(const chunk of handle.createReadStream({autoClose:false})){bytes+=chunk.length;if(bytes>max)throw Error('Runtime tool byte ceiling');h.update(chunk);}if(bytes!==s.size)throw Error('Runtime tool file changed');return {digest:'sha256:'+h.digest('hex'),bytes};}finally{await handle.close();}}
async function reserve(directory,bytes,physicalFence,writer,fn){const stat=await fs.statfs(directory);if(Number(stat.bavail)*Number(stat.bsize)<bytes+512*1024*1024)throw Error('Runtime tool staging lacks reserved headroom');return physicalFence?(await physicalFence.withAdmissionAsync({writer,maximumWriteBytes:bytes},fn)).result:fn();}
async function download(file,signal){
 let url=PYTHON_TOOL.url,response;
 for(let i=0;i<5;i++){
  const u=new URL(url);if(u.protocol!=='https:'||!['github.com','release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(u.hostname)||u.username||u.password)throw Error('Runtime tool redirect outside official provider');
  response=await fetch(url,{redirect:'manual',signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(180000)])});
  if([301,302,303,307,308].includes(response.status)){await response.body?.cancel();url=new URL(response.headers.get('location'),url).href;continue;}break;
 }
 if(!response?.ok||!response.body)throw Error('Official runtime tool download failed');
 const handle=await fs.open(file,'wx',0o600);let bytes=0;try{for await(const chunk of response.body){bytes+=chunk.length;if(bytes>PYTHON_TOOL.archiveBytes)throw Error('Runtime tool download exceeds pinned size');await handle.writeFile(chunk);}await handle.sync();}finally{await handle.close();}
}
/** Acquisition authorizes only a typed build input. Native runtime authority is
 * minted by the separate verifier after execution in the exact source image. */
export async function acquireRuntimeToolArtifact(options={}){return acquireArtifact(options,false);}
/** Recompute the same receipt without writing an OCI layer. This description
 * grants no build or runtime authority; only acquisition enters the owned map. */
export async function describeRuntimeToolArtifact(options={}){return acquireArtifact(options,true);}
async function acquireArtifact({source,allowNetwork=false,signal,physicalFence},describeOnly){
 source={...source};await fs.mkdir(source.cacheDirectory,{recursive:true,mode:0o700});const rootStat=await fs.lstat(source.cacheDirectory);if(!rootStat.isDirectory()||rootStat.isSymbolicLink())throw Error('Runtime tool cache root must be a real directory');source.cacheDirectory=await fs.realpath(source.cacheDirectory);let cache=path.join(source.cacheDirectory,'runtime-tool-archives');await fs.mkdir(cache,{recursive:true,mode:0o700});const cacheStat=await fs.lstat(cache);if(!cacheStat.isDirectory()||cacheStat.isSymbolicLink())throw Error('Runtime tool cache must be a real directory');cache=await fs.realpath(cache);
 const archive=path.join(cache,PYTHON_TOOL.archiveDigest.slice(7)+'.tar.gz'),unlock=exclusiveLock(archive+'.writer');let lease,completed=false;
 try{
  try{await fs.lstat(archive);}catch(error){if(error.code!=='ENOENT')throw error;if(!allowNetwork)throw Error('Pinned runtime tool is unavailable without acquisition authorization');
   lease=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});const temporary=path.join(lease.directory,'download.tar.gz');
   await reserve(cache,PYTHON_TOOL.archiveBytes,physicalFence,'runtime-tool-download',()=>download(temporary,signal));const actual=await hashFile(temporary,PYTHON_TOOL.archiveBytes);if(actual.digest!==PYTHON_TOOL.archiveDigest||actual.bytes!==PYTHON_TOOL.archiveBytes)throw Error('Official runtime tool digest differs');await fs.rename(temporary,archive);
  }
  const actual=await hashFile(archive,PYTHON_TOOL.archiveBytes);if(actual.digest!==PYTHON_TOOL.archiveDigest||actual.bytes!==PYTHON_TOOL.archiveBytes)throw Error('Cached runtime tool digest differs');
  lease??=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});const layout=path.join(lease.directory,'layout'),blobs=path.join(layout,'blobs','sha256');if(!describeOnly)await fs.mkdir(blobs,{recursive:true,mode:0o700});
  const layer=describeOnly?'-':path.join(lease.directory,'layer.tar'),report=path.join(lease.directory,'manifest.json');
  const normalization=await reserve(cache,(describeOnly?16:144)*1024*1024,physicalFence,'runtime-tool-normalization',()=>run('python3',[fileURLToPath(new URL('./runtime-tool-archive.py',import.meta.url)),archive,layer,report,...(describeOnly?['--describe-only']:[])],{signal,timeout:60000,maxBuffer:65536}));
  if((await fs.stat(report)).size>16*1024*1024)throw Error('Runtime tool manifest exceeds capacity');
  const manifest=JSON.parse(await fs.readFile(report,'utf8'));const executable=manifest.files.find(file=>file.path==='python/bin/python3.12');if(executable?.elf?.class!==2||executable.elf.encoding!==1||executable.elf.machine!==183||manifest.files.some(file=>file.elf&&file.elf.machine!==183))throw Error('Runtime tool ELF platform differs from reviewed catalog');
  const layerInfo=JSON.parse(normalization.stdout);
  if(!/^sha256:[a-f0-9]{64}$/.test(layerInfo.digest??'')||!Number.isSafeInteger(layerInfo.bytes)||layerInfo.bytes<1||layerInfo.bytes>128*1024*1024)throw Error('Invalid normalized runtime tool layer identity');
  if(!describeOnly){const actualLayer=await hashFile(layer,128*1024*1024);if(actualLayer.digest!==layerInfo.digest||actualLayer.bytes!==layerInfo.bytes)throw Error('Runtime tool layer differs from normalization stream');}
  if((await hashFile(archive,PYTHON_TOOL.archiveBytes)).digest!==PYTHON_TOOL.archiveDigest)throw Error('Provider archive changed during normalization');
  // Linux extraction preserves case-distinct upstream names on any host filesystem.
  if(!describeOnly)await fs.rename(layer,path.join(blobs,layerInfo.digest.slice(7)));
  const put=async value=>{const bytes=Buffer.from(JSON.stringify(value)),identity=digest(bytes);if(!describeOnly)await fs.writeFile(path.join(blobs,identity.slice(7)),bytes,{flag:'wx',mode:0o600});return {digest:identity,size:bytes.length};};
  const config=await put({architecture:'arm64',os:'linux',config:{},rootfs:{type:'layers',diff_ids:[layerInfo.digest]}});
  const imageManifest=await put({schemaVersion:2,mediaType:'application/vnd.oci.image.manifest.v1+json',config:{mediaType:'application/vnd.oci.image.config.v1+json',...config},layers:[{mediaType:'application/vnd.oci.image.layer.v1.tar',digest:layerInfo.digest,size:layerInfo.bytes}]});
  if(!describeOnly){await fs.writeFile(path.join(layout,'index.json'),JSON.stringify({schemaVersion:2,manifests:[{mediaType:'application/vnd.oci.image.manifest.v1+json',...imageManifest,annotations:{'org.opencontainers.image.ref.name':'runtime-tool'}}]}),{flag:'wx',mode:0o600});await fs.writeFile(path.join(layout,'oci-layout'),JSON.stringify({imageLayoutVersion:'1.0.0'}),{flag:'wx',mode:0o600});}
  const body={kind:'RuntimeToolBuildArtifact',version:1,provider:PYTHON_TOOL,manifestDigest:digest(manifest),layerDigest:layerInfo.digest,layerBytes:layerInfo.bytes,manifestImageDigest:imageManifest.digest,totalBytes:manifest.totalBytes,entryCount:manifest.files.length,policy:manifest.policy};
  const receipt=Object.freeze({...body,digest:digest(body)});if(describeOnly)return receipt;
  let handle,closing;handle=Object.freeze({receipt,release:()=>closing??=(async()=>{owned.delete(handle);await lease.close();})()});owned.set(handle,{layout,receipt,blobs:[layerInfo.digest,config.digest,imageManifest.digest],metadata:await Promise.all(['index.json','oci-layout'].map(async name=>({name,...await hashFile(path.join(layout,name),65536)})))});completed=true;return handle;
 }finally{unlock();if(!completed)await lease?.close();}
}
export async function consumeRuntimeToolArtifact(handle){const data=owned.get(handle);if(!data)throw Error('Runtime tool build context requires live owned artifact');for(const value of data.blobs){if((await hashFile(path.join(data.layout,'blobs','sha256',value.slice(7)),128*1024*1024)).digest!==value)throw Error('Runtime tool OCI bytes changed');}for(const item of data.metadata){if((await hashFile(path.join(data.layout,item.name),65536)).digest!==item.digest)throw Error('Runtime tool OCI metadata changed');}return {layout:data.layout,receipt:structuredClone(data.receipt),reference:'runtime-tool'};}
