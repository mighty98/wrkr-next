import {admitNetworkWorld,committedCargoLock} from '@thewrkr/worlds-worker/network/network-world';
import {ensureOwnedProtocolRuntime} from '@thewrkr/worlds-worker/core/protocol-runtime';
import {createBrowserActorHandoff} from '@thewrkr/worlds-worker/device/browser-actor-handoff';
import {assertServiceModuleOwnership} from '@thewrkr/worlds-worker/assurance/repository-service-assurance-adapter';
import {launchRepositoryBrowserSession} from '@thewrkr/worlds-worker/repository/repository-browser-session';
import {materializeRepositoryAssuranceRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
import path from 'node:path';
import {launchRepositoryServiceSession,recoverRepositoryServiceSessions} from '@thewrkr/worlds-worker/repository/repository-service-session';
import {createRepositoryDeviceManager} from '@thewrkr/worlds-worker/repository/repository-device-session';
import {androidEmulatorImage,androidPlatform,createRepositoryAndroidManager} from '@thewrkr/worlds-worker/repository/repository-android-session';
import {createRepositoryBrowserAdmission} from '@thewrkr/worlds-worker/repository/repository-browser-admission';
import {stat} from 'node:fs/promises';
import {availableParallelism,totalmem} from 'node:os';
import {inspectDeviceObserverImage} from '@thewrkr/worlds-worker/device/device-observer-image';
import {inspectAndroidObserverImage} from '@thewrkr/worlds-worker/device/android-observer-image';
import {inspectBrowserImage} from '@thewrkr/worlds-worker/device/browser-image';

/** Owns the lifetime of repository-native application surfaces. Consumers receive
 * opaque session identities, never host checkout or Docker command authority. */
export function createRepositorySurfaceManager(options={}) {
 const actors=createBrowserActorHandoff();
 const sessions=new Map(), browsers=new Map(), browserLaunches=new Map(), browserClosures=new Map();
 const browserAdmission=source=>createRepositoryBrowserAdmission(options.cacheDirectory??source.cacheDirectory);
 const materialize=async(source,input,signal,admittedWorld)=>{
  const networkAnswers=admittedWorld?{networkWorldAnswers:{hostnames:[...new Set(admittedWorld.routes.map(route=>route.hostname))]}}:{};
  const paths=input.sourcePaths??[input.sourcePath];
  if(!Array.isArray(paths)||!paths.length||paths.length>128||paths.some(value=>typeof value!=='string'||!value||value.startsWith('/')||value.split('/').some(x=>x==='..'||x==='.git')||value.includes('\\')||value.includes('\0')))throw new Error('Bounded repository-relative service source paths are required');
  if(input.entrypointPath!==undefined){
   const entry=input.entrypointPath;
   if(typeof entry!=='string'||!entry||entry.startsWith('/')||entry.split('/').some(x=>x==='..'||x==='.git')||entry.includes('\\')||entry.includes('\0'))throw new Error('Invalid reviewed surface entrypoint');
   for(const sourcePath of paths)assertServiceModuleOwnership(source,{sourcePath,entrypointPath:entry});
   return materializeRepositoryAssuranceRuntime({...options,...networkAnswers,source,sourcePath:entry,entrypointMode:true,...(input.runtimeId?{runtimeId:input.runtimeId}:{}),signal});
  }
  const intake=options.repositoryIntake,discovery=await intake.compileRepositoryDiscovery({repository:source.repository,commit:source.revision,signal});
  let targets;
  try { targets=intake.deriveDockerfileTargetAdmissions(discovery); }
  catch(error) { if(error?.code!=='DOCKERFILE_TARGET_UNAVAILABLE')throw error; targets=[]; }
  const selected=new Set();
  for(const sourcePath of paths){
   const matches=targets.filter(item=>{const directory=item.target.dockerfile.split('/').slice(0,-1).join('/');return !directory||sourcePath.startsWith(directory+'/');}).sort((a,b)=>b.target.dockerfile.length-a.target.dockerfile.length);
   if(matches.length>1&&matches[0].target.dockerfile.split('/').slice(0,-1).join('/')===matches[1].target.dockerfile.split('/').slice(0,-1).join('/'))throw new Error('Grounded source path has multiple service targets');
   if(matches.length)selected.add(matches[0].target.runtimeId);
   else if(targets.length)throw new Error('Source path is outside every grounded service target');
  }
  if(selected.size>1)throw new Error('Source paths span multiple service targets; one reviewed surface is required');
  const runtimeId=targets.length ? [...selected][0] : intake.deriveAutonomousAdmission(discovery).declaration.runtimeId;
  if(input.runtimeId&&input.runtimeId!==runtimeId)throw new Error('Reviewed service target does not own the grounded source paths');
  return materializeRepositoryAssuranceRuntime({...options,...networkAnswers,source,sourcePath:paths[0],...(runtimeId?{runtimeId}:{}),signal});
 };
 const reap=async()=>{for(const [id,entry] of browsers)if(entry.browser.expiresAt<=Date.now()||entry.service.expiresAt<=Date.now()||!sessions.has(entry.service.id))await manager.browserClose(entry.source,{browserId:id});for(const [id,entry] of sessions)if(entry.session.expiresAt<=Date.now()){await entry.session.close();sessions.delete(id);}};
 const key=source=>`${source.tenantId}\0${source.repositoryId}\0${source.revision}`;
 const devices=createRepositoryDeviceManager({backend:options.backend,materialize});
 const android=options.cacheDirectory?createRepositoryAndroidManager({backend:options.backend,materialize,cacheDirectory:options.cacheDirectory}):null;
 const deviceLeases=new Map();
 let androidReady=false,linuxDeviceReady=false,browserReady=false;
 let androidUnavailable='Android worker initialization has not completed';
 const deviceManager=platform=>{
  if(platform===androidPlatform){
   if(androidReady)return android;
   throw Object.assign(new Error(androidUnavailable),{code:'DEVICE_PLATFORM_UNAVAILABLE'});
  }
  if(platform==='linux-desktop-atspi-v2'&&linuxDeviceReady)return devices;
  throw Object.assign(new Error('Requested device platform is unavailable on this the wrkr worker'),{code:'DEVICE_PLATFORM_UNAVAILABLE'});
 };
 const leasedDevice=input=>{const selected=deviceLeases.get(input.deviceId);if(!selected)throw Object.assign(new Error('Device lease is unavailable on this the wrkr worker'),{code:'DEVICE_LEASE_UNAVAILABLE'});return selected;};
 const manager={
  browserActor(source,input){return actors.stage(source,input);},
  browserActorRevoke(source,input){return actors.revoke(source,input);},
  consumeBrowserActor(source,input,execution,nodeId){return actors.consume(source,input,execution,nodeId);},
  activeFor({tenantId,repositoryId}) { const prefix=`${tenantId}\0${repositoryId}\0`; return devices.activeFor({tenantId,repositoryId})||android?.activeFor({tenantId,repositoryId})||[...sessions.values()].some(entry=>entry.owner.startsWith(prefix))||[...browsers.values()].some(entry=>entry.owner.startsWith(prefix)); },
  browserReady(){return browserReady;},
  async initialize(){
   try{await inspectBrowserImage(options.backend);browserReady=true;}catch{browserReady=false;}
   if(options.cacheDirectory)await recoverRepositoryServiceSessions({backend:options.backend,directory:path.join(options.cacheDirectory,'service-sessions')});
   await devices.initialize();
   try{await inspectDeviceObserverImage(options.backend);linuxDeviceReady=true;}catch{linuxDeviceReady=false;}
   androidReady=false;
   if(!android){androidUnavailable='Android requires an operator-owned source cache';return;}
   await android.initialize();
   // This pinned emulator uses x86 KVM. An ARM KVM device cannot accelerate it.
   if(process.platform!=='linux'||process.arch!=='x64'){
    androidUnavailable=`Android requires a Linux x64 worker for the pinned x86 emulator; observed ${process.platform}/${process.arch}`;return;
   }
   const kvm=await stat('/dev/kvm').catch(()=>null);
   if(!kvm?.isCharacterDevice()){androidUnavailable='Android requires an available /dev/kvm character device';return;}
   if(availableParallelism()<4||totalmem()<16*1024*1024*1024){androidUnavailable='Android requires at least 4 worker CPUs and 16 GiB memory for its emulator and observer';return;}
   try{
    const engine=JSON.parse(await options.backend.run(['info','--format','{{json .}}']));
    if(engine.OSType!=='linux'||!['x86_64','amd64'].includes(engine.Architecture)){
     androidUnavailable='Android requires a Linux x86_64 Docker engine for the pinned x86 KVM emulator';return;
    }
    await inspectAndroidObserverImage(options.backend);
    const images=JSON.parse(await options.backend.run(['image','inspect',androidEmulatorImage]));
    if(images.length!==1||!/^sha256:[a-f0-9]{64}$/u.test(images[0].Id)
      ||images[0].Os!=='linux'||images[0].Architecture!=='amd64'){
     androidUnavailable='Pinned Android emulator must resolve to one immutable linux/amd64 image';return;
    }
    androidReady=true;androidUnavailable='';
   }catch{androidUnavailable='Pinned Android emulator or source-bound agent-device observer image is unavailable';}
  },
  devicePlatforms(){return [...(linuxDeviceReady?['linux-desktop-atspi-v2']:[]),...(androidReady?[androidPlatform]:[])];},
  nativeDeviceProfiles(){return this.devicePlatforms().map(platform=>({platform,guestCpu:platform===androidPlatform?3:1,guestMemoryMiB:platform===androidPlatform?10240:1024,observerCpu:platform===androidPlatform?0.5:0.25,observerMemoryMiB:platform===androidPlatform?1024:256,network:'none',requestJournal:true,preparedObserver:true,maxLeaseMs:600000}));},
  deviceCapability:(source,input,options)=>deviceManager(input.platform).deviceCapability(source,input,options),
  async deviceLaunch(source,input,options){const selected=deviceManager(input.platform),lease=await selected.deviceLaunch(source,input,options);deviceLeases.set(lease.id,selected);return lease;},
  deviceAct:(source,input,options)=>leasedDevice(input).deviceAct(source,input,options),
  async deviceClose(source,input,options){const selected=leasedDevice(input),receipt=await selected.deviceClose(source,input,options);deviceLeases.delete(input.deviceId);return receipt;},
  async capability(source,input,{signal}={}){
    if(input.fundingMode!==undefined){
      const remaining=Date.parse(input.executionDeadline)-Date.now();
      if(input.fundingMode!=='dedicated-host'||!Number.isFinite(remaining)||remaining<=0||remaining>30*60*1000||!/^[a-f0-9-]{36}$/u.test(input.hostBoot??''))throw new Error('Invalid funded service probe lifetime');
      signal=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(Math.ceil(remaining))]);
    }
    await reap();const runtime=await materialize(source,input,signal);const session=await launchRepositoryServiceSession({backend:options.backend,source,runtime,signal,...(input.executionDeadline?{executionDeadline:Date.parse(input.executionDeadline)}:{}),...(input.port===undefined?{}:{port:input.port}),...(input.launchArguments===undefined?{}:{launchArguments:input.launchArguments})});const cleanup=await session.close();return {ready:true,revision:source.revision,image:runtime.image,sourcePath:input.sourcePath??input.sourcePaths[0],receipt:session.receipt,cleanup};},
  async launch(source,input,{signal,materializeBrowser,onMaterializationFailure}={}){await reap();const admitted=input.networkWorld===undefined?undefined:admitNetworkWorld({source,networkWorld:input.networkWorld,repositoryIntake:options.repositoryIntake,capabilities:options.networkWorld??{}});const runtime=await (materializeBrowser?materializeBrowser(()=>materialize(source,input,signal,admitted),onMaterializationFailure):materialize(source,input,signal,admitted));const networkWorld=admitted?{admitted,simulatorRuntime:await ensureOwnedProtocolRuntime({backend:options.backend}),keys:options.networkWorld??{},cargoLock:committedCargoLock(source)}:undefined;const session=await launchRepositoryServiceSession({backend:options.backend,source,runtime,signal,...(networkWorld?{networkWorld}:{}),...(input.executionDeadline?{executionDeadline:Date.parse(input.executionDeadline)}:{}),...(input.port===undefined?{}:{port:input.port}),...(input.launchArguments===undefined?{}:{launchArguments:input.launchArguments})});sessions.set(session.id,{owner:key(source),session});const {close,...publicSession}=session;return publicSession;},
  async close(source,input){const entry=sessions.get(input.sessionId);if(!entry||entry.owner!==key(source))throw new Error('Service session is not owned by this source capability');const receipt=await entry.session.close();sessions.delete(input.sessionId);return receipt;},
  async browserProofLaunch(source,input,{signal,executionDeadline}={}){
    const remaining=Date.parse(executionDeadline)-Date.now();
    if(!Number.isFinite(remaining)||remaining<=0||remaining>30*60*1000)throw Error('Browser proof deadline is not admitted');
    signal=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(Math.ceil(remaining))]);
    let closed;
    const lease=await manager.browserLaunch(source,{...input,executionDeadline},{signal,requireInstalledImage:true,onClosed:receipt=>{closed=receipt;}});
    const owned=browsers.get(lease.id)?.browser;if(!owned)throw Error("Owned browser proof disappeared");
    const service=browsers.get(lease.id).service;
    return {...lease,...(service.collectNetworkWorld?{collectNetworkWorld:()=>service.collectNetworkWorld()}:{}),downloadDirectory:owned.downloadDirectory,readDownload:owned.readDownload,close:()=>closed??manager.browserClose(source,{browserId:lease.id})};
  },
  async browserLaunch(source,input,{signal,requireInstalledImage=false,onClosed,materializeBrowser}={}){
    const funding=input.fundingMode===undefined?null:{fundingMode:input.fundingMode,executionDeadline:input.executionDeadline,hostBoot:input.hostBoot};
    if(funding){
      const remaining=Date.parse(funding.executionDeadline)-Date.now();
      if(funding.fundingMode!=='dedicated-host'||!Number.isFinite(remaining)||remaining<=0||remaining>30*60*1000||!/^[a-f0-9-]{36}$/u.test(funding.hostBoot??'')||input.sessionId!==undefined)throw new Error('Invalid funded browser lifetime');
      signal=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(Math.ceil(remaining))]);
    }
    if((input.runId===undefined)!==(input.pass===undefined))throw new Error('Browser run and pass identity must be supplied together');
    // Direct the wrkr surface calls retain their existing owned lease. Only
    // Explorer's explicit run/pass path can later claim admission recovery.
    const tracked=input.runId!==undefined;
    const admission=tracked?browserAdmission(source):null;
    admission?.begin(source,input.runId,input.pass,funding);
    const operationKey=tracked?`${admission.key(source,input.runId)}:${input.pass}`:null;
    const launch=(async()=>{
      let service,ownsService=false,browser,preparationClosed=false;
      try{
      if(input.sessionId){const entry=sessions.get(input.sessionId);if(!entry||entry.owner!==key(source))throw new Error('Browser surface does not belong to requested source');service=entry.session;}
      else{const launched=await manager.launch(source,input,{signal,...(tracked&&materializeBrowser?{materializeBrowser,onMaterializationFailure:cleanup=>{admission.preparationClosed(source,input.runId,input.pass,cleanup);preparationClosed=true;}}:{})});service=sessions.get(launched.id).session;ownsService=true;}
        browser=await launchRepositoryBrowserSession({backend:options.backend,service,signal,origin:input.origin,requireInstalledImage:requireInstalledImage||!!funding});
        signal?.throwIfAborted();
        admission?.active(source,input.runId,input.pass,browser.id,service.id);
        const expire=()=>{void manager.browserClose(source,{browserId:browser.id}).catch(()=>{});};
        const expiryTimer=setTimeout(expire,Math.max(1,browser.expiresAt-Date.now()));expiryTimer.unref();
        browsers.set(browser.id,{browser,source,service,ownsService,owner:key(source),expiryTimer,signal,expire,onClosed,...(tracked?{runId:input.runId,pass:input.pass}:{})});
        signal?.addEventListener('abort',expire,{once:true});
        return {id:browser.id,downloadDirectory:browser.downloadDirectory,revision:source.revision,baseUrl:browser.baseUrl,artifactDigest:service.artifactDigest,expiresAt:browser.expiresAt,cdpPath:`/v1/assurance/browser/${browser.id}/cdp?cap=${browser.capability}`,evidence:browser.evidence};
      }catch(error){
        // A failed build is terminal, but absence of a returned lease is not
        // evidence that no external allocation occurred. Keep cleanup fenced.
        if(!preparationClosed)admission?.failed(source,input.runId,input.pass,service?'browser-launch':'service-preparation');
        let browserCleanup=error?.cleanup??null,serviceCleanup=null;
        if(browser)browserCleanup=await browser.close();
        if(ownsService)serviceCleanup=await manager.close(source,{sessionId:service.id});
        if(service&&browserCleanup?.removed===true&&admission)admission.closed(source,input.runId,input.pass,{browserId:browser?.id??error?.browserId,serviceId:service.id,browser:browserCleanup,ownedService:ownsService,service:serviceCleanup});
        throw error;
      }
    })();
    if(operationKey)browserLaunches.set(operationKey,launch);
    try{return await launch;}finally{if(operationKey&&browserLaunches.get(operationKey)===launch)browserLaunches.delete(operationKey);}
  },
  async browserReadDownload(source,input){
    const entry=browsers.get(input.browserId);
    if(!entry||entry.owner!==key(source)||entry.browser.expiresAt<=Date.now()||entry.service.expiresAt<=Date.now())throw Error('Download browser lease does not belong to the active source');
    const measured=await entry.browser.readDownload(input.guid,input.maximumBytes);
    return {revision:source.revision,browserId:entry.browser.id,...measured};
  },
  async browserClose(source,input){
    const entry=browsers.get(input.browserId);if(!entry||entry.owner!==key(source))throw new Error('Browser lease does not belong to source');
    const admission=entry.runId===undefined?null:browserAdmission(source);
    const existing=browserClosures.get(input.browserId);if(existing)return existing;
    const closing=(async()=>{
      const cleanup=await entry.browser.close();
      const serviceCleanup=entry.ownsService?await entry.service.close():null;
      if(entry.ownsService)sessions.delete(entry.service.id);
      admission?.closed(source,entry.runId,entry.pass,{browserId:entry.browser.id,serviceId:entry.service.id,browser:cleanup,ownedService:entry.ownsService,service:serviceCleanup});
      clearTimeout(entry.expiryTimer);entry.signal?.removeEventListener('abort',entry.expire);
      browsers.delete(input.browserId);
      const receipt={revision:source.revision,id:input.browserId,status:'closed',cleanup,serviceCleanup};entry.onClosed?.(receipt);return receipt;
    })();
    browserClosures.set(input.browserId,closing);
    try{return await closing;}finally{browserClosures.delete(input.browserId);}
  },
  async browserReconcile(source,input){
    const admission=browserAdmission(source);
    admission.seal(source,input.runId);
    const prefix=`${admission.key(source,input.runId)}:`;
    await Promise.allSettled([...browserLaunches].filter(([id])=>id.startsWith(prefix)).map(([,work])=>work));
    await Promise.allSettled(admission.operations(source,input.runId).filter(item=>item.status==='active').map(async item=>{
      if(!browsers.has(item.browserId))return;
      await manager.browserClose(source,{browserId:item.browserId});
    }));
    return admission.receipt(source,input.runId);
  },
  browserTarget(id,capability){const entry=browsers.get(id);if(!entry||!sessions.has(entry.service.id)||entry.browser.capability!==capability||entry.browser.expiresAt<=Date.now())throw new Error('Browser lease expired or unauthorized');return {url:entry.browser.endpoint,authorization:entry.browser.controlAuthorization,expiresAt:entry.browser.expiresAt};},
  async closeAll(){const results=await Promise.allSettled([...browsers].map(([id,entry])=>manager.browserClose(entry.source,{browserId:id})));results.push(...await Promise.allSettled([...sessions.values()].map(x=>x.session.close())));sessions.clear();browsers.clear();deviceLeases.clear();try{await devices.closeAll();}catch(error){results.push({status:'rejected',reason:error});}if(android)try{await android.closeAll();}catch(error){results.push({status:'rejected',reason:error});}const failed=results.filter(x=>x.status==='rejected');if(failed.length)throw new AggregateError(failed.map(x=>x.reason),'Repository surface cleanup incomplete');}
 };
 return manager;
}
