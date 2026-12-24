import {removeOwnedContainerById} from '@thewrkr/worlds-worker/container/owned-container-removal';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {lstatIdentityAsync,sameFileIdentity} from '@thewrkr/worlds-store/core/file-identity';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {inspectAndroidObserverImage} from '@thewrkr/worlds-worker/device/android-observer-image';
import {currentAssuranceRequestScope,registerAssuranceResource,markAssuranceMutationPending,clearAssuranceMutationPending} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import {reviewedPlan} from '@thewrkr/worlds-worker/repository/repository-device-session';

export const androidPlatform='android-emulator-v1';
export const androidEmulatorImage='us-docker.pkg.dev/android-emulator-268719/images/30-google-x64-no-metrics@sha256:e78ac1816acef59e40285e90003acd490ef54bb3242ed088afa31bc982577050';
const owned='dev.worlds.assurance-android';
const requestResource='dev.worlds.request-resource';
const digest=/^sha256:[a-f0-9]{64}$/u;
const packageName=/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/u;
const apkPath=/^\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.apk$/u;
const uuid=/^[a-f0-9-]{36}$/u;
const refused=(code,message)=>Object.assign(new Error(message),{code});
const missing=error=>/No such|not found/iu.test(String(error?.message??error));

/** An APK built from the pinned source image runs only in a disposable KVM
 * emulator. Agent-device lives in a separate the wrkr image. Neither uses
 * the host desktop, a personal ADB key, or a published ADB port. */
