import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { GIT_BYTE_EXACT, GIT_LONG_PATHS, hostStoreName, killProcessTree, syncDirectoryAsync } from '@thewrkr/worlds-core/core/host-platform';

const hash = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const pending = new Map();
const commit = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value);
const identity = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/.test(value);
const scope = input => hostStoreName(hash(JSON.stringify([input.tenantId,input.repositoryId])).slice(7));
const authority = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === 'grantGeneration,sourceAccessRef' && identity(value.sourceAccessRef) && Number.isSafeInteger(value.grantGeneration) && value.grantGeneration >= 1;
const candidateId = value => hash(JSON.stringify([value.baseRevision,value.patchDigest,...(value.sourceAuthority === undefined ? [] : [value.sourceAuthority.sourceAccessRef,value.sourceAuthority.grantGeneration])])).slice(7);
const safePath = value => value && !/[\x00-\x1f\x7f]/.test(value) && !path.posix.isAbsolute(value) && !value.includes('\\') && value.split('/').every(part => part && part !== '..' && part !== '.' && part.toLowerCase() !== '.git');
// These are defense-in-depth process limits. A paid candidate still requires
// an operator-enforced filesystem quota and a separately reserved CandidateLease.
export const candidateMaterializationLimits = Object.freeze({operationMs:75_000,gitMs:30_000,baseBytes:480*1024*1024,baseEntries:50_000,tempBytes:1024*1024*1024,tempEntries:80_000,outputBytes:8*1024*1024});
const limitError = message => Object.assign(new Error(message),{code:'CANDIDATE_RESOURCE_LIMIT'});
async function measureTemporary(root,budget){
  const pending=[root];let bytes=0,entries=0;
  while(pending.length){
    const current=pending.pop();let names;
    try{names=await fs.readdir(current,{withFileTypes:true});}catch(error){if(error.code==='ENOENT')continue;throw error;}
    for(const name of names){
      entries++;if(entries>candidateMaterializationLimits.tempEntries)throw limitError('Candidate temporary entry limit exceeded');
      const child=path.join(current,name.name);let info;
      try{info=await fs.lstat(child);}catch(error){if(error.code==='ENOENT')continue;throw error;}
      bytes+=info.size;if(bytes>candidateMaterializationLimits.tempBytes)throw limitError('Candidate temporary byte limit exceeded');
      if(info.isDirectory())pending.push(child);
    }
  }
  budget.peakBytes=Math.max(budget.peakBytes,bytes);
  budget.peakEntries=Math.max(budget.peakEntries,entries);
}
function requireTime(budget){if(Date.now()>=budget.deadline)throw limitError('Candidate materialization deadline exceeded');}

/** PW-owned immutable candidate construction, shared by colocated source brokers.
 * Only an operator-resolved repository may be passed here; HTTP callers supply
 * identities and a bounded patch, never a filesystem path. */
