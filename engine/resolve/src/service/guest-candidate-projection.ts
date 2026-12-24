import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {mkdir,mkdtemp,open,rm,lstat,realpath} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {syncDirectory} from '../host-platform.js';

type Scope={tenantId:string;repositoryId:string;sourceAccessRef:string;grantGeneration:number;
  baseRevision:string;patchDigest:string;revision:string;tree:string};
type Delta={kind:'WorldsCandidateGitBundleDelta';version:1;baseRevision:string;revision:string;
  tree:string;bytes:number;digest:string};
type Candidate=Scope&{operationId:string;sourceDelta:Delta};
type Chunk={kind:'WorldsCandidateDeltaChunk';version:1;operationId:string;sourceDelta:Delta;
  offset:number;bytes:string;complete:boolean};
const digest=/^sha256:[a-f0-9]{64}$/u;
const sameDelta=(a:Delta,b:Delta)=>a?.kind===b.kind&&a.version===b.version&&a.baseRevision===b.baseRevision
  &&a.revision===b.revision&&a.tree===b.tree&&a.bytes===b.bytes&&a.digest===b.digest;

/** Receive one settled guest delta into a private bounded staging file. The
 * caller supplies a durable, operator-enforced receiver storage reservation;
 * this transport cannot turn a logical byte limit into a physical disk quota. */
export async function receiveGuestCandidateProjection(input:{
  candidateRequest:unknown;candidate:Candidate;stagingDirectory:string;
  reservation:{operationId:string;maxProjectedBytes:number;maxEntries:number};
  exportChunk:(request:unknown,signal:AbortSignal)=>Promise<unknown>;
  importCandidate:(input:Scope&{bundleFile:string;bundleBytes:number;bundleDigest:string;
    maxProjectedBytes:number;maxEntries:number})=>Promise<unknown>;
}):Promise<unknown>{
  const candidate=input.candidate,delta=candidate?.sourceDelta,reservation=input.reservation;
  if(!candidate||!delta||delta.kind!=='WorldsCandidateGitBundleDelta'||delta.version!==1
    ||delta.baseRevision!==candidate.baseRevision||delta.revision!==candidate.revision||delta.tree!==candidate.tree
    ||!Number.isSafeInteger(delta.bytes)||delta.bytes<128||delta.bytes>512*1024*1024||!digest.test(delta.digest)
    ||reservation?.operationId!==candidate.operationId||!Number.isSafeInteger(reservation.maxProjectedBytes)
    ||reservation.maxProjectedBytes<8*1024*1024||reservation.maxProjectedBytes>8*1024**3
    ||reservation.maxProjectedBytes<delta.bytes||!Number.isSafeInteger(reservation.maxEntries)
    ||reservation.maxEntries<1||reservation.maxEntries>100_000
    ||typeof input.stagingDirectory!=='string'||!input.stagingDirectory.startsWith('/')
    ||typeof input.exportChunk!=='function'||typeof input.importCandidate!=='function')
    throw Error('Candidate projection has no exact settled delta and receiver reservation');
  await mkdir(input.stagingDirectory,{recursive:true,mode:0o700});
  const root=await realpath(input.stagingDirectory),info=await lstat(root);
  if(root!==resolve(input.stagingDirectory)||!info.isDirectory()||info.isSymbolicLink()||(info.mode&0o077)!==0)
    throw Error('Candidate projection staging directory is not canonical and private');
  const operationKey=createHash('sha256').update(candidate.operationId).digest('hex');
  const stage=await mkdtemp(join(root,`candidate-${operationKey}-${randomUUID()}-`)),file=join(stage,'delta.bundle');
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(Error('Candidate projection transfer deadline exceeded')),120_000);
  timer.unref();
  try{
    const handle=await open(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL,0o600);
    const hash=createHash('sha256');let offset=0;
    try{
      while(offset<delta.bytes){
        controller.signal.throwIfAborted();
        const value=await input.exportChunk({candidateRequest:input.candidateRequest,offset},controller.signal) as Chunk;
        const bytes=Buffer.from(value?.bytes??'','base64');
        if(value?.kind!=='WorldsCandidateDeltaChunk'||value.version!==1
          ||value.operationId!==candidate.operationId||value.offset!==offset
          ||!sameDelta(value.sourceDelta,delta)||bytes.length<1||bytes.length>512*1024
          ||bytes.toString('base64')!==value.bytes||offset+bytes.length>delta.bytes
          ||value.complete!==(offset+bytes.length===delta.bytes))
          throw Error('Candidate delta chunk differs from the settled guest operation');
        let written=0;while(written<bytes.length){const result=await handle.write(bytes,written,bytes.length-written,offset+written);
          if(result.bytesWritten<1)throw Error('Candidate projection write made no progress');written+=result.bytesWritten;}
        hash.update(bytes);offset+=bytes.length;
      }
      if(`sha256:${hash.digest('hex')}`!==delta.digest)throw Error('Candidate projection assembled digest differs');
      await handle.sync();
    }finally{await handle.close();}
    await syncDirectory(stage);
    return await input.importCandidate({tenantId:candidate.tenantId,repositoryId:candidate.repositoryId,
      sourceAccessRef:candidate.sourceAccessRef,grantGeneration:candidate.grantGeneration,
      baseRevision:candidate.baseRevision,patchDigest:candidate.patchDigest,
      revision:candidate.revision,tree:candidate.tree,bundleFile:file,bundleBytes:delta.bytes,
      bundleDigest:delta.digest,maxProjectedBytes:reservation.maxProjectedBytes,maxEntries:reservation.maxEntries});
  }finally{clearTimeout(timer);await rm(stage,{recursive:true,force:true});}
}
