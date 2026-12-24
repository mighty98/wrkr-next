import {removeOwnedContainerById} from '@thewrkr/worlds-worker/container/owned-container-removal';
import {randomUUID} from 'node:crypto';
import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {inspectDeviceObserverImage} from '@thewrkr/worlds-worker/device/device-observer-image';
import {currentAssuranceRequestScope,registerAssuranceResource,markAssuranceMutationPending,clearAssuranceMutationPending} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';

const PLATFORM='linux-desktop-atspi-v2';
const owned='dev.worlds.assurance-device';
const requestResource='dev.worlds.request-resource';
const guestIdentity='dev.worlds.device.guest-id';
const busPath='/pw-device';
const accessibleName=/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$/u;
const digest=/^sha256:[a-f0-9]{64}$/u;

function deviceRefusal(code,message){return Object.assign(new Error(message),{code});}

function reviewedSelector(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).sort().join(',')!=='name,role'
  ||typeof value.name!=='string'||!value.name||value.name.length>128||value.name.includes('\0')
  ||typeof value.role!=='string'||!accessibleName.test(value.role))throw deviceRefusal('DEVICE_SELECTOR_INVALID','One exact accessibility role and name are required');
 return {role:value.role,name:value.name};
}

function reviewedAction(value){
 if(!value||typeof value!=='object'||Array.isArray(value)||!['observe','setText','press'].includes(value.kind)
  ||Object.keys(value).some(key=>!['kind','selector','text'].includes(key)))throw deviceRefusal('DEVICE_ACTION_INVALID','Reviewed device action is invalid');
 const selector=reviewedSelector(value.selector);
 if(value.kind==='setText'){
  if(typeof value.text!=='string'||value.text.length>4096||value.text.includes('\0'))throw deviceRefusal('DEVICE_ACTION_INVALID','Reviewed text is invalid');
 }else if(value.text!==undefined)throw deviceRefusal('DEVICE_ACTION_INVALID','Only setText accepts text');
 return {kind:value.kind,selector,...(value.kind==='setText'?{text:value.text}:{})};
}

export function reviewedPlan(value){
 if(!Array.isArray(value)||value.length<1||value.length>32)throw deviceRefusal('DEVICE_PLAN_INVALID','A bounded reviewed device plan is required');
 const plan=value.map(step=>{
  if(!step||typeof step!=='object'||Array.isArray(step)||Object.keys(step).some(key=>!['kind','selector','text','expected'].includes(key)))
   throw deviceRefusal('DEVICE_PLAN_INVALID','Reviewed device step is invalid');
  const {expected,...input}=step,action=reviewedAction(input);
  if(action.kind==='observe'){
   if(typeof expected!=='string'||expected.length>4096||expected.includes('\0'))throw deviceRefusal('DEVICE_PLAN_INVALID','Observation needs an exact expected value');
  }else if(expected!==undefined)throw deviceRefusal('DEVICE_PLAN_INVALID','Only an observation can carry an expected value');
  return {...action,...(action.kind==='observe'?{expected}:{})};
 });
 if(plan.at(-1).kind!=='observe')throw deviceRefusal('DEVICE_PLAN_INVALID','The reviewed device plan must end with an independent observation');
 return plan;
}