export async function materializeSourceCandidate(input) {
  if (!input || !identity(input.tenantId) || !identity(input.repositoryId) || !commit(input.baseRevision) || typeof input.patch !== 'string' || !input.patch || Buffer.byteLength(input.patch) > 512 * 1024 || input.patch.includes('\0') || input.patchDigest !== hash(input.patch) || !path.isAbsolute(input.repository ?? '') || !path.isAbsolute(input.directory ?? '') || input.sourceAuthority !== undefined && (!authority(input.sourceAuthority) || input.sourceAccessRef !== undefined && input.sourceAccessRef !== input.sourceAuthority.sourceAccessRef)) throw new Error('Invalid immutable source candidate request');
  const id = candidateId(input);
  const root = path.join(input.directory,scope(input));
  const key = path.join(root,hostStoreName(id));
  if (pending.has(key)) return pending.get(key);
  const task = create(input,root,id);pending.set(key,task);
  try { return await task; } finally { pending.delete(key); }
}
async function create(input,root,id) {
  await fs.mkdir(root,{recursive:true,mode:0o700});
  const final=path.join(root,hostStoreName(id)), manifest=path.join(final,'candidate.json');
  try {const prior=JSON.parse(await fs.readFile(manifest,'utf8'));const verified=await verifyCandidate(input,final,prior,{requireAuthorityParity:true});await writeIndex(root,verified.revision,id);return verified;}catch(error){if(error.code!=='ENOENT')throw error;}
  const temporary=await fs.mkdtemp(path.join(root,'.pending-'));
  const repository=path.join(temporary,'repository');
  const startedAt=new Date().toISOString();
  const budget={deadline:Date.now()+candidateMaterializationLimits.operationMs,peakBytes:0,peakEntries:0};
  const runGit=async(cwd,args,stdin)=>{requireTime(budget);const output=await git(cwd,args,stdin,{temporary,budget});await measureTemporary(temporary,budget);return output;};
  let result, failure;
  try {
    const actual=(await runGit(input.repository,['rev-parse','--verify',`${input.baseRevision}^{commit}`])).trim();
    if(actual!==input.baseRevision)throw new Error('Authorized candidate base changed');
    const listing=await runGit(input.repository,['ls-tree','-r','-l','-z',input.baseRevision]);
    const entries=listing.split('\0').filter(Boolean);let baseBytes=0;
    if(entries.length>candidateMaterializationLimits.baseEntries)throw limitError('Candidate base tree entry limit exceeded');
    for(const entry of entries){
      const match=/^\d{6} (?:blob|commit) [a-f0-9]{40,64} +([0-9]+|-)\t[^\0]+$/u.exec(entry);
      if(!match||match[1]==='-')throw limitError('Candidate base tree has an unbounded entry');
      baseBytes+=Number(match[1]);
      if(!Number.isSafeInteger(baseBytes)||baseBytes>candidateMaterializationLimits.baseBytes)throw limitError('Candidate base tree byte limit exceeded');
    }
    await initializeCandidateRepository(input.repository,repository,runGit);
    await runGit(repository,['checkout','--detach',input.baseRevision]);
    const summary=await runGit(repository,['apply','--numstat','-z','-'],input.patch);
    const paths=summary.split('\0').filter(Boolean).map(line=>{
      const parts=line.split('\t');
      if(parts.length!==3||!safePath(parts[2])
        ||!(parts[0]==='-'&&parts[1]==='-'||/^\d+$/u.test(parts[0])&&/^\d+$/u.test(parts[1])))
        throw new Error('Candidate patch contains an unsafe or malformed path');
      return parts[2];
    });
    if(!paths.length||paths.length>128||new Set(paths).size!==paths.length)throw new Error('Candidate patch must touch a bounded unique file set');
    for(const file of paths){const entry=await runGit(repository,['ls-files','--stage','--',file]);if(entry&&!/^100(?:644|755) /.test(entry))throw new Error('Candidate patch cannot change symlinks or submodules');}
    await runGit(repository,['apply','--index','--whitespace=error-all','-'],input.patch);
    for(const file of paths){const entry=await runGit(repository,['ls-files','--stage','--',file]);if(entry&&!/^100(?:644|755) /.test(entry))throw new Error('Candidate patch cannot introduce symlinks or submodules');}
    const tree=(await runGit(repository,['write-tree'])).trim();
    const revision=(await runGit(repository,['commit-tree',tree,'-p',input.baseRevision],`Worlds immutable candidate ${input.patchDigest}\n`)).trim();
    await runGit(repository,['checkout','--detach',revision]);
    requireTime(budget);
    const record={schemaVersion:input.sourceAuthority===undefined?1:2,kind:'WorldsSourceCandidate',tenantId:input.tenantId,repositoryId:input.repositoryId,baseRevision:input.baseRevision,patchDigest:input.patchDigest,revision,tree,paths,...(input.sourceAuthority===undefined?{}:{sourceAuthority:{...input.sourceAuthority}})};
    await fs.writeFile(path.join(temporary,'candidate.json'),JSON.stringify(record),{mode:0o600,flag:'wx'});
    try{await fs.rename(temporary,final);}catch(error){if(!['EEXIST','ENOTEMPTY'].includes(error.code))throw error;const prior=await verifyCandidate(input,final,JSON.parse(await fs.readFile(manifest,'utf8')),{requireAuthorityParity:true});await writeIndex(root,prior.revision,id);result=prior;}
    await writeIndex(root,revision,id);
    result??={...record,repository:path.join(final,'repository')};
  }catch(error){failure=error;}
  let cleanupError;
  try{await fs.rm(temporary,{recursive:true,force:true});}catch(error){cleanupError=error;}
  const cleanupReceipt={kind:'WorldsCandidateCleanup',version:1,receiptId:randomUUID(),candidateId:id,baseRevision:input.baseRevision,patchDigest:input.patchDigest,startedAt,finishedAt:new Date().toISOString(),temporaryRemoved:!cleanupError,committed:Boolean(result),peakTemporaryBytes:budget.peakBytes,peakTemporaryEntries:budget.peakEntries,limits:candidateMaterializationLimits};
  await fs.mkdir(path.join(root,'cleanup-receipts'),{recursive:true,mode:0o700});
  await fs.writeFile(path.join(root,'cleanup-receipts',`${cleanupReceipt.receiptId}.json`),JSON.stringify(cleanupReceipt),{mode:0o600,flag:'wx'});
  if(cleanupError)throw Object.assign(limitError('Candidate temporary cleanup failed'),{cause:cleanupError,cleanupReceipt});
  if(failure)throw Object.assign(failure,{cleanupReceipt});
  return {...result,cleanupReceipt};
}
async function verifyCandidate(input,root,record,{requireAuthorityParity=false,allowTemporaryFolder=false}={}){
 if(![1,2].includes(record?.schemaVersion)||record.kind!=='WorldsSourceCandidate'||record.tenantId!==input.tenantId||record.repositoryId!==input.repositoryId||!commit(record.revision)||!commit(record.baseRevision)||!commit(record.tree)||(input.baseRevision!==undefined&&record.baseRevision!==input.baseRevision)||(input.patchDigest!==undefined&&record.patchDigest!==input.patchDigest)||(record.schemaVersion===2?!authority(record.sourceAuthority):record.sourceAuthority!==undefined)||(requireAuthorityParity&&(input.sourceAuthority===undefined)!==(record.schemaVersion===1))||(input.sourceAuthority!==undefined&&(input.sourceAuthority.sourceAccessRef!==record.sourceAuthority?.sourceAccessRef||input.sourceAuthority.grantGeneration!==record.sourceAuthority?.grantGeneration)))throw new Error('Candidate source identity is invalid');
 if(!allowTemporaryFolder&&path.basename(root)!==hostStoreName(candidateId(record)))throw new Error('Candidate manifest is outside its content identity');
 const repository=path.join(root,'repository');
 if((await git(repository,['rev-parse','HEAD^'])).trim()!==record.baseRevision||(await git(repository,['rev-parse','HEAD'])).trim()!==record.revision||(await git(repository,['rev-parse','HEAD^{tree}'])).trim()!==record.tree||(await git(repository,['status','--porcelain','--untracked-files=all'])).trim())throw new Error('Candidate source is no longer immutable');
 return {...record,repository};
}
export async function findSourceCandidate(input){
 if(!input||!identity(input.tenantId)||!identity(input.repositoryId)||!commit(input.revision)||!path.isAbsolute(input.directory??''))throw new Error('Invalid candidate source lookup');
 const root=path.join(input.directory,scope(input));
 try{const index=JSON.parse(await fs.readFile(path.join(root,`${input.revision}.json`),'utf8'));if(!/^[a-f0-9]{64}$/.test(index.id))throw new Error('Invalid candidate source index');const folder=path.join(root,hostStoreName(index.id));const record=JSON.parse(await fs.readFile(path.join(folder,'candidate.json'),'utf8'));if(record.revision!==input.revision)throw new Error('Candidate source revision mismatch');return await verifyCandidate(input,folder,record);}catch(error){if(error.code==='ENOENT')return null;throw error;}
}

