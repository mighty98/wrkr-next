import {runOwnedImageWrite,isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-write-operation';
import fs from 'node:fs/promises';
import {MaterializationCache} from '@thewrkr/worlds-store/core/materialization-cache';
import {compileMaterializationCacheIdentity} from '@thewrkr/worlds-store/core/materialization-cache-identity';
import {restoreSourceBuildImage} from '@thewrkr/worlds-worker/build/source-build-artifact';
import {digest as storageDigest} from '@thewrkr/worlds-store/core/persistence';
import {verifyJvmGradleSelection} from '@thewrkr/worlds-worker/jvm/jvm-gradle-selection';
import path from 'node:path';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
const command=promisify(execFile);
import {randomUUID} from 'node:crypto';
import {buildSource} from '@thewrkr/worlds-worker/build/source-build';
import {compileBuildResources} from '@thewrkr/worlds-worker/build/build-resources';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {acquireAssuranceImageLease} from '@thewrkr/worlds-worker/assurance/assurance-image-lease';
import {digest,bytesDigest,verifyJvmGradleNativeModel,verifyJvmGradleSelectionShape,HASH} from '@thewrkr/worlds-worker/jvm/jvm-build-contract';
const owned=new WeakSet();
const quote=value=>"'"+value.replaceAll("'","'\"'\"'")+"'";
const fail=message=>{throw Object.assign(Error(message),{code:'JVM_MATERIALIZATION_INVALID'});};
/** Worker recipe only; no caller command, image or invented application launcher. */
export function compileJvmGradleRecipe(selection,{compilerImage,collectorSource,memoryMB}){
 verifyJvmGradleSelectionShape(selection);
 if(!/^eclipse-temurin@sha256:[a-f0-9]{64}$/u.test(compilerImage??'')||typeof collectorSource!=='string'||!Number.isSafeInteger(memoryMB)||memoryMB<512||!HASH.test(selection?.digest??''))fail('Owned compiler image and bounded collector required');
 const heap=Math.min(512,Math.floor(memoryMB/2)),task=selection.projectPath===':'?':worldsCollectJvmModel':selection.projectPath+':worldsCollectJvmModel';
 const args=[`/opt/gradle/gradle-${selection.gradle.version}/bin/gradle`,'--project-dir','/src'+(selection.root==='.'?'':'/'+selection.root),'--no-daemon','--max-workers=1','--console=plain','--init-script','/worlds-control/model.init.gradle',`-Dorg.gradle.jvmargs=-Xmx${heap}m -XX:MaxMetaspaceSize=${Math.max(128,Math.floor(heap/2))}m`,'-Dorg.gradle.parallel=false','-Porg.gradle.java.installations.auto-download=false','-Porg.gradle.java.installations.auto-detect=false','-Porg.gradle.java.installations.paths=/opt/java/openjdk',`-Dworlds.root=/src${selection.root==='.'?'':'/'+selection.root}`,`-Dworlds.project=${selection.projectPath}`,`-Dworlds.buildFile=/src/${selection.buildFile}`,`-Dworlds.selection=${selection.digest}`,task];
 const encodedCollector=Buffer.from(collectorSource).toString('base64').match(/.{1,96}/gu).map(quote).join(' \\\n  ');
 const recipe=[`FROM ${compilerImage} AS build`,`ADD --checksum=sha256:${selection.gradle.sha256} ${selection.gradle.url} /opt/gradle.zip`,`RUN mkdir -p /opt/gradle && cd /opt/gradle && jar xf /opt/gradle.zip && chmod 755 /opt/gradle/gradle-${selection.gradle.version}/bin/gradle && rm /opt/gradle.zip`,'ENV GRADLE_USER_HOME=/worlds-gradle-cache','WORKDIR /src','COPY . /src',`RUN mkdir -p /worlds-control && printf %s ${encodedCollector} | base64 -d > /worlds-control/model.init.gradle`,`RUN --mount=type=cache,target=/worlds-gradle-cache ${args.map(quote).join(' ')}`,`FROM ${compilerImage}`,'COPY --from=build /src /src','COPY --from=build /worlds-retained-cache /worlds-gradle-cache','COPY --from=build /worlds-model /worlds-model','WORKDIR /app','CMD ["java", "-version"]',''].join('\n');
 return {recipe,collectorDigest:bytesDigest(collectorSource),heapMiB:heap,command:args};
}
async function compilerImage(selection,backend,allowNetwork,signal,{storagePolicy,scheduler,schedulerOwner}={}){
 const alias=`eclipse-temurin:${selection.jdk.version}-jdk`;let info;
 try{info=JSON.parse(await backend.run(['image','inspect',alias],{signal}))[0];signal?.throwIfAborted();}catch(error){
  signal?.throwIfAborted();
  if(!isMissingDockerImageError(error,alias))throw Object.assign(Error('JVM compiler image engine inspection is unavailable',{cause:error}),{code:'SOURCE_IMAGE_ENGINE_UNAVAILABLE'});
  const tags=(await backend.run(['image','ls','--format','{{.Repository}}:{{.Tag}}','eclipse-temurin'],{signal,maxBuffer:65536})).trim().split(/\r?\n/u);
  const pattern=new RegExp('^eclipse-temurin:'+selection.jdk.version.replaceAll('.','\\.')+'(?:_[0-9]+)?-jdk$','u'),local=tags.filter(tag=>pattern.test(tag));
  if(local.length===1){const candidate=JSON.parse(await backend.run(['image','inspect',local[0]],{signal}))[0];const pinned=candidate?.RepoDigests?.find(value=>/^eclipse-temurin@sha256:[a-f0-9]{64}$/u.test(value));if(pinned)return pinned;}
  if(!allowNetwork)fail('Compiler acquisition requires explicit build network');
  // SDKMAN pins update version, while official OCI tags may include the JDK
  // build number. Resolve that missing coordinate from the owned distribution
  // registry; never guess one or accept a caller image.
  const names=new Set();let next='https://hub.docker.com/v2/namespaces/library/repositories/eclipse-temurin/tags?name='+encodeURIComponent(selection.jdk.version)+'&page_size=100';
  for(let page=0;next&&page<5;page++){
   const url=new URL(next);if(url.origin!=='https://hub.docker.com'||!url.pathname.startsWith('/v2/namespaces/library/repositories/eclipse-temurin/tags'))fail('Unexpected compiler registry pagination');
   const response=await fetch(url,{signal:AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(30000)])});if(!response.ok)fail('Compiler registry metadata unavailable');const chunks=[];let bytes=0;for await(const chunk of response.body){bytes+=chunk.length;if(bytes>1024*1024)fail('Compiler registry metadata exceeds bounds');chunks.push(chunk);}const text=Buffer.concat(chunks).toString('utf8');const data=JSON.parse(text);if(!Array.isArray(data.results)||data.results.length>100)fail('Invalid compiler registry metadata');for(const tag of data.results)if(typeof tag.name==='string')names.add(tag.name);next=data.next;
  }
  if(next)fail('Compiler tag resolution exceeded page bound');
  const version=selection.jdk.version.replaceAll('.','\\.');const candidates=[...names].filter(name=>new RegExp('^'+version+'_[0-9]+-jdk$','u').test(name));
  const tag=names.has(selection.jdk.version+'-jdk')?selection.jdk.version+'-jdk':candidates.length===1?candidates[0]:null;if(!tag)fail('Committed JDK version does not resolve to one official build');
  const name='eclipse-temurin:'+tag;if(storagePolicy)await runOwnedImageWrite({backend,operation:{kind:'pull',reference:name},storagePolicy,scheduler,schedulerOwner,signal,timeoutMs:1200000});else await backend.run(['pull',name],{signal,timeout:1200000,discardOutput:true});info=JSON.parse(await backend.run(['image','inspect',name],{signal}))[0];
 }
 const pinned=info?.RepoDigests?.find(value=>/^eclipse-temurin@sha256:[a-f0-9]{64}$/u.test(value));if(!pinned)fail('Compiler image is not registry pinned');return pinned;
}
async function bindPinnedSources(source,sources,signal){
 if(sources.length>4096)fail('Native source binding exceeds file budget');
 const listed=(await command('git',['-C',source.repository,'ls-tree','-rlz',source.revision],{signal,timeout:30000,maxBuffer:32*1024*1024,encoding:'utf8'})).stdout;
 const tree=new Map();for(const entry of listed.split('\0').filter(Boolean)){const match=/^([0-9]+) (blob|tree|commit) ([a-f0-9]+)\s+([0-9]+|-)\t([\s\S]+)$/u.exec(entry);if(!match)fail('Invalid source tree metadata');tree.set(match[5],{mode:match[1],kind:match[2],oid:match[3],size:Number(match[4])});}
 const selected=[];let total=0;
 for(const item of sources){const entry=tree.get(item.path.slice(5));if(!entry)continue;if(entry.kind!=='blob'||!['100644','100755'].includes(entry.mode)||!Number.isSafeInteger(entry.size)||entry.size<0)fail('Native source is not a regular committed blob');total+=entry.size;if(total>64*1024*1024)fail('Native source binding exceeds byte budget');selected.push({item,entry});}
 let raw=Buffer.alloc(0);
 if(selected.length)raw=await new Promise((resolve,reject)=>{
  const child=spawn('git',['-C',source.repository,'cat-file','--batch'],{signal,stdio:['pipe','pipe','pipe']}),chunks=[];let size=0,stderr='',failure,killTimer;
  const stop=error=>{failure??=error;child.kill('SIGTERM');killTimer??=setTimeout(()=>child.kill('SIGKILL'),3000);};
  const timer=setTimeout(()=>stop(Error('Pinned source read deadline exceeded')),30000);
  child.stdout.on('data',chunk=>{size+=chunk.length;if(size>total+selected.length*256)stop(Error('Pinned source read exceeds bytes'));else chunks.push(chunk);});child.stderr.on('data',chunk=>{stderr=(stderr+chunk).slice(-4096);});child.on('error',error=>{failure??=error;});child.stdin.on('error',error=>stop(error));
  child.on('close',code=>{clearTimeout(timer);clearTimeout(killTimer);if(failure)reject(failure);else if(code!==0)reject(Error('Pinned source read failed: '+stderr));else resolve(Buffer.concat(chunks));});child.stdin.end(selected.map(value=>value.entry.oid).join('\n')+'\n');
 });
 let offset=0;for(const {item,entry} of selected){const end=raw.indexOf(10,offset);if(end<0||raw.subarray(offset,end).toString()!==entry.oid+' blob '+entry.size)fail('Pinned blob identity differs');offset=end+1;const body=raw.subarray(offset,offset+entry.size);if(body.length!==entry.size||bytesDigest(body)!==item.digest||raw[offset+entry.size]!==10)fail('Build modified a committed source input');offset+=entry.size+1;}if(offset!==raw.length)fail('Unexpected pinned blob output');
 return sources.map(item=>({...item,origin:tree.has(item.path.slice(5))?'committed':'generated-or-unmapped'}));
}
async function corroborateFiles({backend,name,model,source,signal}){
 const all=new Map();
 for(const row of model.emptyClasspathOutputs??[]){
  const resolved=(await backend.run(['exec',name,'readlink','-m','--',row.path],{signal,maxBuffer:8192})).trim();
  if(resolved!==row.path)fail('Declared empty resource output has an aliased parent');
  const absent=await backend.run(['exec',name,'/bin/sh','-c','if [ -e "$1" ] || [ -L "$1" ]; then printf present; else printf absent; fi','pw-classpath-absence',row.path],{signal,maxBuffer:32});
  if(absent!=='absent')fail('Declared empty resource output is present in image');
 }
 for(const root of [...model.outputs,...model.classpath]){
  const resolved=(await backend.run(['exec',name,'readlink','-f','--',root.path],{signal})).trim();if(resolved!==root.path)fail('Artifact root is symlinked or aliased');
  if(root.kind==='directory'){
   const links=await backend.run(['exec',name,'find',root.path,'-type','l','-print0'],{signal,maxBuffer:8*1024*1024});if(links)fail('Artifact contains symlinks');
   const listed=(await backend.run(['exec',name,'find',root.path,'-type','f','-print0'],{signal,maxBuffer:8*1024*1024})).split('\0').filter(Boolean).sort();if(JSON.stringify(listed)!==JSON.stringify(root.files.map(file=>file.path).sort()))fail('Build model omitted artifact files');
  }
  for(const file of root.files)all.set(file.path,file);
 }
 for(const item of model.sources){const prior=all.get(item.path);if(prior&&prior.digest!==item.digest)fail('Source/artifact digest conflict');if(!prior)all.set(item.path,{...item,size:null});}
 const sized=[...all.values()].filter(file=>file.size!==null);for(let i=0;i<sized.length;i+=64){const batch=sized.slice(i,i+64),sizes=(await backend.run(['exec',name,'stat','-c','%s','--',...batch.map(file=>file.path)],{signal,maxBuffer:8192})).trim().split('\n');if(sizes.length!==batch.length||sizes.some((size,j)=>String(batch[j].size)!==size))fail('Artifact size differs from native model');}
 const files=[...all.values()];for(let i=0;i<files.length;i+=64){const batch=files.slice(i,i+64),observed=await backend.run(['exec',name,'sha256sum','--',...batch.map(file=>file.path)],{signal,maxBuffer:1024*1024});const lines=observed.trimEnd().split('\n');if(lines.length!==batch.length)fail('Incomplete artifact digest observation');for(let j=0;j<batch.length;j++){if(lines[j]!==batch[j].digest.slice(7)+'  '+batch[j].path)fail('Artifact bytes differ from build model');}}
 const sourceFacts=await bindPinnedSources(source,model.sources,signal);
 return {fileCount:all.size,sources:sourceFacts};
}
/** Reuses source-build/scheduler/leases. Build network is explicit because native
 * Gradle model evaluation executes committed build logic and resolves plugins. */
