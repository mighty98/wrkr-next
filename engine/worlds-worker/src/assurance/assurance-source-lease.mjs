import {registerAssuranceResource} from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {hostname} from 'node:os';
import {randomUUID} from 'node:crypto';
import {atomicWrite} from '@thewrkr/worlds-store/core/persistence';
import {processOwnerIdentity} from '@thewrkr/worlds-worker/process/process-owner';

const active=new Set();
const idPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const terminalHistoryLimit=128, journalRecordMaxBytes=64*1024;
const marker='.worlds-source-owner.json';

/** A source archive is private transient state, not a reusable runtime image.
 * Journal its ownership before allocation so a dead worker can be reclaimed. */
export async function createAssuranceSourceLease({cacheDirectory,revision}) {
  if(!path.isAbsolute(cacheDirectory??'')||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision??''))throw new Error('Invalid source staging identity');
  await fs.mkdir(cacheDirectory,{recursive:true,mode:0o700});
  if(!(await fs.lstat(cacheDirectory)).isDirectory())throw new Error('Source cache must be a real directory');
  await recoverAssuranceSourceLeases({cacheDirectory});
  const journal=path.join(cacheDirectory,'assurance-source-leases');
  await fs.mkdir(journal,{recursive:true,mode:0o700});
  const id=randomUUID(),directory=path.join(cacheDirectory,'assurance-source-'+id),file=path.join(journal,id+'.json');
  let record={kind:'WorldsAssuranceSourceLease',version:1,id,ownerPid:process.pid,ownerHost:hostname(),ownerIdentity:await processOwnerIdentity(process.pid),revision,status:'allocating',startedAt:new Date().toISOString()};
  active.add(id);try{atomicWrite(file,record);registerAssuranceResource({kind:"source",recordFile:file,id});}catch(error){active.delete(id);throw error;}
  let allocated=false,closing;
  const close=()=>closing??=(async()=>{
    try{await removeOwned(cacheDirectory,record);record={...record,status:'closed',closedAt:new Date().toISOString()};}
    catch(error){record={...record,status:'cleanup-failed'};throw Object.assign(new Error('Source staging cleanup could not be confirmed',{cause:error}),{code:'CLEANUP_UNCONFIRMED'});}
    finally{active.delete(id);atomicWrite(file,record);}
    await retireAssuranceSourceLeaseJournals({cacheDirectory});
  })();
  try{
    await fs.mkdir(directory,{mode:0o700});allocated=true;
    atomicWrite(path.join(directory,marker),{id,revision});
    record={...record,status:'active'};atomicWrite(file,record);
    return Object.freeze({id,directory,close});
  }catch(error){
    if(allocated)await close();
    else{active.delete(id);atomicWrite(file,{...record,status:'allocation-failed'});await retireAssuranceSourceLeaseJournals({cacheDirectory});}
    throw error;
  }
}