/** Remove one exact candidate after the caller has revoked its source grant
 * and drained readers. The index disappears before the checkout, so an
 * interrupted deletion cannot make a partially removed source admissible. */
export async function retireSourceCandidate(input){
  if(!input||!identity(input.tenantId)||!identity(input.repositoryId)||!authority(input.sourceAuthority)
    ||!commit(input.baseRevision)||!/^sha256:[a-f0-9]{64}$/u.test(input.patchDigest??'')
    ||!path.isAbsolute(input.directory??''))throw new Error('Invalid candidate retirement identity');
  const root=path.join(input.directory,scope(input)),id=candidateId(input),folder=path.join(root,hostStoreName(id)),retiring=path.join(root,`.retiring-${hostStoreName(id)}`);
  try{const info=await fs.lstat(root);if(!info.isDirectory()||info.isSymbolicLink()||await fs.realpath(root)!==root)
    throw new Error('Candidate retirement root is not canonical');}
  catch(error){if(error.code==='ENOENT')return {kind:'WorldsCandidateRetirement',version:1,
    tenantId:input.tenantId,repositoryId:input.repositoryId,baseRevision:input.baseRevision,
    patchDigest:input.patchDigest,sourceAuthority:{...input.sourceAuthority},candidateId:id,removed:true};throw error;}
  let record;
  try{record=JSON.parse(await fs.readFile(path.join(folder,'candidate.json'),'utf8'));}
  catch(error){if(error.code!=='ENOENT')throw error;}
  if(!record){try{await fs.lstat(folder);throw new Error('Candidate retirement folder has no verifiable manifest');}
    catch(error){if(error.code!=='ENOENT')throw error;}}
  // A crash may persist the rename before the index unlink. Remove an index
  // pointing to this exact content identity even if only staging remains.
  if(!record){const names=await fs.readdir(root);if(names.length>100_000)throw new Error('Candidate retirement index scan exceeds bound');
    for(const name of names){if(!/^[a-f0-9]{40,64}\.json$/u.test(name))continue;
      const index=path.join(root,name),info=await fs.lstat(index);
      if(!info.isFile()||info.isSymbolicLink()||info.size>1024)throw new Error('Candidate retirement index is not bounded');
      const value=JSON.parse(await fs.readFile(index,'utf8'));if(value.id===id)await fs.rm(index);}}
  if(record){
    const verified=await verifyCandidate(input,folder,record,{requireAuthorityParity:true});
    const index=path.join(root,`${verified.revision}.json`);
    try{const value=JSON.parse(await fs.readFile(index,'utf8'));
      if(value.id!==id)throw new Error('Candidate retirement index points to a different source');
      await fs.rm(index);}
    catch(error){if(error.code!=='ENOENT')throw error;}
    await fs.rename(folder,retiring);
  }
  try{const info=await fs.lstat(retiring);if(!info.isDirectory()||info.isSymbolicLink())throw new Error('Candidate retirement staging is not a directory');
    await fs.rm(retiring,{recursive:true,force:true});}
  catch(error){if(error.code!=='ENOENT')throw error;}
  try{await syncDirectoryAsync(root)}
  catch(error){if(error.code!=='ENOENT')throw error;}
  return {kind:'WorldsCandidateRetirement',version:1,tenantId:input.tenantId,repositoryId:input.repositoryId,
    baseRevision:input.baseRevision,patchDigest:input.patchDigest,
    sourceAuthority:{...input.sourceAuthority},candidateId:id,removed:true};
}

