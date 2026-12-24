import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {digest} from '@thewrkr/worlds-store/core/persistence';
import {MaterializationCache} from '@thewrkr/worlds-store/core/materialization-cache';
import {compileMaterializationCacheIdentity} from '@thewrkr/worlds-store/core/materialization-cache-identity';
import {restoreSourceBuildImage} from '@thewrkr/worlds-worker/build/source-build-artifact';
import {createAssuranceSourceLease} from '@thewrkr/worlds-worker/assurance/assurance-source-lease';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {acquireAssuranceImageLease} from '@thewrkr/worlds-worker/assurance/assurance-image-lease';
import {consumeRetainedRepositoryRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import {acquireRuntimeToolArtifact,describeRuntimeToolArtifact,PYTHON_TOOL} from '@thewrkr/worlds-worker/build/runtime-tool-artifact';
import {admitRuntimeTools} from '@thewrkr/worlds-worker/build/runtime-tool-policy';
import {buildSource} from '@thewrkr/worlds-worker/build/source-build';
const owned=new WeakMap();
const probeSource=`import sys,os,platform,json,sysconfig,ssl,sqlite3,zlib,bz2,lzma,ctypes,venv,encodings
p=sys.argv[1]
assert platform.python_version()=='3.12.14'
assert platform.machine()=='aarch64'
assert sys.prefix==p and sys.base_prefix==p
assert os.path.realpath(sys.executable).startswith(p+'/bin/')
libc=os.confstr('CS_GNU_LIBC_VERSION');assert libc.startswith('glibc ')
assert tuple(map(int,libc.split()[1].split('.'))) >= (2,17)
assert ssl.OPENSSL_VERSION and sqlite3.connect(':memory:').execute('select 7').fetchone()[0]==7
assert zlib.decompress(zlib.compress(b'ok'))==b'ok'
assert bz2.decompress(bz2.compress(b'ok'))==b'ok' and lzma.decompress(lzma.compress(b'ok'))==b'ok'
assert ctypes.CDLL(None)
print(json.dumps(dict(version=platform.python_version(),machine=platform.machine(),libc=libc,executable=sys.executable,prefix=sys.prefix,paths=sysconfig.get_paths(),capabilities=['encodings','sysconfig','ssl','sqlite3','zlib','bz2','lzma','ctypes','venv'])))`;
async function inspectLimits(backend,name,image,memoryMiB,pids,readOnly,signal){
 const value=JSON.parse(await backend.run(['inspect',name],{signal}))[0],h=value?.HostConfig;
 if(value.Image!==image||value.State.Running||h?.NetworkMode!=='none'||h.Memory!==memoryMiB*1024*1024||h.MemorySwap!==h.Memory||h.NanoCpus!==1000000000||h.PidsLimit!==pids||!h.CapDrop?.includes('ALL')||!h.SecurityOpt?.some(v=>v==='no-new-privileges'||v==='no-new-privileges:true')||Boolean(h.ReadonlyRootfs)!==readOnly)throw Error('Runtime tool cell limits differ from requested policy');
 return {memoryBytes:h.Memory,swapBytes:h.MemorySwap,nanoCpus:h.NanoCpus,pids:h.PidsLimit,network:h.NetworkMode,capDrop:h.CapDrop,securityOpt:h.SecurityOpt,readOnly:h.ReadonlyRootfs};
}
async function probe({backend,source,image,prefix,relocate,signal}){
 const name='pw-assurance-tool-probe-'+randomUUID(),lease=await createAssuranceContainerLease({backend,source,name,ttlMs:120000,engineId:(await backend.identity()).id});
 const target=relocate?'/worlds-tool-relocation-'+randomUUID():prefix;
 const argv=relocate?['/bin/sh','-ec','mv -- "$1" "$2"; shift 2; exec "$@"','tool-relocation',prefix,target,target+'/bin/python3','-I','-B','-c',probeSource,target]:[prefix+'/bin/python3','-B','-c',probeSource,target];
 try{
  await backend.run(['create',...lease.createArguments,'--name',name,'--network','none',...(relocate?['--user','0:0']:[]),'--cap-drop','ALL','--security-opt','no-new-privileges','--memory','384m','--memory-swap','384m','--cpus','1','--pids-limit','64','--entrypoint',argv[0],image,...argv.slice(1)],{signal});
  const effectiveLimits=await inspectLimits(backend,name,image,384,64,false,signal);
  await backend.run(['start',name],{signal});await backend.run(['wait',name],{signal,timeout:60000});
  const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',name],{signal})),logs=await backend.run(['logs',name],{signal,includeStderr:true,maxBuffer:32768});
  if(state.Running||state.OOMKilled||state.Error||state.ExitCode!==0)throw Error('Native runtime tool probe failed: '+logs);
  const observed=JSON.parse(logs.trim());if(observed.version!==PYTHON_TOOL.version||observed.prefix!==target||observed.machine!=='aarch64'||!/^glibc /.test(observed.libc))throw Error('Native runtime tool observation differs');
  return {image,prefix:target,relocation:relocate,userPolicy:relocate?'root-relocation':'source-image-default',isolatedMode:relocate,effectiveLimits,network:'none',memoryMiB:384,cpus:1,scriptDigest:digest(probeSource),observed};
 }finally{await lease.close();}
}
async function verifyVacantPrefix({backend,source,image,prefix,signal}){
 const name='pw-assurance-tool-prefix-'+randomUUID(),lease=await createAssuranceContainerLease({backend,source,name,ttlMs:60000,engineId:(await backend.identity()).id});
 try{
  await backend.run(['create',...lease.createArguments,'--name',name,'--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','64m','--memory-swap','64m','--cpus','1','--pids-limit','32','--entrypoint','/bin/sh',image,'-ec','for p do test ! -L "$p"; if test -e "$p"; then test -d "$p"; fi; done; test ! -e "$p"','tool-prefix',...prefix.split('/').slice(1).map((_,i,parts)=>'/'+parts.slice(0,i+1).join('/'))],{signal});
  await inspectLimits(backend,name,image,64,32,true,signal);
  await backend.run(['start',name],{signal});await backend.run(['wait',name],{signal,timeout:30000});const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',name],{signal}));if(state.Running||state.OOMKilled||state.Error||state.ExitCode!==0)throw Error('Runtime tool destination is occupied or source runtime lacks prefix inspection');
 }finally{await lease.close();}
}
/** Compose only reviewed tool bytes with a currently leased, source-admitted
 * image. The original repository image and source recipe remain intact. */
export async function composeRuntimeTools({source,runtime,requests,files,backend,allowNetwork=false,buildResources,storagePolicy,scheduler,schedulerOwner,signal,physicalFence}){
 source={...source};requests=structuredClone(requests);files=structuredClone(files);
 const admitted=admitRuntimeTools({requests,source,files}),base=consumeRetainedRepositoryRuntime(runtime);
 if(base.capsule.source.commit!==source.revision)throw Error('Runtime tool source revision differs');
 const info=JSON.parse(await backend.run(['image','inspect',base.image],{signal}))[0];
 if(info.Id!==base.image||info.Os+'/'+info.Architecture!==PYTHON_TOOL.platform)throw Error('Reviewed runtime tool platform differs from source image');
 if(Object.keys(info.Config?.Volumes??{}).length)throw Error('Runtime tool source image cannot declare implicit volumes');
 if((info.Config?.Env??[]).some(v=>/^(?:PYTHONHOME|PYTHONPATH|LD_PRELOAD|LD_LIBRARY_PATH)=.+/.test(v)))throw Error('Runtime tool source image has unsupported interpreter/loader overrides');
 if(!buildResources?.buildkitImage)throw Error('Runtime tool composition requires bounded pinned BuildKit resources');
 let tool,stage,imageHold,cacheHit,cacheLease,cache,finished=false;
 try{
  const toolDescription=await describeRuntimeToolArtifact({source,allowNetwork,signal,physicalFence});
  const prefix='/opt/worlds/tools/'+toolDescription.digest.slice(7)+'/python';
  await verifyVacantPrefix({backend,source,image:base.image,prefix,signal});
  const basePath=(info.Config?.Env??[]).find(value=>value.startsWith('PATH='))?.slice(5)??'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  if(!/^[A-Za-z0-9_./:-]+$/.test(basePath)||basePath.length>4096)throw Error('Source runtime PATH is not safely composable');
  const environment={PATH:prefix+'/bin:'+basePath};
  const recipe=`# retained-source ${base.image} ${digest(base.sourceBuildReceipt)}\n# runtime-tool ${toolDescription.digest} admission ${admitted.digest}\nFROM source_runtime\nCOPY --from=runtime_tool /python/ ${prefix}/\n`;
  const identity=compileMaterializationCacheIdentity({sourceCommit:source.revision,sourceTree:base.capsule.source.tree,discoveryDigest:digest({source:base.capsule.digest,tool:toolDescription.digest,admitted:admitted.digest,probe:digest(probeSource)}),runtime:'runtime-tools',generatedDockerfile:recipe,targetPlatform:PYTHON_TOOL.platform,buildNetworkPolicy:'artifact-identity-only',materializerVersion:1,buildkitImage:buildResources.buildkitImage});
  cache=new MaterializationCache({directory:path.join(source.cacheDirectory,'runtime-tool-compositions')});
  const acquired=cache.acquire(identity,{owner:'runtime-tool-'+process.pid,retainHit:true});
  const retainLaunchImage=async({image,ownedTags=[],ownedImage})=>{let next;try{next=await acquireAssuranceImageLease({backend,cacheDirectory:source.cacheDirectory,image,ownedTags,ownedImage,storagePolicy,signal});const prior=imageHold;await prior?.release();imageHold=next;return {retained:true,async release(){await next.release();if(imageHold===next)imageHold=undefined;}};}catch(error){await next?.release();throw error;}};
  let build;
  if(acquired.status==='contended')throw Object.assign(Error('Runtime tool composition is owned by another worker'),{code:'MATERIALIZATION_CACHE_CONTENDED'});
  if(acquired.status==='hit'){
   cacheHit=acquired;build=acquired.entry.sourceBuildReceipt;
   if(build.revision!==source.revision||build.runtimeToolContexts?.[0]?.receipt.digest!==toolDescription.digest||build.immutableImageContexts?.[0]?.image!==base.image)throw Error('Cached runtime tool source/artifact binding differs');
   const reference=acquired.entry.executionCapsule.materializations.find(item=>item.kind==='oci-archive-v1');
   const effective=digest(JSON.stringify({sourceDigest:build.sourceDigest,patchDigest:build.patchDigest,dockerfileDigest:build.dockerfileDigest,...(build.artifactContexts?{artifactContexts:build.artifactContexts}:{})}));
   const provenance=digest({kind:build.kind,revision:build.revision,sourceDigest:build.sourceDigest,patchDigest:build.patchDigest,dockerfileDigest:build.dockerfileDigest,baseImages:[...(build.baseImages??[])].sort(),baseImagesPinned:true,effectiveSourceDigest:build.effectiveSourceDigest,image:build.image});
   if(build.kind!=='SourceBuildReceipt'||build.image!==reference?.image||build.baseImagesPinned!==true||!Array.isArray(build.baseImages)||build.baseImages.length!==0||build.dockerfileDigest!==digest(recipe)||!Array.isArray(build.patches)||build.patches.length!==0||build.patchDigest!==digest([])||effective!==build.effectiveSourceDigest||acquired.entry.executionCapsule.sourceReceiptDigest!==provenance||build.runtimeToolContexts.length!==1||build.runtimeToolContexts[0].name!=='runtime_tool'||digest(build.runtimeToolContexts[0].receipt)!==digest(toolDescription)||build.immutableImageContexts.length!==1||build.immutableImageContexts[0].name!=='source_runtime'||build.immutableImageContexts[0].receiptDigest!==digest(base.sourceBuildReceipt))throw Error('Cached runtime tool recipe/capsule/provenance differs');
   await retainLaunchImage({image:reference.image});await restoreSourceBuildImage({backend,reference,signal,storagePolicy,scheduler,schedulerOwner});await retainLaunchImage({image:reference.image});
  }else{
   if(acquired.status!=='owner')throw Error('Runtime tool cache did not grant ownership');cacheLease=acquired.lease;
   tool=await acquireRuntimeToolArtifact({source,allowNetwork,signal,physicalFence});
   if(digest(tool.receipt)!==digest(toolDescription))throw Error('Materialized runtime tool differs from described artifact');
   stage=await createAssuranceSourceLease({cacheDirectory:source.cacheDirectory,revision:source.revision});
   const receipts=path.join(source.cacheDirectory,'build-receipts');await fs.mkdir(receipts,{recursive:true,mode:0o700});
   build=await buildSource({context:source.repository,revision:source.revision,generatedDockerfile:recipe,retainedRuntimeContexts:{source_runtime:runtime},runtimeToolContexts:{runtime_tool:tool},resources:{memoryMB:512,cpus:1,buildkitImage:buildResources.buildkitImage},sourceImageArtifactMaxBytes:1024**3},{backend,allowNetwork:false,storagePolicy,scheduler,schedulerOwner,receiptFile:path.join(receipts,'runtime-tool-'+randomUUID()+'.json'),stagingDirectory:path.join(stage.directory,'build'),artifactDirectory:cache.artifactDirectory(identity),buildCacheDirectory:path.join(source.cacheDirectory,'runtime-tool-build-cache'),signal,physicalFence,retainLaunchImage,imageLeaseCacheDirectory:source.cacheDirectory});
  }
  const probes=[];for(const relocate of [false,true])probes.push(await probe({backend,source,image:build.image,prefix,relocate,signal}));
  if(cacheLease){cache.publish({identity,sourceBuildReceipt:build,executionCapsule:build.executionCapsule,lease:cacheLease});cacheLease=null;}
  const body={kind:'RuntimeToolArtifact',version:1,sourceImage:base.image,sourceReceiptDigest:digest(base.sourceBuildReceipt),image:build.image,admission:admitted,artifact:toolDescription,compositionIdentity:identity.digest,sourceBuildReceiptDigest:digest(build),probes,environmentDigest:digest(environment),causalCompleteness:false,unknowns:admitted.unknowns};
  const receipt=Object.freeze({...body,digest:digest(body)});
  // Ownership handoff occurs only after every fallible temporary cleanup succeeds.
  await stage?.close();stage=null;await tool?.release();tool=null;cacheHit?.release();cacheHit=null;
  let result,closing;result=Object.freeze({image:build.image,environment:Object.freeze(environment),receipt,release:()=>closing??=(async()=>{owned.delete(result);await imageHold.release();})()});owned.set(result,structuredClone({image:build.image,environment,receipt}));finished=true;return result;
 }finally{try{await stage?.close();}finally{try{await tool?.release();}finally{try{if(!finished)await imageHold?.release();}finally{cacheHit?.release();if(cacheLease)cache.release(cacheLease,{cleanup:true});}}}}
}
export function consumeRuntimeToolComposition(value){const result=owned.get(value);if(!result)throw Error('Runtime tool execution requires live native-verified composition');const {digest:expected,...body}=result.receipt;if(digest(body)!==expected)throw Error('Owned runtime tool evidence changed');return structuredClone(result);}