// This program and its Python/AT-SPI runtime execute in the wrkr's own
// observer image. The target image provides only its externally visible bus.
const agent=String.raw`
import json, sys
import pyatspi
request=json.loads(sys.argv[1]); expected=request['app']
desktop=pyatspi.Registry.getDesktop(0)
apps=[child for child in desktop if child and child.name==expected]
if len(apps)!=1: raise RuntimeError('DEVICE_APP_IDENTITY_AMBIGUOUS')
app=apps[0]; pid=app.get_process_id()
if pid<=0: raise RuntimeError('DEVICE_APP_PROCESS_UNAVAILABLE')
if request.get('probe'):
    print(json.dumps({'app':app.name,'pid':pid},sort_keys=True));sys.exit(0)
action=request['action']
def walk(node, depth=0):
    if depth>32: return []
    result=[node]
    if len(result)>4096: raise RuntimeError('DEVICE_TREE_TOO_LARGE')
    for child in node:
        if child: result.extend(walk(child, depth+1))
        if len(result)>4096: raise RuntimeError('DEVICE_TREE_TOO_LARGE')
    return result
selector=action['selector']
matches=[node for node in walk(app) if node.getRoleName()==selector['role'] and node.name==selector['name']]
if len(matches)!=1: raise RuntimeError('DEVICE_SELECTOR_AMBIGUOUS_OR_MISSING')
node=matches[0]
def value(item):
    try:
        interface=item.queryText(); return interface.getText(0,interface.characterCount)
    except (NotImplementedError, AttributeError): pass
    try: return item.queryValue().currentValue
    except (NotImplementedError, AttributeError): pass
    return item.name
before=value(node)
if action['kind']=='setText':
    node.queryEditableText().setTextContents(action['text'])
elif action['kind']=='press':
    interface=node.queryAction(); candidates=[i for i in range(interface.nActions) if interface.getName(i) in ('click','press','activate')]
    if len(candidates)!=1: raise RuntimeError('DEVICE_ACTION_AMBIGUOUS')
    interface.doAction(candidates[0])
after=value(node)
print(json.dumps({'app':app.name,'pid':pid,'selector':selector,'before':before,'after':after},sort_keys=True))
`;

/** A source-bound, exclusive OCI guest lease for Linux desktop AT-SPI apps.
 * Android/iOS/macOS have no worker here and are explicitly unavailable. */