/** Reclaim unpublished materialization staging only after the caller has
 * revoked this source scope and drained its writers. The stable candidate
 * directory and revision indexes are deliberately outside this operation. */
export async function retireAbandonedSourceCandidateStaging(input){
  if(!input||!identity(input.tenantId)||!identity(input.repositoryId)
    ||!path.isAbsolute(input.directory??''))throw new Error('Invalid candidate staging retirement scope');
  const root=path.join(input.directory,scope(input));let names;
  try{const info=await fs.lstat(root);if(!info.isDirectory()||info.isSymbolicLink()
    ||await fs.realpath(root)!==root)throw new Error('Candidate staging root is not canonical');
    names=await fs.readdir(root);}
  catch(error){if(error.code==='ENOENT')return {kind:'WorldsCandidateStagingRetirement',version:1,removed:0};throw error;}
  if(names.length>100_000)throw new Error('Candidate staging scan exceeds bound');
  let removed=0;
  for(const name of names){
    if(!/^\.(?:pending|import)-[A-Za-z0-9_-]+$/u.test(name))continue;
    const target=path.join(root,name),info=await fs.lstat(target);
    if(!info.isDirectory()||info.isSymbolicLink())throw new Error('Candidate staging entry is not a directory');
    await fs.rm(target,{recursive:true,force:true});removed++;
  }
  await syncDirectoryAsync(root);
  return {kind:'WorldsCandidateStagingRetirement',version:1,removed};
}

/** Import a guest-produced, exact-commit delta into operator-owned candidate
 * storage. The caller must reserve the projected storage budget before calling;
 * this function enforces the supplied logical bound but does not create a
 * kernel filesystem quota. It never accepts a source path from an HTTP caller. */
