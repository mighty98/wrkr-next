import {registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hostname } from 'node:os';
import { spawnSync } from 'node:child_process';
import { atomicWrite, readJson, exclusiveLock, digest } from '@thewrkr/worlds-store/core/persistence';
import {acquireBuildStorageAdmission} from '@thewrkr/worlds-worker/build/build-storage-admission';
import {processOwnerIdentity} from '@thewrkr/worlds-worker/process/process-owner';
import {readDockerEngineId,assertDockerEngineId} from '@thewrkr/worlds-worker/container/docker-engine-identity';
const activeBuildReceipts=new Set();

// Warm builders. A cached build used to create a BuildKit node, bootstrap it,
// build, and remove it again: about 0.7 s create + 4.4 s bootstrap + 1.3 s
// removal, plus a cold buildkitd (2.7 s against 1.1 s warm for a cached
// walletd build in WSL). A successful cached build now parks its node for
// WORLDS_WARM_BUILDER_IDLE_MS (default 120000; 0 disables) and the next
// build of the same cache key in this process adopts it after re-verifying its
// identity and health. A parked node holds no scheduler reservation (it is
// idle); its lease records it (cleanup.parkedBuilder, containers 1), so cache
// retirement refuses until the idle timer, a later build, or recovery removes
// it. Cgroup counters of an adopted node are cumulative since it started.
const parkedBuilders=new Map();
export function warmBuilderIdleMs(environment=process.env){
  const value=environment.WORLDS_WARM_BUILDER_IDLE_MS;
  if(value===undefined||value.trim()==='')return 120000;
  const idle=Number(value);
  if(!Number.isSafeInteger(idle)||idle<0||idle>3600000)throw new Error('WORLDS_WARM_BUILDER_IDLE_MS must be an integer from 0 to 3600000');
  return idle;
}
const parkedIdentity=lease=>lease?.cleanup?.verified===true&&lease.cleanup.parkedBuilder&&lease.cleanup.parkedBuilder.handedOverTo===undefined&&lease.cleanup.containers===1?lease.cleanup.parkedBuilder:null;
/** Removes the node a lease parked (keeping its cache volume) and records that.
 * The caller holds the cache writer lock. */
async function removeParkedBuilder({backend,receiptFile,writeReceipt=atomicWrite}){
  const lease=readJson(receiptFile),parked=parkedIdentity(lease);
  if(!parked)return lease;
  let removalError;try{await backend.run(['buildx','rm','--force','--keep-state',lease.id],{timeout:60000});}catch(error){removalError=error;}
  if((await backend.run(['ps','-aq','--filter',`name=^/${lease.container}$`])).trim()){
    try{await backend.run(['rm','-f',lease.container],{timeout:60000});}catch{}
    if((await backend.run(['ps','-aq','--filter',`name=^/${lease.container}$`])).trim())throw removalError??new Error('Parked builder remains after removal');
  }
  const volumes=(await backend.run(['volume','ls','-q','--filter',`name=^${lease.volume}$`])).trim();
  lease.cleanup={verified:true,containers:0,volumes:volumes?1:0,retainedCache:Boolean(volumes),parkedBuilder:{...parked,removedAt:new Date().toISOString()}};
  writeReceipt(receiptFile,lease);
  return lease;
}
// A parked node never outlives its process on purpose: on exit each is removed
// synchronously (bounded); its lease still says parked, and the next build or
// recovery of that cache key records the removal. Only a killed process leaves
// one, which the same paths remove.
let parkedExitHook=false;
function removeParkedBuildersOnExit(){
  for(const entry of parkedBuilders.values()){
    try{spawnSync(entry.backend.binary??'docker',entry.backend.commandArgs?entry.backend.commandArgs(['rm','-f',entry.container]):['rm','-f',entry.container],{stdio:'ignore',timeout:10000});}catch{}
  }
  parkedBuilders.clear();
}
async function retireParkedBuilder(cacheKey){
  const entry=parkedBuilders.get(cacheKey);if(!entry)return;
  let releaseCache;
  try{releaseCache=exclusiveLock(path.join(entry.cacheDirectory,'.writer'));}
  catch{entry.timer=setTimeout(()=>retireParkedBuilder(cacheKey).catch(()=>{}),entry.idleMs);entry.timer.unref?.();return;}
  try{if(parkedBuilders.get(cacheKey)!==entry)return;parkedBuilders.delete(cacheKey);await removeParkedBuilder({backend:entry.backend,receiptFile:entry.receiptFile});}
  finally{releaseCache();}
}

