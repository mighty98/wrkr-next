import {liveServiceLink,requireLiveServiceLink} from '@thewrkr/worlds-worker/network/live-service-link';
import {assertNetworkBindingsUnshadowed} from '@thewrkr/worlds-contracts/network-world';
import {openStartupContextKey} from '@thewrkr/worlds-worker/build/startup-premise-key';
import {createStartupPremiseObserver} from '@thewrkr/worlds-worker/build/startup-premise';
import {cleanupRepositoryBrowserChildren} from '@thewrkr/worlds-worker/repository/repository-browser-session';
import {startServiceTelemetry,collectServiceTelemetry} from '@thewrkr/worlds-worker/repository/repository-service-telemetry';
import {prepareServiceSourceObserver} from '@thewrkr/worlds-worker/service/service-source-observer';
import {observeRepositoryServiceNativeEffects} from '@thewrkr/worlds-worker/repository/repository-native-effect-observation';
import fs from 'node:fs/promises';
import os from 'node:os';
import { ensureHelperImage } from '@thewrkr/worlds-worker/container/helper-image';
import {checkpointOwnedServiceVolume} from '@thewrkr/worlds-worker/repository/repository-service-state-checkpoint';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {openNetworkWorld,networkWorldEvidence as sealNetworkWorldEvidence} from '@thewrkr/worlds-worker/network/network-world';
import {openServiceProcessWorld} from '@thewrkr/worlds-worker/service/service-process-world';
import {MODULE_GUEST_AUDIT_PATH} from '@thewrkr/worlds-contracts/module-tier';
import {collectModuleTierRun, moduleTierLaunch, moduleTierServiceEnvironment, writeModuleTierFiles} from '@thewrkr/worlds-worker/module/module-tier-runtime';
import {WORLD_ROOT, readContainerFile} from '@thewrkr/worlds-worker/process/process-world-runtime';
import {openStorageWorld} from '@thewrkr/worlds-worker/storage/storage-world';
import {beginOwnedContainerRemoval,removeOwnedContainer} from '@thewrkr/worlds-worker/container/owned-container-engine';
import {serviceEnvironmentNameAllowed,serviceLaunchEnvironmentLimits} from '@thewrkr/worlds-contracts/service-launch-environment';

const digest = assuranceDigest;
const active = new Set();

// How long readiness probing is allowed to wait for a materialized service (or
// its telemetry sidecar) to begin answering, measured fresh from the moment
// that target's probing starts. This is deliberately decoupled from `timeoutMs`
// (the per-engine-operation timeout used for exec/attach): the dominant
// proof-plane collapse in the blind run was SERVICE_LAUNCH_FAILED at
// service-readiness / telemetry-readiness where the container was healthy but
// still coming up when a single 30 s budget: anchored before create and shared
// with the telemetry probe: expired. Giving readiness its own, generous,
// per-target budget removes that starvation. Soundness is preserved because a
// genuinely dead container is still failed fast by the per-poll not-Running
// inspection below, long before this ceiling; a larger ceiling only extends
// patience for a service that is actually still starting, and is itself bounded
// by the session's funded executionDeadline. The ceiling scales up on a loaded
// host (where container start is slower) and can be pinned by operators on a
// known-slow host through WORLDS_SERVICE_READINESS_MS.
function serviceReadinessBudgetMs(timeoutMs){
  const override=Number(process.env.WORLDS_SERVICE_READINESS_MS);
  if(Number.isSafeInteger(override)&&override>=1000&&override<=600000)return Math.max(override,timeoutMs);
  const cpus=Math.max(1,os.cpus?.().length||1);
  const load=Array.isArray(os.loadavg?.())?os.loadavg()[0]:0; // 0 on platforms without load average (e.g. Windows hosts)
  const loadFactor=load>0?Math.min(4,Math.max(1,load/cpus)):1;
  return Math.min(600000,Math.max(timeoutMs,Math.round(90000*loadFactor)));
}

// Start an owned service container, tolerating transient engine faults that are
// not an observation of the program itself. Under build/proof concurrency the
// one-shot `docker start` occasionally fails mid-flight (busy daemon, OCI exec
// abort) even though a retry starts cleanly; without this a transient fault
// aborted the whole launch as SERVICE_LAUNCH_FAILED. An aborted signal is the
// caller's and is never retried; an "already started/running" engine response
// is success, not a fault; and because `docker start` returns only after the
// container has started (a fast-exiting service returns success, with its exit
// then seen by the readiness inspection), a successful start is never retried,
// so this cannot restart or mask a service that dies on startup.
async function startOwnedService(backend,name,signal){
  for(let attempt=0;;attempt++){
    signal?.throwIfAborted();
    try{await backend.run(['start',name],{signal});return;}
    catch(error){
      if(signal?.aborted)throw error;
      if(/already (?:started|running)/i.test(error?.message??''))return;
      if(attempt>=3)throw error;
      await new Promise(resolve=>setTimeout(resolve,200*(attempt+1)));
    }
  }
}

/** Start the materialized repository's own service entrypoint inside an owned,
 * deny-egress network. Only a loopback listener is exposed to the consumer. */