export async function importSourceCandidateDelta(input){
  if(!input||!identity(input.tenantId)||!identity(input.repositoryId)||!authority(input.sourceAuthority)
    ||![input.baseRevision,input.revision,input.tree].every(commit)||!/^sha256:[a-f0-9]{64}$/u.test(input.patchDigest??'')
    ||!/^sha256:[a-f0-9]{64}$/u.test(input.bundleDigest??'')||!path.isAbsolute(input.repository??'')
    ||!path.isAbsolute(input.directory??'')||!path.isAbsolute(input.bundleFile??'')
    ||!Number.isSafeInteger(input.bundleBytes)||input.bundleBytes<128||input.bundleBytes>512*1024*1024
    ||!Number.isSafeInteger(input.maxProjectedBytes)||input.maxProjectedBytes<8*1024*1024||input.maxProjectedBytes>8*1024**3
    ||!Number.isSafeInteger(input.maxEntries)||input.maxEntries<1||input.maxEntries>100_000)
    throw new Error('Invalid bounded candidate delta import');
  const sourceInfo=await fs.lstat(input.bundleFile);
  if(!sourceInfo.isFile()||sourceInfo.isSymbolicLink()||sourceInfo.size!==input.bundleBytes)
    throw new Error('Candidate delta bundle file differs from settled export');
  const fileHash=createHash('sha256'),handle=await fs.open(input.bundleFile,'r');
  try{const buffer=Buffer.alloc(1024*1024);for(;;){const {bytesRead}=await handle.read(buffer,0,buffer.length,null);if(!bytesRead)break;fileHash.update(buffer.subarray(0,bytesRead));}}
  finally{await handle.close();}
  if(`sha256:${fileHash.digest('hex')}`!==input.bundleDigest)throw new Error('Candidate delta bundle digest differs');
  const id=candidateId(input),root=path.join(input.directory,scope(input)),final=path.join(root,hostStoreName(id));
  await fs.mkdir(root,{recursive:true,mode:0o700});
  try{
    const prior=JSON.parse(await fs.readFile(path.join(final,'candidate.json'),'utf8'));
    const verified=await verifyCandidate(input,final,prior,{requireAuthorityParity:true});
    if(verified.revision!==input.revision||verified.tree!==input.tree)throw new Error('Existing candidate differs from guest delta');
    await writeIndex(root,verified.revision,id);return verified;
  }catch(error){if(error.code!=='ENOENT')throw error;}
  const temporary=await fs.mkdtemp(path.join(root,'.import-')),repository=path.join(temporary,'repository');
  let published=false;
  try{
    const deadline=Date.now()+120_000,run=(cwd,args)=>gitImport(cwd,args,deadline);
    if((await run(input.repository,['rev-parse','--verify',`${input.baseRevision}^{commit}`])).trim()!==input.baseRevision)
      throw new Error('Candidate delta prerequisite base differs from granted source');
    await initializeCandidateRepository(input.repository,repository,run);
    await run(repository,['bundle','verify',input.bundleFile]);
    await run(repository,['fetch','--no-tags',input.bundleFile,'HEAD']);
    if((await run(repository,['rev-parse','FETCH_HEAD'])).trim()!==input.revision
      ||(await run(repository,['rev-parse','FETCH_HEAD^'])).trim()!==input.baseRevision
      ||(await run(repository,['rev-parse','FETCH_HEAD^{tree}'])).trim()!==input.tree)
      throw new Error('Candidate delta does not reconstruct the exact guest commit and tree');
    const listing=await run(repository,['ls-tree','-r','-l','-z',input.revision]);
    const entries=listing.split('\0').filter(Boolean);let logicalBytes=0;
    if(entries.length>input.maxEntries)throw limitError('Candidate projection entry budget exceeded');
    for(const entry of entries){const match=/^\d{6} (?:blob|commit) [a-f0-9]{40,64} +([0-9]+|-)\t[^\0]+$/u.exec(entry);
      if(!match||match[1]==='-')throw limitError('Candidate projection contains an unbounded tree entry');
      logicalBytes+=Number(match[1]);if(!Number.isSafeInteger(logicalBytes)
        ||logicalBytes+entries.length*8192+input.bundleBytes*2>input.maxProjectedBytes)
        throw limitError('Candidate projection exceeds its reserved byte budget');}
    const changed=(await run(repository,['diff','--name-only','-z',input.baseRevision,input.revision])).split('\0').filter(Boolean);
    if(!changed.length||changed.length>128||changed.some(name=>!safePath(name)))
      throw new Error('Candidate delta changed path set is invalid');
    await run(repository,['checkout','--detach',input.revision]);
    const record={schemaVersion:2,kind:'WorldsSourceCandidate',tenantId:input.tenantId,
      repositoryId:input.repositoryId,baseRevision:input.baseRevision,patchDigest:input.patchDigest,
      revision:input.revision,tree:input.tree,paths:changed,sourceAuthority:{...input.sourceAuthority}};
    await fs.writeFile(path.join(temporary,'candidate.json'),JSON.stringify(record),{flag:'wx',mode:0o600});
    const verified=await verifyCandidate(input,temporary,record,{requireAuthorityParity:true,allowTemporaryFolder:true});
    if(verified.revision!==input.revision||verified.tree!==input.tree)throw new Error('Imported candidate changed');
    // The receiver's final allocation check runs after import. Enforce the
    // same physical hold while the candidate is still unpublished, so a
    // rejected import can never be discovered through its revision index.
    await requireProjectedAllocation(temporary,input.maxProjectedBytes,input.maxEntries);
    try{await fs.rename(temporary,final);published=true;}
    catch(error){if(!['EEXIST','ENOTEMPTY'].includes(error.code))throw error;
      const prior=await verifyCandidate(input,final,JSON.parse(await fs.readFile(path.join(final,'candidate.json'),'utf8')),{requireAuthorityParity:true});
      if(prior.revision!==input.revision||prior.tree!==input.tree)throw new Error('Concurrent candidate import differs');}
    await writeIndex(root,input.revision,id);
    return findSourceCandidate({tenantId:input.tenantId,repositoryId:input.repositoryId,revision:input.revision,directory:input.directory});
  }finally{if(!published)await fs.rm(temporary,{recursive:true,force:true});}
}

