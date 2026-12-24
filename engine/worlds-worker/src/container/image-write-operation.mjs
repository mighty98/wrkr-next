import fs from 'node:fs';
import path from 'node:path';
import {hostname,homedir} from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {atomicWrite,digest,exclusiveLock} from '@thewrkr/worlds-store/core/persistence';
import {kernelLeaseLive,acquireKernelLease} from '@thewrkr/worlds-store/core/kernel-lease';
import {lstatIdentity,sameFileIdentity} from '@thewrkr/worlds-store/core/file-identity';
import {compileBuildStoragePolicy} from '@thewrkr/worlds-worker/build/build-storage-admission';
import {reserveEngineStorage,ENGINE_STORAGE_WAIT_MS} from '@thewrkr/worlds-worker/storage/engine-storage-reservation';
import {observeDockerStorageCapacity} from '@thewrkr/worlds-worker/container/docker-storage-capacity';
import {registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import {hostBaseEnv} from '@thewrkr/worlds-core/core/host-platform';
import {localDockerSocket,pingDockerSocket} from '@thewrkr/worlds-worker/container/docker-endpoint';
import {processOwnerIdentity} from '@thewrkr/worlds-worker/process/process-owner';
import {readDockerEngineId,assertDockerEngineId} from '@thewrkr/worlds-worker/container/docker-engine-identity';
import {readPendingImageIndex,publishIndexedImageOperation,releaseIndexedImageOperation} from '@thewrkr/worlds-worker/container/image-operation-index';
import {imageHash,imageOperationError,readOperationRecord,validateOperationInput,hashArchive,engineHttp,readOperationState,writeOperationState,isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-operation-protocol';
export {isImageWriteOperationalError,isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-operation-protocol';
const active=new Set(),terminal=state=>['response-complete','not-dispatched'].includes(state?.phase);
// Operator-facing reason kept beside the code: one line, bounded, no control bytes.
const boundedFailureReason=error=>String(error?.message??'').replace(/[\x00-\x1f\x7f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,300)||null;
const boundedFailureCode=(error,fallback)=>typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{0,127}$/.test(error.code)?error.code:fallback;
/** Image eviction participates in the same short coordination boundary. A
 * dead request releases its kernel lock, but its pending durable record still
 * protects engine images until exact operation reconciliation completes. */
export async function withImageWriteEvictionProtection({storagePolicy,engineId},action){
 if(!storagePolicy)return action();const root=rootDirectory(path.join(compileBuildStoragePolicy(storagePolicy).leaseDirectory,'image-operations'));
 let lease;try{lease=await acquireKernelLease(path.join(root,'coordination.sqlite'),{timeoutMs:0});}catch(e){if(e.code==='KERNEL_LEASE_BUSY')return false;throw e;}
 try{const index=await readPendingImageIndex(root);if(index.pending.some(entry=>entry.engineId===engineId))return false;
  return await action();
 }finally{lease.close();}
}
/** A peer image write holds coordination through its whole bounded engine
 * operation (storage preflight to settlement), which outlasts a short fixed
 * wait now that concurrent builds reach their loads together. Wait for it,
 * bounded and cancellable, instead of failing with KERNEL_LEASE_BUSY. A writer
 * never waits here while it holds what the coordination holder needs: the
 * holder already owns engine storage and waits only for its own executor. */
async function acquireCoordination(root,{signal,waitMs=ENGINE_STORAGE_WAIT_MS}={}){
 const file=path.join(root,'coordination.sqlite'),deadline=Date.now()+waitMs;
 for(;;){
  try{return await acquireKernelLease(file,{signal,timeoutMs:Math.max(0,Math.min(300000,deadline-Date.now()))});}
  catch(error){if(error?.code!=='KERNEL_LEASE_BUSY'||Date.now()>=deadline)throw error;}
 }
}
function probesClosed(record){const directory=path.join(record.probeDirectory,'assurance-container-leases');if(!fs.existsSync(directory))return true;const files=fs.readdirSync(directory);return files.length<=128&&files.every(name=>{if(!/^[a-f0-9-]{36}\.json$/.test(name))return false;const p=readOperationRecord(path.join(directory,name));return p.kind==='WorldsAssuranceContainerLease'&&p.engineId===record.engineId&&p.status==='closed';});}
function rootDirectory(directory){fs.mkdirSync(directory,{recursive:true,mode:0o700});if(fs.lstatSync(directory).isSymbolicLink()||!fs.lstatSync(directory).isDirectory())throw imageOperationError('RECOVERY_REQUIRED','Image operation root must be a real directory');return fs.realpathSync(directory);}
/** Read-only admission shared by host qualification and durable image writes. */
export async function inspectImageWriteEndpoint(backend){
 const configured=backend.context??process.env.DOCKER_CONTEXT;
 let host;if(!configured&&process.env.DOCKER_HOST)host=process.env.DOCKER_HOST;
 else{const contexts=JSON.parse(await backend.run(['context','inspect',...(configured?[configured]:[])]));if(contexts.length!==1)throw imageOperationError('TRANSPORT_UNSUPPORTED','Configured Docker context is ambiguous');host=contexts[0].Endpoints?.docker?.Host;}
 const socketPath=localDockerSocket(host);if(!socketPath)throw imageOperationError('TRANSPORT_UNSUPPORTED','Durable image writes currently require the configured local Docker endpoint (Unix socket or Windows named pipe); TLS/SSH transport is not yet supported');
 try{await pingDockerSocket(socketPath);}catch(error){throw imageOperationError('TRANSPORT_UNSUPPORTED','Configured Docker endpoint does not answer the Engine API: '+error.message);}
 const version=JSON.parse(await backend.run(['version','--format','{{json .Server}}']));if(!/^1\.\d+$/.test(version.ApiVersion??'')||Number(version.ApiVersion.split('.')[1])<44)throw imageOperationError('TRANSPORT_UNSUPPORTED','Engine API lacks supported image operation semantics');
 return {socketPath,apiVersion:version.ApiVersion,implementation:{version:version.Version,gitCommit:version.GitCommit,apiVersion:version.ApiVersion}};
}
function registryAuth(reference){
 const first=reference.split('/')[0],registry=reference.includes('/')&&(first.includes('.')||first.includes(':')||first==='localhost')?first:'https://index.docker.io/v1/';
 const configPath=path.join(process.env.DOCKER_CONFIG??path.join(homedir(),'.docker'),'config.json');let config={};try{const stat=fs.lstatSync(configPath);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw Error('Invalid Docker config');config=JSON.parse(fs.readFileSync(configPath,'utf8'));}catch(e){if(e.code!=='ENOENT')throw imageOperationError('TRANSPORT_UNSUPPORTED','Configured registry credential policy could not be read');}
 const keys=registry==='https://index.docker.io/v1/'?[registry,'docker.io','index.docker.io']: [registry,'https://'+registry,'http://'+registry];
 const helper=keys.map(k=>config.credHelpers?.[k]).find(Boolean)??config.credsStore;let auth={};
 if(helper){
  if(typeof helper!=='string'||! /^[A-Za-z0-9_.-]{1,128}$/.test(helper))throw imageOperationError('TRANSPORT_UNSUPPORTED','Configured registry helper is unsupported');
  let credentials;try{credentials=JSON.parse(execFileSync('docker-credential-'+helper,['get'],{input:registry+'\n',encoding:'utf8',timeout:10000,maxBuffer:65536,stdio:['pipe','pipe','pipe']}));}catch(e){if(/credentials not found|no credentials/i.test(String(e.stdout??'')+String(e.stderr??'')))return {auth:{},registry};throw imageOperationError('TRANSPORT_UNSUPPORTED','Configured registry credential helper did not provide scoped credentials');}
  if(credentials.Username==='<token>')auth={identitytoken:credentials.Secret};else auth={username:credentials.Username,password:credentials.Secret};
 }else{
  const selected=keys.map(k=>config.auths?.[k]).find(Boolean)??{};if(selected.auth){const decoded=Buffer.from(selected.auth,'base64').toString('utf8'),colon=decoded.indexOf(':');if(colon<0)throw imageOperationError('TRANSPORT_UNSUPPORTED','Configured registry credentials are invalid');auth={username:decoded.slice(0,colon),password:decoded.slice(colon+1)};}
  if(selected.identitytoken)auth.identitytoken=selected.identitytoken;if(selected.registrytoken)auth.registrytoken=selected.registrytoken;
 }
 auth.serveraddress=registry;if(Object.values(auth).some(v=>typeof v!=='string'||v.includes('\0'))||Buffer.byteLength(JSON.stringify(auth))>16384)throw imageOperationError('TRANSPORT_UNSUPPORTED','Configured registry credential bounds exceeded');return {auth,registry};
}
function schedulerReservation(record,scheduler){
 if(!scheduler||path.resolve(scheduler.journal.path)!==record.schedulerJournal)throw imageOperationError('RECOVERY_REQUIRED','Original image-operation scheduler is required');
 const value=scheduler.get(record.id);if(value.fence!==record.fence||value.owner!==record.request.owner||value.cpu!==0||value.memoryMb!==0||value.ttlMs!==record.request.ttlMs||JSON.stringify(value.resources)!==JSON.stringify(record.request.resources.map(r=>({...r,immutable:false})))){
  // Scheduler normalizes resource fields; compare their semantic identity.
  if(value.fence!==record.fence||value.owner!==record.request.owner||value.cpu!==0||value.memoryMb!==0||value.ttlMs!==record.request.ttlMs||value.resources.length!==1||value.resources[0].path!==record.resourcePath||value.resources[0].mode!=='write')throw imageOperationError('RECOVERY_REQUIRED','Image storage reservation identity changed');
 }return value;
}
async function waitExecutor(input,{maximumMs,preparing=false}={}){
 const started=Date.now();for(;;){const state=readOperationState(input);if(terminal(state)||state?.phase==='ambiguous'||preparing&&state?.phase==='preparing')return state;if(state?.owner?.kernel&&!await kernelLeaseLive(path.join(input.directory,'executor.sqlite'),state.owner.kernel)){
  // The executor releases its lease only after its last state write, which can
  // land between the read above and this check (a fast load). Re-read once.
  const settled=readOperationState(input);if(terminal(settled)||settled?.phase==='ambiguous')return settled;
  throw imageOperationError('RECOVERY_REQUIRED','Image executor exited without a terminal response; backend quiescence remains unverified');}if(Date.now()-started>maximumMs)throw imageOperationError('RECOVERY_REQUIRED','Image executor has not provided durable completion');await delay(100);}
}
async function waitExecutorClosed(input,state,maximumMs=10000){
 const deadline=Date.now()+maximumMs;
 while(state.owner?.kernel&&await kernelLeaseLive(path.join(input.directory,'executor.sqlite'),state.owner.kernel)){
  if(Date.now()>=deadline)throw imageOperationError('RECOVERY_REQUIRED','Terminal image executor ownership has not closed within the bounded wait');
  await delay(20);
 }
}
async function settleUnstarted(input){
 if(fs.existsSync(path.join(input.directory,'authorized.json')))throw imageOperationError('RECOVERY_REQUIRED','Image dispatch authorization exists; terminal response required');
 atomicWrite(path.join(input.directory,'cancelled.json'),{inputDigest:input.digest});
 const lease=await acquireKernelLease(path.join(input.directory,'executor.sqlite'),{timeoutMs:35000});
 try{const prior=readOperationState(input);if(prior&&['dispatch-intent','ambiguous','response-complete'].includes(prior.phase))throw imageOperationError('RECOVERY_REQUIRED','Image dispatch state conflicts with absent authorization');writeOperationState(input,{phase:'not-dispatched',recovery:'durable-cancellation-before-authorization',finishedAt:new Date().toISOString()});return readOperationState(input);}finally{lease.close();}
}
async function reconcile({backend,scheduler,record,receiptFile,input,state}){
 const reservation=schedulerReservation(record,scheduler);
 if(reservation.status==='released'&&record.cleanupVerified){
  if(record.inputReleased!==true||record.terminal?.inputDigest!==input.digest||!terminal(state))throw imageOperationError('RECOVERY_REQUIRED','Released scheduler lacks exact terminal cleanup authority');
  record.status='released';record.finishedAt??=new Date().toISOString();return releaseIndexedImageOperation(path.dirname(record.directory),record,receiptFile);
 }
 if(!terminal(state))throw imageOperationError('AMBIGUOUS','Image operation has no terminal engine-response authority');
 if(state.owner?.kernel&&await kernelLeaseLive(path.join(input.directory,'executor.sqlite'),state.owner.kernel))throw imageOperationError('RECOVERY_REQUIRED','Image executor is still completing its terminal record');
 await assertDockerEngineId(backend,record.engineId,()=>imageOperationError('IDENTITY_MISMATCH','Image operation recovery engine differs'));
 let image,metadata,outputVerificationFailure;
 if(state.phase==='response-complete'&&state.response?.responseComplete===true&&state.response.statusCode>=200&&state.response.statusCode<300&&!state.errors?.length){
  const reference=input.operation.kind==='pull'?input.operation.reference:input.operation.expectedImage??/Loaded image ID:\s*(sha256:[a-f0-9]{64})/i.exec(state.output??'')?.[1];
  if(!reference)outputVerificationFailure='Completed load did not identify the owned image';
  else {
   let inspected;
   try{inspected=JSON.parse(await backend.run(['image','inspect',reference]));}catch(error){if(isMissingDockerImageError(error,reference))outputVerificationFailure='Completed image is absent';else throw error;}
   if(inspected){metadata=inspected.length===1?inspected[0]:null;image=metadata?.Id;
    if(!imageHash.test(image??'')||input.operation.expectedImage&&image!==input.operation.expectedImage||!Number.isSafeInteger(metadata.Size)||metadata.Size<0)outputVerificationFailure='Completed image identity or byte accounting differs';
    if(input.operation.kind==='pull'&&input.operation.reference.includes('@sha256:')){
     const requestedDigest=input.operation.reference.split('@')[1];
     if(!(metadata?.RepoDigests??[]).some(value=>value.split('@')[1]===requestedDigest))outputVerificationFailure='Pulled registry digest differs from requested immutable input';
    }
   }
  }
 }
 // Complete HTTP response settles the writer even when its output cannot be
 // admitted. Filesystem accounting still runs; no unverified image is returned.
 if(outputVerificationFailure){record.outputVerificationFailure=outputVerificationFailure;image=undefined;metadata=undefined;}
 const observation=await observeDockerStorageCapacity({backend,source:{cacheDirectory:record.probeDirectory},probeImage:record.policy.probeImage,expectedEngineId:record.engineId});
 record.accounting={image:image??null,imageBytes:metadata?.Size??null,engineStorage:observation,scope:'Observed image logical bytes plus physical engine filesystem after terminal operation; no hard disk quota'};
 record.terminal={phase:state.phase,response:state.response??null,inputDigest:input.digest};record.status='accounted';record.inputReleaseIntent={inputDigest:input.digest,archive:input.operation.kind==='load'?input.operation.archive:null};atomicWrite(receiptFile,record);
 // Input is our exact independent hardlink. Do not unlink a substituted path.
 if(input.operation.kind==='load'){try{const s=lstatIdentity(input.operation.archive);if(s.stat.isSymbolicLink()||!sameFileIdentity(s,input.operation))throw imageOperationError('RECOVERY_REQUIRED','Owned retained archive identity changed');fs.unlinkSync(input.operation.archive);}catch(e){if(e.code!=='ENOENT')throw e;}}
 record.inputReleased=true;record.cleanupVerified=true;record.status='settled';atomicWrite(receiptFile,record);
 if(reservation.status!=='released')scheduler.release(record.id,{fence:record.fence,cleanupVerified:true,cleanupEvidence:{kind:'OwnedImageOperationCompletion',id:record.id,inputDigest:input.digest,response:state.response??null,noDispatch:state.phase==='not-dispatched',accounted:true}});
 record.status='released';record.finishedAt=new Date().toISOString();atomicWrite(receiptFile,record);return releaseIndexedImageOperation(path.dirname(record.directory),record,receiptFile);
}
/** Configured image writes are independent owned engine operations. Legacy
 * unconfigured callsites remain explicitly outside this storage capability. */
export async function runOwnedImageWrite({backend,operation,storagePolicy,scheduler,schedulerOwner,signal,timeoutMs=1200000,storageWaitMs=ENGINE_STORAGE_WAIT_MS,onPrepared}){
 operation=structuredClone(operation);signal?.throwIfAborted();const policy=compileBuildStoragePolicy(storagePolicy);
 if(!backend?.run||!scheduler||typeof schedulerOwner!=='string'||!schedulerOwner||schedulerOwner.length>256||!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>1800000)throw imageOperationError('TRANSPORT_UNSUPPORTED','Image write requires configured backend, shared scheduler and bounded owner');
 const transport=await inspectImageWriteEndpoint(backend),engineId=await readDockerEngineId(backend,{signal});
 const direct=await engineHttp({...transport,route:'/info'});if(direct.statusCode!==200||JSON.parse(direct.body).ID!==engineId)throw imageOperationError('IDENTITY_MISMATCH','Configured API endpoint differs from selected Docker engine');
 const credential=operation?.kind==='pull'?registryAuth(operation.reference):null;
 const root=rootDirectory(path.join(policy.leaseDirectory,'image-operations')),id='pw-image-write-'+randomUUID(),directory=path.join(root,id);
 const receiptFile=path.join(directory,'operation.json'),resourcePath='/engine/'+digest(engineId).slice(7)+'/storage',request={id,owner:schedulerOwner,cpu:0,memoryMb:0,ttlMs:timeoutMs+300000,resources:[{path:resourcePath,mode:'write'}]};
 const record={kind:'OwnedImageWriteOperation',version:1,indexProtocol:2,id,directory,ownerPid:process.pid,ownerHost:hostname(),ownerIdentity:await processOwnerIdentity(process.pid),engineId,resourcePath,request,schedulerJournal:path.resolve(scheduler.journal.path),policy,probeDirectory:path.join(directory,'probes'),status:'prepared',startedAt:new Date().toISOString(),cleanupVerified:false,capability:'configured-unix-engine-terminal-http-v1',limits:'Participating image writers serialize and observe byte headroom; pressure refuses without new automatic retirement; daemon image growth and unrelated writers have no hard quota'};
 let reservation,input,state,authorized=false,coordination,staging,stagingIdentity,publicationAttempted=false,published=false,lifecycleStage='publication';
 active.add(id);
 try{
  staging=fs.mkdtempSync(path.join(root,'.preparing-'));stagingIdentity=lstatIdentity(staging);
  atomicWrite(path.join(staging,'operation.json'),record);
  coordination=await acquireCoordination(root,{signal,waitMs:storageWaitMs});
  publicationAttempted=true;await publishIndexedImageOperation(root,staging,record);published=true;
  registerAssuranceResource({kind:'image-write',recordFile:receiptFile,id,engineId});
  coordination.close();coordination=null;
  lifecycleStage='storage-reservation';
  // Wait, FIFO and bounded, for a concurrent owned build or image write that
  // holds engine storage. The kernel coordination lease is already closed, so
  // the wait blocks no other writer's publication or settlement.
  try{reservation=await reserveEngineStorage(scheduler,request,{signal,waitMs:storageWaitMs});}catch(e){if(signal?.aborted||e?.code!=='BUSY')throw e;throw Object.assign(imageOperationError('STORAGE_BUSY','Another engine storage operation owned the configured reservation for the bounded wait'),{cause:e});}
  record.fence=reservation.fence;record.status='admitted';atomicWrite(receiptFile,record);
  lifecycleStage='storage-preflight';
  coordination=await acquireCoordination(root,{signal,waitMs:storageWaitMs});
  const observation=await observeDockerStorageCapacity({backend,source:{cacheDirectory:record.probeDirectory},probeImage:policy.probeImage,expectedEngineId:engineId,signal});record.preflight=observation;atomicWrite(receiptFile,record);
  if(observation.availableBytes<policy.minimumAvailableBytes+policy.requiredAdditionalBytes)throw imageOperationError('STORAGE_PRESSURE','Docker storage is below configured image-write headroom');
  signal?.throwIfAborted();
  lifecycleStage='input-retention';
  if(operation.kind==='load'){
   if(!path.isAbsolute(operation.archive??'')||operation.expectedImage!==undefined&&!imageHash.test(operation.expectedImage))throw imageOperationError('RECOVERY_REQUIRED','Image load requires owned archive and immutable expected image');
   const source=lstatIdentity(operation.archive);if(!source.stat.isFile()||source.stat.isSymbolicLink())throw imageOperationError('RECOVERY_REQUIRED','Image archive must be regular');
   const archive=path.join(directory,'input.tar');record.inputIntent={archive,device:source.device,inode:source.inode};atomicWrite(receiptFile,record);try{fs.linkSync(operation.archive,archive);}catch(e){if(e.code==='EXDEV')throw imageOperationError('INPUT_RETENTION_UNSUPPORTED','Image input crosses filesystems and requires a separately admitted owned copy');throw e;}
   operation={kind:'load',archive,...await hashArchive(archive),...(operation.expectedImage?{expectedImage:operation.expectedImage}:{})};
  }
  lifecycleStage='input-preparation';
  const body={kind:'OwnedImageOperationInput',version:1,id,directory,engineId,...transport,timeoutMs,storageFence:record.fence,operation,...(credential?{registry:credential.registry,registryCredentialsViaPipe:true}:{})};input={...body,digest:digest(body)};atomicWrite(path.join(directory,'input.json'),input);validateOperationInput(path.join(directory,'input.json'));
  record.inputDigest=input.digest;record.status='executor-starting';atomicWrite(receiptFile,record);
  // A caller's durable image custody must precede authorization. The snapshot
  // is taken inside image-write coordination, not before a potentially long build.
  lifecycleStage='source-custody';
  if(onPrepared){
   if(typeof onPrepared!=='function'||operation.kind!=='load')throw imageOperationError('RECOVERY_REQUIRED','Image custody requires an owned load');
   const priorImages=[...new Set((await backend.run(['image','ls','-aq','--no-trunc'],{signal,maxBuffer:1024*1024})).split(/\s+/).filter(Boolean))].sort();
   if(priorImages.length>10000||priorImages.some(value=>!imageHash.test(value)))throw imageOperationError('RECOVERY_REQUIRED','Image custody preflight inventory exceeds its bound');
   await onPrepared({id,receiptFile,inputDigest:input.digest,engineId,priorImages});
  }
  lifecycleStage='executor-preparation';
  const child=spawn(process.execPath,['--max-old-space-size=96',fileURLToPath(new URL('./image-operation-executor.mjs',import.meta.url)),path.join(directory,'input.json')],{detached:true,stdio:['ignore','ignore','ignore','pipe'],env:{...hostBaseEnv(process.env.PATH??'/usr/bin:/bin'),NODE_NO_WARNINGS:'1'}});child.on('error',()=>{});child.stdio[3].on('error',()=>{});child.stdio[3].end(JSON.stringify(credential?.auth??{}));child.unref();
  state=await waitExecutor(input,{maximumMs:35000,preparing:true});
  if(state?.phase!=='preparing')throw imageOperationError('FAILED','Image executor did not reach prepared state');
  lifecycleStage='dispatch-authorization';
  if(signal?.aborted){atomicWrite(path.join(directory,'cancelled.json'),{inputDigest:input.digest});state=await waitExecutor(input,{maximumMs:35000});throw signal.reason;}
  const currentReservation=schedulerReservation(record,scheduler);if(currentReservation.status!=='active'||currentReservation.expiresAt<=scheduler.time())throw imageOperationError('RECOVERY_REQUIRED','Image storage reservation expired before dispatch');
  record.status='authorized';record.executor=state.owner;atomicWrite(receiptFile,record);atomicWrite(path.join(directory,'authorized.json'),{inputDigest:input.digest,executorIdentity:state.owner.identity,fence:record.fence,expiresAt:currentReservation.expiresAt});authorized=true;
  lifecycleStage='engine-operation';
  // Cancellation after dispatch is deferred, keeping input retention and the
  // engine reservation alive until the independent executor has settled.
  state=await waitExecutor(input,{maximumMs:timeoutMs+35000});if(state?.phase==='ambiguous')throw imageOperationError('AMBIGUOUS','Engine connection ended without durable response completion');
  await waitExecutorClosed(input,state);
  await reconcile({backend,scheduler,record,receiptFile,input,state});
  signal?.throwIfAborted();if(state.phase!=='response-complete'||state.errors?.length||state.response.statusCode<200||state.response.statusCode>=300)throw imageOperationError('FAILED','Engine returned a complete image operation failure');
  if(record.outputVerificationFailure)throw imageOperationError('IDENTITY_MISMATCH',record.outputVerificationFailure);
  const image=record.accounting.image;return {image,output:operation.kind==='load'?'Loaded image ID: '+image+'\n':state.output,receiptFile,receipt:structuredClone(record)};
 }catch(original){
  let error=original;
  const primaryFailureCode=boundedFailureCode(original,'IMAGE_WRITE_OPERATION_FAILED'),primaryFailureReason=boundedFailureReason(original);
  try{
   if(!authorized){
    if(publicationAttempted){
     if(!coordination)coordination=await acquireCoordination(root,{waitMs:storageWaitMs});
     const index=await readPendingImageIndex(root);published=published||index.pending.some(entry=>entry.id===id)||fs.existsSync(receiptFile);
    }
    if(!published){
     // No durable publication intent exists. These exact private bytes cannot
     // dispatch and are safe to remove even if cancellation prevented locking.
     if(staging&&fs.existsSync(staging)){const current=lstatIdentity(staging);if(!current.stat.isDirectory()||current.stat.isSymbolicLink()||!sameFileIdentity(current,stagingIdentity))throw imageOperationError('RECOVERY_REQUIRED','Unpublished image staging identity changed');fs.rmSync(staging,{recursive:true});}
    }else{
     // Record the caller failure before cancellation, input release, scheduler
     // release, or tombstone compaction can replace its diagnostic identity.
     record.failureCode=primaryFailureCode;record.failureReason=primaryFailureReason;record.failureStage=lifecycleStage;atomicWrite(receiptFile,record);
     if(input)state=await settleUnstarted(input);
     if(!probesClosed(record))throw imageOperationError('RECOVERY_REQUIRED','Image operation observer cleanup remains unconfirmed');
     const inputFile=path.join(directory,'input.tar');if(fs.existsSync(inputFile)&&!record.inputReleased){const stat=lstatIdentity(inputFile);if(stat.stat.isSymbolicLink()||!stat.stat.isFile()||!sameFileIdentity(stat,record.inputIntent))throw imageOperationError('RECOVERY_REQUIRED','Unstarted image input ownership changed');fs.unlinkSync(inputFile);}
     record.status='not-dispatched';record.cleanupVerified=true;record.inputReleased=true;atomicWrite(receiptFile,record);
     if(reservation)scheduler.release(id,{fence:reservation.fence,cleanupVerified:true,cleanupEvidence:{kind:'OwnedImageOperationNotDispatched',id}});record.status='released';atomicWrite(receiptFile,record);await releaseIndexedImageOperation(root,record,receiptFile);
    }
   }else if(record.status!=='released'){record.status='recovery-required';record.failureCode=primaryFailureCode;record.failureReason=primaryFailureReason;record.failureStage=lifecycleStage;atomicWrite(receiptFile,record);}
  }catch(cleanupError){
   error=cleanupError;
   const cleanupFailureCode=boundedFailureCode(cleanupError,'IMAGE_WRITE_CLEANUP_FAILED');
   if(error&&typeof error==='object'){error.originalOperationFailure=primaryFailureCode;error.imageOperationCleanupFailure=cleanupFailureCode;}
   if(published&&record.status!=='released'){
    record.status='recovery-required';record.failureCode=primaryFailureCode;record.failureReason=primaryFailureReason;record.failureStage=lifecycleStage;record.cleanupFailureCode=cleanupFailureCode;
    try{atomicWrite(receiptFile,record);}catch(retentionError){if(error&&typeof error==='object')error.imageOperationRetentionFailure=boundedFailureCode(retentionError,'IMAGE_WRITE_RECEIPT_RETENTION_FAILED');}
   }
  }
  if(publicationAttempted||published){
   if(error&&typeof error==='object')error.imageOperationReceipt=receiptFile;
   if(record.status!=='released'){try{registerAssuranceResource({kind:'image-write',recordFile:receiptFile,id,engineId});}catch(registrationError){error.resourceRegistrationFailure=registrationError.message;}}
  }
  throw error;
 }finally{active.delete(id);coordination?.close();}
}
export async function recoverOwnedImageWrite({backend,scheduler,receiptFile,settledOwner=false}){
 const directory=path.dirname(path.resolve(receiptFile)),root=path.dirname(directory);let release,coordination;try{
  coordination=await acquireCoordination(root);await readPendingImageIndex(root);release=exclusiveLock(receiptFile+'.writer');
  const record=readOperationRecord(receiptFile);if(record.kind!=='OwnedImageWriteOperation'||record.version!==1||path.resolve(receiptFile)!==path.join(record.directory,'operation.json')||fs.realpathSync(record.directory)!==record.directory||record.ownerHost!==hostname()||record.resourcePath!=='/engine/'+digest(record.engineId).slice(7)+'/storage')throw imageOperationError('RECOVERY_REQUIRED','Image operation recovery identity invalid');
  if(record.status==='released'&&record.cleanupVerified){if(record.fence!==undefined&&schedulerReservation(record,scheduler).status!=='released')throw imageOperationError('RECOVERY_REQUIRED','Terminal image receipt scheduler release differs');return {verified:true,id:record.id,receipt:record};}
  if(active.has(record.id))throw imageOperationError('RECOVERY_REQUIRED','Image operation caller remains active');
  const own=settledOwner&&record.ownerPid===process.pid&&typeof record.ownerIdentity==='string'&&record.ownerIdentity.length>0&&record.ownerIdentity===await processOwnerIdentity(process.pid);if(!own){try{process.kill(record.ownerPid,0);const currentOwner=await processOwnerIdentity(record.ownerPid);if(!currentOwner||!record.ownerIdentity||currentOwner===record.ownerIdentity)throw imageOperationError('RECOVERY_REQUIRED','Image operation owner remains alive');}catch(e){if(e.code!=='ESRCH')throw e;}}
  if(!probesClosed(record))throw imageOperationError('RECOVERY_REQUIRED','Recover exact image capacity observers first');
  const inputFile=path.join(record.directory,'input.json');
  if(!fs.existsSync(inputFile)){
   // No executable input exists, so this worker protocol cannot have dispatched.
   if(fs.existsSync(path.join(record.directory,'authorized.json'))||fs.existsSync(path.join(record.directory,'executor.json')))throw imageOperationError('RECOVERY_REQUIRED','Unstarted image operation has conflicting dispatch records');
   let reservation;try{reservation=scheduler.get(record.id);}catch(e){if(e.code!=='UNKNOWN')throw e;}
   if(reservation){record.fence??=reservation.fence;schedulerReservation(record,scheduler);}
   const orphan=path.join(record.directory,'input.tar');if(fs.existsSync(orphan)){const stat=lstatIdentity(orphan);if(!stat.stat.isFile()||stat.stat.isSymbolicLink()||!sameFileIdentity(stat,record.inputIntent))throw imageOperationError('RECOVERY_REQUIRED','Unprepared archive path changed');fs.unlinkSync(orphan);}
   if(reservation&&reservation.status!=='released')scheduler.release(record.id,{fence:record.fence,cleanupVerified:true,cleanupEvidence:{kind:'OwnedImageOperationNeverPrepared',id:record.id}});
   record.status='released';record.cleanupVerified=true;record.inputReleased=true;atomicWrite(receiptFile,record);await releaseIndexedImageOperation(root,record,receiptFile);return {verified:true,id:record.id,receipt:record};
  }
  const input=validateOperationInput(inputFile);if(record.inputDigest===undefined&&!fs.existsSync(path.join(record.directory,'authorized.json')))record.inputDigest=input.digest;if(input.digest!==record.inputDigest||input.engineId!==record.engineId||input.storageFence!==record.fence)throw imageOperationError('RECOVERY_REQUIRED','Retained image input binding changed');
  if(!fs.existsSync(path.join(record.directory,'authorized.json')))await settleUnstarted(input);
  const state=await waitExecutor(input,{maximumMs:input.timeoutMs+35000});if(!terminal(state))throw imageOperationError('AMBIGUOUS','Dispatched image operation still lacks terminal response');await waitExecutorClosed(input,state);
  await reconcile({backend,scheduler,record,receiptFile,input,state});return {verified:true,id:record.id,receipt:record};
 }finally{release?.();coordination?.close();}
}