export function createRepositoryDeviceManager({backend,materialize}={}){
 if(!backend?.run||!backend?.inspect||typeof materialize!=='function')throw new Error('Device manager needs the owned OCI backend and source materializer');
 const leases=new Map();
 const sourceKey=source=>`${source.tenantId}\0${source.repositoryId}\0${source.revision}\0${source.sourceAccessRef}\0${source.grantGeneration??0}`;
 const missing=error=>/No such|not found/iu.test(error.message);
 const ownedState=async(name,id,guest,expectedGuestId)=>{
  const state=await backend.inspect(name);
  const guestId=state.Config?.Labels?.[guestIdentity];
  const networkOwned=guest?state.HostConfig?.NetworkMode==='none'
   :typeof guestId==='string'&&/^[a-f0-9]{64}$/u.test(guestId)
    &&state.HostConfig?.NetworkMode===`container:${guestId}`
    &&(!expectedGuestId||guestId===expectedGuestId);
  if(state.Config?.Labels?.[owned]!==id||state.Name!==`/${name}`||state.HostConfig?.ReadonlyRootfs!==true
   ||!networkOwned
   ||!guest&&state.HostConfig?.PidMode!==''
   ||!state.Mounts?.some(mount=>mount.Type==='volume'&&mount.Name===`pw-device-${id}-bus`
    &&mount.Destination===busPath&&mount.RW===guest))
   throw deviceRefusal('DEVICE_OWNERSHIP_MISMATCH','Device container ownership or isolation differs');
  return state;
 };
 const ownedVolume=async(entry)=>{
  const info=JSON.parse(await backend.run(['volume','inspect',entry.volume]))[0];
  if(info?.Name!==entry.volume||info.Labels?.[owned]!==entry.id)throw deviceRefusal('DEVICE_OWNERSHIP_MISMATCH','Device bus volume ownership differs');
  return info;
 };
 const close=async(entry,partial=false)=>{
  const failures=[],removed={};
  for(const [key,name,guest] of [['observerId',entry.observerName,false],['containerId',entry.name,true]]){
   let state;
   try{state=await ownedState(name,entry.id,guest,guest?undefined:entry.containerId);}catch(error){
    if(missing(error)){if(entry[key]){try{await backend.inspect(entry[key]);failures.push(deviceRefusal('DEVICE_CLEANUP_INCOMPLETE','Named device container is absent but its immutable identity remains'));}catch(identityError){if(!missing(identityError))failures.push(identityError);else removed[key]=entry[key];}}else if(!partial)failures.push(error);continue;}
    failures.push(error);continue;
   }
   try{if(entry[key]&&entry[key]!==state.Id)throw deviceRefusal('DEVICE_OWNERSHIP_MISMATCH','Device container identity changed before cleanup');
    await removeOwnedContainerById(backend,state.Id);
    try{await backend.inspect(name);throw deviceRefusal('DEVICE_CLEANUP_INCOMPLETE','Device container remains after cleanup');}
    catch(error){if(!missing(error))throw error;}
    removed[key]=state.Id;
   }catch(error){failures.push(error);}
  }
  try{await ownedVolume(entry);await backend.run(['volume','rm',entry.volume]);
   try{await ownedVolume(entry);throw deviceRefusal('DEVICE_CLEANUP_INCOMPLETE','Device bus volume remains after cleanup');}
   catch(error){if(!missing(error))throw error;}
   removed.busRemoved=true;
  }catch(error){if(missing(error))removed.busRemoved=true;else failures.push(error);}
  if(failures.length)throw new AggregateError(failures,'Device guest or observer cleanup incomplete');
  return {status:'closed',removed:true,...removed};
 };
 const requireLease=(source,input,allowExpired=false)=>{
  const entry=leases.get(input.deviceId);
  if(!entry||entry.owner!==sourceKey(source)||!allowExpired&&entry.expiresAt<=Date.now())throw deviceRefusal('DEVICE_LEASE_UNAVAILABLE','Device lease expired or belongs to another source');
  return entry;
 };
 const retire=entry=>entry.retiring??=(async()=>{try{const cleanup=await close(entry,entry.cleanupOnly);await entry.releaseImage?.();leases.delete(entry.id);return cleanup;}catch(error){entry.retiring=undefined;throw error;}})();
 const reap=async()=>{for(const entry of leases.values())if(entry.expiresAt<=Date.now()&&!entry.busy)await retire(entry);};
 const platform=input=>{
  if(input.platform!==PLATFORM)throw deviceRefusal('DEVICE_PLATFORM_UNAVAILABLE','No isolated device worker is registered for this platform');
  if(!Array.isArray(input.sourcePaths)||!input.sourcePaths.length||input.sourcePaths.length>128)throw deviceRefusal('DEVICE_SOURCE_INVALID','Bounded source paths are required');
 };
 const prepare=async(source,input,signal)=>{
  platform(input);const runtime=await materialize(source,input,signal);
  try{
   if(!digest.test(runtime.image)||runtime.capsule?.source?.commit!==source.revision)throw deviceRefusal('DEVICE_SOURCE_MISMATCH','Device image is not bound to the pinned source');
   const config=runtime.imageConfig;
   const app=config?.Labels?.['dev.worlds.device.app'];
   if(config?.Labels?.['dev.worlds.device.platform']!==PLATFORM
    ||config?.Labels?.['dev.worlds.device.bus']!=='shared-atspi-v1'
    ||typeof app!=='string'||!accessibleName.test(app))
    throw deviceRefusal('DEVICE_TARGET_UNAVAILABLE','The source image does not declare the isolated Linux desktop bus contract');
   return {runtime,app};
  }catch(error){await runtime.releaseImage?.();throw error;}
 };
 return {
  activeFor({tenantId,repositoryId}){const prefix=`${tenantId}\0${repositoryId}\0`;return [...leases.values()].some(entry=>entry.owner.startsWith(prefix));},
  async initialize(){
   const ids=(await backend.run(['ps','-aq','--filter',`label=${owned}`])).trim().split(/\s+/u).filter(Boolean);
   const containers=[];
   for(const id of ids){let state;try{state=await backend.inspect(id);}catch(error){if(missing(error))continue;throw error;}
    const name=state.Name?.slice(1),ownerId=state.Config?.Labels?.[owned];
    if(!/^pw-device-[a-f0-9-]{36}(?:-observer)?$/u.test(name)
     ||name!==`pw-device-${ownerId}`&&name!==`pw-device-${ownerId}-observer`)
     throw deviceRefusal('DEVICE_RECOVERY_OWNERSHIP_MISMATCH','An owned device container cannot be identified for recovery');
    containers.push({name,id:ownerId,containerId:state.Id,observer:name.endsWith('-observer')});
   }
   for(const entry of containers.sort((a,b)=>Number(b.observer)-Number(a.observer))){
    let state;try{state=await ownedState(entry.name,entry.id,!entry.observer);}catch(error){if(!missing(error))throw error;
      try{await backend.inspect(entry.containerId);throw deviceRefusal('DEVICE_RECOVERY_INCOMPLETE','Device recovery lost the name of a live identity');}catch(identityError){if(!missing(identityError))throw identityError;}continue;}
    if(state.Id!==entry.containerId)throw deviceRefusal('DEVICE_RECOVERY_OWNERSHIP_MISMATCH','Device recovery identity changed');
    await removeOwnedContainerById(backend,state.Id);
    try{await backend.inspect(entry.name);}catch(error){if(missing(error))continue;throw error;}
    throw deviceRefusal('DEVICE_RECOVERY_INCOMPLETE','An owned device container survived recovery');
   }
   const volumes=(await backend.run(['volume','ls','-q','--filter',`label=${owned}`])).trim().split(/\s+/u).filter(Boolean);
   for(const volume of volumes){const id=/^pw-device-([a-f0-9-]{36})-bus$/u.exec(volume)?.[1];
    if(!id)throw deviceRefusal('DEVICE_RECOVERY_OWNERSHIP_MISMATCH','An owned device volume cannot be identified for recovery');
    await ownedVolume({id,volume});await backend.run(['volume','rm',volume]);
    try{await ownedVolume({id,volume});}catch(error){if(missing(error))continue;throw error;}
    throw deviceRefusal('DEVICE_RECOVERY_INCOMPLETE','An owned device bus volume survived recovery');
   }
  },
  async deviceCapability(source,input,{signal}={}){await reap();const {runtime,app}=await prepare(source,input,signal);try{return {ready:false,status:'target-materialized-ui-unverified',platform:PLATFORM,revision:source.revision,image:runtime.image,app};}finally{await runtime.releaseImage?.();}},
  async deviceLaunch(source,input,{signal}={}){
   await reap();const plan=reviewedPlan(input.plan),planDigest=assuranceDigest(plan),{runtime,app}=await prepare(source,input,signal);
   const id=randomUUID(),name=`pw-device-${id}`,observerName=`${name}-observer`,volume=`${name}-bus`,expiresAt=Date.now()+600000,owner=sourceKey(source);
   const resources={id,name,observerName,volume,owner,expiresAt,releaseImage:runtime.releaseImage};
   let mutationUncertain=false,mutationMarked=false;
   const mutate=async args=>{try{return await backend.run(args);}catch(error){mutationUncertain=true;throw error;}};
   try{
    if(currentAssuranceRequestScope()){
     const engineId=(await backend.identity()).id,label={key:requestResource,value:id};
     registerAssuranceResource({kind:'docker-container',name:observerName,engineId,label});
     registerAssuranceResource({kind:'docker-container',name,engineId,label});
     registerAssuranceResource({kind:'docker-volume',name:volume,engineId,label});
    }
    signal?.throwIfAborted();
    const observerImage=await inspectDeviceObserverImage(backend);
    signal?.throwIfAborted();
    markAssuranceMutationPending(id);mutationMarked=true;
    await mutate(['volume','create','--label',`${owned}=${id}`,'--label',`${requestResource}=${id}`,volume]);
    signal?.throwIfAborted();
    await mutate(['run','-d','--name',name,'--network','none','--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=268435456,mode=1777','--tmpfs','/run:rw,nosuid,nodev,size=67108864','--mount',`type=volume,src=${volume},dst=${busPath}`,'--cap-drop','ALL','--security-opt','no-new-privileges','--memory','1024m','--memory-swap','1024m','--cpus','1','--pids-limit','256','--label',`${owned}=${id}`,'--label',`${requestResource}=${id}`,'--label',`dev.worlds.revision=${source.revision}`,runtime.image]);
    signal?.throwIfAborted();
    const state=await ownedState(name,id,true);resources.containerId=state.Id;if(!state.State?.Running||state.Image!==runtime.image)throw deviceRefusal('DEVICE_GUEST_UNAVAILABLE','Source-bound device guest did not start');
    await mutate(['run','-d','--name',observerName,'--network',`container:${state.Id}`,'--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=33554432,mode=1777','--mount',`type=volume,src=${volume},dst=${busPath},readonly`,'--cap-drop','ALL','--security-opt','no-new-privileges','--memory','256m','--memory-swap','256m','--cpus','0.25','--pids-limit','64','--label',`${owned}=${id}`,'--label',`${requestResource}=${id}`,'--label',`${guestIdentity}=${state.Id}`,'--env',`DBUS_SESSION_BUS_ADDRESS=unix:path=${busPath}/session-bus`,'--env',`XDG_RUNTIME_DIR=${busPath}/runtime`,'--entrypoint','/bin/sleep',observerImage,'600']);
    signal?.throwIfAborted();
    const observer=await ownedState(observerName,id,false,state.Id);resources.observerId=observer.Id;
    if(!observer.State?.Running||observer.Image!==observerImage)throw deviceRefusal('DEVICE_OBSERVER_UNAVAILABLE','Worlds-owned device observer did not start');
    let probe;const deadline=Date.now()+30000;
    while(Date.now()<deadline){signal?.throwIfAborted();
     try{probe=JSON.parse(await backend.run(['exec',observerName,'/usr/bin/python3','-I','-c',agent,JSON.stringify({app,probe:true})],{signal,timeout:3000,maxBuffer:8192}));break;}
     catch{const current=await ownedState(name,id,true);if(!current.State?.Running)break;await new Promise(resolve=>setTimeout(resolve,250));}
    }
    if(probe?.app!==app||!Number.isSafeInteger(probe.pid)||probe.pid<1)throw deviceRefusal('DEVICE_APP_UNAVAILABLE','Source-bound app did not appear on the isolated guest display');
    const entry={...resources,image:runtime.image,sourceDigest:runtime.capsule.digest,app,appPid:probe.pid,containerId:state.Id,observerId:observer.Id,observerImage,plan,planDigest,actions:[]};leases.set(id,entry);
    if(mutationMarked)clearAssuranceMutationPending(id);
    return {kind:'WorldsDeviceLease',version:1,id,platform:PLATFORM,revision:source.revision,sourceDigest:entry.sourceDigest,artifactDigest:runtime.image,observerImage,observerProgramDigest:assuranceDigest(agent),app,appPid:probe.pid,containerId:entry.containerId,observerId:entry.observerId,planDigest,expiresAt,isolation:{network:'none',root:'read-only',hostDesktop:false,observer:'separate-source-independent-image'},observationTrust:'worlds-sidecar-atspi'};
   }catch(error){try{await close(resources,true);await runtime.releaseImage?.();leases.delete(id);if(mutationMarked&&!mutationUncertain)clearAssuranceMutationPending(id);}
    catch(cleanup){leases.set(id,{...resources,cleanupOnly:true});throw Object.assign(new AggregateError([error,cleanup],'Device launch cleanup failed and remains a cleanup obligation'),{code:'CLEANUP_UNCONFIRMED',mutationUncertain});}
    if(mutationUncertain)throw Object.assign(new Error('Device mutation may still commit after its command failed',{cause:error}),{code:'CLEANUP_UNCONFIRMED',mutationUncertain:true});
    throw error;}
  },
  async deviceAct(source,input,{signal}={}){
   await reap();const entry=requireLease(source,input);
   if(entry.cleanupOnly)throw deviceRefusal('DEVICE_CLEANUP_PENDING','Failed device launch remains a daemon cleanup obligation');
   const step=entry.plan[entry.actions.length];
   if(!step)throw deviceRefusal('DEVICE_PLAN_COMPLETE','Reviewed device plan has no remaining action');
   if(entry.actions.some(event=>event.oracle&&!event.oracle.passed))throw deviceRefusal('DEVICE_ORACLE_FAILED','Reviewed observation already failed');
   if(entry.busy)throw deviceRefusal('DEVICE_LEASE_BUSY','Device lease already has an action in flight');
   entry.busy=true;
   try{
   const {expected:_,...action}=step,state=await ownedState(entry.name,entry.id,true),observer=await ownedState(entry.observerName,entry.id,false,entry.containerId);
   if(!state.State?.Running||state.Id!==entry.containerId||state.Image!==entry.image)throw deviceRefusal('DEVICE_GUEST_CHANGED','Device guest identity changed');
   if(!observer.State?.Running||observer.Id!==entry.observerId||observer.Image!==entry.observerImage)
    throw deviceRefusal('DEVICE_OBSERVER_CHANGED','Worlds-owned observer identity changed');
   const raw=await backend.run(['exec',entry.observerName,'/usr/bin/python3','-I','-c',agent,JSON.stringify({app:entry.app,action})],{signal,timeout:15000,maxBuffer:65536});
   let observation;try{observation=JSON.parse(raw);}catch{throw deviceRefusal('DEVICE_OBSERVATION_INVALID','Device worker did not return a bounded observation');}
   if(observation.app!==entry.app||observation.pid!==entry.appPid
    ||observation.selector?.name!==action.selector.name||observation.selector?.role!==action.selector.role)throw deviceRefusal('DEVICE_OBSERVATION_INVALID','Device worker observation identity differs');
   const oracle=step.kind==='observe'?{expected:step.expected,observed:observation.after,passed:observation.after===step.expected}:null;
   const event={sequence:entry.actions.length+1,at:new Date().toISOString(),action,observation,oracle,containerId:entry.containerId,observerId:entry.observerId};entry.actions.push(event);
   return {kind:'WorldsDeviceAction',version:1,deviceId:entry.id,revision:source.revision,sourceDigest:entry.sourceDigest,artifactDigest:entry.image,planDigest:entry.planDigest,event,digest:assuranceDigest(event)};
   }finally{entry.busy=false;}
  },
  async deviceClose(source,input){const entry=requireLease(source,input,true);if(entry.cleanupOnly)throw deviceRefusal('DEVICE_CLEANUP_PENDING','Failed device launch remains a daemon cleanup obligation');if(entry.busy)throw deviceRefusal('DEVICE_LEASE_BUSY','Device lease already has an action in flight');const cleanup=await retire(entry);
   const observations=entry.actions.filter(event=>event.oracle),verdict=observations.some(event=>!event.oracle.passed)?'failed':entry.actions.length===entry.plan.length?'passed':'incomplete';
   const receipt={kind:'WorldsDeviceReceipt',version:1,id:entry.id,revision:source.revision,sourceDigest:entry.sourceDigest,artifactDigest:entry.image,containerId:entry.containerId,observerId:entry.observerId,observerImage:entry.observerImage,observerProgramDigest:assuranceDigest(agent),platform:PLATFORM,app:entry.app,appPid:entry.appPid,plan:entry.plan,planDigest:entry.planDigest,actions:entry.actions,verdict,observationTrust:'worlds-sidecar-atspi',cleanup};
   return {...receipt,digest:assuranceDigest(receipt)};
  },
  async closeAll(){const entries=[...leases.values()],results=await Promise.allSettled(entries.map(retire));const failures=results.filter(result=>result.status==='rejected');if(failures.length)throw new AggregateError(failures.map(result=>result.reason),'Device guest cleanup incomplete');},
 };
}