async function requireProjectedAllocation(root,maxBytes,maxEntries){
  const pending=[root];let allocatedBytes=0,entries=0;
  while(pending.length){
    const current=pending.pop(),info=await fs.lstat(current);
    entries++;
    if(entries>maxEntries+128)throw limitError('Candidate projection physical entry allocation exceeds its hold');
    allocatedBytes+=info.blocks*512;
    if(!Number.isSafeInteger(allocatedBytes)||allocatedBytes>maxBytes)
      throw limitError('Candidate projection physical byte allocation exceeds its hold');
    if(info.isDirectory())for(const name of await fs.readdir(current))pending.push(path.join(current,name));
  }
}

/** Git clone enumerates all source refs even with --shared. Large repositories
 * can spend their entire paid deadline on that scan. A new empty repository
 * with an exact, operator-resolved object alternate reads the same immutable
 * base objects without copying or enumerating unrelated history. */
async function initializeCandidateRepository(source,repository,run){
  const objectPath=(await run(source,['rev-parse','--git-path','objects'])).trim();
  const objects=await fs.realpath(path.isAbsolute(objectPath)?objectPath:path.resolve(source,objectPath));
  if(/[\r\n]/u.test(objects)||!(await fs.stat(objects)).isDirectory())
    throw new Error('Candidate source object store is not a canonical directory');
  await fs.mkdir(repository,{mode:0o700});
  await run(repository,['init','-q','--template=']);
  // Later readers (intake, rebinding) run plain `git -C`; persist long paths.
  if(GIT_LONG_PATHS.length)await run(repository,['config','core.longpaths','true']);
  await fs.writeFile(path.join(repository,'.git','objects','info','alternates'),`${objects}\n`,{mode:0o600,flag:'wx'});
}