export async function materializeJvmGradleModel({source,selection,backend,allowNetwork=false,buildResources,buildReceiptFile,stagingDirectory,storagePolicy,scheduler,schedulerOwner,sourceImageArtifactMaxBytes,signal}){
 source=structuredClone(source);
 selection=verifyJvmGradleSelection(selection,{repository:source.repository,revision:source.revision});
 const resources=compileBuildResources(buildResources);if(resources.memoryMB<512||!path.isAbsolute(buildReceiptFile??''))fail('JVM native build requires bounded resources and durable build receipt');
 const pinned=await compilerImage(selection,backend,allowNetwork,signal,{storagePolicy,scheduler,schedulerOwner}),collectorSource=await fs.readFile(new URL('./jvm-model.init.gradle',import.meta.url),'utf8'),compiled=compileJvmGradleRecipe(selection,{compilerImage:pinned,collectorSource,memoryMB:resources.memoryMB});
 const cache=new MaterializationCache({directory:path.join(source.cacheDirectory,'materialization-cache')});
 const identity=compileMaterializationCacheIdentity({sourceCommit:selection.revision,sourceTree:selection.tree,discoveryDigest:selection.digest,runtime:'jvm-gradle-library',generatedDockerfile:compiled.recipe+'\n# source-policy: exact-git-blobs-v2; complete-tree; cache: input-addressed-layers-v2\n',targetPlatform:`linux/${process.arch==='arm64'?'arm64':'amd64'}`,buildNetworkPolicy:'artifact-identity-only',materializerVersion:1,buildkitImage:resources.buildkitImage});
 let cacheLease,cacheHit,cacheEntry,cacheStatus,imageHold,lease,completed=false;const retainLaunchImage=async({image,ownedTags=[],ownedImage})=>{let next;try{next=await acquireAssuranceImageLease({backend,cacheDirectory:source.cacheDirectory,image,ownedTags,ownedImage,storagePolicy,signal});const prior=imageHold;await prior?.release();imageHold=next;return {retained:true,async release(){await next.release();if(imageHold===next)imageHold=undefined;}};}catch(error){await next?.release();throw error;}};
 try{
  const acquisition=cache.acquire(identity,{owner:'jvm-materializer-'+process.pid,retainHit:true});
  if(acquisition.status==='contended')throw Object.assign(Error('JVM materialization is retained by another worker'),{code:'MATERIALIZATION_CACHE_CONTENDED'});
  let build;
  if(acquisition.status==='hit'){
   cacheHit=acquisition;cacheEntry=acquisition.entry;build=cacheEntry.sourceBuildReceipt;
   const reference=cacheEntry.executionCapsule.materializations.find(item=>item.kind==='oci-archive-v1');
   if(build.baseImagesPinned!==true||!Array.isArray(build.baseImages)||!build.baseImages.length||build.baseImages.some(image=>image!==pinned)||!HASH.test(build.dockerfileDigest??'')||!HASH.test(build.patchDigest??'')||build.image!==reference.image)fail('Cached JVM compiler or executable recipe differs');
   const effective=storageDigest(JSON.stringify({sourceDigest:build.sourceDigest,patchDigest:build.patchDigest,dockerfileDigest:build.dockerfileDigest,...(build.artifactContexts?{artifactContexts:build.artifactContexts}:{})}));
   const sourceReceiptDigest=storageDigest({kind:build.kind,revision:build.revision,sourceDigest:build.sourceDigest,patchDigest:build.patchDigest,dockerfileDigest:build.dockerfileDigest,baseImages:[...build.baseImages].sort(),baseImagesPinned:true,effectiveSourceDigest:build.effectiveSourceDigest,image:build.image});
   if(build.kind!=='SourceBuildReceipt'||effective!==build.effectiveSourceDigest||cacheEntry.executionCapsule.sourceReceiptDigest!==sourceReceiptDigest)fail('Cached JVM source receipt provenance differs');
   await retainLaunchImage({image:reference.image});await restoreSourceBuildImage({backend,reference,signal,storagePolicy,scheduler,schedulerOwner});await retainLaunchImage({image:reference.image});cacheStatus='reused';
  }else{
   if(acquisition.status!=='owner')fail('JVM cache acquisition did not yield ownership');cacheLease=acquisition.lease;
   if(!allowNetwork)fail('JVM cache miss requires explicit build network');
   build=await buildSource({context:source.repository,revision:source.revision,generatedDockerfile:compiled.recipe,resources:{memoryMB:resources.memoryMB,cpus:resources.cpus,buildkitImage:resources.buildkitImage},...(sourceImageArtifactMaxBytes===undefined?{}:{sourceImageArtifactMaxBytes})},{backend,allowNetwork,receiptFile:buildReceiptFile,artifactDirectory:cache.artifactDirectory(identity),stagingDirectory,storagePolicy,scheduler,schedulerOwner,signal,retainLaunchImage,imageLeaseCacheDirectory:source.cacheDirectory,buildCacheDirectory:path.join(source.cacheDirectory,'jvm-build-cache')});
   cacheStatus='created';
  }
  if(build.revision!==source.revision||!HASH.test(build.image??'')||build.sourceArchive?.sourcePolicy!=='exact-git-blobs-v2'||build.buildResources?.enforced!==true||build.buildResources.cleanup?.verified!==true)fail('JVM build source binding differs');
  const name='pw-assurance-jvm-model-'+randomUUID();lease=await createAssuranceContainerLease({backend,source,name,ttlMs:300000});
  await backend.run(['create',...lease.createArguments,'--name',name,'--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','256m','--memory-swap','256m','--cpus','1','--pids-limit','64','--entrypoint','/bin/sleep',build.image,'240'],{signal});await backend.run(['start',name],{signal});
  const compilerVersion=await backend.run(['exec',name,'java','-version'],{signal,includeStderr:true,maxBuffer:8192});if(!compilerVersion.includes('"'+selection.jdk.version+'"')||!compilerVersion.includes('Temurin'))fail('Native retained JDK version/vendor differs');
  const raw=await backend.run(['exec',name,'cat','/worlds-model/model.json'],{signal,maxBuffer:8*1024*1024});const model=verifyJvmGradleNativeModel(selection,JSON.parse(raw));const corroboration=await corroborateFiles({backend,name,model,source,signal});
  await lease.close();lease=null;
  if(cacheLease){cacheEntry=cache.publish({identity,sourceBuildReceipt:build,executionCapsule:build.executionCapsule,lease:cacheLease});cacheLease=null;}
  cacheHit?.release();cacheHit=null;
  const body={kind:'JvmGradleModelReceipt',version:1,source:{revision:source.revision,tree:selection.tree,archiveDigest:build.sourceDigest},selectionDigest:selection.digest,image:build.image,sourceBuildReceiptDigest:digest(build),cache:{status:cacheStatus,identityDigest:identity.digest,entryDigest:cacheEntry.digest},compilerImage:pinned,compilerVersion,collectorDigest:compiled.collectorDigest,buildResources:build.buildResources.limits,requestedBuildResources:resources,heapMiB:compiled.heapMiB,model,corroboration,causalCompleteness:false,modelAuthority:'repository-build-reported-with-independent-file-corroboration',unknowns:['actual-compiler-invocation-and-model-authenticity','runtime-classpath-semantic-completeness','dependency-and-plugin-effects','generated-source-provenance','runtime-state-and-service-topology'],cleanupVerified:true};
  const receipt=Object.freeze({...body,digest:digest(body)});let result,releasing;result=Object.freeze({receipt,sourceBuildReceipt:build,releaseImage:()=>releasing??=(async()=>{owned.delete(result);await imageHold.release();})()});owned.add(result);completed=true;return result;
 }finally{try{await lease?.close();}finally{try{if(!completed)await imageHold?.release();}finally{cacheHit?.release();if(cacheLease)cache.release(cacheLease,{cleanup:true});}}}
}
/** Materializers consume only this process-owned result, never loose JSON that
 * merely resembles native evidence. Durable reuse must use source-build receipts. */
export function consumeJvmGradleMaterialization(value,selection){
 if(!owned.has(value)||value.receipt.selectionDigest!==selection.digest||value.receipt.source.revision!==selection.revision||value.receipt.source.tree!==selection.tree||digest(value.sourceBuildReceipt)!==value.receipt.sourceBuildReceiptDigest)fail('Owned JVM model/build receipt differs');
 const {digest:identity,...body}=value.receipt;if(digest(body)!==identity)fail('JVM receipt mutated');verifyJvmGradleNativeModel(selection,value.receipt.model);
 return {kind:'JvmCompiledLibraryMaterialization',version:1,image:value.receipt.image,modelReceiptDigest:identity,sourceBuildReceipt:value.sourceBuildReceipt,classpath:structuredClone(value.receipt.model.classpath),missingClasspath:[...value.receipt.model.missingClasspath],emptyClasspathOutputs:structuredClone(value.receipt.model.emptyClasspathOutputs??[]),classpathCount:value.receipt.model.classpathCount,otherCompileTasks:structuredClone(value.receipt.model.otherCompileTasks),modelAuthority:value.receipt.modelAuthority,unknowns:[...value.receipt.unknowns],runnable:false,launchAuthority:'none',causalCompleteness:false};
}