// Diagnostic payloads cannot consume unbounded terminal-write space. Preserve
// small values verbatim and identify omitted payloads by exact serialized digest.
export function boundedBuildObservation(value){
 const encoded=JSON.stringify(value);if(encoded===undefined)return null;
 const bytes=Buffer.byteLength(encoded);if(bytes<=2048)return value;
 const omitted={omitted:true,bytes,digest:digest(encoded)};
 return typeof value==='string'?`Diagnostic omitted: ${bytes} serialized bytes (${omitted.digest})`:omitted;
}

export function compileBuildResources(input) {
  if (!input || Object.keys(input).some(k => !['memoryMB','cpus','buildkitImage'].includes(k))) throw new Error('Invalid build resource contract');
  if (!Number.isSafeInteger(input.memoryMB) || input.memoryMB < 256 || input.memoryMB > 65536 || typeof input.cpus !== 'number' || !Number.isFinite(input.cpus) || input.cpus < 0.25 || input.cpus > 64) throw new Error('Invalid build resource limits');
  if (typeof input.buildkitImage !== 'string' || !/^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(input.buildkitImage)) throw new Error('BuildKit requires a pinned public image reference');
  return Object.freeze({memoryMB:input.memoryMB,cpus:input.cpus,buildkitImage:input.buildkitImage,maxParallelism:1});
}

function scheduledReservation(lease,scheduler) {
  if(!lease.scheduling)return null;
  if(!scheduler||resolve(scheduler.journal.path)!==lease.scheduling.journalPath)throw new Error('Original build scheduler required');
  let reservation;try{reservation=scheduler.get(lease.scheduling.id??lease.id);}catch(error){if(error.code==='UNKNOWN'&&!lease.scheduling.fence)return null;throw error;}
  if(reservation.owner!==lease.scheduling.owner||reservation.cpu!==lease.limits.cpus||reservation.memoryMb!==lease.limits.memoryMB||lease.scheduling.fence&&reservation.fence!==lease.scheduling.fence)throw new Error('Build scheduler reservation mismatch');
  return reservation;
}
function releaseBuildReservation(lease,scheduler) {
  const reservation=scheduledReservation(lease,scheduler);
  if(!reservation){if(lease.scheduling)lease.scheduling.released=true;return;}
  if(!lease.cleanup?.verified)throw new Error('Build cleanup must be verified before release');
  if(reservation.status!=='released')scheduler.release(lease.scheduling.id??lease.id,{fence:reservation.fence,cleanupVerified:true,cleanupEvidence:lease.cleanup});
  lease.scheduling.fence=reservation.fence;lease.scheduling.released=true;
}

export async function runResourceBoundBuild(options) {
  if(!options.storagePolicy)return runResourceBoundBuildLocked(options);
  compileBuildResources(options.resources);
  const admission=await acquireBuildStorageAdmission(options);
  let result,failure;
  try{result=await runResourceBoundBuildLocked({...options,storageAdmission:admission});}
  catch(error){failure=error;}
  try{await admission.close();}catch(error){failure=Object.assign(new AggregateError([...(failure?[failure]:[]),error],'Build or storage admission cleanup remains unverified'),{code:'STORAGE_CLEANUP_UNCONFIRMED'});}
  if(failure)throw failure;return result;
}
async function runResourceBoundBuildLocked(options) {
  options.signal?.throwIfAborted();
  if(!options.receiptFile)throw new Error('Resource-bound build requires a durable lease receipt');
  let releaseCache;
  if (options.cacheDirectory !== undefined) {
    if (!path.isAbsolute(options.cacheDirectory)) throw new Error('Build cache directory must be operator-owned and absolute');
    fs.mkdirSync(options.cacheDirectory, {recursive:true,mode:0o700});
    if (!fs.lstatSync(options.cacheDirectory).isDirectory() || fs.lstatSync(options.cacheDirectory).isSymbolicLink()) throw new Error('Build cache directory must be a real directory');
    const waitingSince=Date.now();
    while (!releaseCache) {
      options.signal?.throwIfAborted();
      try { releaseCache=exclusiveLock(path.join(options.cacheDirectory,'.writer')); }
      catch(error) { if(error.message!=='Worlds directory already has a live daemon'||Date.now()-waitingSince>1800000)throw error; await delay(1000,undefined,{signal:options.signal}); }
    }
  }
  let release;
  try { release=exclusiveLock(options.receiptFile+'.writer'); } catch(error) { releaseCache?.(); throw error; }
  try {
    const previous=readJson(options.receiptFile);
    if(previous&&previous.cleanup?.verified!==true)throw new Error('Previous build lease needs recovery before receipt reuse');
    if(previous?.scheduling){releaseBuildReservation(previous,options.scheduler);(options.writeReceipt??atomicWrite)(options.receiptFile,previous);}
    activeBuildReceipts.add(resolve(options.receiptFile));
    return await runResourceBoundBuildInternal(options);
  } finally {activeBuildReceipts.delete(resolve(options.receiptFile));release();releaseCache?.();}
}