async function realDirectory(directory,{missing=false}={}) {
  let info;try{info=await fs.lstat(directory);}catch(error){if(missing&&error.code==='ENOENT')return false;throw error;}
  if(!info.isDirectory()||info.isSymbolicLink())throw new Error('Source journal directory must be real');
  return true;
}
function leasePaths(file,id) {
  if(!idPattern.test(id??'')||!path.isAbsolute(file??'')||path.resolve(file)!==file||path.basename(file)!==id+'.json'||path.basename(path.dirname(file))!=='assurance-source-leases')throw new Error('Source scope identity mismatch');
  const journal=path.dirname(file),cacheDirectory=path.dirname(journal);
  return {journal,cacheDirectory,directory:path.join(cacheDirectory,'assurance-source-'+id)};
}
async function absent(directory) {
  try{await fs.lstat(directory);return false;}catch(error){if(error.code==='ENOENT')return true;throw error;}
}
async function readLeaseRecord(file,id) {
  let handle;try{handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);}catch(error){if(error.code==='ENOENT')return null;throw error;}
  try{
    const info=await handle.stat();if(!info.isFile()||info.size>journalRecordMaxBytes)throw new Error('Invalid source journal file');
    const buffer=Buffer.alloc(journalRecordMaxBytes+1);let size=0;
    while(size<buffer.length){const next=await handle.read(buffer,size,buffer.length-size,size);if(!next.bytesRead)break;size+=next.bytesRead;}
    if(size>journalRecordMaxBytes)throw new Error('Source journal byte limit exceeded');
    const record=JSON.parse(buffer.subarray(0,size).toString('utf8'));
    if(record.kind!=='WorldsAssuranceSourceLease'||record.version!==1||record.id!==id||!idPattern.test(id)||!Number.isSafeInteger(record.ownerPid)||record.ownerPid<1||typeof record.ownerHost!=='string'||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.revision??'')||!['allocating','active','closed','cleanup-failed','allocation-failed'].includes(record.status)||typeof record.startedAt!=='string'||!Number.isFinite(Date.parse(record.startedAt)))throw new Error('Invalid retained source staging ownership');
    return {record,info};
  }finally{await handle.close();}
}
async function* journalRecords(cacheDirectory) {
  if(!path.isAbsolute(cacheDirectory??''))throw new Error('Invalid source cache directory');
  if(!await realDirectory(cacheDirectory,{missing:true}))return;
  const journal=path.join(cacheDirectory,'assurance-source-leases');if(!await realDirectory(journal,{missing:true}))return;
  const entries=await fs.opendir(journal);
  for await(const entry of entries){
    if(!entry.name.endsWith('.json'))continue;
    const id=entry.name.slice(0,-5);if(!idPattern.test(id))continue;
    const file=path.join(journal,entry.name),item=await readLeaseRecord(file,id);if(item)yield {file,...item};
  }
}
/** Retire terminal metadata only. An existing path, including a symlink, is never
 * garbage. The authenticated request scope may later recheck a retired UUID by
 * exact path and absence, without treating a missing receipt as payload proof.
 * Streaming keeps legacy oversized terminal histories reclaimable with O(128)
 * candidate metadata; active/incomplete journals are not a retention quota. */
export async function retireAssuranceSourceLeaseJournals({cacheDirectory}) {
  const retained=[];let retired=0;
  const remove=async item=>{
    const {directory}=leasePaths(item.file,item.id);
    if(!await absent(directory))return;
    let current;try{current=await fs.lstat(item.file);}catch(error){if(error.code==='ENOENT')return;throw error;}
    if(!current.isFile()||current.isSymbolicLink()||current.dev!==item.dev||current.ino!==item.ino)throw new Error('Source journal retirement identity changed');
    // All writers replace journals atomically. Do not remove a new incarnation.
    if(!await absent(directory))return;
    try{await fs.unlink(item.file);retired++;}catch(error){if(error.code!=='ENOENT')throw error;}
  };
  for await(const {file,record,info} of journalRecords(cacheDirectory)){
    if(!['closed','allocation-failed'].includes(record.status)||active.has(record.id)||!await absent(path.join(cacheDirectory,'assurance-source-'+record.id)))continue;
    retained.push({file,id:record.id,dev:info.dev,ino:info.ino,time:Date.parse(record.closedAt??record.startedAt)});
    retained.sort((a,b)=>(Number.isFinite(b.time)?b.time:0)-(Number.isFinite(a.time)?a.time:0)||a.id.localeCompare(b.id));
    if(retained.length>terminalHistoryLimit)await remove(retained.pop());
  }
  return {retired,retainedTerminal:retained.length};
}
export async function recoverAssuranceSourceLeases({cacheDirectory}) {
  const recovered=[];
  for await(const {file,record} of journalRecords(cacheDirectory)){
    if(['closed','allocation-failed'].includes(record.status)||active.has(record.id)||record.ownerHost!==hostname())continue;
    let alive=true;try{process.kill(record.ownerPid,0);}catch(error){if(error.code==='ESRCH')alive=false;else if(error.code!=='EPERM')throw error;}
    if(alive&&typeof record.ownerIdentity==='string'){
      const current=await processOwnerIdentity(record.ownerPid);
      if(current!==null&&current!==record.ownerIdentity)alive=false;
    }
    // Age alone is not authority to delete another live worker's input.
    if(alive)continue;
    await removeOwned(cacheDirectory,record);
    atomicWrite(file,{...record,status:'closed',recovered:true,closedAt:new Date().toISOString()});recovered.push(record.id);
  }
  await retireAssuranceSourceLeaseJournals({cacheDirectory});
  return recovered;
}

