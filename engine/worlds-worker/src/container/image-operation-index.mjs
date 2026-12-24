import {syncDirectory} from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs';
import path from 'node:path';
import {hostname} from 'node:os';
import {atomicWrite,digest} from '@thewrkr/worlds-store/core/persistence';
import {processOwnerIdentity} from '@thewrkr/worlds-worker/process/process-owner';
import {imageOperationError,readOperationRecord} from '@thewrkr/worlds-worker/container/image-operation-protocol';

const idPattern=/^pw-image-write-[a-f0-9-]{36}$/,maximumPending=10000,indexName='pending-operations.json';
const fail=message=>imageOperationError('RECOVERY_REQUIRED',message);
function validateRecord(root,record){
 if(record.kind!=='OwnedImageWriteOperation'||record.version!==1||!idPattern.test(record.id??'')||record.directory!==path.join(root,record.id)||typeof record.engineId!=='string'||!record.engineId||record.ownerHost!==hostname()||!Number.isSafeInteger(record.ownerPid)||record.ownerPid<1)throw fail('Image operation index record identity differs');
 return record;
}
function readAt(root,directory){const stat=fs.lstatSync(directory);if(!stat.isDirectory()||stat.isSymbolicLink())throw fail('Image operation directory identity changed');return validateRecord(root,readOperationRecord(path.join(directory,'operation.json')));}
function compact(record){
 if(record.status!=='released'||record.cleanupVerified!==true||record.inputReleased!==true)throw fail('Only fully released image operations can become terminal tombstones');
 if(record.terminalTombstone===true)return record;
 const keys=['kind','version','id','directory','ownerPid','ownerHost','ownerIdentity','engineId','resourcePath','request','schedulerJournal','fence','inputDigest','terminal','accounting','outputVerificationFailure','executor','startedAt','finishedAt','capability','status','cleanupVerified','inputReleased','failureCode','failureStage','cleanupFailureCode'];
 const value=Object.fromEntries(keys.filter(key=>record[key]!==undefined).map(key=>[key,record[key]]));
 return {...value,indexProtocol:2,terminalTombstone:true,fullReleasedReceiptDigest:digest(record),compactionScope:'Exact scheduler/input/terminal/accounting authority retained at original recovery path; auxiliary observer and executor receipts are retained separately'};
}
function save(root,index){atomicWrite(path.join(root,indexName),index,{maxBytes:8*1024*1024});}
function validateIndex(root,index){
 if(index.kind!=='OwnedImagePendingIndex'||index.version!==2||index.root!==root||!Array.isArray(index.pending)||index.pending.length>maximumPending)throw fail('Image pending index identity or bound differs');
 const ids=new Set();for(const entry of index.pending){if(!idPattern.test(entry.id??'')||ids.has(entry.id)||typeof entry.engineId!=='string'||!entry.engineId||entry.staging!==undefined&&(!/^\.preparing-[A-Za-z0-9]+$/.test(entry.staging)||!/^sha256:[a-f0-9]{64}$/.test(entry.receiptDigest??'')))throw fail('Image pending entry identity differs');ids.add(entry.id);}
 return index;
}
/** Caller holds coordination.sqlite. Initial migration requires an exclusive
 * binary upgrade: a pre-index writer cannot participate in this protocol. */
export async function readPendingImageIndex(root){
 const file=path.join(root,indexName);let index;
 if(fs.existsSync(file)){
  const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>8*1024*1024)throw fail('Invalid image pending index file');index=validateIndex(root,JSON.parse(fs.readFileSync(file,'utf8')));
 }else{
  index={kind:'OwnedImagePendingIndex',version:2,root,createdAt:new Date().toISOString(),upgradeContract:'Exclusive upgrade only; concurrent pre-index binaries are unsupported',pending:[]};
  // Stream legacy history once. Completed lifetime count never bounds admission.
  const directory=fs.opendirSync(root);try{let entry;while((entry=directory.readSync())){if(!idPattern.test(entry.name))continue;const record=readAt(root,path.join(root,entry.name));
   if(record.indexProtocol!==2){try{process.kill(record.ownerPid,0);const current=await processOwnerIdentity(record.ownerPid);if(!current||!record.ownerIdentity||current===record.ownerIdentity)throw fail('Exclusive image index upgrade requires all legacy receipt owners to stop');}catch(error){if(error.code!=='ESRCH')throw error;}}
   if(record.status==='released'&&record.cleanupVerified===true&&record.inputReleased===true){const tombstone=compact(record);atomicWrite(path.join(record.directory,'operation.json'),tombstone);}
   else{index.pending.push({id:record.id,engineId:record.engineId});if(index.pending.length>maximumPending)throw fail('Actual pending image operations exceed bounded index capacity');}
  }}finally{directory.closeSync();}
  save(root,index);
 }
 let changed=false;const retained=[];
 for(const entry of index.pending){
  const directory=path.join(root,entry.id);
  if(entry.staging){
   const staged=path.join(root,entry.staging);
   if(!fs.existsSync(directory)){
    const record=readAt(root,staged);if(record.id!==entry.id||record.engineId!==entry.engineId||digest(record)!==entry.receiptDigest)throw fail('Indexed image publication intent changed');
    fs.renameSync(staged,directory);syncDirectory(root);
   }
   const record=readAt(root,directory);if(record.id!==entry.id||record.engineId!==entry.engineId||digest(record)!==entry.receiptDigest)throw fail('Published image operation differs from indexed intent');
   delete entry.staging;delete entry.receiptDigest;changed=true;
  }
  const record=readAt(root,directory);if(record.id!==entry.id||record.engineId!==entry.engineId)throw fail('Pending image operation binding differs');
  if(record.status==='released'&&record.cleanupVerified===true&&record.inputReleased===true){atomicWrite(path.join(directory,'operation.json'),compact(record));changed=true;}
  else retained.push(entry);
 }
 if(changed){index.pending=retained;save(root,index);}return index;
}
export async function publishIndexedImageOperation(root,staging,record){
 const index=await readPendingImageIndex(root);validateRecord(root,record);
 if(index.pending.length>=maximumPending)throw fail('Actual pending image operation capacity is exhausted');
 if(index.pending.some(entry=>entry.id===record.id)||fs.existsSync(record.directory))throw fail('Image operation publication identity already exists');
 const entry={id:record.id,engineId:record.engineId,staging:path.basename(staging),receiptDigest:digest(record)};
 index.pending.push(entry);validateIndex(root,index);save(root,index);
 // From index intent onward, staged bytes belong to durable recovery.
 fs.renameSync(staging,record.directory);syncDirectory(root);
 delete entry.staging;delete entry.receiptDigest;save(root,index);
}
export async function releaseIndexedImageOperation(root,record,receiptFile){
 const index=await readPendingImageIndex(root),tombstone=compact(record);atomicWrite(receiptFile,tombstone);
 index.pending=index.pending.filter(entry=>entry.id!==record.id);save(root,index);
 for(const key of Object.keys(record))delete record[key];Object.assign(record,tombstone);return record;
}