// A refused attempt may share an already retained cache. Verify that exact
// cache without mutating a builder or rewriting its retention as zero usage.
async function verifyUnallocatedBuildCleanup(backend,lease){
  await assertDockerEngineId(backend,lease.engineId,'Unallocated build belongs to another engine');
  if((await backend.run(['ps','-aq','--filter',`name=^/${lease.container}$`])).trim()&&!(lease.cache&&parkedBuilders.has(lease.cache.key)))throw Error('Unexpected builder exists before recorded allocation');
  const volume=(await backend.run(['volume','ls','-q','--filter',`name=^${lease.volume}$`])).trim();
  if(volume){
    if(!lease.cache||volume!==lease.volume)throw Error('Unexpected volume exists before recorded allocation');
    const entries=JSON.parse(await backend.run(['volume','inspect',lease.volume]));const v=entries.length===1?entries[0]:null;
    if(!v||v.Name!==lease.volume||v.Driver!=='local'||v.Scope!=='local'||Object.keys(v.Options??{}).length||Object.keys(v.Labels??{}).length!==1||v.Labels['dev.worlds.build-cache']!==lease.cache.key)throw Error('Unallocated retained cache ownership differs');
    if((await backend.run(['ps','-aq','--filter',`volume=${lease.volume}`])).trim())throw Error('Unallocated retained cache has an active consumer');
  }
  await assertDockerEngineId(backend,lease.engineId,'Build engine changed during unallocated cleanup');
  return {verified:true,containers:0,volumes:volume?1:0,noAllocationStarted:true,...(lease.cache?{retainedCache:Boolean(volume)}:{})};
}

