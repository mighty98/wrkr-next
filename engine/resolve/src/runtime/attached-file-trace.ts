import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';

export interface AttachedFileTrace {
  schemaVersion: 1;
  claim: 'owned-child-attached-file-syscall-window@1';
  targetPid: number;
  targetUid: number;
  attachedAt: string;
  completedAt: string;
  raw: {body: string; bytes: number; sha256: string};
  certifies: false;
  limitations: string[];
}

export function validateAttachedFileTrace(value: unknown, targetUid: number): asserts value is AttachedFileTrace {
  const trace=value as AttachedFileTrace|undefined;
  const validTime=(time:unknown):time is string=>typeof time==='string'&&Number.isFinite(Date.parse(time))&&new Date(time).toISOString()===time;
  if(!trace||trace.schemaVersion!==1||trace.claim!=='owned-child-attached-file-syscall-window@1'||trace.certifies!==false
    ||!Number.isSafeInteger(trace.targetPid)||trace.targetPid<1||!Number.isSafeInteger(targetUid)||targetUid<1||trace.targetUid!==targetUid
    ||!validTime(trace.attachedAt)||!validTime(trace.completedAt)||trace.completedAt<trace.attachedAt
    ||typeof trace.raw?.body!=='string'||!Number.isSafeInteger(trace.raw.bytes)||trace.raw.bytes<1||trace.raw.bytes>=4*1024*1024
    ||trace.raw.bytes!==Buffer.byteLength(trace.raw.body)||trace.raw.sha256!==createHash('sha256').update(trace.raw.body).digest('hex')
    ||!Array.isArray(trace.limitations)||!trace.limitations.length||trace.limitations.some(item=>typeof item!=='string'||!item.trim())) {
    throw new Error('Attached file trace has invalid identity, window, bounded bytes or digest.');
  }
}

/** Collector-private, Linux-only observation of our own paused child. This is
 * not the complete-process normalizer: pre-attachment state is not observed. */
export async function attachOwnedFileTrace(pid: number, uid: number) {
  if(process.platform!=='linux'||process.getuid?.()!==0||!Number.isSafeInteger(pid)||pid<1
    ||!Number.isSafeInteger(uid)||uid<1)throw new Error('Attached file tracing requires a root Linux collector and an unprivileged owned child.');
  const status=await readFile(`/proc/${pid}/status`,'utf8');
  if(Number(status.match(/^PPid:\s+(\d+)/m)?.[1])!==process.pid
    ||!status.match(/^Uid:\s+(.+)$/m)?.[1]?.trim().split(/\s+/).every(value=>Number(value)===uid)
    ||Number(status.match(/^TracerPid:\s+(\d+)/m)?.[1])!==0)throw new Error('File trace target is not our untraced child with the declared identity.');
  const root=await mkdtemp('/tmp/resolve-owned-file-trace-');
  const path=join(root,'trace'),limit=4*1024*1024;
  // A kernel file-size limit bounds the raw artifact even if the target emits
  // syscalls faster than a JavaScript polling timer can inspect the file.
  const child=spawn('prlimit',[`--fsize=${limit}:${limit}`,'--','strace','-f','-qq','-ttt','-yy','-s','4096',
    '-e','trace=%file,%process','-o',path,'-p',String(pid)],{stdio:['ignore','ignore','pipe']});
  let stderr='',spawnFailure: Error|undefined;
  child.stderr.on('data',chunk=>{stderr=(stderr+String(chunk)).slice(-8192);});
  const closed=new Promise<{code:number|null;signal:string|null}>(resolve=>{
    child.once('error',error=>{spawnFailure=error;});
    child.once('close',(code,signal)=>resolve({code,signal}));
  });
  let disposed=false;
  const dispose=async()=>{
    if(disposed)return;
    disposed=true;
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    await closed;
    await rm(root,{recursive:true,force:true});
  };
  try {
    let attached=false;
    for(let attempt=0;attempt<200;attempt++){
      if(spawnFailure)throw spawnFailure;
      if(child.exitCode!==null||child.signalCode!==null)throw new Error(`File tracer exited before attachment: ${stderr}`);
      const current=await readFile(`/proc/${pid}/status`,'utf8');
      if(Number(current.match(/^TracerPid:\s+(\d+)/m)?.[1])===child.pid){attached=true;break;}
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    if(!attached)throw new Error('Kernel did not confirm owned-child file tracing.');
    const attachedAt=new Date().toISOString();
    return {dispose,finish:async():Promise<AttachedFileTrace>=>{
      let timer:ReturnType<typeof setTimeout>|undefined;
      try {
        const result=await Promise.race([closed,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('File tracer did not reach quiescence.')),5000);})]);
        if(spawnFailure||result.code!==0||result.signal)throw new Error(`File trace incomplete: ${spawnFailure?.message??stderr}`);
        const bytes=await readFile(path);
        if(!bytes.length||bytes.length>=limit)throw new Error('File trace is empty or exhausted its bounded artifact.');
        return {schemaVersion:1,claim:'owned-child-attached-file-syscall-window@1',targetPid:pid,targetUid:uid,attachedAt,
          completedAt:new Date().toISOString(),raw:{body:bytes.toString('utf8'),bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')},
          certifies:false,limitations:['Pre-attachment process state is unobserved.','File/process syscalls only; not complete syscall or source-call attribution.','Raw capture has no graph-closure or reduced-world parity authority.']};
      } finally {if(timer)clearTimeout(timer);}
    }};
  }catch(error){await dispose();throw error;}
}
