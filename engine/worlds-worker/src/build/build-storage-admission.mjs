import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {hostname} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {atomicWrite,readJson,digest,exclusiveLock} from '@thewrkr/worlds-store/core/persistence';
import {observeDockerStorageCapacity} from '@thewrkr/worlds-worker/container/docker-storage-capacity';
import {observeDockerMemoryCapacity} from '@thewrkr/worlds-worker/container/docker-memory-capacity';
import {registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import {recoverAssuranceContainerLeases} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {reconcileOwnedBuildCacheRetirement} from '@thewrkr/worlds-worker/build/build-cache-retirement-recovery';
import {processOwnerIdentity} from '@thewrkr/worlds-worker/process/process-owner';
import {readDockerEngineId,assertDockerEngineId} from '@thewrkr/worlds-worker/container/docker-engine-identity';
import {reserveEngineStorage,ENGINE_STORAGE_WAIT_MS} from '@thewrkr/worlds-worker/storage/engine-storage-reservation';

const floor=8*1024**3;
// Operator-facing refusal reason kept beside its code: one bounded line.
const boundedReason=e=>[e?.message,e?.cause?.message].filter(Boolean).join(': ').replace(/[\x00-\x1f\x7f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,300)||null;
const active=new Set();
const error=(code,message)=>Object.assign(new Error(message),{code,...(code==='BUILD_STORAGE_PRESSURE'?{details:{category:'worker-storage-pressure',retryable:true,nextAction:'Reclaim eligible owned worker caches or increase worker storage, then retry the same request.'}}:code==='STORAGE_CLEANUP_UNCONFIRMED'?{details:{category:'worker-storage-cleanup-unconfirmed',retryable:false,nextAction:'Reconcile the retained owned resource cleanup before retrying.'}}:{})});
export function compileBuildStoragePolicy(input) {
  if(!input||Object.keys(input).some(k=>!['leaseDirectory','probeImage','minimumAvailableBytes','minimumMemoryReserveBytes','requiredAdditionalBytes','candidateCacheDirectories','protectedCacheDirectories','maxRetirements'].includes(k)))throw Error('Invalid operator build storage policy');
  const p=structuredClone(input);
  if(!path.isAbsolute(p.leaseDirectory??'')||!/^(?:[-a-z0-9./_]+@)?sha256:[a-f0-9]{64}$/.test(p.probeImage??''))throw Error('Storage policy needs an absolute lease root and content-addressed operator probe image');
  p.minimumAvailableBytes??=floor;p.minimumMemoryReserveBytes??=1024**3;p.requiredAdditionalBytes??=0;p.maxRetirements??=4;
  if(!Number.isSafeInteger(p.minimumMemoryReserveBytes)||p.minimumMemoryReserveBytes<0||p.minimumMemoryReserveBytes>1024**4||!Number.isSafeInteger(p.minimumAvailableBytes)||p.minimumAvailableBytes<floor||!Number.isSafeInteger(p.requiredAdditionalBytes)||p.requiredAdditionalBytes<0||!Number.isSafeInteger(p.minimumAvailableBytes+p.requiredAdditionalBytes)||!Number.isSafeInteger(p.maxRetirements)||p.maxRetirements<0||p.maxRetirements>32)throw Error('Invalid storage headroom or retirement bound');
  for(const key of ['candidateCacheDirectories','protectedCacheDirectories']){p[key]??=[];if(!Array.isArray(p[key])||p[key].length>32||p[key].some(v=>typeof v!=='string'||!path.isAbsolute(v)))throw Error('Storage cache roots must be a bounded operator-owned list');}
  return Object.freeze(p);
}
function regular(file){const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||s.size>1024*1024)throw Error('Storage ownership receipt is not a bounded regular file');return readJson(file);}
function realDirectory(directory){const s=fs.lstatSync(directory);if(!s.isDirectory()||s.isSymbolicLink())throw Error('Storage cache root is not a real directory');return fs.realpathSync(directory);}
function probeCleanup(record){
  const directory=path.join(record.probeDirectory,'assurance-container-leases');
  if(!fs.existsSync(directory))return true;
  const files=fs.readdirSync(directory);if(files.length>128)return false;
  return files.every(name=>{
    if(!/^[a-f0-9-]{36}\.json$/.test(name))return false;
    const lease=regular(path.join(directory,name));
    return lease.kind==='WorldsAssuranceContainerLease'&&lease.version===1&&lease.id+'.json'===name&&
      lease.engineId===record.engineId&&/^pw-assurance-(?:storage|memory)-[a-f0-9-]{36}$/.test(lease.name??'')&&lease.status==='closed';
  });
}
function reservationFor(record,scheduler,{reconcile=false}={}){
  if(!scheduler||path.resolve(scheduler.journal.path)!==record.schedulerJournal)throw Error('Original storage scheduler required');
  const reservation=scheduler.get(record.id);
  if(record.fence!==undefined&&reservation.fence!==record.fence||record.fence===undefined&&!reconcile||reservation.owner!==record.owner||reservation.cpu!==0||reservation.memoryMb!==0||reservation.ttlMs!==record.request?.ttlMs||reservation.resources.length!==1||reservation.resources[0].path!==record.resourcePath||reservation.resources[0].mode!=='write'||
    digest(record.request)!==digest({id:record.id,owner:record.owner,cpu:0,memoryMb:0,ttlMs:reservation.ttlMs,resources:[{path:record.resourcePath,mode:'write'}]}))throw Error('Storage scheduler reservation differs');
  return reservation;
}
function cleanupFor(record){
  if(!probeCleanup(record)||record.retirementUnconfirmed||(record.retirementAttempts??[]).some(item=>item.cleanupVerified!==true))return false;
  if(!record.buildIntent)return true;
  if(!fs.existsSync(record.buildReceiptFile))return false;
  const build=regular(record.buildReceiptFile);
  return build.kind==='BuildLease'&&build.storageAdmissionId===record.id&&build.engineId===record.engineId&&build.id===record.buildIntent.id&&build.startedAt===record.buildIntent.startedAt&&build.cleanup?.verified===true&&(!build.scheduling||build.scheduling.released===true);
}
/** Only participating bounded builders share this admission. This is an actual
 * filesystem headroom check, not a disk quota or a reservation against outsiders. */
export async function acquireBuildStorageAdmission({backend,storagePolicy,scheduler,schedulerOwner,cacheDirectory,receiptFile,timeout=1800000,storageWaitMs=ENGINE_STORAGE_WAIT_MS,signal}) {
  const policy=compileBuildStoragePolicy(storagePolicy);
  if(!scheduler||typeof schedulerOwner!=='string'||!schedulerOwner||schedulerOwner.length>256||!path.isAbsolute(receiptFile??'')||!Number.isInteger(timeout)||timeout<100||timeout>82800000)throw Error('Storage admission requires the shared scheduler, owner and durable build receipt');
  const engineId=await readDockerEngineId(backend,{signal});
  if(!engineId||engineId.length>256||/[\s\0]/.test(engineId))throw Error('Storage admission engine identity unavailable');
  fs.mkdirSync(policy.leaseDirectory,{recursive:true,mode:0o700});const leaseDirectory=realDirectory(policy.leaseDirectory);
  const id='worlds-storage-'+randomUUID(),file=path.join(leaseDirectory,id+'.json'),probeDirectory=path.join(leaseDirectory,id);
  const resourcePath='/engine/'+digest(engineId).slice(7)+'/storage';
  const request={id,owner:schedulerOwner,cpu:0,memoryMb:0,ttlMs:timeout+300000,resources:[{path:resourcePath,mode:'write'}]};
  const record={kind:'BuildStorageAdmission',version:1,id,owner:schedulerOwner,ownerPid:process.pid,ownerHost:hostname(),ownerIdentity:await processOwnerIdentity(process.pid),engineId,resourcePath,leaseDirectory,schedulerJournal:path.resolve(scheduler.journal.path),buildReceiptFile:path.resolve(receiptFile),probeDirectory,request,status:'reserving',startedAt:new Date().toISOString(),scope:'Bounded-build byte-headroom preflight and serialization of participating writers only; no inode headroom enforcement or hard disk quota; daemon-host memory is a point check and nested cgroup ceilings are unknown; archive restore/load and unrelated engine users remain outside this admission',policy,observations:[],retirements:[],retirementAttempts:[],refusals:[]};
  const save=()=>atomicWrite(file,record);save();
  registerAssuranceResource({kind:'build-storage',recordFile:file,id,engineId,startedAt:record.startedAt});
  let reservation;
  // A concurrent owned build or image write may hold engine storage: a Go
  // service proof's evidence image builds beside its service run, so beside
  // another execution's service build, evidence build or image load. Wait for
  // it, FIFO and bounded, instead of refusing; nothing here holds engine
  // storage while it waits.
  // The handle is active while it waits, so same-process recovery never
  // settles a record whose owner is still reserving.
  active.add(id);
  try{reservation=await reserveEngineStorage(scheduler,request,{signal,waitMs:storageWaitMs});}
  catch(e){active.delete(id);let existing;try{existing=scheduler.get(id);}catch(lookup){if(lookup.code!=='UNKNOWN')throw lookup;}if(!existing){record.status='not-granted';record.failureCode=e.code??'STORAGE_RESERVATION_FAILED';save();}throw e;}
  record.fence=reservation.fence;record.status='observing';
  let closing;
  const close=()=>closing??=(async()=>{
    let failure;
    try{
    const current=reservationFor(record,scheduler);
    if(current.status==='released')return;
    if(!cleanupFor(record)){record.status='cleanup-unconfirmed';save();throw error('STORAGE_CLEANUP_UNCONFIRMED','Storage reservation retained until owned cleanup is verified');}
    scheduler.release(id,{fence:record.fence,cleanupVerified:true,cleanupEvidence:{kind:'BuildStorageAdmissionCleanup',id,buildIntent:record.buildIntent??null,probeCleanupVerified:true,retirementReceipts:record.retirements.map(r=>r.receiptFile)}});
    record.status='released';record.finishedAt=new Date().toISOString();save();
    }catch(e){record.status='cleanup-unconfirmed';save();failure=e;}finally{active.delete(id);}
    if(!failure)return;
    // A failed probe close may be a transient Docker failure. Retry only the
    // exact persisted, engine-bound container leases, then let the existing
    // admission recovery verify all ownership before releasing capacity.
    try{
      await recoverAssuranceContainerLeases({backend,cacheDirectory:probeDirectory});
      const recovered=await recoverBuildStorageAdmission({backend,scheduler,receiptFile:file,settledOwner:true});
      if(recovered.status==='released')return;
    }catch(recovery){throw Object.assign(new AggregateError([failure,recovery],'Owned storage cleanup remains unconfirmed'),{code:'STORAGE_CLEANUP_UNCONFIRMED'});}
    throw failure;
  })();
  const assertActive=()=>{const current=reservationFor(record,scheduler);if(current.status!=='active'||current.expiresAt<=scheduler.time())throw error('STORAGE_ADMISSION_EXPIRED','Storage admission expired before build');};
  try {
    save();
    const observe=async()=>{assertActive();const result=await observeDockerStorageCapacity({backend,source:{cacheDirectory:probeDirectory},probeImage:policy.probeImage,expectedEngineId:engineId,signal});record.observations.push(result);save();return result;};
    let observation=await observe();const required=policy.minimumAvailableBytes+policy.requiredAdditionalBytes;
    const protectedRoots=new Set(policy.protectedCacheDirectories.map(realDirectory));
    if(cacheDirectory){fs.mkdirSync(cacheDirectory,{recursive:true,mode:0o700});protectedRoots.add(realDirectory(cacheDirectory));}
    record.protectedCacheDirectories=[...protectedRoots].sort();save();
    if(observation.availableBytes<required){
      const candidates=[],seen=new Set();let count=0;
      for(const configured of policy.candidateCacheDirectories){
        const root=realDirectory(configured);if(seen.has(root)||protectedRoots.has(root))continue;seen.add(root);
        const names=fs.readdirSync(root);if(names.length>1024)throw Error('Storage candidate root exceeds bounded inventory');
        for(const name of names.filter(v=>/^[a-f0-9]{64}\.json$/.test(v))){
          if(++count>256)throw Error('Storage candidate receipt inventory exceeds bound');const cache=regular(path.join(root,name));
          if(cache.kind!=='OwnedBuildCache'||cache.engineId!==engineId||cache.retiredAt)continue;
          if(typeof cache.updatedAt!=='string'||!Number.isFinite(Date.parse(cache.updatedAt)))throw Error('Storage candidate age unavailable');
          candidates.push({root,key:name.slice(0,-5),updatedAt:cache.updatedAt});
        }
      }
      candidates.sort((a,b)=>a.updatedAt.localeCompare(b.updatedAt)||a.root.localeCompare(b.root)||a.key.localeCompare(b.key));
      const {retireOwnedBuildCache}=await import('@thewrkr/worlds-worker/build/build-resources');
      for(const candidate of candidates){
        if(observation.availableBytes>=required||record.retirements.length>=policy.maxRetirements)break;
        assertActive();signal?.throwIfAborted();
        const attempt={retirementId:randomUUID(),cacheDirectory:candidate.root,cacheKey:candidate.key,status:'starting',cleanupVerified:false};record.retirementAttempts.push(attempt);save();
        try{const retired=await retireOwnedBuildCache({backend,cacheDirectory:candidate.root,cacheKey:candidate.key,retirementId:attempt.retirementId,signal});Object.assign(attempt,{status:'retired',cleanupVerified:true,receiptFile:retired.receiptFile});record.retirements.push({cacheKey:retired.cacheKey,volume:retired.volume,receiptFile:retired.receiptFile});save();}
        catch(e){
          if(e.code==='BUILD_CACHE_RETIREMENT_REFUSED'||e.message==='Worlds directory already has a live daemon'){Object.assign(attempt,{status:'refused',cleanupVerified:true});record.refusals.push({cacheKey:candidate.key,reason:e.code??'CACHE_BUSY'});save();continue;}
          attempt.status='unconfirmed';save();
          try{const reconciled=await reconcileOwnedBuildCacheRetirement({backend,...attempt,expectedEngineId:engineId});Object.assign(attempt,{status:reconciled.outcome,cleanupVerified:reconciled.cleanupVerified,receiptFile:reconciled.receiptFile});save();}catch{/* Exact pending identity remains for explicit recovery. */}
          throw e;
        }
        observation=await observe();
      }
    }
    if(observation.availableBytes<required)throw error('BUILD_STORAGE_PRESSURE','Docker available bytes remain below operator headroom after eligible owned cache retirement');
    record.status='admitted';record.admittedAt=new Date().toISOString();save();
    return Object.freeze({id,engineId,receiptFile:file,assertActive,async preflightResources(limits){
      const memoryBytes=limits?.memoryMB*1024**2,cpus=limits?.cpus;
      if(!Number.isSafeInteger(memoryBytes)||memoryBytes<=0||typeof cpus!=='number'||!Number.isFinite(cpus)||cpus<=0||!Number.isSafeInteger(memoryBytes+policy.minimumMemoryReserveBytes))throw Error('Invalid physical resource admission request');
      assertActive();signal?.throwIfAborted();
      // Admission is bounded by the caller's explicit build timeout. A capacity
      // observation itself executes several separately bounded Docker commands
      // and verifies cleanup; a shorter aggregate deadline can abort a healthy
      // observer before it has returned even one physical reading.
      const started=Date.now(),durationMs=timeout,deadline=started+durationMs;
      const timeoutSignal=AbortSignal.timeout(durationMs),probeSignal=signal?AbortSignal.any([signal,timeoutSignal]):timeoutSignal;
      const pressure=()=>Object.assign(new Error('Docker host available memory is below compiler allocation and operator reserve'),{code:'BUILD_MEMORY_PRESSURE'});
      let observedPressure=false;
      const deadlineFailure=()=>observedPressure?pressure():Object.assign(new Error('Docker physical capacity admission deadline expired without an observed memory shortfall'),{code:'BUILD_PHYSICAL_CAPACITY_UNAVAILABLE'});
      // Use the existing deadline for transient recovery; four observations can
      // exhaust the count while more than ten seconds of admission time remain.
      const maximumObservations=6;
      record.resourceAdmission={startedAt:new Date(started).toISOString(),deadlineAt:new Date(deadline).toISOString(),maximumObservations,intervalMs:5000,status:'observing'};save();
      try{
        for(let attempt=0;attempt<maximumObservations;attempt++){
          assertActive();signal?.throwIfAborted();
          if(Date.now()>=deadline||timeoutSignal.aborted)throw deadlineFailure();
          let physical;
          // Every probe receives the remaining admission deadline. Its owned
          // lease cleanup is deliberately not cancelled with the probe signal.
          try{physical=await observeDockerMemoryCapacity({backend,source:{cacheDirectory:probeDirectory},probeImage:policy.probeImage,expectedEngineId:engineId,signal:probeSignal});}
          catch(cause){if(cause.code==='CLEANUP_UNCONFIRMED')throw cause;signal?.throwIfAborted();throw Object.assign(new Error('Docker physical capacity could not be established',{cause}),{code:'BUILD_PHYSICAL_CAPACITY_UNAVAILABLE'});}
          record.resourceObservations??=[];record.resourceObservations.push({...physical,requestedMemoryBytes:memoryBytes,requestedCpus:cpus,minimumMemoryReserveBytes:policy.minimumMemoryReserveBytes});save();
          assertActive();signal?.throwIfAborted();
          if(cpus>physical.engineCpus)throw Object.assign(new Error('Compiler CPU allocation exceeds Docker engine capacity'),{code:'BUILD_CPU_CAPACITY_EXCEEDED'});
          const requiredMemory=memoryBytes+policy.minimumMemoryReserveBytes;
          if(physical.availableBytes<requiredMemory)observedPressure=true;
          if(Date.now()>=deadline||timeoutSignal.aborted)throw deadlineFailure();
          if(physical.availableBytes>=requiredMemory){record.resourceAdmission.status='admitted';return physical;}
          // A genuinely impossible allocation cannot become admissible by
          // waiting. Only an observed, potentially transient shortfall retries.
          if(physical.totalBytes<requiredMemory||attempt===maximumObservations-1)throw pressure();
          assertActive();signal?.throwIfAborted();
          try{await delay(Math.min(5000,Math.max(1,deadline-Date.now())),undefined,{signal:probeSignal});}
          catch(cause){signal?.throwIfAborted();if(timeoutSignal.aborted)throw pressure();throw cause;}
          assertActive();signal?.throwIfAborted();
        }
      }catch(cause){record.resourceAdmission.status='refused';record.resourceAdmission.failureCode=cause.code??'PHYSICAL_ADMISSION_ABORTED';record.resourceAdmission.failureReason=boundedReason(cause);throw cause;}
      finally{record.resourceAdmission.finishedAt=new Date().toISOString();save();}
    },begin(lease){assertActive();record.buildIntent={id:lease.id,startedAt:lease.startedAt};record.status='building';save();},close});
  }catch(e){const failures=[e];record.failureCode=e.code??'STORAGE_ADMISSION_FAILED';record.failureReason=boundedReason(e);try{save();}catch(retention){failures.push(retention);}try{await close();}catch(cleanup){failures.push(cleanup);}if(failures.length>1)throw Object.assign(new AggregateError(failures,'Storage admission failed with retained cleanup authority'),{code:'STORAGE_CLEANUP_UNCONFIRMED'});throw e;}
}

/** Recovery never infers cleanup from expiry or a dead owner. Recover the exact
 * observer/build leases first; then this reconciles their retained evidence. */
export async function recoverBuildStorageAdmission({backend,scheduler,receiptFile,settledOwner=false}) {
  const release=exclusiveLock(receiptFile+'.writer');
  try{
    const record=regular(receiptFile);
    if(record.kind!=='BuildStorageAdmission'||record.version!==1||!/^worlds-storage-[a-f0-9-]{36}$/.test(record.id)||record.ownerHost!==hostname()||!Number.isSafeInteger(record.ownerPid)||record.ownerPid<1||record.resourcePath!=='/engine/'+digest(record.engineId).slice(7)+'/storage'||!path.isAbsolute(record.leaseDirectory??'')||realDirectory(record.leaseDirectory)!==record.leaseDirectory||path.resolve(receiptFile)!==path.join(record.leaseDirectory,record.id+'.json')||record.probeDirectory!==path.join(record.leaseDirectory,record.id)||!path.isAbsolute(record.buildReceiptFile??''))throw Error('Invalid retained storage admission');
    if(record.status==='released')return record;
    if(active.has(record.id))throw Error('Storage admission handle remains active');
    if(!(record.ownerPid===process.pid&&record.ownerIdentity&&record.ownerIdentity===await processOwnerIdentity(process.pid)&&(record.status==='cleanup-unconfirmed'||settledOwner))){try{process.kill(record.ownerPid,0);throw Error('Storage admission owner remains alive');}catch(e){if(e.code!=='ESRCH')throw e;}}
    await assertDockerEngineId(backend,record.engineId,'Storage admission belongs to another engine');
    let reservation;try{reservation=reservationFor(record,scheduler,{reconcile:true});}catch(e){if(e.code!=='UNKNOWN'||record.fence!==undefined||!['reserving','not-granted'].includes(record.status)||record.buildIntent)throw e;}
    if(!Array.isArray(record.retirementAttempts??[])||(record.retirementAttempts??[]).length>256)throw Error('Invalid retained retirement attempts');
    for(const attempt of record.retirementAttempts??[])if(attempt.cleanupVerified!==true){const reconciled=await reconcileOwnedBuildCacheRetirement({backend,...attempt,expectedEngineId:record.engineId});Object.assign(attempt,{status:reconciled.outcome,cleanupVerified:reconciled.cleanupVerified,receiptFile:reconciled.receiptFile});atomicWrite(receiptFile,record);}
    if(!cleanupFor(record))throw error('STORAGE_CLEANUP_UNCONFIRMED','Recover exact owned probe/build resources before storage admission');
    if(reservation){record.fence=reservation.fence;if(reservation.status!=='released')scheduler.release(record.id,{fence:record.fence,cleanupVerified:true,cleanupEvidence:{kind:'BuildStorageAdmissionRecovery',id:record.id}});}
    record.status='released';record.recoveredAt=new Date().toISOString();atomicWrite(receiptFile,record);return record;
  }finally{release();}
}