/** Dedicated BuildKit cgroup bounds the complete build, including native compilers. */
async function runResourceBoundBuildInternal({backend,args,resources,directory,receiptFile,timeout=1800000,scheduler,schedulerOwner,signal,writeReceipt=atomicWrite,cacheDirectory,storageAdmission}) {
  const limits=compileBuildResources(resources);
  const warmIdleMs=cacheDirectory?warmBuilderIdleMs():0;
  if(!Number.isInteger(timeout)||timeout<100||timeout>82800000)throw new Error('Invalid bounded build timeout');
  if(scheduler&&(typeof schedulerOwner!=='string'||!schedulerOwner||schedulerOwner.length>256))throw new Error('Explicit build scheduler owner required');
  if(!receiptFile)throw new Error('Resource-bound build requires a durable lease receipt');
  const engineId=await readDockerEngineId(backend);
  if(storageAdmission&&storageAdmission.engineId!==engineId)throw new Error('Build engine differs from storage admission');
  const cacheKey=cacheDirectory ? digest({directory:fs.realpathSync(cacheDirectory),engineId,buildkitImage:limits.buildkitImage}).slice(7) : null;
  const cacheId=cacheKey ? `${cacheKey.slice(0,8)}-${cacheKey.slice(8,12)}-${cacheKey.slice(12,16)}-${cacheKey.slice(16,20)}-${cacheKey.slice(20,32)}` : null;
  const name='worlds-build-'+(cacheId??randomUUID()),node=name+'-node',container='buildx_buildkit_'+node,volume=container+'_state';
  let adopt=null;
  const lease={kind:'BuildLease',ownerPid:process.pid,ownerHost:hostname(),ownerIdentity:await processOwnerIdentity(process.pid),engineId,id:name,node,container,volume,limits,status:'allocating',allocationStarted:false,startedAt:new Date().toISOString(),cleanup:{verified:false}};
  if(storageAdmission){storageAdmission.assertActive();lease.storageAdmissionId=storageAdmission.id;lease.storageAdmissionReceipt=storageAdmission.receiptFile;}
  if(scheduler)lease.scheduling={id:'worlds-build-attempt-'+randomUUID(),journalPath:resolve(scheduler.journal.path),owner:schedulerOwner,ttlMs:timeout+300000};
  if(cacheDirectory){
    const previousCache=readJson(path.join(cacheDirectory,`${cacheKey}.json`));
    if(previousCache){
      if(previousCache.kind!=='OwnedBuildCache'||previousCache.key!==cacheKey||previousCache.engineId!==engineId||previousCache.volume!==volume||!path.isAbsolute(previousCache.receiptFile))throw new Error('Retained build cache record mismatch');
      const previousLease=readJson(previousCache.receiptFile);
      if(previousLease&&(previousLease.id!==name||previousLease.cache?.key!==cacheKey))throw new Error('Retained build cache lease identity mismatch');
      if(previousLease&&previousLease.cleanup?.verified!==true)await recoverBuildLeaseLocked({backend,receiptFile:previousCache.receiptFile,scheduler});
      const parked=parkedIdentity(previousLease),live=parkedBuilders.get(cacheKey);
      if(parked){
        clearTimeout(live?.timer);parkedBuilders.delete(cacheKey);
        // Adopt only this process's own parked node with the same limits; any
        // other (another process's, or older limits) is removed first.
        if(live&&live.receiptFile===resolve(previousCache.receiptFile)&&live.containerId===parked.containerId&&JSON.stringify(previousLease.limits)===JSON.stringify(limits))adopt={receiptFile:resolve(previousCache.receiptFile),containerId:parked.containerId};
        else await removeParkedBuilder({backend,receiptFile:previousCache.receiptFile,writeReceipt});
      }
    }
  }
  if(cacheDirectory) lease.cache={kind:'OwnedBuildCache',key:cacheKey,directory:fs.realpathSync(cacheDirectory),volume,maximumUnusedStorageMB:8192};
  const save=()=>{writeReceipt(receiptFile,lease);if(cacheDirectory)atomicWrite(path.join(cacheDirectory,`${cacheKey}.json`),{kind:'OwnedBuildCache',version:1,key:cacheKey,engineId,buildkitImage:limits.buildkitImage,volume,receiptFile:resolve(receiptFile),updatedAt:new Date().toISOString()});};
  save();
  try{storageAdmission?.begin(lease);}catch(error){lease.status='failed';try{lease.cleanup=await verifyUnallocatedBuildCleanup(backend,lease);}catch(cleanup){lease.cleanup={verified:false,error:boundedBuildObservation(cleanup.message)};save();throw new AggregateError([error,cleanup],'Unallocated build cleanup remains unverified');}lease.finishedAt=new Date().toISOString();releaseBuildReservation(lease,scheduler);save();throw error;}
  const config=join(directory,'buildkitd.toml');
  let output,failure,allocationStarted=false;
  try {
    registerAssuranceResource({kind:"build",recordFile:path.resolve(receiptFile),id:lease.id,startedAt:lease.startedAt,engineId:lease.engineId});
    if(scheduler){const reservation=await scheduler.reserve({id:lease.scheduling.id,owner:schedulerOwner,cpu:limits.cpus,memoryMb:limits.memoryMB,ttlMs:lease.scheduling.ttlMs,resources:[{path:'/build/'+name,mode:'write'}]},{signal});lease.scheduling.fence=reservation.fence;save();}
    signal?.throwIfAborted();
    await storageAdmission?.preflightResources(limits);
    signal?.throwIfAborted();
    if(scheduler){const reservation=scheduledReservation(lease,scheduler);if(!reservation||reservation.status!=='active'||reservation.expiresAt<=scheduler.time())throw new Error('Build scheduler lease expired or released during physical admission');}
    lease.allocationStarted=true;save();allocationStarted=true;
    if(adopt){
      // A parked node of this cache key: re-verify it is the same running
      // container with no recorded OOM, then take it over from its lease.
      const parked=JSON.parse(await backend.run(['inspect',container],{signal}).catch(()=>'[]'))[0];
      let healthy=parked?.Id===adopt.containerId&&parked.State?.Running===true;
      // An unreadable memory.events is not an OOM (parking already required none recorded).
      if(healthy){try{healthy=!/^oom_kill [1-9][0-9]*$/m.test(await backend.run(['exec',container,'cat','/sys/fs/cgroup/memory.events'],{signal}));}catch{}}
      if(!healthy){await removeParkedBuilder({backend,receiptFile:adopt.receiptFile,writeReceipt});adopt=null;}
      else {const previous=readJson(adopt.receiptFile);previous.cleanup={...previous.cleanup,containers:0,parkedBuilder:{...previous.cleanup.parkedBuilder,handedOverTo:resolve(receiptFile)}};writeReceipt(adopt.receiptFile,previous);lease.adoptedBuilder={fromReceipt:adopt.receiptFile,containerId:adopt.containerId};save();}
    }
    if(cacheDirectory&&!adopt){
      await backend.run(['volume','create','--label',`dev.worlds.build-cache=${cacheKey}`,volume],{signal});
      const info=JSON.parse(await backend.run(['volume','inspect',volume],{signal}));
      if(info.length!==1||info[0].Labels?.['dev.worlds.build-cache']!==cacheKey)throw new Error('Retained BuildKit volume ownership mismatch');
    }
    if(!adopt){
    await writeFile(config,'[worker.oci]\n  max-parallelism = 1\n',{mode:0o600});
    await backend.run(['buildx','create','--name',name,'--node',node,'--driver','docker-container','--driver-opt','restart-policy=no','--driver-opt',`image=${limits.buildkitImage}`,'--driver-opt',`memory=${limits.memoryMB}m`,'--driver-opt',`memory-swap=${limits.memoryMB}m`,'--driver-opt','cpu-period=100000','--driver-opt',`cpu-quota=${Math.round(limits.cpus*100000)}`,'--buildkitd-config',config,...(cacheDirectory?['--buildkitd-flags','--oci-worker-gc --oci-worker-gc-keepstorage 1024,2048,8192']:[])],{timeout:60000,signal});
    await backend.run(['buildx','inspect',name,'--bootstrap'],{timeout:120000,signal});
    }
    const inspect=JSON.parse(await backend.run(['inspect',container],{signal}));
    if(inspect.length!==1)throw new Error('Build container identity missing');
    const actual=inspect[0];
    if(actual.Name!=='/'+container || actual.HostConfig.Memory!==limits.memoryMB*1048576 || actual.HostConfig.MemorySwap!==limits.memoryMB*1048576 || actual.HostConfig.CpuPeriod!==100000 || actual.HostConfig.CpuQuota!==Math.round(limits.cpus*100000) || actual.HostConfig.RestartPolicy?.Name!=='no')throw new Error('Build container resource limits not enforced');
    if(!actual.Mounts.some(m=>m.Type==='volume'&&m.Name===volume&&m.Destination==='/var/lib/buildkit'))throw new Error('Build volume ownership mismatch');
    lease.containerId=actual.Id;lease.image=actual.Image;lease.status='building';lease.verifiedHostConfig={memory:actual.HostConfig.Memory,memorySwap:actual.HostConfig.MemorySwap,cpuPeriod:actual.HostConfig.CpuPeriod,cpuQuota:actual.HostConfig.CpuQuota,restartPolicy:actual.HostConfig.RestartPolicy.Name};save();
    if(scheduler){const reservation=scheduledReservation(lease,scheduler);if(reservation.status!=='active'||reservation.expiresAt<=scheduler.time())throw new Error('Build scheduler lease expired before execution');}
    signal?.throwIfAborted();
    // Source builds that retain an OCI archive perform their own explicit,
    // verified `image load` after BuildKit exits. Adding Buildx's `--load` in
    // that case transfers the same large image twice and, on a remote context,
    // can leave the client waiting after the archive is complete.
    const hasExplicitOutput=args.some(value=>value==='--output'||value==='-o'||(typeof value==='string'&&value.startsWith('--output=')));
    const buildArgs=['buildx','build','--builder',name,...(hasExplicitOutput?[]:['--load']),...args.slice(1)];
    output=await backend.run(buildArgs,{timeout,discardOutput:true,signal});
    signal?.throwIfAborted();
    if(scheduler){const reservation=scheduledReservation(lease,scheduler);if(reservation.status!=='active'||reservation.expiresAt<=scheduler.time())throw new Error('Build scheduler lease expired during execution');}
    lease.status='built';
  } catch(error){failure=error;lease.status='failed';lease.error=boundedBuildObservation(error.message);}
  finally {
    if (lease.containerId) {
      // Guest cgroup counters describe this owned build worker, not unique
      // source bytes or physical host-disk traffic. Retain actual CPU usage
      // instead of inferring consumption from the configured CPU ceiling.
      lease.accountingScope = adopt ? 'owned-build-worker-guest-cgroup-cumulative-since-adopted-node-start' : 'owned-build-worker-guest-cgroup';
      await Promise.all([['cpuStat', 'cpu.stat'], ['ioStat', 'io.stat']].map(async ([field, file]) => {
        try { lease[field] = boundedBuildObservation((await backend.run(['exec', container, 'cat', `/sys/fs/cgroup/${file}`])).trim()); }
        catch { lease[`${field}Unavailable`] = true; }
      }));
    }
    if(lease.containerId){try{const finalInfo=JSON.parse(await backend.run(['inspect',container]));lease.containerState=boundedBuildObservation(finalInfo[0]?.State??null);}catch{lease.containerStateUnavailable=true;}try{lease.memoryEvents=boundedBuildObservation((await backend.run(['exec',container,'cat','/sys/fs/cgroup/memory.events'])).trim());lease.memoryPeak=boundedBuildObservation((await backend.run(['exec',container,'cat','/sys/fs/cgroup/memory.peak'])).trim());}catch{lease.memoryObservationUnavailable=true;}}
    // Scope is the randomly named builder whose allocation intent was persisted above.
    try {
      if(!allocationStarted){lease.cleanup=await verifyUnallocatedBuildCleanup(backend,lease);}
      else if(cacheDirectory&&!failure&&lease.containerId&&warmIdleMs>0&&lease.containerState?.Running===true&&!/^oom_kill [1-9][0-9]*$/m.test(lease.memoryEvents??'')){
        const idleMs=warmIdleMs;
        lease.cleanup={verified:true,containers:1,volumes:1,retainedCache:true,parkedBuilder:{container,containerId:lease.containerId,parkedAt:new Date().toISOString(),idleMs}};
        const entry={receiptFile:resolve(receiptFile),containerId:lease.containerId,container,cacheDirectory:fs.realpathSync(cacheDirectory),backend,idleMs};
        if(!parkedExitHook){parkedExitHook=true;process.once('exit',removeParkedBuildersOnExit);}
        entry.timer=setTimeout(()=>retireParkedBuilder(cacheKey).catch(()=>{}),idleMs);entry.timer.unref?.();
        parkedBuilders.set(cacheKey,entry);
      }
      else {
      let removalError;try{await backend.run(['buildx','rm','--force',...(cacheDirectory?['--keep-state']:[]),name],{timeout:60000});}catch(error){removalError=error;}
      const containers=(await backend.run(['ps','-aq','--filter',`name=^/${container}$`])).trim();
      const volumes=(await backend.run(['volume','ls','-q','--filter',`name=^${volume}$`])).trim();
      if(containers||(!cacheDirectory&&volumes)||(cacheDirectory&&volumes&&volumes!==volume))throw removalError??new Error('Owned builder resources remain after removal');
      lease.cleanup={verified:true,containers:0,volumes:volumes?1:0,...(cacheDirectory?{retainedCache:Boolean(volumes)}: {})};
      }
    }catch(error){lease.cleanup={verified:false,error:boundedBuildObservation(error.message)};failure=new AggregateError([...(failure?[failure]:[]),error],'Build failed or cleanup remains unverified');}
    lease.finishedAt=new Date().toISOString();save();
    if(lease.cleanup.verified){try{releaseBuildReservation(lease,scheduler);save();}catch(error){failure=new AggregateError([...(failure?[failure]:[]),error],'Build reservation release remains unverified');}}
  }
  if(failure && (/^oom_kill [1-9][0-9]*$/m.test(lease.memoryEvents??'') || lease.containerState?.OOMKilled===true)) throw Object.assign(new Error('Owned build worker exhausted its declared memory limit',{cause:failure}),{code:'BUILD_WORKER_MEMORY_EXHAUSTED'});
  if(failure)throw failure;
  return {output,lease};
}

