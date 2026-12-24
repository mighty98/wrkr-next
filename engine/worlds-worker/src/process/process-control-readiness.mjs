import {assuranceDigest} from '@thewrkr/worlds-contracts/assurance-json';
import {buildProcessControlShim} from '@thewrkr/worlds-worker/process/process-control-shim';
import {buildProcessControlAgent,buildProcessControlStartupHook} from '@thewrkr/worlds-worker/process/process-control-agent';
import {buildDotnetProcessGuest} from '@thewrkr/worlds-worker/dotnet/dotnet-process-guest';
import {requireProcessControlGuests} from '@thewrkr/worlds-contracts/process-control-readiness';
const builders={shim:buildProcessControlShim,jvm:buildProcessControlAgent,dotnet:buildProcessControlStartupHook,dotnetGuid:buildDotnetProcessGuest};
/** Read-only, exact source-keyed cache inspection. No missing helper is built. */
export async function inspectProcessControlGuests(options) {
  options={...options,signal:AbortSignal.any([AbortSignal.timeout(30_000),...(options.signal?[options.signal]:[])])};
  const architecture=(await options.backend.run(['version','--format','{{.Server.Arch}}'],{signal:options.signal})).trim();
  const engineId=(await options.backend.run(['info','--format','{{.ID}}'],{signal:options.signal})).trim();
  const guests={};
  for(const [name,build] of Object.entries(builders)) {
    try {
      const guest=await build({...options,allowNetwork:false,inspectOnly:true});
      guests[name]=name==='shim'?{digest:assuranceDigest([guest.digest,guest.openssl.digest]),sourceDigest:assuranceDigest([guest.sourceDigest,guest.openssl.sourceDigest]),buildKey:assuranceDigest([guest.buildKey,guest.openssl.buildKey])}
        :{digest:guest.digest,sourceDigest:guest.sourceDigest,buildKey:`sha256:${guest.buildKey}`};
    } catch(error) {
      if(error?.code!=='PROCESS_CONTROL_GUEST_UNAVAILABLE')throw error;
      guests[name]=null;
    }
  }
  return {version:1,engineId,architecture:['amd64','arm64'].includes(architecture)?architecture:null,guests};
}
/** The capability view of the prepared guests, for capability reads only.
 * Inspecting the guests costs a few Docker calls and source digests (about 3 s
 * on an idle host, far more while builds load the engine). Resolve reads the
 * daemon's capabilities on every proof admission, so an uncached inspection
 * put admission behind the build lane and timed it out as 503s. Executions
 * never consult this view: requireInstalledProcessControls inspects the guests
 * it actually launches. The first read waits for one inspection; later reads
 * answer at once from the last inspection and, once it is older than ttlMs,
 * refresh it in the background (one refresh at a time). A failed refresh keeps
 * the last good view; with no good view the failure is returned. */
export function cachedProcessControlGuests(inspect,{ttlMs=60_000,now=()=>Date.now()}={}){
  if(typeof inspect!=='function'||!Number.isSafeInteger(ttlMs)||ttlMs<1)throw Error('Process guest capability cache needs an inspector and a positive TTL');
  let value,at=0,pending=null;
  const refresh=()=>pending??=(async()=>{try{const next=await inspect();value=next;at=now();return next;}finally{pending=null;}})();
  return async()=>{
    if(value===undefined)return await refresh();
    if(now()-at>=ttlMs)refresh().catch(()=>{});
    return value;
  };
}
/** Provisioning only. This is never called by discovery, capability reads, or
 * a customer execution. Requested helpers must all finish and be inspectable. */
export async function prepareProcessControlGuests({guests=['shim','jvm','dotnet'],...options}) {
  if(!Array.isArray(guests)||!guests.length||guests.some(name=>!['shim','jvm','dotnet'].includes(name))||new Set(guests).size!==guests.length)
    throw Error('Choose explicit process-control guest families.');
  if(!options.buildResources||!Number.isFinite(options.buildResources.cpus)||options.buildResources.cpus<=0
    ||!Number.isSafeInteger(options.buildResources.memoryMiB)||options.buildResources.memoryMiB<256)
    throw Error('Process guest provisioning needs explicit CPU and memory bounds.');
  const required=guests.flatMap(name=>name==='dotnet'?['dotnet','dotnetGuid']:[name]);
  for(const name of required)await builders[name]({...options,inspectOnly:false});
  const profile=await inspectProcessControlGuests(options);requireProcessControlGuests(profile,required);return profile;
}
export async function requireInstalledProcessControls({language,needsGuest,random=false,guid=false,...options}) {
  const required=needsGuest?['shim',...(language==='jvm'?['jvm']:[]),...(language==='dotnet'&&random?['dotnet']:[]),...(language==='dotnet'&&guid?['dotnetGuid']:[])]:[];
  if(required.length)requireProcessControlGuests(await inspectProcessControlGuests(options),required);
}