async function launchRepositoryServiceSessionHeld({liveDependency,backend,source,runtime,port,launchArguments,launchEnvironment,bootstrap,networkWorld,storageWorld,moduleTier,processWorld,fixedImageEntry=false,signal,executionDeadline,timeoutMs=30000,ttlMs=600000,memoryMiB=1024,cpus=1,telemetry=false}={}) {
  if(liveDependency!==undefined){requireLiveServiceLink(liveDependency);if(networkWorld||storageWorld||moduleTier||processWorld)throw Error('Live source-set service cannot also install independent boundary worlds');}
  if(networkWorld!==undefined&&(networkWorld?.admitted?.kind!=='WorldsAdmittedNetworkWorld'||!networkWorld.simulatorRuntime))throw new Error('A service network world needs its admission and the owned simulator runtime');
  if(moduleTier!==undefined&&(!moduleTier?.guestPlan||!moduleTier.env||!Array.isArray(moduleTier.files)))throw new Error('A service module tier needs its prepared guest run');
  if(processWorld!==undefined&&processWorld?.kind!=='WorldsServiceProcessWorld')throw new Error('A service process world must be prepared from its admission');
  if (!backend?.run || !source?.cacheDirectory || !/^[a-f0-9]{40,64}$/.test(source.revision??'') || !/^sha256:[a-f0-9]{64}$/.test(runtime?.image??'') || runtime.capsule?.source?.commit!==source.revision) throw new Error('Service session requires a source-bound materialized runtime');
  for(const [value,min,max] of [[timeoutMs,1,120000],[ttlMs,1000,3600000],[memoryMiB,64,16384]])if(!Number.isSafeInteger(value)||value<min||value>max)throw new Error('Invalid service session resource bounds');
  if(!Number.isFinite(cpus)||cpus<=0||cpus>16)throw new Error('Invalid service CPU bound');
  if(launchArguments!==undefined&&(!Array.isArray(launchArguments)||launchArguments.length>64||launchArguments.some(value=>typeof value!=='string'||value.includes('\0')||value.length>4096)))throw new Error('Invalid reviewed service launch arguments');
  // The reviewed environment arrives expanded; only its names and the digest of its reviewed placeholders are recorded.
  const reviewedEnvironment=launchEnvironment===undefined?[]:Object.entries(launchEnvironment?.variables??{});
  if(launchEnvironment!==undefined&&(!launchEnvironment||typeof launchEnvironment.variables!=='object'||Array.isArray(launchEnvironment.variables)||!/^sha256:[a-f0-9]{64}$/.test(launchEnvironment.digest??'')||reviewedEnvironment.length<1||reviewedEnvironment.length>serviceLaunchEnvironmentLimits.variables||reviewedEnvironment.some(([key,value])=>!serviceEnvironmentNameAllowed(key)||typeof value!=='string'||value.includes('\0')||value.length>4096)))throw new Error('Invalid reviewed service launch environment');
  if(fixedImageEntry!==false&&(fixedImageEntry!==true||launchArguments!==undefined||launchEnvironment!==undefined||bootstrap!==undefined||moduleTier!==undefined||processWorld!==undefined))throw new Error('Fixed image entry cannot be changed by service launch controls');
  if(fixedImageEntry&&port===undefined)throw new Error('Fixed image entry requires an explicit reviewed listener port');
  if(bootstrap!==undefined&&(!bootstrap||typeof bootstrap!=='object'||!Array.isArray(bootstrap.commands)||bootstrap.commands.length<1||bootstrap.commands.length>4||!/^sha256:[a-f0-9]{64}$/.test(bootstrap.digest??'')||bootstrap.commands.some(command=>!Array.isArray(command)||command.length<1||command.length>64||command.some(value=>typeof value!=='string'||!value||value.includes('\0')||value.length>4096))))throw new Error('Invalid owned state bootstrap');
  // Preserve the image-owned executable; reviewed arguments cannot replace it
  // with a caller-supplied command. Execute argv directly, without a new shell.
  const imageCommand=[...(runtime.imageConfig?.Entrypoint??[]),...(runtime.imageConfig?.Cmd??[])];
  // Data stores a storage world runs as owned engines are not the program's embedded state.
  const embeddedStates=(runtime.capsule.state??[]).filter(state=>state.mode!=='storage-engine');
  const requiresEmbeddedState=runtime.capsule.runtime?.runtime==='go'&&embeddedStates.length>0;
  if(fixedImageEntry&&requiresEmbeddedState)throw new Error('Owner HTTP execution cannot add an inferred state argument to the image entry');
  if(requiresEmbeddedState&&(embeddedStates.length!==1||embeddedStates[0].mode!=='checkpoint'))throw new Error('Embedded state requires one owned runtime-discovered checkpoint binding');
  // The module guest's world directory is copied into the created container, which a read-only root refuses.
  if(moduleTier&&requiresEmbeddedState)throw Object.assign(new Error('A module tier cannot attach to a service whose owned state keeps its root read-only'),{code:'SERVICE_MODULE_TIER_UNSUPPORTED'});
  const stateBinding=requiresEmbeddedState?await discoverServiceStateBinding({backend,image:runtime.image,command:imageCommand,signal}):null;
  if(requiresEmbeddedState&&!stateBinding)throw Object.assign(new Error('Application data directory could not be established from bounded image CLI help'),{code:'SERVICE_STATE_BINDING_UNAVAILABLE'});
  // Most images already start a service by default.  Some source-built CLIs
  // deliberately show help until their documented server subcommand is given.
  // Discover only an unambiguous, self-described server command from the
  // image's own bounded help output; a missing or ambiguous answer preserves
  // the image default rather than guessing a product command.
  const launchDiscovery=(!fixedImageEntry&&!launchArguments?.length&&(!bootstrap||stateBinding)&&imageCommand.length)?await discoverServiceLaunchArguments({backend,image:runtime.image,command:imageCommand,signal}):null;
  let effectiveLaunchArguments=launchArguments?.length?[...launchArguments]:(launchDiscovery?.arguments??launchArguments);
  if(stateBinding){
    if(effectiveLaunchArguments?.some(value=>value===`--${stateBinding.flag}`||value.startsWith(`--${stateBinding.flag}=`)))throw new Error('Reviewed arguments cannot replace the owned state directory');
    (effectiveLaunchArguments??=[]).push(`--${stateBinding.flag}=${stateBinding.directory}`);
  }
  const command=(effectiveLaunchArguments?.length||bootstrap)?imageCommand:null;
  if(command&&(!command.length||command.some(value=>typeof value!=='string'||!value||value.includes('\0'))))throw new Error('Service image has no fixed executable for reviewed arguments');
  if(command&&/^(?:sh|bash|dash|ash|zsh)$/.test(path.posix.basename(command[0]))&&command.slice(1).some(value=>/^-[A-Za-z]*c[A-Za-z]*$/.test(value)))throw new Error('Reviewed arguments require a direct executable; shell command arguments would change their meaning');
  // A process world may start the service through its runtime guest's launcher options; bootstrap commands keep the image command.
  // A module tier whose language starts servers through a launcher (PHP's built-in server with a router script) runs the service through the world's launcher.
  const launched=moduleTier?moduleTierLaunch(processWorld?.command??command??imageCommand,moduleTier.launcher):null;
  const serviceCommand=launched??processWorld?.command??command;
  if(processWorld?.command&&effectiveLaunchArguments?.length&&/^(?:sh|bash|dash|ash|zsh)$/.test(path.posix.basename(processWorld.command[0])))throw new Error('Reviewed arguments require a direct executable; shell command arguments would change their meaning');
  const ports=Object.keys(runtime.imageConfig?.ExposedPorts??{}).filter(value=>/^\d+\/tcp$/.test(value)).map(value=>Number(value.split('/')[0])).filter(value=>value>0&&value<=65535);
  let selected=port??(ports.length===1?ports[0]:null);
  if(port!==undefined&&(!Number.isSafeInteger(port)||port<1||port>65535))throw new Error('Invalid requested service port');
  if(!fixedImageEntry&&ports.length&&(!Number.isSafeInteger(selected)||!ports.includes(selected)))throw new Error('Service runtime requires an unambiguous declared TCP listener');
  const discoverListener=ports.length===0&&port===undefined;
  const directory=path.join(source.cacheDirectory,'service-sessions');await fs.mkdir(directory,{recursive:true,mode:0o700});await recoverRepositoryServiceSessions({backend,directory});
  const id=randomUUID(),name=`pw-service-${id}`,network=`pw-${id}`,gateway=`pw-${id}-gateway`,networld=`pw-${id}-networld`,stateVolume=`pw-${id}-state`,checkpointVolume=`pw-${id}-checkpoint`,worldVolume=`pw-${id}-world`,worldSidecar=`pw-${id}-world-control`,file=path.join(directory,`${id}.json`);
  if(executionDeadline!==undefined&&(!Number.isSafeInteger(executionDeadline)||executionDeadline<=Date.now()))throw new Error('Service funded deadline has expired');
  let expiresAt=Math.min(Date.now()+timeoutMs+ttlMs,executionDeadline??Infinity);
  let record={kind:'WorldsRepositoryServiceSession',version:1,id,name,network,...(bootstrap||stateBinding?{stateVolume,...(bootstrap?{bootstrapDigest:bootstrap.digest}:{}),...(stateBinding?{stateBinding}:{})}:{}),ownerPid:process.pid,status:'creating',revision:source.revision,image:runtime.image,capsuleDigest:runtime.capsule.digest,port:selected,expiresAt,telemetry,discoverListener,networkPolicy:'deny-egress',...(liveDependency?{liveDependency:{containerId:liveDependency.containerId,port:liveDependency.port,environment:Object.keys(liveDependency.environment)[0]}}:{}),...(networkWorld?{networkWorld:{admittedDigest:networkWorld.admitted.digest,gateway:networld}}:{}),...(processWorld?{processWorld:{volume:worldVolume,sidecar:worldSidecar,planDigest:processWorld.admission.planDigest,readiness:'http-options'}}:{}),baseUrl:null,...(launchDiscovery?{launchDiscovery}:{}),...(serviceCommand?{launchArguments:[...(effectiveLaunchArguments??[])],invocationDigest:digest([...serviceCommand,...(effectiveLaunchArguments??[])])}:{}),...(launchEnvironment?{launchEnvironment:{names:reviewedEnvironment.map(([key])=>key).sort(),digest:launchEnvironment.digest}}:{}),...(launched?{moduleLauncher:moduleTier.launcher.path}:{})};
  const startupAuthority=source.tenantId&&source.repositoryId&&source.sourceAccessRef?openStartupContextKey({cacheDirectory:source.cacheDirectory,tenantId:source.tenantId,repositoryId:source.repositoryId,sourceAccessRef:source.sourceAccessRef,...(source.grantGeneration===undefined?{}:{grantGeneration:source.grantGeneration})}):undefined;
  const startup=createStartupPremiseObserver({sessionId:id,name,image:runtime.image,revision:source.revision,capsuleDigest:runtime.capsule.digest},startupAuthority);
  if(storageWorld!==undefined&&storageWorld?.admitted?.kind!=='WorldsAdmittedStorageWorld')throw new Error('A service storage world needs its admission');
  active.add(id);let timer,closing,openedWorld,networkWorldEvidence,openedStorage,storageWorldEvidence,openedProcess;
  // The receipt is read from the gateway's own log; it can be read before
  // close (for evidence) and is read again at close so nothing goes unrecorded.
  const collectNetworkWorld=async()=>{
    networkWorldEvidence=sealNetworkWorldEvidence({admitted:networkWorld.admitted,events:await openedWorld.collect(),trust:openedWorld.trust});
    record={...record,networkWorld:{...record.networkWorld,receiptDigest:networkWorldEvidence.receipt.digest}};
    return networkWorldEvidence;
  };
  // The engines' receipt: what they served while the service ran, and the state they were left in.
  const collectStorageWorld=async()=>{
    if(!storageWorldEvidence){await openedStorage.afterRun(0);storageWorldEvidence=await openedStorage.evidence();record={...record,storageWorld:{admittedDigest:storageWorld.admitted.digest,receiptDigest:storageWorldEvidence.receipt.digest}};}
    return storageWorldEvidence;
  };
  const close=()=>closing??=(async()=>{
    // From here no observation of the service container is accepted, even
    // one already in flight when an abort or the TTL starts this cleanup.
    beginOwnedContainerRemoval(name);
    startup.close();clearTimeout(timer);signal?.removeEventListener('abort',abort);
    const failures=[];
    try{await cleanupRepositoryBrowserChildren({backend,id});}catch(error){failures.push(error);}
    if(openedWorld){try{await collectNetworkWorld();}catch(error){failures.push(error);}}
    try{await backend.closeGateway(id);}catch(error){failures.push(error);}
    for(const [kind,resource] of [['gateway',gateway],...(discoverListener?[['container',`${name}-listeners`]]:[]),...(telemetry?[['container',`pw-${id}-telemetry`]]:[]),...(stateBinding?[['container',`pw-${id}-state-copy-snapshot`],['container',`pw-${id}-state-copy-restore`]]:[]),['container',name],...(record.checkpointVolume?[['volume',checkpointVolume]]:[]),...(bootstrap||stateBinding?[['volume',stateVolume]]:[])])try{await removeOwned(backend,kind,resource,id);}catch(error){failures.push(error);}
    // The world gateway and its trust volume go after the service that mounted
    // them and before the network they are attached to.
    // The world volume goes after the service that mounted it.
    if(openedProcess)try{await openedProcess.close();}catch(error){failures.push(error);}
    if(openedStorage)try{await openedStorage.leave(network);await openedStorage.close();}catch(error){failures.push(error);}
    if(openedWorld)try{await openedWorld.close();}catch(error){failures.push(error);}
    if(liveDependency)try{await liveDependency.detach(network);}catch(error){failures.push(error);}
    try{await removeOwned(backend,'network',network,id);}catch(error){failures.push(error);}
    // The live runtime also owns the private source-build lineage used by
    // post-request observations. Release it only through session cleanup,
    // including TTL/abort/failed-launch cleanup, never immediately after launch.
    try{await runtime.releaseImage?.();}catch(error){failures.push(error);}
    record={...record,status:failures.length?'cleanup-failed':'closed'};await save(file,record);active.delete(id);
    if(failures.length)throw Object.assign(new AggregateError(failures,'Service session cleanup failed'),{code:'CLEANUP_UNCONFIRMED'});
    return {kind:'WorldsServiceCleanupReceipt',version:1,id,revision:source.revision,status:'closed',digest:digest(record)};
  })();
  const abort=()=>{void close().catch(()=>{});};
  let launchPhase='session-record';
  try{
    await save(file,record);signal?.throwIfAborted();
    if(bootstrap||stateBinding){launchPhase='state-volume';await backend.run(['volume','create','--label',`dev.worlds.assurance-service=${id}`,stateVolume],{signal});}
    launchPhase='private-network';await backend.run(['network','create','--internal','--label',`dev.worlds.assurance-service=${id}`,network],{signal});
    if(networkWorld){
      // Outbound dependencies are answered by the admitted network world. The
      // service runs in the world's application namespace, whose only route is
      // the world gateway (it keeps the service's name on the session network);
      // anything the world did not admit is denied and recorded as an escape.
      launchPhase='network-world';
      openedWorld=await openNetworkWorld({backend,admitted:networkWorld.admitted,network,owner:{label:'dev.worlds.assurance-service',value:id},name:networld,runtime:networkWorld.simulatorRuntime,applicationImage:runtime.image,applicationRuntime:runtime.capsule.runtime?.runtime??'container',imageEnv:runtime.imageConfig?.Env??[],cargoLock:networkWorld.cargoLock??null,keys:networkWorld.keys,aliases:[name],validAt:networkWorld.validAt??[],signal});
      record={...record,networkWorld:{...record.networkWorld,trust:openedWorld.trust}};await save(file,record);
    }
    if(storageWorld){
      // The service reaches its data stores on the session network, by the names its source declares.
      launchPhase='storage-world';
      // With a wall clock cut, its engines read the world's clock too: its start, then each request's instant.
      const engineClock=processWorld?.clock&&processWorld.environment?.WORLDS_CLOCK_WALL!==undefined&&processWorld.shim?{clock:{start:processWorld.clock.start},clockGuest:processWorld.shim}:{};
      openedStorage=await openStorageWorld({backend,admitted:storageWorld.admitted,name:`pw-${id}-storage`,source,applicationImage:runtime.image,imageConfig:runtime.imageConfig,signal,workDirectory:source.cacheDirectory,...engineClock});
      await openedStorage.join(network);await openedStorage.beforeRun(0);
    }
    if(bootstrap)for(let index=0;index<bootstrap.commands.length;index++){const bootstrapName=`${name}-bootstrap-${index}`;try{await backend.run(['create','--name',bootstrapName,'--network',network,'--mount',`type=volume,src=${stateVolume},dst=${stateBinding?.directory??'/worlds-state'}`,...(stateBinding?['--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=64m']:[]),'--label',`dev.worlds.assurance-service=${id}`,'--cap-drop','ALL','--security-opt','no-new-privileges','--memory',`${memoryMiB}m`,'--memory-swap',`${memoryMiB}m`,'--cpus',String(cpus),'--pids-limit','256','--entrypoint',command[0],runtime.image,...command.slice(1),...bootstrap.commands[index],...(stateBinding?[`--${stateBinding.flag}=${stateBinding.directory}`]:[])],{signal});await backend.run(['start','--attach',bootstrapName],{signal,timeout:timeoutMs});}finally{await removeOwned(backend,'container',bootstrapName,id);}}
    launchPhase='bootstrap';
    const receiver=telemetry?await startServiceTelemetry({backend,source,id,network,signal}):null;
    const sourceObserver=telemetry?await prepareServiceSourceObserver({source,runtime,telemetryEndpoint:receiver.environment.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,backend,signal,phpPrependOccupied:Boolean(moduleTier||processWorld)}):null;
    if(receiver){
      const inherited=(runtime.imageConfig?.Env??[]).find(value=>value.startsWith('OTEL_RESOURCE_ATTRIBUTES='))?.slice('OTEL_RESOURCE_ATTRIBUTES='.length);
      const retained=(inherited??'').split(',').filter(value=>value&&!/^(?:qa.repository.id|vcs.ref.head.revision)=/.test(value));
      receiver.environment.OTEL_RESOURCE_ATTRIBUTES=[...retained,receiver.environment.OTEL_RESOURCE_ATTRIBUTES].join(',');
    }
    // The network world sets the keys it binds; nothing else the session sets may set them too.
    if(openedWorld)assertNetworkBindingsUnshadowed(openedWorld.bindings??[],receiver?.environment,'The service session');
    // The module guest reads its plan and writes its audit in the world directory; nothing else the session sets may set its keys.
    const moduleEnvironment=moduleTier?moduleTierServiceEnvironment(moduleTier):{};
    const imageValue=key=>(runtime.imageConfig?.Env??[]).find(value=>value.startsWith(`${key}=`))?.slice(key.length+1);
    for(const key of Object.keys(moduleEnvironment)){
      if(Object.hasOwn(receiver?.environment??{},key))throw new Error(`The service session already sets ${key}, which the module tier binds`);
      // The image's own JVM options stay; the guest's agent is added to them.
      if(imageValue(key)!==undefined){if(key!=='JAVA_TOOL_OPTIONS')throw new Error(`The service image already sets ${key}, which the module tier binds`);moduleEnvironment[key]=`${imageValue(key)} ${moduleEnvironment[key]}`;}
    }
    if(openedWorld)assertNetworkBindingsUnshadowed(openedWorld.bindings??[],moduleEnvironment,'The module tier');
    const environment=[...Object.entries(liveDependency?.environment??{}),...Object.entries(receiver?.environment??{}),...Object.entries(moduleEnvironment)].flatMap(([key,value])=>['--env',`${key}=${value}`]);
    const sourceObserverEnvironment=Object.entries(sourceObserver?.environment??{}).flatMap(([key,value])=>{
      const inherited=processWorld?.environment?.[key]??moduleEnvironment[key]??imageValue(key);
      if(key==='PHP_INI_SCAN_DIR')return ['--env',`${key}=${inherited??''}:${value}`];
      return ['--env',`${key}=${(['PYTHONPATH','RUBYOPT'].includes(key)?[value,inherited]:[inherited,value]).filter(Boolean).join(key==='PYTHONPATH'?':':' ')}`];
    });
    if(processWorld){launchPhase='process-world';openedProcess=await openServiceProcessWorld({backend,world:processWorld,id,cacheDirectory:source.cacheDirectory,remove:(kind,resource)=>removeOwned(backend,kind,resource,id),signal});}
    if(liveDependency){launchPhase='live-dependency';await liveDependency.attach(network,signal);}
    // Reviewed variables never shadow a variable the session, its worlds or its observers bind.
    const sessionArguments=[...environment,...(openedWorld?openedWorld.createArguments:[]),...(openedStorage?openedStorage.createArguments:[]),...(openedProcess?openedProcess.createArguments:[]),...sourceObserverEnvironment];
    const sessionKeys=new Set(sessionArguments.flatMap((value,index)=>(value==='--env'||value==='-e')&&typeof sessionArguments[index+1]==='string'?[sessionArguments[index+1].split('=')[0]]:[]));
    if(reviewedEnvironment.some(([key])=>sessionKeys.has(key)))throw new Error('The reviewed launch environment sets a variable the service session already binds');
    if(openedWorld&&reviewedEnvironment.length)assertNetworkBindingsUnshadowed(openedWorld.bindings??[],Object.fromEntries(reviewedEnvironment),'The reviewed launch environment');
    launchPhase='service-create';await backend.run(['create',...environment,...reviewedEnvironment.flatMap(([key,value])=>['--env',`${key}=${value}`]),...(openedWorld?openedWorld.createArguments:[]),...(openedStorage?openedStorage.createArguments:[]),...(openedProcess?openedProcess.createArguments:[]),...sourceObserverEnvironment,'--name',name,'--network',openedWorld?openedWorld.networkMode:network,...(bootstrap?['--mount',`type=volume,src=${stateVolume},dst=/worlds-state`]:[]),...(stateBinding?['--mount',`type=volume,src=${stateVolume},dst=${stateBinding.directory}`,'--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=64m']:[]),'--label',`dev.worlds.assurance-service=${id}`,'--label',`dev.worlds.revision=${source.revision}`,'--label',`dev.worlds.world=${id}`,'--cap-drop','ALL','--security-opt','no-new-privileges','--memory',`${memoryMiB}m`,'--memory-swap',`${memoryMiB}m`,'--cpus',String(cpus),'--pids-limit','256',...(serviceCommand?['--entrypoint',serviceCommand[0]]:[]),runtime.image,...(serviceCommand?[...serviceCommand.slice(1),...(effectiveLaunchArguments??[])]:[])],{signal});
    if(sourceObserver){
      launchPhase='source-observer-files';await sourceObserver.place({backend,name,directory,signal});
      record={...record,sourceObserver:sourceObserver.receipt};await save(file,record);
    }
    if(openedWorld){launchPhase='network-world-prepare';await openedWorld.prepare(name);}
    if(openedProcess){launchPhase='process-world-files';const preparation=await openedProcess.place({name,workdir:runtime.imageConfig?.WorkingDir||'/'});if(preparation){record={...record,processPreparation:preparation};await save(file,record);}}
    if(moduleTier){
      launchPhase='module-tier-files';
      const world=await fs.mkdtemp(path.join(directory,`${id}-module-`));
      try{await fs.chmod(world,0o777);await writeModuleTierFiles(moduleTier,world);await backend.run(['cp',`${world}/.`,`${name}:${WORLD_ROOT}`],{signal});}
      finally{await fs.rm(world,{recursive:true,force:true});}
    }
    if(stateBinding){
      launchPhase='state-mount-observation';
      const observed=JSON.parse(await backend.run(['inspect',name],{signal}))[0];
      const mounts=(observed?.Mounts??[]).filter(item=>item?.Type==='volume'&&item.Name===stateVolume&&item.Destination===stateBinding.directory&&item.RW===true);
      if(mounts.length!==1||observed?.HostConfig?.ReadonlyRootfs!==true||observed?.HostConfig?.NetworkMode!==(openedWorld?openedWorld.networkMode:network))throw Error('Owned state mount, read-only root or private network differs from the created service');
      const observation={kind:'WorldsServiceStateMountObservation',version:1,container:observed.Id,image:runtime.image,volume:stateVolume,directory:stateBinding.directory,readOnlyRoot:true,network,volumeWritable:true};
      record={...record,stateMountObservation:{...observation,digest:digest(observation)}};await save(file,record);
    }
    launchPhase='helper-image';backend.helperImage ??= await ensureHelperImage(backend);
    const deadline=Date.now()+timeoutMs;
    record={...record,startupPremise:await startup.beforeStart(backend,signal)};await save(file,record);
    if(discoverListener){
      launchPhase='service-start';
      await startOwnedService(backend,name,signal);
      launchPhase='listener-observation';
      const observed=await observeServiceListeners({backend,name,id,deadline,signal,requestedPort:port});
      selected=port??(observed.ports.length===1?observed.ports[0]:null);
      record={...record,port:selected,listenerEvidence:observed};await save(file,record);
      if(!Number.isSafeInteger(selected)||!observed.ports.includes(selected))throw new Error('Running service has no unambiguous observed TCP listener');
    }
    launchPhase='gateway-endpoint';const endpoint=(await backend.endpoints(name,[{name:'service',containerPort:selected}])).service;
    if(endpoint?.host!=='127.0.0.1'||endpoint.transport!=='owned-exec-tcp-gateway')throw new Error('Service requires the owned private-network gateway');
    const baseUrl=`http://127.0.0.1:${endpoint.port}`;
    const readinessBudgetMs=serviceReadinessBudgetMs(timeoutMs);
    for(const [readyName,readyPort] of [...(telemetry?[[`pw-${id}-telemetry`,4318]]:[]),[name,selected]]){
    if(readyName===name&&!discoverListener){launchPhase='service-start';await startOwnedService(backend,name,signal);}
    launchPhase=readyName===name?'service-readiness':'telemetry-readiness';
    // Each readiness target owns its own budget, measured fresh from here. The
    // telemetry sidecar and the service are independent containers that start
    // independently; a sidecar that is momentarily slow to accept (under
    // build/proof concurrency) must not consume the service's budget and strand
    // an otherwise healthy launch as a telemetry-readiness failure (16 such
    // failures in the blind run did exactly this). The budget is the scaled,
    // operator-pinnable per-target readiness budget, still capped by the funded
    // execution deadline, and a genuinely dead target still fails fast below:
    // the per-poll inspect throws the moment it is not Running, long before this
    // bound, so the own budget never masks a dead service.
    const readyDeadline=Math.min(Date.now()+readinessBudgetMs,executionDeadline??Infinity);
    // A service in a process world is ready when it answers HTTP, not when its port first accepts: a server may
    // bind early and unbind again while it starts (Tomcat under Spring Boot), and a request in that window is lost.
    const httpReady=readyName===name&&processWorld;
    const probe=httpReady
      ?`const r=require('node:http').request({host:${JSON.stringify(readyName)},port:${readyPort},method:'OPTIONS',path:'*',timeout:2000},response=>{response.resume();process.exit(0)});r.on('error',()=>process.exit(1));r.on('timeout',()=>{r.destroy();process.exit(1)});r.end();`
      :`const s=require('node:net').connect({host:${JSON.stringify(readyName)},port:${readyPort}},()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1));s.setTimeout(1000,()=>{s.destroy();process.exit(1)});`;
    while(true){signal?.throwIfAborted();try{await backend.run(['exec',gateway,'node','-e',probe],{signal,timeout:httpReady?4000:2000});break;}catch(error){if(signal?.aborted)throw error;}
      if(Date.now()>=readyDeadline)throw new Error(`Materialized service did not become ready within its startup budget (${launchPhase})`);
      const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',readyName],{signal}));if(!state.Running){const exit=await serviceExit(backend,readyName,state,[...environment,...reviewedEnvironment.map(([,value])=>value)].filter(value=>typeof value==='string'&&!value.startsWith('--')).map(value=>value.slice(value.indexOf('=')+1)),signal);throw Object.assign(new Error(`Materialized service exited before readiness with exit code ${exit.exitCode}${exit.immediate?', immediately after it started':''}`),{exit});}
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    }
    expiresAt=Math.min(Date.now()+ttlMs,executionDeadline??Infinity);
    if(expiresAt<=Date.now())throw new Error('Service funded deadline expired during startup');
    // This snapshot is evidence for process/environment state after readiness,
    // never a claim that Docker observed every native startup effect.
    const nativeEffectObservation=fixedImageEntry?undefined:await observeRepositoryServiceNativeEffects({backend,name,id,source,signal});
    record={...record,status:'running',baseUrl,expiresAt,startupPremise:await startup.afterReady(backend,signal),...(nativeEffectObservation?{nativeEffectObservation}:{})};await save(file,record);
    timer=setTimeout(abort,Math.max(1,expiresAt-Date.now()));timer.unref();signal?.addEventListener('abort',abort,{once:true});signal?.throwIfAborted();
    const checkpointRestart=stateBinding?async()=>{
      if(closing||record.status!=='running')throw Error('State checkpoint requires one live owned service');
      if(!record.checkpointVolume){record={...record,checkpointVolume};await save(file,record);await backend.run(['volume','create','--label',`dev.worlds.assurance-service=${id}`,checkpointVolume],{signal});}
      await backend.run(['stop','--time','10',name],{signal,timeout:20000});
      const stateCheckpoint=await checkpointOwnedServiceVolume({backend,id,stateVolume,checkpointVolume,helperImage:backend.helperImage,signal,removeOwned});
      await backend.run(['start',name],{signal,timeout:10000});
      const readyDeadline=Date.now()+timeoutMs;
      while(true){signal?.throwIfAborted();try{await backend.run(['exec',gateway,'node','-e',`const s=require('node:net').connect({host:${JSON.stringify(name)},port:${selected}},()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1));s.setTimeout(1000,()=>{s.destroy();process.exit(1)});`],{signal,timeout:2000});break;}catch(error){if(signal?.aborted)throw error;}
        if(Date.now()>=readyDeadline)throw Error('Restored service did not become ready');
        const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',name],{signal}));if(!state.Running)throw Error('Restored service exited before readiness');
        await new Promise(resolve=>setTimeout(resolve,100));
      }
      const receipt={...stateCheckpoint,revision:source.revision,image:runtime.image,stateBindingDigest:stateBinding.evidenceDigest};
      record={...record,stateCheckpoints:[...(record.stateCheckpoints??[]),receipt]};await save(file,record);
      return receipt;
    }:undefined;
    const workdir=runtime.imageConfig?.WorkingDir||'/';
    const world=openedProcess?Object.freeze({counters:()=>openedProcess.counters(),moveClock:async instant=>{const moved=await openedProcess.moveClock(instant);await openedStorage?.moveClock(instant);return moved;},writes:()=>openedProcess.writes({name,workdir})}):undefined;
    // The guest rewrites its audit after every change, so the current file is the receipt of every call so far.
    const collectModuleTier=moduleTier?async()=>collectModuleTierRun(moduleTier,await readContainerFile(backend,name,MODULE_GUEST_AUDIT_PATH,signal)):undefined;
    return Object.freeze({id,baseUrl,revision:source.revision,async liveDependencyLink(environment){if(closing||record.status!=='running')throw Error('Source-set producer is not running');const observed=JSON.parse(await backend.run(['inspect','--format','{{json .}}',name],{signal}));if(!observed.State?.Running||observed.Config?.Labels?.['dev.worlds.assurance-service']!==id)throw Error('Producer container ownership changed');record={...record,containerId:observed.Id};await save(file,record);return liveServiceLink({backend,containerId:observed.Id,port:selected,environment,isRunning:()=>!closing&&record.status==='running'});},...(openedWorld?{collectNetworkWorld}:{}),...(openedStorage?{collectStorageWorld,storageSegments:Object.freeze({reset:()=>openedStorage.resetSegment(),diff:()=>openedStorage.segmentDiff()})}:{}),...(openedWorld?{networkEvents:()=>openedWorld.collect()}:{}),...(collectModuleTier?{collectModuleTier}:{}),...(world?{world}:{}),artifactDigest:runtime.image.slice(7),applicationRoot:'.',expiresAt,get receipt(){return {...record,digest:digest(record)};},...(stateBinding?{stateBinding,checkpointRestart}:{}),...(telemetry?{collectTrace:(traceId,traceSignal)=>collectServiceTelemetry({backend,source,id,traceId,workingDirectory:runtime.imageConfig?.WorkingDir||'/',signal:traceSignal})}:{}),close});
  }catch(error){
    const classified=error?.code?error:Object.assign(new Error(`Service launch ${launchPhase} failed${error?.exit?`: ${error.message}`:''}`,{cause:error}),{code:`SERVICE_LAUNCH_${launchPhase.toUpperCase().replaceAll('-','_')}_FAILED`,details:{kind:'service-launch',phase:launchPhase,...(error?.exit?{exit:error.exit}:{})},cause:error});
    try{await close();}catch(cleanup){throw Object.assign(new AggregateError([classified,cleanup],'Service launch and cleanup failed'),{code:'CLEANUP_UNCONFIRMED'});}throw classified;
  }
}
export async function recoverRepositoryServiceSessions({backend,directory}){
  let names;try{names=await fs.readdir(directory);}catch(error){if(error.code==='ENOENT')return;throw error;}
  for(const name of names.filter(name=>/^[a-f0-9-]{36}\.json$/.test(name))){const file=path.join(directory,name),record=JSON.parse(await fs.readFile(file,'utf8'));if(active.has(record.id)||record.status==='closed')continue;
    let alive=true;try{process.kill(record.ownerPid,0);}catch{alive=false;}if(alive&&record.expiresAt>Date.now()&&record.status!=='cleanup-failed')continue;
    if(record.kind!=='WorldsRepositoryServiceSession'||record.name!==`pw-service-${record.id}`||record.network!==`pw-${record.id}`)throw new Error('Invalid retained service ownership record');
    await cleanupRepositoryBrowserChildren({backend,id:record.id});
    for(const [kind,resource] of [['gateway',`pw-${record.id}-gateway`],...(record.discoverListener?[['container',`${record.name}-listeners`]]:[]),...(record.telemetry?[['container',`pw-${record.id}-telemetry`]]:[]),...(record.stateBinding?[['container',`pw-${record.id}-state-copy-snapshot`],['container',`pw-${record.id}-state-copy-restore`]]:[]),['container',record.name],...(record.processWorld?[['container',record.processWorld.sidecar],['volume',record.processWorld.volume]]:[]),...(record.networkWorld?[['container',record.networkWorld.gateway],['volume',`${record.networkWorld.gateway}-trust`]]:[]),['network',record.network],...(record.checkpointVolume?[['volume',record.checkpointVolume]]:[]),...(record.stateVolume?[['volume',record.stateVolume]]:[])])await removeOwned(backend,kind,resource,record.id);
    await save(file,{...record,status:'closed',recovered:true});
  }
}
// A source-built service may be a CLI whose image default is intentionally
// informational. This probe is deliberately narrow: it never evaluates a
// shell, has no network or writable root filesystem, and accepts a subcommand
// only when the CLI describes exactly one command as a server. It is evidence
// for a launch decision, not an inference from a repository name or framework.
async function discoverServiceLaunchArguments({backend,image,command,signal}){
  if(!Array.isArray(command)||!command.length||command.some(value=>typeof value!=='string'||!value||value.includes('\0')))return null;
  if(/^(?:sh|bash|dash|ash|zsh)$/.test(path.posix.basename(command[0]))&&command.slice(1).some(value=>/^-[A-Za-z]*c[A-Za-z]*$/.test(value)))return null;
  const root=await boundedCliHelp({backend,image,command,argv:['--help'],signal}).catch(()=>null);
  if(typeof root!=='string')return null;
  const candidates=serverCommands(root);
  if(candidates.length!==1)return null;
  const commandName=candidates[0];
  const commandHelp=await boundedCliHelp({backend,image,command,argv:[commandName,'--help'],signal}).catch(()=>null);
  if(typeof commandHelp!=='string')return null;
  const listener=singleLoopbackListenerFlag(commandHelp);
  const argv=[commandName,...(listener?[`--${listener.name}=0.0.0.0:${listener.port}`]:[])];
  const evidence={kind:'WorldsServiceLaunchDiscovery',version:1,scope:'image-cli-help-v1',command:commandName,argv,rootHelpDigest:digest(root),commandHelpDigest:digest(commandHelp),...(listener?{listener}:{})};
  return Object.freeze({arguments:argv,evidenceDigest:digest(evidence),...evidence});
}
// Ask the source-built binary, rather than a provider-specific adapter, where
// it keeps durable data. Only one absolute default described as application
// data/storage is usable. A missing or ambiguous answer refuses stateful proof.
async function discoverServiceStateBinding({backend,image,command,signal}){
  if(!Array.isArray(command)||command.length!==1||typeof command[0]!=='string'||!command[0].startsWith('/'))return null;
  const root=await boundedCliHelp({backend,image,command,argv:['--help'],signal}).catch(()=>null);
  if(typeof root!=='string')return null;
  const candidates=[];
  for(const line of root.split(/\r?\n/)){
    const match=/^\s{2,}--([a-z][a-z0-9-]{0,63})\s+string\s+(.{1,300})$/.exec(line);
    if(!match||!/\b(?:data|storage) directory\b/i.test(match[2]))continue;
    const directory=/\(default "(\/[A-Za-z0-9._/-]{1,255})"\)/.exec(match[2])?.[1];
    if(!directory||!safeOwnedDataDirectory(directory))continue;
    candidates.push({flag:match[1],directory});
  }
  if(candidates.length!==1)return null;
  const evidence={kind:'WorldsServiceStateBinding',version:1,scope:'source-image-cli-help-v1',image,flag:candidates[0].flag,directory:candidates[0].directory,helpDigest:digest(root),isolation:'read-only-root-private-volume-deny-egress'};
  return Object.freeze({...evidence,evidenceDigest:digest(evidence)});
}
function safeOwnedDataDirectory(directory){
  if(!path.posix.isAbsolute(directory)||directory==='/'||directory.includes('//')||directory.endsWith('/'))return false;
  const segments=directory.slice(1).split('/');
  if(segments.some(value=>!value||value==='.'||value==='..'||!/^[A-Za-z0-9._-]+$/.test(value)))return false;
  return !new Set(['dev','proc','sys','run','etc','usr','bin','sbin','lib','lib64','boot','tmp']).has(segments[0]);
}
// A help probe runs the image's own program in a sealed container (no network,
// read-only root, 128 MiB, 0.25 CPU). Its answer is a property of the immutable
// image and the exact argv, so it is observed once per process: every later
// launch of the same image reuses that observation instead of paying another
// container create/start/remove. A service that ignores --help and keeps
// serving runs until the 5 s attach bound; that bounded-timeout outcome is
// equally a property of the image and is reused too. Engine failures, aborts
// and non-zero exits are never reused, so a transient fault cannot become a
// standing answer.
const cliHelpObservations=new Map();
const cliHelpObservationLimit=128;
const helpTimedOut=Symbol('bounded-cli-help-timeout');
function cliHelpObservationKey({image,command,argv}){
  if(typeof image!=='string'||!/^sha256:[a-f0-9]{64}$/.test(image))return null;
  return JSON.stringify([image,command,argv]);
}
function rememberCliHelp(key,value){
  if(cliHelpObservations.has(key))cliHelpObservations.delete(key);
  cliHelpObservations.set(key,value);
  while(cliHelpObservations.size>cliHelpObservationLimit)cliHelpObservations.delete(cliHelpObservations.keys().next().value);
}
async function boundedCliHelp(options){
  const key=cliHelpObservationKey(options);
  if(key&&cliHelpObservations.has(key)){
    const known=cliHelpObservations.get(key);
    rememberCliHelp(key,known);
    if(known===helpTimedOut)throw Object.assign(new Error('CLI help did not finish within its bound (reused observation)'),{code:'CLI_HELP_BOUNDED_TIMEOUT'});
    return known;
  }
  try{
    const output=await observeCliHelp(options);
    if(key)rememberCliHelp(key,output);
    return output;
  }catch(error){
    // Only the attach client's own bound (execFile kills it with SIGTERM) is
    // an observation of the program; an abort is the caller's, not the image's.
    if(key&&!options.signal?.aborted&&error?.cause?.killed===true&&error.cause.signal==='SIGTERM'&&String(error.message).startsWith('OCI command start failed'))rememberCliHelp(key,helpTimedOut);
    throw error;
  }
}
async function observeCliHelp({backend,image,command,argv,signal}){
  const id=`pw-launch-help-${randomUUID()}`;
  const owner=id.slice('pw-launch-help-'.length);
  try{
    await backend.run(['create','--name',id,'--network','none','--label',`dev.worlds.assurance-service=${owner}`,'--cap-drop','ALL','--security-opt','no-new-privileges','--read-only','--memory','128m','--memory-swap','128m','--cpus','0.25','--pids-limit','32','--entrypoint',command[0],image,...command.slice(1),...argv],{signal,timeout:10000});
    const output=await backend.run(['start','--attach',id],{signal,timeout:5000,maxBuffer:128*1024,includeStderr:true});
    if(typeof output!=='string'||Buffer.byteLength(output)>128*1024)throw new Error('CLI help exceeds discovery bound');
    return output;
  }finally{await removeOwned(backend,'container',id,owner);}
}
function serverCommands(help){
  const section=/(?:^|\n)Available Commands:\s*\n([\s\S]*?)(?:\n\s*Flags:|\n\s*Global Flags:|\n\s*Additional help topics:|$)/.exec(help)?.[1]??'';
  const found=[];
  for(const line of section.split(/\r?\n/)){
    const match=/^\s{2,}([A-Za-z][A-Za-z0-9_-]{0,63})\s{2,}(.{1,240})$/.exec(line);
    if(match&&/\b(?:starts?|serves?|runs?)\b[^\n]{0,80}\b(?:web|http|https|api|server)\b|\b(?:web|http|https|api)\s+server\b/i.test(match[2]))found.push(match[1]);
  }
  return [...new Set(found)].sort();
}
function singleLoopbackListenerFlag(help){
  const lines=help.split(/\r?\n/);const matches=[];
  for(let index=0;index<lines.length;index++){
    const flag=/^\s{2,}--([a-z][a-z0-9-]{0,63})\s+string\s+(.+)$/i.exec(lines[index]);if(!flag)continue;
    const description=[flag[2],...lines.slice(index+1,index+4).filter(line=>/^\s{10,}\S/.test(line)).map(line=>line.trim())].join(' ');
    const port=/(?:127\.0\.0\.1|localhost):(\d{1,5})\b/i.exec(description)?.[1];
    if(port&&Number(port)>0&&Number(port)<=65535&&/\b(?:tcp|http|https|server)\b/i.test(description)&&/\b(?:listen|bind)\b/i.test(description))matches.push({name:flag[1],port:Number(port),descriptionDigest:digest(description)});
  }
  return matches.length===1?matches[0]:null;
}
// Observe the application's own network namespace using the existing trusted
// helper. This works for scratch images and compiled programs without installing
// tools in customer images or inferring ports from language-specific source text.
async function observeServiceListeners({backend,name,id,deadline,signal,requestedPort}){
  const inspector=`${name}-listeners`;
  const program=`const fs=require('node:fs');let prior='',since=0;const end=Date.now()+${Math.max(1,deadline-Date.now())};
const read=()=>{const ports=new Set();for(const file of ['/proc/net/tcp','/proc/net/tcp6']){let text;try{text=fs.readFileSync(file,'utf8')}catch(e){if(e.code==='ENOENT')continue;throw e}for(const line of text.trim().split('\\n').slice(1)){const fields=line.trim().split(/\\s+/);if(fields[3]!=='0A')continue;const [address,hex]=fields[1].split(':');if(address==='00000000000000000000000001000000'||(address.length===8&&address.endsWith('7F')))continue;const port=parseInt(hex,16);if(port>0&&port<=65535)ports.add(port)}}return [...ports].sort((a,b)=>a-b)};
const poll=()=>{const ports=read(),key=JSON.stringify(ports),now=Date.now();if(key!==prior){prior=key;since=now}if(ports.length&&${requestedPort===undefined?'true':`ports.includes(${requestedPort})`}&&now-since>=500){console.log(JSON.stringify({kind:'observed-tcp-listeners',ports,observedAt:new Date().toISOString(),stableForMs:now-since}));return}if(now>=end){console.error('No stable requested TCP listener appeared');process.exitCode=1;return}setTimeout(poll,100)};poll();`;
  await backend.run(['create','--name',inspector,'--network',`container:${name}`,'--label',`dev.worlds.assurance-service=${id}`,'--cap-drop','ALL','--security-opt','no-new-privileges','--read-only','--memory','128m','--memory-swap','128m','--cpus','0.25','--pids-limit','32','--entrypoint','node',backend.helperImage,'-e',program],{signal});
  try{
    const raw=await backend.run(['start','--attach',inspector],{signal,timeout:Math.max(2000,deadline-Date.now()+2000)});
    const observed=JSON.parse(raw.trim());
    if(observed.kind!=='observed-tcp-listeners'||!Array.isArray(observed.ports)||observed.ports.some(p=>!Number.isSafeInteger(p)||p<1||p>65535))throw new Error('Invalid observed service listener evidence');
    return observed;
  }finally{await removeOwned(backend,'container',inspector,id);}
}
async function save(file,value){const temporary=`${file}.${randomUUID()}.tmp`;try{await fs.writeFile(temporary,JSON.stringify(value),{mode:0o600,flag:'wx'});await fs.rename(temporary,file);}finally{await fs.rm(temporary,{force:true});}}

async function removeOwned(backend,kind,name,id){
 // Containers go by their verified immutable ID, once, with bounded retries
 // of transient engine failures; only that ID's absence confirms removal.
 if(kind==='container'||kind==='gateway'){await removeOwnedContainer(backend,{key:name,name,owns:inspection=>inspection?.Config?.Labels?.[kind==='gateway'?'dev.worlds.world':'dev.worlds.assurance-service']===id});return;}
 let inspection;try{inspection=JSON.parse(await backend.run(['inspect',name]))[0];}catch(error){if(/No such (?:container|network|object)|not found/i.test(error?.message??''))return;throw error;}
 const labels=kind==='network'||kind==='volume'?inspection?.Labels:inspection?.Config?.Labels;
 if((kind==='gateway'?labels?.['dev.worlds.world']:labels?.['dev.worlds.assurance-service'])!==id)throw new Error('Refusing to remove a service resource without its ownership label');
 await backend.run(kind==='network'?['network','rm',name]:kind==='volume'?['volume','rm',name]:['rm','-f',name]);
 try{await backend.run(['inspect',name]);}catch(error){if(/No such (?:container|network|object)|not found/i.test(error?.message??''))return;throw error;}
 throw new Error('Service resource remains after cleanup');
}


export async function launchRepositoryServiceSession(options){
  let session;
  try{session=await launchRepositoryServiceSessionHeld(options);}
  catch(error){
    try{await options.runtime?.releaseImage?.();}
    catch(release){throw Object.assign(new AggregateError([error,release],'Service launch and image lease release failed'),{code:'CLEANUP_UNCONFIRMED'});}
    throw error;
  }
  if(session.expiresAt<=Date.now()){
    await session.close();
    throw new Error('Service session expired before its launch capability could be delivered');
  }
  return session;
}

/** Why a service container stopped before it was ready: its exit code, whether it stopped within two seconds of starting
 * (an image whose process returns at once, such as a placeholder binary left by a dependency-caching build stage), and a
 * bounded tail of its output. Values the session set in the service's environment are redacted from that output. */
async function serviceExit(backend,name,state,secrets,signal){
  const exitCode=Number.isSafeInteger(state?.ExitCode)?state.ExitCode:null;
  const lived=Date.parse(state?.FinishedAt)-Date.parse(state?.StartedAt);
  let output='';
  try{output=await backend.run(['logs','--tail','40',name],{signal,includeStderr:true,maxBuffer:256*1024,timeout:5000});}catch{/* The exit code alone still names the failure. */}
  let text=String(output);
  for(const secret of [...new Set(secrets)].filter(value=>value.length>=4).sort((a,b)=>b.length-a.length))text=text.split(secret).join('[redacted]');
  const logTail=text.split(/\r?\n/u).map(line=>line.replace(/[^\x20-\x7e\t]/gu,'?').slice(0,200)).filter(line=>line.trim()).slice(-12);
  return {exitCode,immediate:Number.isFinite(lived)&&lived>=0&&lived<2000,oomKilled:state?.OOMKilled===true,logTail};
}