/** Recover only a persisted builder owned by a dead process on this host/engine. */
export async function recoverBuildLease(options) {
  const original=readJson(options.receiptFile);let releaseCache;
  try{
    if(original?.cache&&original.cleanup?.verified!==true){
      const directory=original.cache.directory;if(!path.isAbsolute(directory??'')||fs.lstatSync(directory).isSymbolicLink()||fs.realpathSync(directory)!==directory)throw Error('Invalid retained build cache root');
      releaseCache=exclusiveLock(path.join(directory,'.writer'));
    }
    return await recoverBuildLeaseLocked({...options,expectedLeaseDigest:digest(original)});
  }finally{releaseCache?.();}
}
async function recoverBuildLeaseLocked({backend,receiptFile,scheduler,writeReceipt=atomicWrite,settledOwner=false,expectedLeaseDigest}) {
  const release=exclusiveLock(receiptFile+'.writer');
  try {
    const lease=readJson(receiptFile);
    if(expectedLeaseDigest&&digest(lease)!==expectedLeaseDigest)throw Error('Build receipt changed while acquiring recovery ownership');
    if(lease?.kind!=='BuildLease'||!/^worlds-build-[a-f0-9-]{36}$/.test(lease.id)||lease.node!==lease.id+'-node'||lease.container!=='buildx_buildkit_'+lease.node||lease.volume!==lease.container+'_state')throw new Error('Invalid build lease ownership');
    if(activeBuildReceipts.has(resolve(receiptFile)))throw Error('Build attempt remains active');
    if(lease.cleanup?.verified){
      // A parked node outlives only its own process; any other owner's is removed here.
      if(parkedIdentity(lease)&&![...parkedBuilders.values()].some(entry=>entry.receiptFile===resolve(receiptFile)))return await removeParkedBuilder({backend,receiptFile,writeReceipt});
      releaseBuildReservation(lease,scheduler);writeReceipt(receiptFile,lease);return lease;
    }
    scheduledReservation(lease,scheduler);
    if(lease.ownerHost!==hostname()||!Number.isSafeInteger(lease.ownerPid)||lease.ownerPid<=0)throw new Error('Build lease owner cannot be verified');
    const ownSettled=settledOwner&&lease.ownerPid===process.pid&&lease.ownerIdentity&&lease.ownerIdentity===await processOwnerIdentity(process.pid);
    if(!ownSettled){try{process.kill(lease.ownerPid,0);throw new Error('Build lease owner is still alive');}catch(error){if(error.code!=='ESRCH')throw error;}}
    if(lease.cache){const cache=readJson(path.join(lease.cache.directory,lease.cache.key+'.json'));if(cache?.kind!=='OwnedBuildCache'||cache.key!==lease.cache.key||cache.engineId!==lease.engineId||cache.volume!==lease.volume||resolve(cache.receiptFile)!==resolve(receiptFile))throw Error('Retained cache now belongs to another build attempt');}
    await assertDockerEngineId(backend,lease.engineId,'Build lease belongs to another engine');
    if(lease.allocationStarted===false){
      lease.cleanup=await verifyUnallocatedBuildCleanup(backend,lease);lease.status='recovered';lease.recoveredAt=new Date().toISOString();writeReceipt(receiptFile,lease);releaseBuildReservation(lease,scheduler);writeReceipt(receiptFile,lease);return lease;
    }
    const existing=(await backend.run(['ps','-aq','--filter',`name=^/${lease.container}$`])).trim();
    if(existing&&lease.containerId){const info=JSON.parse(await backend.run(['inspect',lease.container]));if(info.length!==1||info[0].Id!==lease.containerId)throw new Error('Build container identity changed');}
    lease.status='recovering';writeReceipt(receiptFile,lease);
    try{
      let removalError;
      try{await backend.run(['buildx','rm','--force',...(lease.cache?['--keep-state']:[]),lease.id],{timeout:60000});}catch(error){removalError=error;}
      const containers=(await backend.run(['ps','-aq','--filter',`name=^/${lease.container}$`])).trim();
      const volumes=(await backend.run(['volume','ls','-q','--filter',`name=^${lease.volume}$`])).trim();
      if(lease.cache&&volumes){const info=JSON.parse(await backend.run(['volume','inspect',lease.volume]));if(info.length!==1||info[0].Labels?.['dev.worlds.build-cache']!==lease.cache.key)throw new Error('Retained build cache ownership mismatch');}
      if(containers||(!lease.cache&&volumes)||(lease.cache&&volumes&&volumes!==lease.volume))throw removalError??new Error('Owned build resources remain');
      lease.cleanup={verified:true,containers:0,volumes:volumes?1:0,...(lease.cache?{retainedCache:Boolean(volumes)}:{})};lease.status='recovered';lease.recoveredAt=new Date().toISOString();writeReceipt(receiptFile,lease);releaseBuildReservation(lease,scheduler);writeReceipt(receiptFile,lease);return lease;
    }catch(error){lease.cleanup={verified:false,error:boundedBuildObservation(error.message)};writeReceipt(receiptFile,lease);throw error;}
  } finally {release();}
}

