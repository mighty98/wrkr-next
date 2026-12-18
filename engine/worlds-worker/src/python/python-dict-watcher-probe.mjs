import {readFileSync} from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {consumeRetainedRepositoryRuntime} from '@thewrkr/worlds-worker/repository/repository-assurance-materialization';
const native=readFileSync(new URL('./python-dict-watcher-probe.c',import.meta.url));
const driver=readFileSync(new URL('./python-dict-watcher-probe.py',import.meta.url),'utf8');
const sha=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
export const pythonDictWatcherProbeIdentity=Object.freeze({sourceDigest:sha(native),driverDigest:sha(driver)});
export function pythonDictWatcherProbeInvocation(){return ['python3','-I','-c',driver,native.toString('base64')];}
export function validatePythonDictWatcherProbe(value){
 const fail=()=>{throw Error('Invalid isolated Python dictionary watcher probe');};
 const exact=(v,keys)=>{if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==keys.length||keys.some(k=>!Object.hasOwn(v,k)))fail();};
 exact(value,['kind','version','sourceDigest','interpreter','status','reason','applicationLifecycleAuthority','applicationWatcherInstalled','mutationEventsObserved','watcherRemoved']);
 if(value.kind!=='PythonDictWatcherProbe'||value.version!==1||value.sourceDigest!==pythonDictWatcherProbeIdentity.sourceDigest||value.applicationLifecycleAuthority!=='none'||value.applicationWatcherInstalled!==false)fail();
 exact(value.interpreter,['implementation','version','abi']);const i=value.interpreter;
 if(typeof i.implementation!=='string'||!i.implementation||i.implementation.length>128||typeof i.abi!=='string'||i.abi.length>256||!Array.isArray(i.version)||i.version.length!==3||i.version.some(n=>!Number.isSafeInteger(n)||n<0||n>65535))fail();
 if(value.status==='available-in-isolated-probe'){
  if(i.implementation!=='cpython'||i.version[0]<3||i.version[0]===3&&i.version[1]<12||value.reason!=='owned-probe-passed'||value.mutationEventsObserved!==true||value.watcherRemoved!==true)fail();
 }else if(value.status!=='unsupported'||!['interpreter-unsupported','free-threaded-probe-unsupported','interpreter-headers-unavailable','native-compiler-unavailable','compiler-timeout','native-build-unavailable','mutation-events-unavailable','probe-error'].includes(value.reason)||value.mutationEventsObserved!==false||value.watcherRemoved!==false)fail();
 return value;
}
/** Probe a retained source image in its own leased process. Never installs a
 * watcher in the customer's process or returns a lifecycle authority handle. */
export async function probePythonDictWatcher({backend,source,runtime,signal}){
 const held=consumeRetainedRepositoryRuntime(runtime);
 if(held.capsule.source.commit!==source.revision)throw Error('Python probe source revision differs');
 const image=held.image,name='pw-assurance-python-dictwatch-'+randomUUID();
 const deadline=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(60000)]);
 const lease=await createAssuranceContainerLease({backend,source,name,ttlMs:120000,engineId:(await backend.identity()).id});
 try{
  const info=JSON.parse(await backend.run(['image','inspect',image],{signal:deadline}))[0];
  if(info?.Id!==image||Object.keys(info.Config?.Volumes??{}).length||(info.Config?.Env??[]).some(v=>/^(?:LD_PRELOAD|LD_LIBRARY_PATH|PYTHONHOME|PYTHONPATH)=.+/.test(v)))throw Error('Python probe image has unsupported loader or implicit volume configuration');
  const argv=pythonDictWatcherProbeInvocation();
  await backend.run(['create',...lease.createArguments,'--name',name,'--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--memory','256m','--memory-swap','256m','--cpus','1','--pids-limit','64','--tmpfs','/tmp:rw,nosuid,size=67108864,mode=1777','--workdir','/tmp','--entrypoint',argv[0],image,...argv.slice(1)],{signal:deadline});
  const inspected=JSON.parse(await backend.run(['inspect',name],{signal:deadline}))[0],h=inspected?.HostConfig;
  if(inspected?.Image!==image||h?.NetworkMode!=='none'||h.ReadonlyRootfs!==true||h.Memory!==268435456||h.MemorySwap!==268435456||h.NanoCpus!==1000000000||h.PidsLimit!==64||!(h.CapDrop??[]).some(x=>x.toUpperCase()==='ALL')||!(h.SecurityOpt??[]).includes('no-new-privileges'))throw Error('Python probe resource isolation differs');
  await backend.run(['start',name],{signal:deadline});await backend.run(['wait',name],{signal:deadline,timeout:45000});
  const state=JSON.parse(await backend.run(['inspect','--format','{{json .State}}',name],{signal:deadline}));
  if(state.Running||state.OOMKilled||state.Error||state.ExitCode!==0)throw Error('Isolated Python probe did not settle cleanly');
  const logs=await backend.run(['logs',name],{signal:deadline,includeStderr:true,maxBuffer:16384});
  const observation=validatePythonDictWatcherProbe(JSON.parse(logs.trim()));
  return {kind:'OwnedPythonDictWatcherProbe',version:1,source:{repositoryId:source.repositoryId??null,revision:source.revision},image,...pythonDictWatcherProbeIdentity,network:'none',memoryBytes:268435456,applicationLifecycleAuthority:'none',observation};
 }finally{await lease.close();}
}