export function createRepositoryAndroidManager({backend,materialize,cacheDirectory}={}){
 if(!backend?.run||!backend?.inspect||typeof materialize!=='function'||typeof cacheDirectory!=='string')throw Error('Android worker needs an owned OCI backend, source materializer and private cache');
 const leases=new Map(),root=join(cacheDirectory,'android-device');
 const stagePath=id=>join(root,`assurance-materialize-android-${id}`);
 const sourceKey=source=>`${source.tenantId}\0${source.repositoryId}\0${source.revision}\0${source.sourceAccessRef}\0${source.grantGeneration??0}`;
 const name=id=>`pw-android-${id}`;
 const inspectOwned=async(container,id,role,image,expectedParentId)=>{
  const state=await backend.inspect(container);
  if(state.Name!==`/${container}`||state.Config?.Labels?.[owned]!==id||state.Config?.Labels?.['dev.worlds.android-role']!==role
   ||image&&state.Image!==image||role==='emulator'&&state.HostConfig?.NetworkMode!=='none'
   ||role==='observer'&&!state.HostConfig?.ReadonlyRootfs)
   throw refused('ANDROID_OWNERSHIP_MISMATCH','Android container identity or isolation changed');
  if(role==='observer'){
   let guest;
   try{guest=await backend.inspect(name(id));}catch(error){if(!missing(error))throw error;}
   if(guest){
    if(guest.Name!==`/${name(id)}`||guest.Config?.Labels?.[owned]!==id||guest.Config?.Labels?.['dev.worlds.android-role']!=='emulator'
     ||guest.HostConfig?.NetworkMode!=='none'||state.HostConfig?.NetworkMode!==`container:${guest.Id}`
     ||expectedParentId&&guest.Id!==expectedParentId)
     throw refused('ANDROID_OWNERSHIP_MISMATCH','Android observer is not bound to its exact owned emulator');
   }else if(!/^container:[a-f0-9]{64}$/u.test(state.HostConfig?.NetworkMode??'')
    ||expectedParentId&&state.HostConfig.NetworkMode!==`container:${expectedParentId}`)
    throw refused('ANDROID_OWNERSHIP_MISMATCH','Orphaned Android observer has no verifiable emulator network identity');
  }
  return state;
 };
 const removeContainer=async(container,id,role,image,expectedId,expectedParentId)=>{
  let state;
  try{state=await inspectOwned(container,id,role,image,expectedParentId);}
  catch(error){
   if(!missing(error))throw error;
   // A missing named target is different from an error while inspecting its
   // owned dependencies. Never report removal while the target still exists.
   try{await backend.inspect(container);}catch(probe){if(!missing(probe))throw probe;
    if(expectedId){try{await backend.inspect(expectedId);throw refused('ANDROID_CLEANUP_INCOMPLETE','Named Android container is absent but its immutable identity remains');}catch(identityError){if(!missing(identityError))throw identityError;}}
    return true;}
   throw error;
  }
  if(expectedId&&state.Id!==expectedId)throw refused('ANDROID_OWNERSHIP_MISMATCH','Android lease container ID changed before cleanup');
  await removeOwnedContainerById(backend,state.Id);
  for(const identity of [state.Id,container]){
   try{await backend.inspect(identity);throw refused('ANDROID_CLEANUP_INCOMPLETE','Owned Android container survived cleanup');}
   catch(error){if(!missing(error))throw error;}
  }
  return true;
 };
 const cleanStage=async(id,expected,directory=stagePath(id))=>{
  const exact=await lstatIdentityAsync(directory).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if(!exact)return true;const info=exact.stat;
  if(!info.isDirectory()||info.isSymbolicLink()||expected&&!sameFileIdentity(exact,expected))throw refused('ANDROID_CLEANUP_MISMATCH','Android stage identity changed');
  await rm(directory,{recursive:true}).catch(error=>{if(error.code!=='ENOENT')throw error;});
  try{await lstat(directory);throw refused('ANDROID_CLEANUP_INCOMPLETE','Android stage remains after cleanup');}catch(error){if(error.code!=='ENOENT')throw error;}
  return true;
 };
 const cleanup=entry=>entry.retiring??=(async()=>{try{
  const observerRemoved=await removeContainer(entry.observerName,entry.id,'observer',entry.observerImage,entry.observerId,entry.containerId);
  const emulatorRemoved=await removeContainer(entry.name,entry.id,'emulator',entry.emulatorImage,entry.containerId);
  const artifactRemoved=await removeContainer(entry.artifactName,entry.id,'artifact',entry.targetImage,entry.artifactId);
  const stageRemoved=await cleanStage(entry.id,entry.stageIdentity);
  await entry.releaseImage?.();leases.delete(entry.id);
  return {status:'closed',removed:true,observerRemoved,emulatorRemoved,artifactRemoved,stageRemoved};
 }catch(error){entry.retiring=undefined;throw error;}})();
 const cli=async(entry,args,options={})=>{
  const raw=await backend.run(['exec',entry.observerName,'agent-device',...args,'--json'],{timeout:options.timeout??30000,maxBuffer:1024*1024,signal:options.signal});
  let result;try{result=JSON.parse(raw);}catch{throw refused('ANDROID_OBSERVER_INVALID','Agent-device returned no bounded JSON receipt');}
  if(result?.success!==true)throw refused('ANDROID_OBSERVER_FAILED','Agent-device action failed');
  return result.data;
 };
 const snapshot=async(entry,signal)=>{
  const data=await cli(entry,['snapshot'],{signal}),state=data.snapshot??data;
  if(state.appBundleId!==entry.app||state.snapshotQuality?.state!=='healthy'||!Array.isArray(state.nodes)||state.truncated||state.nodes.length>5000)
   throw refused('ANDROID_SNAPSHOT_UNTRUSTED','Independent Android accessibility snapshot is missing or incomplete');
  return state;
 };
 const selected=(state,selector)=>{
  const nodes=state.nodes.filter(node=>node.kind===selector.role&&node.label===selector.name&&node.visibleToUser!==false);
  if(nodes.length!==1||typeof nodes[0].ref!=='string'||!/^e[1-9][0-9]*$/u.test(nodes[0].ref))
   throw refused('ANDROID_SELECTOR_UNAVAILABLE','Reviewed accessibility role and label must identify one visible node');
  return nodes[0];
 };
 const prepare=async(source,input,signal)=>{
  if(input.platform!==androidPlatform||!Array.isArray(input.sourcePaths)||!input.sourcePaths.length||input.sourcePaths.length>128)
   throw refused('ANDROID_PLATFORM_UNAVAILABLE','An exact Android source target and platform are required');
  const runtime=await materialize(source,input,signal);
  try{
   if(!digest.test(runtime.image)||runtime.capsule?.source?.commit!==source.revision||!digest.test(runtime.capsule?.digest))
    throw refused('ANDROID_SOURCE_MISMATCH','Android artifact is not bound to the pinned source');
   const labels=runtime.imageConfig?.Labels??{},app=labels['dev.worlds.device.app'],apk=labels['dev.worlds.device.apk'];
   if(labels['dev.worlds.device.platform']!==androidPlatform||!packageName.test(app??'')||!apkPath.test(apk??''))
    throw refused('ANDROID_TARGET_UNAVAILABLE','Source image lacks a declared Android package and APK path');
   return {runtime,app,apk};
  }catch(error){await runtime.releaseImage?.();throw error;}
 };
 const lease=(source,input,expired=false)=>{
  const entry=leases.get(input.deviceId);
  if(!entry||entry.owner!==sourceKey(source)||!expired&&entry.expiresAt<=Date.now())throw refused('ANDROID_LEASE_UNAVAILABLE','Android lease expired or belongs to another source');
  return entry;
 };
 const reap=async()=>{for(const entry of leases.values())if(entry.expiresAt<=Date.now()&&!entry.busy)await cleanup(entry);};
 return {
  activeFor({tenantId,repositoryId}){const prefix=`${tenantId}\0${repositoryId}\0`;return [...leases.values()].some(entry=>entry.owner.startsWith(prefix));},
  async initialize(){
   await mkdir(root,{recursive:true,mode:0o700});
   const ids=(await backend.run(['ps','-aq','--filter',`label=${owned}`])).trim().split(/\s+/u).filter(Boolean);
   const found=[];
   for(const containerId of ids){let state;try{state=await backend.inspect(containerId);}catch(error){if(missing(error))continue;throw error;}
    const container=state.Name?.slice(1),id=state.Config?.Labels?.[owned],role=state.Config?.Labels?.['dev.worlds.android-role'];
    if(!uuid.test(id??'')||!['artifact','emulator','observer'].includes(role)||container!==name(id)+(role==='emulator'?'':`-${role}`))
     throw refused('ANDROID_RECOVERY_MISMATCH','An Android container cannot be identified for recovery');
    found.push({container,id,role,containerId:state.Id,image:state.Image});
   }
   for(const item of found.sort((a,b)=>({observer:0,emulator:1,artifact:2})[a.role]-({observer:0,emulator:1,artifact:2})[b.role]))await removeContainer(item.container,item.id,item.role,item.image,item.containerId);
   for(const item of await readdir(root,{withFileTypes:true})){
    const id=item.name.startsWith('assurance-materialize-android-')?item.name.slice('assurance-materialize-android-'.length):item.name;
    if(!uuid.test(id)||!item.isDirectory()||item.isSymbolicLink())throw refused('ANDROID_RECOVERY_MISMATCH','An Android stage cannot be identified for recovery');
    await cleanStage(id,undefined,join(root,item.name));
   }
  },
  async deviceCapability(source,input,{signal}={}){await reap();const {runtime,app}=await prepare(source,input,signal);try{return {ready:false,status:'target-materialized-ui-unverified',platform:androidPlatform,revision:source.revision,image:runtime.image,app};}finally{await runtime.releaseImage?.();}},
  async deviceLaunch(source,input,{signal}={}){
   await reap();const plan=reviewedPlan(input.plan),planDigest=assuranceDigest(plan),{runtime,app,apk}=await prepare(source,input,signal);
   const id=randomUUID(),base=name(id),entry={id,name:base,artifactName:`${base}-artifact`,observerName:`${base}-observer`,owner:sourceKey(source),expiresAt:Date.now()+600000,releaseImage:runtime.releaseImage,targetImage:runtime.image,sourceDigest:runtime.capsule.digest,plan,planDigest,app,actions:[]};
   let mutationUncertain=false,mutationMarked=false;
   const mutate=async(args)=>{try{return await backend.run(args,{signal});}catch(error){mutationUncertain=true;throw error;}};
   try{
    if(currentAssuranceRequestScope()){
     const engineId=(await backend.identity()).id,label={key:requestResource,value:id};
     for(const container of [entry.observerName,entry.name,entry.artifactName])
      registerAssuranceResource({kind:'docker-container',name:container,engineId,label});
    }
    signal?.throwIfAborted();
    // Provisioning prepares this source-independent image before native work.
    entry.observerImage=await inspectAndroidObserverImage(backend);
    signal?.throwIfAborted();
    await mkdir(root,{recursive:true,mode:0o700});await mkdir(stagePath(id),{mode:0o700});
    const stageInfo=await lstatIdentityAsync(stagePath(id));entry.stageIdentity={device:stageInfo.device,inode:stageInfo.inode};
    registerAssuranceResource({kind:'temporary-directory',path:stagePath(id),...entry.stageIdentity});
    markAssuranceMutationPending(id);mutationMarked=true;
    const staged=join(stagePath(id),'app.apk');
    await mutate(['create','--name',entry.artifactName,'--label',`${requestResource}=${id}`,'--label',`${owned}=${id}`,'--label','dev.worlds.android-role=artifact',runtime.image]);
    entry.artifactId=(await inspectOwned(entry.artifactName,id,'artifact',runtime.image)).Id;
    await mutate(['cp',`${entry.artifactName}:${apk}`,staged]);
    await removeContainer(entry.artifactName,id,'artifact',runtime.image,entry.artifactId);
    const info=await lstat(staged);if(!info.isFile()||info.isSymbolicLink()||info.size<1||info.size>128*1024*1024)throw refused('ANDROID_APK_INVALID','Source APK is not a bounded regular file');
    entry.apkDigest='sha256:'+createHash('sha256').update(await readFile(staged)).digest('hex');
    const emulator=JSON.parse(await backend.run(['image','inspect',androidEmulatorImage]))[0];
    if(!digest.test(emulator?.Id))throw refused('ANDROID_EMULATOR_UNAVAILABLE','Pinned Android emulator image is unavailable');
    entry.emulatorImage=emulator.Id;
    await mutate(['run','-d','--name',base,'--network','none','--device','/dev/kvm','--tmpfs','/tmp:rw,nosuid,nodev,size=536870912','--tmpfs','/data:rw,nosuid,nodev,size=6442450944','--memory','10g','--memory-swap','10g','--cpus','3','--pids-limit','512','--cap-drop','ALL','--security-opt','no-new-privileges','--label',`${requestResource}=${id}`,'--label',`${owned}=${id}`,'--label','dev.worlds.android-role=emulator',androidEmulatorImage]);
    const guest=await inspectOwned(base,id,'emulator',entry.emulatorImage);if(!guest.State?.Running)throw refused('ANDROID_EMULATOR_UNAVAILABLE','Owned Android emulator did not start');entry.containerId=guest.Id;
    await mutate(['run','-d','--name',entry.observerName,'--network',`container:${base}`,'--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=268435456','--mount',`type=bind,src=${staged},dst=/artifact.apk,readonly`,'--memory','1g','--memory-swap','1g','--cpus','0.5','--pids-limit','128','--cap-drop','ALL','--security-opt','no-new-privileges','--label',`${requestResource}=${id}`,'--label',`${owned}=${id}`,'--label','dev.worlds.android-role=observer',entry.observerImage]);
    const observer=await inspectOwned(entry.observerName,id,'observer',entry.observerImage);if(!observer.State?.Running)throw refused('ANDROID_OBSERVER_UNAVAILABLE','Owned agent-device observer did not start');entry.observerId=observer.Id;
    const deadline=Date.now()+180000;let serial;
    while(Date.now()<deadline){signal?.throwIfAborted();const devices=await backend.run(['exec',entry.observerName,'adb','devices'],{signal,timeout:5000});
     const ready=devices.split('\n').map(line=>/^(emulator-[0-9]+)\s+device\s*$/u.exec(line)?.[1]).filter(Boolean);
     if(ready.length===1){serial=ready[0];break;}await new Promise(resolve=>setTimeout(resolve,1000));}
    if(!serial)throw refused('ANDROID_EMULATOR_UNAVAILABLE','Owned emulator did not expose exactly one ready ADB device');entry.serial=serial;
    let booted=false;
    while(Date.now()<deadline){signal?.throwIfAborted();
     try{const complete=(await backend.run(['exec',entry.observerName,'adb','-s',serial,'shell','getprop','sys.boot_completed'],{signal,timeout:5000})).trim();
      const packages=(await backend.run(['exec',entry.observerName,'adb','-s',serial,'shell','service','check','package'],{signal,timeout:5000})).trim();
      if(complete==='1'&&packages==='Service package: found'){booted=true;break;}}
     catch{}await new Promise(resolve=>setTimeout(resolve,1000));
    }
    if(!booted)throw refused('ANDROID_EMULATOR_UNAVAILABLE','Owned emulator never completed boot with its package service ready');
    const install=await backend.run(['exec',entry.observerName,'adb','-s',serial,'install','-r','/artifact.apk'],{signal,timeout:60000});
    if(!/\bSuccess\b/u.test(install))throw refused('ANDROID_INSTALL_FAILED','Source-bound APK did not install');
    const packagePath=await backend.run(['exec',entry.observerName,'adb','-s',serial,'shell','pm','path',app],{signal,timeout:10000});
    if(!/^package:\/data\/app\/.+\/base\.apk\s*$/u.test(packagePath))throw refused('ANDROID_PACKAGE_MISMATCH','Installed Android package identity differs');
    const opened=await cli(entry,['open',app,'--platform','android','--foreground'],{signal,timeout:45000});
    if(opened.appBundleId!==app||opened.serial!==serial||opened.snapshot?.snapshotQuality?.state!=='healthy')throw refused('ANDROID_OPEN_UNTRUSTED','Agent-device did not observe the exact installed app');
    entry.openDigest=assuranceDigest(opened);leases.set(id,entry);
    if(mutationMarked)clearAssuranceMutationPending(id);
    return {kind:'WorldsDeviceLease',version:1,id,platform:androidPlatform,revision:source.revision,sourceDigest:entry.sourceDigest,artifactDigest:runtime.image,apkDigest:entry.apkDigest,emulatorImage:entry.emulatorImage,observerImage:entry.observerImage,containerId:entry.containerId,observerId:entry.observerId,serial,app,planDigest,expiresAt:entry.expiresAt,isolation:{network:'none',emulator:'owned-kvm-container',observer:'separate-read-only-image',hostDesktop:false},observationTrust:'worlds-sidecar-agent-device-android'};
   }catch(error){try{await cleanup(entry);if(mutationMarked&&!mutationUncertain)clearAssuranceMutationPending(id);}
    catch(cleanupError){leases.set(id,{...entry,cleanupOnly:true});throw Object.assign(new AggregateError([error,cleanupError],'Android launch cleanup failed'),{code:'CLEANUP_UNCONFIRMED',mutationUncertain});}
    if(mutationUncertain)throw Object.assign(new Error('Android mutation may still commit after its command failed',{cause:error}),{code:'CLEANUP_UNCONFIRMED',mutationUncertain:true});
    throw error;}
  },
  async deviceAct(source,input,{signal}={}){
   await reap();const entry=lease(source,input);if(entry.cleanupOnly||entry.busy)throw refused('ANDROID_LEASE_BUSY','Android lease cannot accept an action');
   const step=entry.plan[entry.actions.length];if(!step)throw refused('ANDROID_PLAN_COMPLETE','Android plan has no remaining action');
   if(entry.actions.some(item=>item.oracle&&!item.oracle.passed))throw refused('ANDROID_ORACLE_FAILED','Android observation already failed');entry.busy=true;
   try{
    const guest=await inspectOwned(entry.name,entry.id,'emulator',entry.emulatorImage),observer=await inspectOwned(entry.observerName,entry.id,'observer',entry.observerImage);
    if(!guest.State?.Running||guest.Id!==entry.containerId||!observer.State?.Running||observer.Id!==entry.observerId)throw refused('ANDROID_LEASE_CHANGED','Android container identity changed');
    const before=await snapshot(entry,signal),node=selected(before,step.selector);let operation=null,after=before;
    if(step.kind==='press'||step.kind==='setText'){
     operation=await cli(entry,[step.kind==='press'?'press':'fill',`@${node.ref}`,...(step.kind==='setText'?[step.text]:[]),'--settle'],{signal,timeout:30000});
     after=await snapshot(entry,signal);
    }
    const observed=step.kind==='observe'?(node.value??node.label):null;
    const oracle=step.kind==='observe'?{expected:step.expected,observed,passed:observed===step.expected}:null;
    const event={sequence:entry.actions.length+1,action:step,selected:{ref:node.ref,kind:node.kind,label:node.label},beforeDigest:assuranceDigest(before),afterDigest:assuranceDigest(after),operationDigest:operation?assuranceDigest(operation):null,oracle,containerId:entry.containerId,observerId:entry.observerId};entry.actions.push(event);
    return {kind:'WorldsDeviceAction',version:1,deviceId:entry.id,revision:source.revision,sourceDigest:entry.sourceDigest,artifactDigest:entry.targetImage,planDigest:entry.planDigest,event,digest:assuranceDigest(event)};
   }finally{entry.busy=false;}
  },
  async deviceClose(source,input){const entry=lease(source,input,true);if(entry.cleanupOnly||entry.busy)throw refused('ANDROID_LEASE_BUSY','Android lease cannot close while busy');
   let closed=false;try{await cli(entry,['close'],{timeout:20000});closed=true;}catch{}const removed=await cleanup(entry);
   const observations=entry.actions.filter(event=>event.oracle),verdict=!closed||!observations.length||entry.actions.length!==entry.plan.length?'incomplete':observations.every(event=>event.oracle.passed)?'passed':'failed';
   const receipt={kind:'WorldsDeviceReceipt',version:1,id:entry.id,revision:source.revision,sourceDigest:entry.sourceDigest,artifactDigest:entry.targetImage,apkDigest:entry.apkDigest,emulatorImage:entry.emulatorImage,observerImage:entry.observerImage,containerId:entry.containerId,observerId:entry.observerId,platform:androidPlatform,app:entry.app,serial:entry.serial,plan:entry.plan,planDigest:entry.planDigest,openDigest:entry.openDigest,actions:entry.actions,verdict,observationTrust:'worlds-sidecar-agent-device-android',cleanup:removed};
   return {...receipt,digest:assuranceDigest(receipt)};
  },
  async closeAll(){const results=await Promise.allSettled([...leases.values()].map(cleanup));const errors=results.filter(item=>item.status==='rejected');if(errors.length)throw new AggregateError(errors.map(item=>item.reason),'Owned Android cleanup incomplete');},
 };
}