function gitImport(cwd,args,deadline){return new Promise((resolve,reject)=>{
  const child=spawn('git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','fetch.fsckObjects=true',...GIT_LONG_PATHS,...args],
    {cwd,detached:true,env:{...gitEnvironment(),GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'file',
      GIT_PROTOCOL_FROM_USER:'0',GIT_LFS_SKIP_SMUDGE:'1'},stdio:['ignore','pipe','pipe']});
  const output=[],errors=[];let bytes=0,failed,closed=false;
  const kill=error=>{if(failed||closed)return;failed=error;try{killProcessTree(child.pid);}catch{child.kill('SIGKILL');}};
  const timer=setTimeout(()=>kill(limitError(`Candidate delta git ${args[0]} deadline exceeded`)),Math.max(1,deadline-Date.now()));
  for(const [stream,list] of [[child.stdout,output],[child.stderr,errors]])stream.on('data',chunk=>{
    bytes+=chunk.length;if(bytes>32*1024*1024)kill(limitError('Candidate delta Git output exceeds bound'));else list.push(chunk)});
  child.on('error',error=>{failed??=error});
  child.on('close',code=>{closed=true;clearTimeout(timer);if(failed)reject(failed);
    else if(code===0)resolve(Buffer.concat(output).toString());
    else reject(new Error(`Candidate delta git ${args[0]} failed: ${Buffer.concat(errors).toString().slice(-2048)}`));});
})}
function git(cwd,args,input,{temporary,budget}={}){return new Promise((resolve,reject)=>{
  const child=spawn('git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...GIT_BYTE_EXACT,...GIT_LONG_PATHS,...args],{cwd,detached:true,env:{...gitEnvironment(),GIT_AUTHOR_NAME:'Worlds',GIT_AUTHOR_EMAIL:'worlds@localhost',GIT_COMMITTER_NAME:'Worlds',GIT_COMMITTER_EMAIL:'worlds@localhost',GIT_AUTHOR_DATE:'2000-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2000-01-01T00:00:00Z',GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'file',GIT_PROTOCOL_FROM_USER:'0',GIT_LFS_SKIP_SMUDGE:'1'},stdio:['pipe','pipe','pipe']});
  const out=[],err=[];let bytes=0,failed,closed=false,scanPromise;
  const kill=error=>{if(failed||closed)return;failed=error;try{killProcessTree(child.pid);}catch{child.kill('SIGKILL');}};
  const maxMs=Math.max(1,Math.min(candidateMaterializationLimits.gitMs,budget?budget.deadline-Date.now():candidateMaterializationLimits.gitMs));
  const timer=setTimeout(()=>kill(limitError(`Candidate git ${args[0]} deadline exceeded`)),maxMs);
  const interval=temporary&&budget?setInterval(()=>{if(scanPromise||closed)return;scanPromise=(async()=>{try{requireTime(budget);await measureTemporary(temporary,budget);}catch(error){kill(error);}finally{scanPromise=undefined;}})();},100):undefined;
  for(const [stream,list] of [[child.stdout,out],[child.stderr,err]])stream.on('data',chunk=>{bytes+=chunk.length;if(bytes>candidateMaterializationLimits.outputBytes)kill(limitError('Candidate git output limit exceeded'));else list.push(chunk)});
  child.on('error',error=>{failed??=error;});
  child.on('close',async code=>{closed=true;clearTimeout(timer);if(interval)clearInterval(interval);if(scanPromise)await scanPromise;if(failed)reject(failed);else if(code===0)resolve(Buffer.concat(out).toString());else reject(new Error(`Candidate git ${args[0]} failed: ${Buffer.concat(err).toString().slice(-2048)}`));});
  child.stdin.on('error',()=>{});child.stdin.end(input);
});}

async function writeIndex(root,revision,id){const temporary=path.join(root,`.index-${randomUUID()}`);try{await fs.writeFile(temporary,JSON.stringify({id}),{mode:0o600,flag:'wx'});await fs.rename(temporary,path.join(root,`${revision}.json`));}finally{await fs.rm(temporary,{force:true});}}

function gitEnvironment(){const environment={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};for(const key of Object.keys(environment))if(['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_ALTERNATE_OBJECT_DIRECTORIES','GIT_COMMON_DIR','GIT_CONFIG','GIT_CONFIG_COUNT','GIT_CONFIG_PARAMETERS','GIT_CONFIG_SYSTEM','GIT_SSH','GIT_SSH_COMMAND','GIT_ASKPASS','GIT_ALLOW_PROTOCOL','GIT_PROTOCOL_FROM_USER','GIT_TEMPLATE_DIR','GIT_EXEC_PATH'].includes(key)||/^GIT_CONFIG_(KEY|VALUE)_/.test(key)||/^GIT_TRACE/.test(key))delete environment[key];return environment;}
