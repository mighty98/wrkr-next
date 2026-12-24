import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {rm,mkdtemp,mkdir,writeFile,open} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {isAbsolute,dirname,join} from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {GIT_BYTE_EXACT,GIT_LONG_PATHS} from '@thewrkr/worlds-core/core/host-platform';
export const DEFAULT_SOURCE_ARCHIVE_MAX_BYTES=1024**3;
const runGit=promisify(execFile);
/** Stream pinned Git bytes into a new owned file; return only after writer/streams settle. */
export async function archivePinnedSource({source,revision,file,paths,maxBytes=DEFAULT_SOURCE_ARCHIVE_MAX_BYTES,signal,timeoutMs=120000,physicalFence}){
 if(!isAbsolute(source)||!isAbsolute(file)||!/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(revision??'')||!Number.isSafeInteger(maxBytes)||maxBytes<1||!Number.isSafeInteger(timeoutMs)||timeoutMs<1)throw new Error('Invalid source archive bounds or identity');
 if(physicalFence!==undefined&&typeof physicalFence.withAdmissionAsync!=='function')throw new Error('Source archive physical fence must support async admission');
 const archive=async()=>{signal?.throwIfAborted();
 if(paths!==undefined&&(!Array.isArray(paths)||!paths.length||paths.some(value=>typeof value!=='string'||!value||value.includes('\0')||isAbsolute(value)||value.split('/').includes('..'))))throw new Error('Invalid source archive paths');
 // `git archive` has no pathspec-file input. Large monorepos can exceed the
 // operating system argument-vector limit before Git starts. Falling back to
 // the complete pinned tree preserves correctness; path pruning is only an
 // optimization and must never become an admission blocker.
 const selectedPaths=paths?[...new Set(paths)].sort():null;
 const explicitPathSelection=!!selectedPaths&&Buffer.byteLength(selectedPaths.join('\0'))<=64*1024;
 // Source execution requires Git blob bytes, not an export transformed by
 // export-ignore/export-subst. An owned object view overrides only these
 // archive attributes without touching the customer's Git metadata.
 const view=await mkdtemp(join(dirname(file),'.source-object-view-'));
 try {
 const repository=join(view,'repository.git');
 // Cloning refs can omit a fetched, detached or shallow comparison commit.
 // Read the source's actual object database without copying refs or changing
 // its metadata. The owned view still controls archive attributes completely.
 const objectFormat=(await runGit('git',[...GIT_LONG_PATHS,'-C',source,'rev-parse','--show-object-format'],{signal,timeout:timeoutMs,maxBuffer:1024})).stdout.trim();
 if(!['sha1','sha256'].includes(objectFormat))throw new Error('Unsupported source Git object format');
 const objectDirectory=(await runGit('git',[...GIT_LONG_PATHS,'-C',source,'rev-parse','--path-format=absolute','--git-path','objects'],{signal,timeout:timeoutMs,maxBuffer:16384})).stdout.trimEnd();
 if(!isAbsolute(objectDirectory)||/[\0\r\n]/u.test(objectDirectory))throw new Error('Invalid source Git object directory');
 await runGit('git',[...GIT_LONG_PATHS,'init','--quiet','--bare',`--object-format=${objectFormat}`,repository],{signal,timeout:timeoutMs,maxBuffer:1024*1024});
 await writeFile(join(repository,'objects','info','alternates'),objectDirectory+'\n',{mode:0o600});
 await runGit('git',[...GIT_LONG_PATHS,'--git-dir',repository,'cat-file','-e',revision+'^{commit}'],{signal,timeout:timeoutMs,maxBuffer:1024});
 await mkdir(join(repository,'info'),{recursive:true});
 await writeFile(join(repository,'info','attributes'),'* -export-ignore -export-subst -text\n',{mode:0o600});
 // -text and the byte-exact config keep a host core.autocrlf (Git for Windows
 // defaults it on) from rewriting committed LF blobs to CRLF in the tar.
 const archiveArgs=[...GIT_BYTE_EXACT,...GIT_LONG_PATHS,'--literal-pathspecs','--git-dir',repository,'archive','--format=tar',revision];if(explicitPathSelection)archiveArgs.push('--',...selectedPaths);
 // Exclusive creation happens before any writer starts. Only a file this call
 // created may be removed on failure; a pre-existing file is never touched.
 const handle=await open(file,'wx',0o600);let completed=false;
 try{
 const child=spawn('git',archiveArgs,{stdio:['ignore','pipe','pipe']});
 let bytes=0,stderr='',failure,killTimer;
 const hash=createHash('sha256'),output=handle.createWriteStream();
 const stop=error=>{failure??=error;child.kill('SIGTERM');killTimer??=setTimeout(()=>child.kill('SIGKILL'),3000);};
 const closed=new Promise(resolve=>{child.once('error',error=>{failure??=error;});child.once('close',(code,signal)=>resolve({code,signal}));});
 child.stderr.on('data',chunk=>{stderr=(stderr+chunk.toString()).slice(-4096);});
 const bounded=new Transform({transform(chunk,encoding,callback){if(chunk.length>maxBytes-bytes){callback(Object.assign(new Error('Source archive byte ceiling exceeded'),{code:'SOURCE_ARCHIVE_FULL'}));return;}bytes+=chunk.length;hash.update(chunk);callback(null,chunk);}});
 const controller=new AbortController(),abort=()=>{const error=signal.reason??new Error('Source archive aborted');stop(error);controller.abort(error);};
 signal?.addEventListener('abort',abort,{once:true});
 const timer=setTimeout(()=>{const error=new Error('Source archive deadline exceeded');stop(error);controller.abort(error);},timeoutMs);
 try{
  if(signal?.aborted)abort();
  try{await pipeline(child.stdout,bounded,output,{signal:controller.signal});}catch(error){stop(error);}
  const result=await closed;
  if(failure)throw failure;
  if(result.code!==0)throw new Error('Source archive writer failed: '+stderr);
  completed=true;return {bytes,digest:'sha256:'+hash.digest('hex'),maxBytes,writerExited:true,sourcePolicy:'exact-git-blobs-v2',pathSelection:explicitPathSelection?'explicit':'complete-tree-fallback'};
 }finally{clearTimeout(timer);clearTimeout(killTimer);signal?.removeEventListener('abort',abort);}
 }finally{if(!completed){await handle.close().catch(()=>{});await rm(file,{force:true});}}
 }finally{await rm(view,{recursive:true,force:true});}}
 if(physicalFence)return (await physicalFence.withAdmissionAsync({writer:'source-archive',maximumWriteBytes:maxBytes},archive)).result;
 return archive();
}