/** Retire one idle, receipt-owned compiler cache. The source materialization
 * artifacts remain reusable; the next build recreates this same cache volume.
 * A label alone, elapsed time, or a dead PID never authorizes this operation. */
export async function retireOwnedBuildCache({backend,cacheDirectory,cacheKey,signal,retirementId=randomUUID()}={}) {
  const refuse=message=>{throw Object.assign(new Error(message),{code:'BUILD_CACHE_RETIREMENT_REFUSED'});};
  if(!backend?.run||!path.isAbsolute(cacheDirectory??'')||!/^[a-f0-9]{64}$/.test(cacheKey??'')||!/^[a-f0-9-]{36}$/.test(retirementId))refuse('Exact owned build cache identity required');
  const root=fs.lstatSync(cacheDirectory);if(!root.isDirectory()||root.isSymbolicLink())refuse('Build cache root must be a real directory');
  cacheDirectory=fs.realpathSync(cacheDirectory);
  const cacheFile=path.join(cacheDirectory,cacheKey+'.json');
  const regular=file=>{const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink())refuse('Build cache ownership record must be regular');};
  let releaseCache,releaseReceipt;
  try {
    releaseCache=exclusiveLock(path.join(cacheDirectory,'.writer'));
    regular(cacheFile);const cache=readJson(cacheFile);
    if(cache?.kind!=='OwnedBuildCache'||cache.version!==1||cache.key!==cacheKey||!path.isAbsolute(cache.receiptFile??'')||typeof cache.buildkitImage!=='string'||!/^[a-z0-9./_-]+@sha256:[a-f0-9]{64}$/.test(cache.buildkitImage))refuse('Build cache record identity differs');
    regular(cache.receiptFile);releaseReceipt=exclusiveLock(cache.receiptFile+'.writer');
    const lease=readJson(cache.receiptFile),engineId=await readDockerEngineId(backend,{signal});
    const expectedKey=digest({directory:cacheDirectory,engineId,buildkitImage:cache.buildkitImage}).slice(7);
    const id='worlds-build-'+`${cacheKey.slice(0,8)}-${cacheKey.slice(8,12)}-${cacheKey.slice(12,16)}-${cacheKey.slice(16,20)}-${cacheKey.slice(20,32)}`;
    const node=id+'-node',container='buildx_buildkit_'+node,volume=container+'_state';
    if(!engineId||cache.engineId!==engineId||cacheKey!==expectedKey||cache.volume!==volume||lease?.kind!=='BuildLease'||lease.engineId!==engineId||lease.id!==id||lease.node!==node||lease.container!==container||lease.volume!==volume||lease.cache?.key!==cacheKey||lease.cache?.volume!==volume||lease.cache?.directory!==cacheDirectory||lease.limits?.buildkitImage!==cache.buildkitImage)refuse('Cache and build lease do not identify the same engine-owned volume');
    if(!['built','failed','recovered'].includes(lease.status)||lease.cleanup?.verified!==true||lease.cleanup.containers!==0||lease.cleanup.volumes!==1||lease.cleanup.retainedCache!==true||(!lease.finishedAt&&!lease.recoveredAt)||(lease.scheduling&&lease.scheduling.released!==true))refuse('Build cache requires terminal verified cleanup and released scheduling');
    signal?.throwIfAborted();
    const existing=(await backend.run(['volume','ls','-q','--filter',`name=^${volume}$`],{signal})).trim();
    if(existing!==volume)refuse('Exact retained build cache volume is absent');
    const metadata=JSON.parse(await backend.run(['volume','inspect',volume],{signal}));
    if(metadata.length!==1||metadata[0].Name!==volume||metadata[0].Driver!=='local'||metadata[0].Scope!=='local'||Object.keys(metadata[0].Options??{}).length||Object.keys(metadata[0].Labels??{}).length!==1||metadata[0].Labels['dev.worlds.build-cache']!==cacheKey)refuse('Build cache volume ownership changed');
    if((await backend.run(['ps','-aq','--filter',`volume=${volume}`],{signal})).trim())refuse('Build cache volume still has a container consumer');
    if((await backend.run(['ps','-aq','--filter',`name=^/${container}$`],{signal})).trim())refuse('Build cache still has its builder container');
    const receiptFile=path.join(cacheDirectory,cacheKey+'.retirement-'+retirementId+'.json');
    if(fs.existsSync(receiptFile))refuse('Retirement attempt identity already exists');
    const receipt={kind:'OwnedBuildCacheRetirement',version:1,id:retirementId,engineId,cacheKey,volume,cacheRecordDigest:digest(cache),buildReceiptFile:cache.receiptFile,buildReceiptDigest:digest(lease),volumeCreatedAt:metadata[0].CreatedAt,status:'retiring',startedAt:new Date().toISOString(),cleanupVerified:false};
    atomicWrite(receiptFile,receipt);
    try {
      signal?.throwIfAborted();
      const currentRoot=fs.lstatSync(cacheDirectory);regular(cacheFile);regular(cache.receiptFile);
      if(!currentRoot.isDirectory()||currentRoot.isSymbolicLink()||currentRoot.dev!==root.dev||currentRoot.ino!==root.ino||digest(readJson(cacheFile))!==receipt.cacheRecordDigest||digest(readJson(cache.receiptFile))!==receipt.buildReceiptDigest)refuse('Build cache ownership changed before retirement');
      if(await readDockerEngineId(backend,{signal})!==engineId)refuse('Build engine changed before retirement');
      // The daemon's non-force removal is the final atomic consumer check:
      // a container attached after our observation makes removal fail.
      await backend.run(['volume','rm',volume],{signal});
      if((await backend.run(['volume','ls','-q','--filter',`name=^${volume}$`])).trim())throw new Error('Retired build cache volume remains');
      const finishedAt=new Date().toISOString();
      atomicWrite(cacheFile,{...cache,retiredAt:finishedAt,retirementReceipt:receiptFile});
      Object.assign(receipt,{status:'retired',finishedAt,cleanupVerified:true,rebuildable:true});atomicWrite(receiptFile,receipt);
      return {...receipt,receiptFile};
    }catch(error){Object.assign(receipt,{status:'unconfirmed',error:boundedBuildObservation(error.message)});atomicWrite(receiptFile,receipt);throw error;}
  } finally {releaseReceipt?.();releaseCache?.();}
}
