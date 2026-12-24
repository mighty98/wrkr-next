import {createHash,randomUUID} from 'node:crypto';

const digest=value=>'sha256:'+createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * Take a kernel-namespace process snapshot without adding a debugger or an
 * agent to customer images. This is deliberately an *incomplete* native
 * observation: a snapshot proves the observed process/environment state, not
 * every syscall or transient startup effect. Callers must retain that limit
 * rather than treating this receipt as causal closure authority.
 */
export const NATIVE_OBSERVATION_ENGINE_TIMEOUT_MS=120000;
export async function observeRepositoryServiceNativeEffects({backend,name,id,source,signal}={}) {
  if(!backend?.run||typeof name!=='string'||!name||typeof id!=='string'||!id||!source?.revision||!/^[a-f0-9]{40,64}$/u.test(source.revision))throw Error('Native service observation requires an owned pinned session');
  const helper=`${name}-native-observation-${randomUUID()}`;
  // Engine operations queue behind other builds on a shared engine; the budget bounds a stuck engine, not a busy one.
  const timeout=NATIVE_OBSERVATION_ENGINE_TIMEOUT_MS;
  const program=`const fs=require('node:fs'),crypto=require('node:crypto');
const hash=value=>'sha256:'+crypto.createHash('sha256').update(value).digest('hex');
const rows=[];for(const entry of fs.readdirSync('/proc').filter(x=>/^\\d+$/.test(x)).sort((a,b)=>Number(a)-Number(b)).slice(0,256)){try{const root='/proc/'+entry,stat=fs.readFileSync(root+'/status','utf8'),ppid=/^PPid:\\s+(\\d+)$/m.exec(stat)?.[1],cmd=fs.readFileSync(root+'/cmdline'),env=fs.readFileSync(root+'/environ');rows.push({pid:Number(entry),parentPid:ppid?Number(ppid):null,commandDigest:hash(cmd),environmentDigest:hash(env)});}catch{}}process.stdout.write(JSON.stringify({kind:'WorldsNativeProcessSnapshot',version:1,processes:rows}));`;
  await backend.run(['create','--name',helper,'--pid',`container:${name}`,'--network','none','--label',`dev.worlds.assurance-service=${id}`,'--cap-drop','ALL','--security-opt','no-new-privileges','--read-only','--memory','128m','--memory-swap','128m','--cpus','0.25','--pids-limit','64','--entrypoint','node',backend.helperImage,'-e',program],{signal,timeout});
  try{
    const raw=await backend.run(['start','--attach',helper],{signal,timeout,maxBuffer:256*1024});
    const snapshot=JSON.parse(raw);
    if(snapshot?.kind!=='WorldsNativeProcessSnapshot'||snapshot.version!==1||!Array.isArray(snapshot.processes)||snapshot.processes.length<1||snapshot.processes.length>256||snapshot.processes.some(row=>!Number.isSafeInteger(row.pid)||row.pid<1||(row.parentPid!==null&&!Number.isSafeInteger(row.parentPid))||!/^sha256:[a-f0-9]{64}$/u.test(row.commandDigest??'')||!/^sha256:[a-f0-9]{64}$/u.test(row.environmentDigest??'')))throw Error('Native service snapshot is malformed');
    const body={kind:'WorldsRepositoryNativeEffectObservation',version:1,scope:'container-pid-namespace-snapshot-v1',source:{revision:source.revision},sessionId:id,processes:[...snapshot.processes].sort((a,b)=>a.pid-b.pid),completeness:'partial',limitations:['snapshot-not-syscall-trace','startup-transients-unobserved','filesystem-effects-unobserved','network-effects-unobserved']};
    return Object.freeze({...body,digest:digest(body)});
  } finally {
    try{await backend.run(['rm','-f',helper],{signal,timeout});}catch(error){if(!/No such container|not found/i.test(error?.message??''))throw error;}
  }
}
