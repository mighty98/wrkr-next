import {randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';

const hash=/^sha256:[a-f0-9]{64}$/;
const id=/^[a-f0-9]{64}$/;
const policy='static-stdio-aarch64-v1';
// Control-plane ceilings are separate from the configured target runtime budget.
const CONTROL_PHASE_MS=10000;
const CLEANUP_PHASE_MS=10000;
const sha=b=>'sha256:'+createHash('sha256').update(b).digest('hex');
// These capabilities belong only to the immutable operator observer. PTRACE
// controls stopped target threads; PERFMON opens kernel counters; KILL resumes
// the other uid; DAC_READ_SEARCH reads its sealed executable through procfs.
const baseObserverCaps=['SYS_PTRACE','PERFMON','KILL','DAC_READ_SEARCH'];
export class NativeEntryExecutionError extends Error {
  constructor(code,message){super(message);this.name='NativeEntryExecutionError';this.code=code;}
}
function fail(code,message){throw new NativeEntryExecutionError(code,message);}
function requireValue(ok,code,message){if(!ok)fail(code,message);}
function bounded(n,min,max,name){requireValue(Number.isSafeInteger(n)&&n>=min&&n<=max,'NATIVE_ENTRY_LIMIT_INVALID',name+' is outside the operator bound');return n;}
function parse(raw,name){try{return JSON.parse(String(raw));}catch{fail('NATIVE_ENTRY_RESPONSE_INVALID',name+' returned invalid JSON');}}
function caps(values){return (values??[]).map(v=>String(v).replace(/^CAP_/,'')).sort();}
function inspect(record,expected,image,limits,observer=false,observerCaps=baseObserverCaps){
  requireValue(Array.isArray(record)&&record.length===1,'NATIVE_ENTRY_INSPECT_INVALID','Owned container inspect cardinality differs');
  const c=record[0],h=c.HostConfig??{};
  requireValue(c.Id===expected&&c.Image===image&&c.Config?.Image===image,'NATIVE_ENTRY_IDENTITY_CHANGED','Owned image or container identity differs');
  requireValue(h.NetworkMode==='none'&&h.ReadonlyRootfs===true&&h.Privileged===false&&!(c.Mounts??[]).length&&!Object.keys(h.PortBindings??{}).length,'NATIVE_ENTRY_ISOLATION_CHANGED','Owned container isolation differs');
  requireValue(c.Config.Tty===false&&caps(h.CapDrop).join(',')==='ALL'&&h.SecurityOpt?.some(v=>v==='no-new-privileges'||v==='no-new-privileges:true'),'NATIVE_ENTRY_ISOLATION_CHANGED','Owned privilege boundary differs');
  requireValue(h.Memory===limits.memoryMiB*1024*1024&&h.MemorySwap===h.Memory&&h.NanoCpus===Math.round(limits.cpus*1e9)&&h.PidsLimit===limits.pids,'NATIVE_ENTRY_LIMIT_CHANGED','Owned resource limits differ');
  requireValue(c.Config.User===(observer?'0:0':'65534:65534')&&caps(h.CapAdd).join(',')===(observer?[...observerCaps].sort().join(','):''),'NATIVE_ENTRY_PRIVILEGES_CHANGED','Owned user or capabilities differ');
  requireValue(observer?h.PidMode==='host'&&h.SecurityOpt?.includes('seccomp=unconfined'):h.PidMode===''&&h.Init===true,'NATIVE_ENTRY_PROCESS_BOUNDARY_CHANGED','Owned process namespace differs');
  return c;
}

/** A bounded operator-owned container invocation. Source bytes never select
 * host paths, executables, privileges, or observer commands. Failures remain
 * explicit unsupported/failed execution; no self-reported trace fallback. */
export async function executeNativeEntryContainer({backend,image,sourceMap,buildReceipt,args=[],stdin='',signal,limits={}}={}){
  requireValue(backend&&typeof backend.run==='function'&&typeof backend.readStreams==='function','NATIVE_ENTRY_BACKEND_UNSUPPORTED','Owned split-stream OCI backend required');
  requireValue(hash.test(image??'')&&buildReceipt?.kind==='NativeGoEntryBuild'&&buildReceipt.version===1&&buildReceipt.image===image,'NATIVE_ENTRY_BUILD_INVALID','Owned immutable build receipt required');
  const {digest:buildDigest,...buildBody}=buildReceipt;
  requireValue(hash.test(buildDigest??'')&&assuranceDigest(buildBody)===buildDigest,'NATIVE_ENTRY_BUILD_INVALID','Owned build receipt digest differs');
  requireValue(assuranceDigest(sourceMap)===buildReceipt.sourceMapDigest&&sourceMap?.kind==='WorldsGoNativeEntryMap'&&sourceMap.architecture==='arm64'&&sourceMap.executableDigest===buildReceipt.artifacts?.target?.digest,'NATIVE_ENTRY_MAP_INVALID','Compiler map differs from the built executable');
  const functions=sourceMap.functions;
  requireValue(Array.isArray(functions)&&functions.length>0&&functions.every(f=>typeof f.symbol==='string'&&/^0x[0-9a-f]+$/i.test(f.fileOffset)),'NATIVE_ENTRY_MAP_INVALID','Bounded compiler function entries required');
  for(const name of ['target','launcher','observer'])requireValue(hash.test(buildReceipt.artifacts?.[name]?.digest??'')&&Number.isSafeInteger(buildReceipt.artifacts[name].bytes)&&buildReceipt.artifacts[name].bytes>0&&buildReceipt.artifacts[name].bytes<=128*1024*1024,'NATIVE_ENTRY_BUILD_INVALID','Built artifact digest or bound differs');
  for(const [name,file] of [['mapper','native-go-map.go'],['launcher','native-static-cli-launcher.c'],['observer','native-uprobe-observer.go']]){
    requireValue(sha(await readFile(new URL('../instrumentation/'+file,import.meta.url)))===buildReceipt.helperSources?.[name],'NATIVE_ENTRY_HELPER_CHANGED','Owned helper source changed since build');
  }
  requireValue(Array.isArray(args)&&args.length<=128&&args.every(a=>typeof a==='string'&&!a.includes('\0')&&Buffer.byteLength(a)<=32768)&&Buffer.byteLength(JSON.stringify(args))<=65536,'NATIVE_ENTRY_INPUT_INVALID','Bounded literal CLI arguments required');
  requireValue(typeof stdin==='string'||Buffer.isBuffer(stdin),'NATIVE_ENTRY_INPUT_INVALID','CLI stdin must be text or bytes');
  const input=Buffer.from(stdin),wallMs=bounded(limits.timeoutMs,1,60000,'timeoutMs'),maxThreads=bounded(limits.maxThreads,1,64,'maxThreads'),maxFunctions=bounded(limits.maxFunctions,1,64,'maxFunctions'),maxBytes=bounded(limits.outputBytes,1,1024*1024,'outputBytes');
  requireValue(input.length<=1024*1024&&functions.length<=maxFunctions,'NATIVE_ENTRY_CAPACITY_UNSUPPORTED','Invocation or function inventory exceeds the selected capacity');
  requireValue(Number.isFinite(limits.cpus)&&limits.cpus>0&&limits.cpus<=64,'NATIVE_ENTRY_LIMIT_INVALID','Explicit bounded CPU limit required');
  const targetLimits={memoryMiB:bounded(limits.memoryMiB,64,16384,'memoryMiB'),cpus:limits.cpus,pids:bounded(limits.pids,maxThreads+1,1024,'pids')};
  const observerLimits={...targetLimits};
  const observerPrivilegeProfile=limits.observerPrivilegeProfile??'perfmon';
  requireValue(['perfmon','legacy-perf-sys-admin'].includes(observerPrivilegeProfile),'NATIVE_ENTRY_POLICY_INVALID','Explicit supported observer privilege profile required');
  // Legacy Ubuntu paranoia4 needs SYS_ADMIN. It is never inferred from a
  // failed invocation or granted to the target; only explicit operator policy
  // can select this profile for the immutable observer.
  const observerCaps=[...baseObserverCaps,...(observerPrivilegeProfile==='legacy-perf-sys-admin'?['SYS_ADMIN']:[])];
  const artifactBytes=bounded(limits.artifactBytes,1,128*1024*1024,'artifactBytes');
  requireValue(Object.values(buildReceipt.artifacts).every(a=>a.bytes<=artifactBytes),'NATIVE_ENTRY_CAPACITY_UNSUPPORTED','Built artifact exceeds selected runtime capacity');
  const sessionId=randomUUID(),targetName='pw-native-target-'+sessionId,observerName='pw-native-observer-'+sessionId;
  let targetId,observerId,targetRun,targetResult,output,observation,integrity,error;
  const cleanup={targetRemoved:false,observerRemoved:false};
  const timeout=2*wallMs+2*CONTROL_PHASE_MS;
  const run=(a,opts={})=>backend.run(a,{signal,timeout,...opts});
  const get=async(cid,resource,obs=false)=>inspect(parse(await run(['inspect',cid]),'inspect'),cid,image,resource,obs,observerCaps);
  const common=(name,resource)=>['create','--name',name,'--label','dev.worlds.native-entry='+sessionId,'--network','none','--read-only','--no-healthcheck','--cap-drop','ALL','--security-opt','no-new-privileges','--memory',resource.memoryMiB+'m','--memory-swap',resource.memoryMiB+'m','--cpus',String(resource.cpus),'--pids-limit',String(resource.pids),'--workdir','/native','--env','GODEBUG=','--env','GOMAXPROCS=1'];
  const onAbort=()=>{if(targetId)void backend.run(['rm','-f',targetId],{timeout:CLEANUP_PHASE_MS}).catch(()=>{});if(observerId)void backend.run(['rm','-f',observerId],{timeout:CLEANUP_PHASE_MS}).catch(()=>{});};
  try{
    signal?.throwIfAborted();signal?.addEventListener('abort',onAbort,{once:true});
    const imageRows=parse(await run(['image','inspect',image]),'image inspect'),im=imageRows?.[0];
    requireValue(imageRows.length===1&&im.Id===image&&im.Architecture==='arm64'&&im.Os==='linux'&&!Object.keys(im.Config?.Volumes??{}).length,'NATIVE_ENTRY_PLATFORM_UNSUPPORTED','Exact Linux arm64 image without implicit mounts required');
    targetId=String(await run([...common(targetName,targetLimits),'--init','-i','--user','65534:65534','--entrypoint','/native/launcher',image,'/native/target',...args])).trim();
    requireValue(id.test(targetId),'NATIVE_ENTRY_CREATE_FAILED','Owned target identity missing');
    await get(targetId,targetLimits);
    // Attach once with literal bounded stdin. This promise is observed from
    // creation onward; an observation timeout never launches another target.
    targetRun=backend.readStreams(['start','-a','-i',targetId],{input,timeout,maxBytes,anyExit:true}).then(value=>(targetResult={value}),cause=>(targetResult={cause}));
    const startDeadline=Date.now()+CONTROL_PHASE_MS;let ready,initial;
    while(!ready){
      signal?.throwIfAborted();
      const streams=await backend.readStreams(['logs',targetId],{timeout:CLEANUP_PHASE_MS,maxBytes:4096});
      const text=streams.stderr.toString('utf8');
      const match=/^WORLDS_NATIVE_READY pid=(\d+) fd=64 dev=(\d+) ino=(\d+) bytes=(\d+) seals=15 execPc=(\d+) policy=static-stdio-aarch64-v1\n/.exec(text);
      if(match){requireValue(streams.stdout.length===0&&text===match[0],'NATIVE_ENTRY_RENDEZVOUS_INVALID','Target ran or emitted bytes before observer admission');ready={line:Buffer.from(match[0]),namespacePid:Number(match[1]),device:match[2],inode:match[3],bytes:Number(match[4]),execPc:'0x'+BigInt(match[5]).toString(16)};break;}
      if(targetResult||Date.now()>=startDeadline)fail('NATIVE_ENTRY_RENDEZVOUS_UNSUPPORTED','Trusted launcher did not reach its sealed pre-exec rendezvous');
      await delay(25,undefined,{signal});
    }
    initial=await get(targetId,targetLimits);
    requireValue(initial.State.Running===true&&Number.isSafeInteger(initial.State.Pid)&&initial.State.Pid>0&&ready.namespacePid>1&&ready.bytes===buildReceipt.artifacts.target.bytes,'NATIVE_ENTRY_RENDEZVOUS_INVALID','Owned target process identity differs');
    // The fixed hash utility belongs to the pinned operator compiler image.
    // It exits before the observer resolves the init process's sole child.
    const measured=String(await run(['exec',targetId,'/usr/bin/sha256sum','/native/target','/native/launcher','/native/observer'])).trim().split('\n');
    requireValue(measured.length===3,'NATIVE_ENTRY_ARTIFACT_CHANGED','Owned image artifact inventory differs');
    for(const [i,name] of ['target','launcher','observer'].entries())requireValue(measured[i]===buildReceipt.artifacts[name].digest.slice(7)+'  /native/'+name,'NATIVE_ENTRY_ARTIFACT_CHANGED','Owned executable bytes differ');
    observerId=String(await run([...common(observerName,observerLimits),'--user','0:0','--pid','host',...observerCaps.flatMap(c=>['--cap-add',c]),'--security-opt','seccomp=unconfined','-i','--entrypoint','/native/observer',image,'-'])).trim();
    requireValue(id.test(observerId),'NATIVE_ENTRY_CREATE_FAILED','Owned observer identity missing');
    await get(observerId,observerLimits,true);
    const manifest={initPid:initial.State.Pid,execPc:ready.execPc,sessionId,executableDigest:buildReceipt.artifacts.target.digest,functions:functions.map(({symbol,fileOffset})=>({symbol,fileOffset})),wallMs,observerSourceDigest:buildReceipt.helperSources.observer,maxThreads,maxFunctions};
    const observed=await backend.readStreams(['start','-a','-i',observerId],{input:Buffer.from(JSON.stringify(manifest)),timeout,maxBytes,anyExit:true});
    if(observed.code!==0||observed.stderr.length!==0||!observed.inputWriteCompleted){
      const refused=new NativeEntryExecutionError('NATIVE_ENTRY_OBSERVER_UNSUPPORTED','Independent container observer could not complete the kernel witness');
      // This stream belongs exclusively to the fixed operator observer, never
      // to target stderr. Preserve a bounded diagnostic for capability repair.
      refused.observerDiagnostic=observed.stderr.subarray(0,4096).toString('utf8');
      throw refused;
    }
    observation=parse(observed.stdout,'observer');
    requireValue(observation.sessionId===sessionId&&observation.initPid===initial.State.Pid&&/^\d+$/.test(observation.initStartTimeTicks??'')&&observation.executableDigest===manifest.executableDigest&&observation.observerSourceDigest===manifest.observerSourceDigest&&String(observation.inode)===ready.inode&&String(observation.device)===ready.device&&observation.seals===15&&observation.processExited===true&&observation.eventFdsClosed===true&&observation.execIntegrityGate==='ptrace-exec-stop-sealed-inode-no-trusted-pc-alias','NATIVE_ENTRY_OBSERVATION_INVALID','Independent observation identity or settlement differs');
    await targetRun;
    requireValue(!targetResult.cause,'NATIVE_ENTRY_OUTPUT_INCOMPLETE','Owned target streams did not settle');
    const finalTarget=await get(targetId,targetLimits),finalObserver=await get(observerId,observerLimits,true),captured=targetResult.value;
    requireValue(finalTarget.State.Running===false&&finalObserver.State.Running===false&&finalObserver.State.ExitCode===0&&!finalTarget.State.OOMKilled&&!finalObserver.State.OOMKilled&&captured.inputWriteCompleted&&captured.code===finalTarget.State.ExitCode,'NATIVE_ENTRY_SETTLEMENT_INVALID','Owned target or observer settlement differs');
    requireValue(captured.stderr.subarray(0,ready.line.length).equals(ready.line),'NATIVE_ENTRY_OUTPUT_INCOMPLETE','Trusted first readiness frame differs from attached output');
    // Remove exactly the first trusted pre-exec frame; later matching text is
    // target output and must remain unchanged.
    const decoder=new TextDecoder('utf-8',{fatal:true});
    output={stdout:decoder.decode(captured.stdout),stderr:decoder.decode(captured.stderr.subarray(ready.line.length)),exitCode:finalTarget.State.ExitCode};
    integrity={policy,targetContainerId:targetId,observerContainerId:observerId,targetImage:finalTarget.Image,observerImage:finalObserver.Image,launcherDigest:buildReceipt.artifacts.launcher.digest,observerDigest:buildReceipt.artifacts.observer.digest,targetUser:finalTarget.Config.User,readOnlyRootfs:finalTarget.HostConfig.ReadonlyRootfs,noNewPrivileges:true,targetCapabilities:[],network:finalTarget.HostConfig.NetworkMode,observerPidMode:finalObserver.HostConfig.PidMode,observerPrivilegeProfile,observerCapabilities:caps(finalObserver.HostConfig.CapAdd)};
  }catch(cause){error=cause instanceof NativeEntryExecutionError?cause:Object.assign(new NativeEntryExecutionError('NATIVE_ENTRY_EXECUTION_UNAVAILABLE','Owned native entry execution did not complete'),{cause});}
  finally{
    signal?.removeEventListener('abort',onAbort);
    for(const [key,cid,name] of [['targetRemoved',targetId,targetName],['observerRemoved',observerId,observerName]]){
      if(cid)await backend.run(['rm','-f',cid],{timeout:CLEANUP_PHASE_MS}).catch(()=>{});
      // An aborted create can have succeeded server-side without returning its
      // id. Recover only this invocation's exact labelled resource for cleanup.
      const retained=await backend.run(['inspect',name],{timeout:CLEANUP_PHASE_MS}).then(raw=>{try{return JSON.parse(String(raw));}catch{return null;}},()=>null);
      if(retained?.length===1&&retained[0].Config?.Labels?.['dev.worlds.native-entry']===sessionId&&retained[0].Image===image&&id.test(retained[0].Id))await backend.run(['rm','-f',retained[0].Id],{timeout:CLEANUP_PHASE_MS}).catch(()=>{});
      cleanup[key]=String(await backend.run(['ps','-aq','--filter','name=^/'+name+'$'],{timeout:CLEANUP_PHASE_MS}).catch(()=>name)).trim()==='';
    }
    if(targetRun)await targetRun;
  }
  if(!cleanup.targetRemoved||!cleanup.observerRemoved){const failure=new NativeEntryExecutionError('NATIVE_ENTRY_CLEANUP_UNCONFIRMED','Owned native entry resources were not confirmed removed');failure.cleanup=cleanup;throw failure;}
  if(error){error.cleanup=cleanup;throw error;}
  return {output,observation,integrity,cleanup};
}
