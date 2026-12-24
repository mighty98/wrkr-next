import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {lstatIdentity,sameFileIdentity} from './file-identity.mjs';
const busy=error=>error?.errcode===5||error?.errcode===6||/database is (?:locked|busy)/i.test(error?.message??'');
// Exact (bigint-read) device/inode, so a 64-bit NTFS file ID never rounds.
function regular(file){const info=lstatIdentity(file);if(!info.stat.isFile()||info.stat.isSymbolicLink())throw Error('Kernel lease requires a regular owned file');return info;}
/** Local-filesystem kernel ownership. Never unlink a live database to take over. */
export async function acquireKernelLease(file,{signal,timeoutMs=30000,expected}={}){
 if(!Number.isSafeInteger(timeoutMs)||timeoutMs<0||timeoutMs>300000)throw Error('Invalid kernel lease wait budget');
 const deadline=Date.now()+timeoutMs;
 for(;;){signal?.throwIfAborted();let database;
  try{
   let prior;try{prior=regular(file);}catch(error){if(error.code!=='ENOENT'||expected)throw error;}
   if(expected&&(!prior||!sameFileIdentity(prior,expected)))throw Error('Kernel lease file identity changed');
   // SQLite opens through the Win32 API and, with its journal, passes MAX_PATH
   // in nested owned roots; the namespaced form lifts that. POSIX is unchanged.
   database=new DatabaseSync(path.toNamespacedPath(path.resolve(file)));database.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS ownership (id TEXT NOT NULL)');
   let row=database.prepare('SELECT id FROM ownership LIMIT 1').get();
   if(!row){database.prepare('INSERT INTO ownership VALUES (?)').run(randomUUID());database.exec('COMMIT; BEGIN EXCLUSIVE');row=database.prepare('SELECT id FROM ownership LIMIT 1').get();}
   const info=regular(file);if(expected&&(row.id!==expected.id||!sameFileIdentity(info,expected)))throw Error('Kernel lease identity changed');
   const identity={id:row.id,device:info.device,inode:info.inode};let closed=false;
   return {identity,close(){if(closed)return;database.close();closed=true;}};
  }catch(error){database?.close();if(!busy(error))throw error;if(Date.now()>=deadline)throw Object.assign(new Error('Kernel lease is busy; retry after its owner releases it'),{code:'KERNEL_LEASE_BUSY'});await delay(Math.min(50,Math.max(1,deadline-Date.now())),undefined,{signal});}
 }
}
export async function kernelLeaseLive(file,identity){
 // Missing or replaced authority is not evidence of owner death.
 const info=regular(file);if(!sameFileIdentity(info,identity))throw Error('Kernel lease authority changed');
 try{const lease=await acquireKernelLease(file,{timeoutMs:0,expected:identity});lease.close();return false;}catch(error){if(error.code==='KERNEL_LEASE_BUSY')return true;throw error;}
}
