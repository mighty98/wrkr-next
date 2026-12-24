import path from 'node:path';
import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createAssuranceContainerLease} from '@thewrkr/worlds-worker/assurance/assurance-container-lease';
import {isMissingDockerImageError} from '@thewrkr/worlds-worker/container/image-operation-protocol';

const capacityError=(code,message)=>Object.assign(new Error(message),{code});
const oneLine=error=>String(error?.cause?.stderr||error?.message||error).replace(/[\x00-\x1f\x7f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,300);

// The probe is an operator-reviewed, digest-pinned Linux image (by default the
// pinned BuildKit image the build lane runs). A fresh engine, such as Docker
// Desktop, may not hold it yet. A repository@sha256 reference is immutable, so
// fetch exactly it and verify the digest; a bare image ID cannot be fetched.
// Either way an absent probe is refused with its reason, never a bare failure.
async function installedProbeImage(run,probeImage){
  const inspect=async()=>{try{return JSON.parse(await run(['image','inspect',probeImage]));}catch(error){if(isMissingDockerImageError(error,probeImage))return null;throw error;}};
  let images=await inspect();
  if(!images){
    if(!probeImage.includes('@'))throw capacityError('CAPACITY_PROBE_IMAGE_MISSING',`Capacity observer image ${probeImage} is not installed on this engine; an image ID cannot be pulled, so install the reviewed pinned image`);
    try{await run(['pull','--quiet',probeImage],{timeout:600000});}
    catch(error){throw capacityError('CAPACITY_PROBE_IMAGE_UNAVAILABLE',`Capacity observer image ${probeImage} is not installed and its pinned pull failed: ${oneLine(error)}`);}
    images=await inspect();
    const digest=probeImage.split('@')[1];
    if(!images||!images.some(value=>(value?.RepoDigests??[]).some(item=>item.split('@')[1]===digest)))throw capacityError('CAPACITY_PROBE_IMAGE_UNAVAILABLE',`Capacity observer image ${probeImage} was pulled but its registry digest could not be verified`);
  }
  const image=images.length===1?images[0]:null;
  if(!image||image.Os!=='linux'||!/^sha256:[a-f0-9]{64}$/.test(image.Id??''))throw capacityError('CAPACITY_PROBE_IMAGE_UNSUPPORTED','Capacity observer requires an installed Linux image');
  return image;
}

// Only these fixed engine-owned probes are admitted. Neither a repository nor a
// caller can supply an executable, arguments, or a host bind path.
export async function runDockerCapacityObserver({backend,source,probeImage,expectedEngineId,signal,kind}) {
  source=source&&{...source};
  if(!['storage','memory'].includes(kind)||!backend?.run||!path.isAbsolute(source?.cacheDirectory??'')||
    typeof probeImage!=='string'||!/^(?:[-a-z0-9./_]+@)?sha256:[a-f0-9]{64}$/.test(probeImage)||
    typeof expectedEngineId!=='string'||!expectedEngineId||expectedEngineId.length>256||/[\s\0]/.test(expectedEngineId))throw Error('Capacity observation requires an owned lease root, pinned operator image and exact engine identity');
  signal?.throwIfAborted();
  const run=(args,options={})=>backend.run(args,{timeout:30000,maxBuffer:65536,signal,...options});
  const identity=async()=>{
    const info=JSON.parse(await run(['info','--format','{{json .}}']));
    if(info.ID!==expectedEngineId||info.OSType!=='linux')throw Error('Docker capacity engine identity unavailable');
    if(kind==='storage'){
      if(typeof info.DockerRootDir!=='string'||!path.posix.isAbsolute(info.DockerRootDir)||info.DockerRootDir==='/'||/[\x00-\x1f,]/.test(info.DockerRootDir)||path.posix.normalize(info.DockerRootDir)!==info.DockerRootDir)throw Error('Docker storage data root unavailable');
      return {dockerRootDir:info.DockerRootDir};
    }
    if(!Number.isSafeInteger(info.MemTotal)||info.MemTotal<=0||!Number.isSafeInteger(info.NCPU)||info.NCPU<1)throw Error('Docker physical capacity unavailable');
    return {engineMemoryBytes:info.MemTotal,engineCpus:info.NCPU};
  };
  const engine=await identity();
  const noSwapGuest=()=>{
    if(process.env.WORLDS_GUEST_NO_SWAP_ATTESTED!=='1')return false;
    try{const lines=readFileSync('/proc/swaps','utf8').trim().split('\n');return lines.length===1&&/^Filename\s+Type\s+Size\s+Used\s+Priority$/.test(lines[0].trim());}catch{return false;}
  };
  const target=kind==='storage'?'/pw-storage':'/pw-memory';
  const sourcePath=kind==='storage'?engine.dockerRootDir:'/proc/meminfo';
  const executable=kind==='storage'?'/bin/stat':'/bin/cat';
  const argv=kind==='storage'?['-f','-c','%S %b %f %a %c %d %i',target]:[target];
  const image=await installedProbeImage(run,probeImage);
  const volumePaths=Object.keys(image.Config?.Volumes??{});
  if(volumePaths.length>8||volumePaths.some(p=>!path.posix.isAbsolute(p)||p==='/'||path.posix.normalize(p)!==p||/[\x00-\x1f,:]/.test(p)||
    ['/pw-storage','/pw-memory','/bin','/sbin','/usr','/lib','/lib64','/etc','/proc','/sys','/dev'].some(q=>p===q||q.startsWith(p+'/')||p.startsWith(q+'/')))||
    volumePaths.some((p,i)=>volumePaths.some((q,j)=>i!==j&&(q.startsWith(p+'/')||p.startsWith(q+'/')))))throw Error('Capacity observer image has unsupported implicit volume paths');
  const volumeMounts=volumePaths.flatMap(p=>['--mount',`type=tmpfs,dst=${p},readonly,tmpfs-size=4096,tmpfs-mode=0000`]);
  const name='pw-assurance-'+kind+'-'+randomUUID();
  // Cancellation stops active observation, never exact ownership cleanup.
  // Bound each cleanup command separately instead of inheriting the backend's
  // potentially long build timeout or an already-aborted observation signal.
  const cleanupBackend={run:(args,options={})=>backend.run(args,{...options,timeout:10000,maxBuffer:65536,signal:undefined})};
  const lease=await createAssuranceContainerLease({backend:cleanupBackend,source,name,engineId:expectedEngineId,ttlMs:120000});
  let result;
  try{
    if(JSON.stringify(await identity())!==JSON.stringify(engine))throw Error('Docker capacity identity changed before observation');
    await run(['create','--name',name,...lease.createArguments,'--pull','never','--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges','--pids-limit','16','--memory','128m','--memory-swap','128m','--cpus','0.25','--user','0:0','--restart','no',
      '--mount',`type=bind,src=${sourcePath},dst=${target},readonly,bind-recursive=disabled`,...volumeMounts,'--entrypoint',executable,image.Id,...argv]);
    const entries=JSON.parse(await run(['inspect',name]));const c=entries.length===1?entries[0]:null,h=c?.HostConfig,m=c?.Mounts;
    // Report only invariant names. Raw inspect payloads can disclose an
    // operator's filesystem layout and are never needed to identify which
    // fail-closed isolation check disagreed with the selected Docker engine.
    const checks=[
      ['image',c?.Image===image.Id],['entrypoint',c?.Path===executable],['arguments',JSON.stringify(c?.Args)===JSON.stringify(argv)],
      ['user',c?.Config?.User==='0:0'],['ownership',c?.Config?.Labels?.['dev.worlds.assurance-lease']===lease.id],
      ['network',h?.NetworkMode==='none'],['rootfs',h?.ReadonlyRootfs===true],['memory-limit',h?.Memory===134217728],['swap-limit',h?.MemorySwap===134217728||(h?.MemorySwap===-1&&noSwapGuest())],
      ['cpu',h?.NanoCpus===250000000],['pids',h?.PidsLimit===16],['privilege',h?.Privileged===false],['restart',h?.RestartPolicy?.Name==='no'],
      ['capabilities',h?.CapDrop?.includes('ALL')===true&&!h?.CapAdd?.length],['security',h?.SecurityOpt?.includes('no-new-privileges')===true],
      ['mount-count',Array.isArray(m)&&m.length===1+volumePaths.length&&Array.isArray(h?.Mounts)&&h.Mounts.length===1+volumePaths.length],
      ['storage-bind',Array.isArray(m)&&m.some(v=>v.Type==='bind'&&v.Source===sourcePath&&v.Destination===target&&v.RW===false)
        &&Array.isArray(h?.Mounts)&&h.Mounts.some(v=>v.Type==='bind'&&v.Source===sourcePath&&v.Target===target&&v.ReadOnly===true&&v.BindOptions?.NonRecursive===true)],
      ['image-volumes',Array.isArray(m)&&Array.isArray(h?.Mounts)&&volumePaths.every(p=>m.some(v=>v.Type==='tmpfs'&&v.Destination===p&&v.RW===false)
        &&h.Mounts.some(v=>v.Type==='tmpfs'&&v.Target===p&&v.ReadOnly===true&&v.TmpfsOptions?.SizeBytes===4096&&(v.TmpfsOptions?.Mode??0)===0))],
    ];
    const mismatches=checks.filter(([,passed])=>!passed).map(([name])=>name);
    if(mismatches.length){
      const swapDetail=mismatches.includes('swap-limit')&&Number.isSafeInteger(h?.MemorySwap)?` (reported ${h.MemorySwap})`:'';
      throw Error(`Capacity observer isolation differs from requested limits: ${mismatches.join(', ')}${swapDetail}`);
    }
    const output=await run(['start','--attach',name],{maxBuffer:16384});
    const terminal=JSON.parse(await run(['inspect',name]))[0];
    if(terminal?.State?.Running!==false||terminal.State.ExitCode!==0||terminal.State.OOMKilled||terminal.Image!==image.Id)throw Error('Capacity observer did not terminate successfully');
    if(h?.MemorySwap===-1&&!noSwapGuest())throw Error('Guest no-swap invariant changed during capacity observation');
    if(JSON.stringify(await identity())!==JSON.stringify(engine))throw Error('Docker capacity identity changed during observation');
    result={...engine,output,probeImageId:image.Id,observedAt:new Date().toISOString()};
  }finally{await lease.close();}
  return Object.freeze({...result,cleanupVerified:true});
}