async function removeOwned(cacheDirectory,record) {
  const directory=path.join(cacheDirectory,'assurance-source-'+record.id);
  let stat;try{stat=await fs.lstat(directory);}catch(error){if(error.code==='ENOENT')return;throw error;}
  if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Source staging ownership path changed');
  let owner;
  try{
    const ownerFile=path.join(directory,marker),ownerStat=await fs.lstat(ownerFile);
    if(!ownerStat.isFile()||ownerStat.isSymbolicLink())throw new Error('Source staging ownership marker changed');
    owner=JSON.parse(await fs.readFile(ownerFile,'utf8'));
  }catch(error){
    if(error.code!=='ENOENT')throw error;
    // Another recovery process may already have removed this exact UUID.
    let entries;try{entries=await fs.readdir(directory);}catch(missing){if(missing.code==='ENOENT')return;throw missing;}
    if(!['allocating','cleanup-failed'].includes(record.status)){
      // Successful cleanup removes the marker only after every payload entry.
      // A concurrent observer may finish that final empty-directory removal;
      // missing ownership never authorizes deleting any remaining contents.
      if(entries.length!==0)throw error;
      try{await fs.rmdir(directory);}catch(missing){if(missing.code!=='ENOENT')throw missing;}return;
    }
    // atomicWrite can be interrupted after creating the marker's temporary
    // file. The allocating journal authorizes only this reserved filename;
    // customer source has not yet been exposed to the caller at this phase.
    for(const entry of entries){
      if(!/^\.worlds-source-owner\.json\.[a-f0-9-]{36}\.tmp$/.test(entry))throw error;
      const temporary=path.join(directory,entry);let temporaryStat;
      try{temporaryStat=await fs.lstat(temporary);}catch(missing){if(missing.code==='ENOENT')continue;throw missing;}
      if(!temporaryStat.isFile()||temporaryStat.isSymbolicLink())throw new Error('Source staging temporary ownership marker changed');
      await fs.rm(temporary,{force:true});
    }
    try{await fs.rmdir(directory);}catch(missing){if(missing.code!=='ENOENT')throw missing;}return;
  }
  if(owner.id!==record.id||owner.revision!==record.revision)throw new Error('Source staging ownership marker mismatch');
  // Keep ownership visible for the entire potentially slow payload removal.
  // Concurrent recoverers can remove the same children idempotently; neither
  // erases the marker while payload owned by this UUID remains.
  let entries;try{entries=await fs.readdir(directory);}catch(error){if(error.code==='ENOENT')return;throw error;}
  for(const entry of entries){if(entry!==marker)await fs.rm(path.join(directory,entry),{recursive:true,force:true});}
  await fs.rm(path.join(directory,marker),{force:true});
  try{await fs.rmdir(directory);}catch(error){if(error.code!=='ENOENT')throw error;}

}

export async function recoverAssuranceSourceLeaseFile({file,id}) {
 const {journal,cacheDirectory,directory}=leasePaths(file,id);
 await realDirectory(cacheDirectory);await realDirectory(journal);
 const item=await readLeaseRecord(file,id);
 if(!item){if(!await absent(directory))throw new Error('Retired source lease directory remains');return {verified:true,id,retired:true};}
 const {record}=item;
 if(['closed','allocation-failed'].includes(record.status)){
   if(!await absent(directory))throw new Error('Terminal source lease directory remains');
 }else{await removeOwned(cacheDirectory,record);atomicWrite(file,{...record,status:'closed',recovered:true,closedAt:new Date().toISOString()});}
 await retireAssuranceSourceLeaseJournals({cacheDirectory});
 return {verified:true,id};
}
