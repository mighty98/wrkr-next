import {syncDirectory} from '@thewrkr/worlds-core/core/host-platform';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {atomicWrite,exclusiveLock,readJson,identifier} from '@thewrkr/worlds-store/core/persistence';

const bytes=value=>{if(!Number.isSafeInteger(value)||value<0)throw new Error('Invalid storage byte amount');return value;};
const snapshotId=value=>{if(typeof value!=='string'||!/^s-[a-f0-9-]{36}$/.test(value))throw new Error('Invalid snapshot storage identity');return value;};
const importId=value=>{if(typeof value!=='string'||!/^s-import-[a-f0-9]{64}$/.test(value))throw new Error('Invalid imported storage identity');return value;};
const groupFor=(id,record)=>record.kind==='import'?record.storageGroup:id;
/** Logical snapshot-file quota. Reservations remain charged across restart. No pruning. */
export class SnapshotStorage {
 constructor({directory,maxBytes,requireExisting=false,physicalFence}={}){
  if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('Invalid snapshot storage physical directory fence');this.physicalFence=physicalFence;this.instanceId=randomUUID();this.directory=path.resolve(directory);fs.mkdirSync(this.directory,{recursive:true,mode:0o700});
  if(!fs.lstatSync(this.directory).isDirectory()||fs.lstatSync(this.directory).isSymbolicLink())throw new Error('Storage coordinator directory must be owned and regular');
  this.directory=fs.realpathSync(this.directory);this.root=path.join(this.directory,'snapshots');this.control=path.join(this.directory,'snapshot-storage');const controlExisted=SnapshotStorage.configured(this.directory);
  if(!controlExisted){if(requireExisting)throw new Error('Persisted snapshot storage policy is missing');if(bytes(maxBytes)<1)throw new Error('Positive snapshot storage policy required');}
  fs.mkdirSync(this.control,{recursive:true,mode:0o700});
  if(!fs.lstatSync(this.control).isDirectory()||fs.lstatSync(this.control).isSymbolicLink())throw new Error('Storage control directory identity invalid');
  this.file=path.join(this.control,'budget.json');
  this.locked(()=>{
   const state=this.load({allowMissing:true});
   if(state){if(maxBytes!==undefined&&bytes(maxBytes)!==state.maxBytes)throw new Error('Snapshot storage policy differs from persisted policy');}
   else{if(requireExisting||controlExisted)throw new Error('Persisted snapshot storage policy is missing');if(bytes(maxBytes)<1)throw new Error('Positive snapshot storage policy required');this.save({kind:'SnapshotStoragePolicy',version:1,maxBytes,requests:{}});}
  });
 }
 static configured(directory){try{fs.lstatSync(path.join(directory,'snapshot-storage'));return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
 locked(fn){const release=exclusiveLock(this.control);try{return fn();}finally{release();}}
 load({allowMissing=false}={}){
  let stat;try{stat=fs.lstatSync(this.file);}catch(error){if(error.code!=='ENOENT')throw error;if(allowMissing)return null;throw new Error('Persisted snapshot storage policy is missing');}
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>16*1024*1024)throw new Error('Storage policy file invalid');
  const state=readJson(this.file,null);if(!state||typeof state!=='object'||state.kind!=='SnapshotStoragePolicy'||state.version!==1||bytes(state.maxBytes)<1||!state.requests||typeof state.requests!=='object'||Array.isArray(state.requests)||Object.keys(state.requests).length>10000)throw new Error('Invalid snapshot storage policy');
   for(const [id,record] of Object.entries(state.requests)){snapshotId(id);if(!record||typeof record!=='object')throw new Error('Invalid storage reservation');identifier(record.worldId);bytes(record.allowanceBytes);if(!['reserved','settled'].includes(record.status)||typeof record.fence!=='string'||!Number.isSafeInteger(record.ownerPid)||record.ownerPid<1||typeof record.ownerInstance!=='string')throw new Error('Invalid storage reservation');
    if(record.kind!==undefined){if(record.kind!=='import')throw new Error('Invalid storage reservation kind');importId(record.finalGroup);if(!['.import-'+id.slice(2),record.finalGroup].includes(record.storageGroup))throw new Error('Invalid import storage group');}}
  return state;
 }
 save(state){const existing=fs.existsSync(this.file)?fs.lstatSync(this.file):null;if(existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('Storage policy file invalid');const publish=()=>atomicWrite(this.file,state);if(this.physicalFence)return this.physicalFence.withAdmission({writer:'snapshot-storage-policy',maximumWriteBytes:Buffer.byteLength(JSON.stringify(state,null,2))+(existing?.size??0)},publish);return publish();}
 // Storage owns path identity: callers may reach the state directory through a
 // symlinked ancestor, so compare the canonical parent with the canonical root.
 publishManifest(id,input,manifest,{maxBytes}={}){snapshotId(id);const file=path.join(this.root,id,'manifest.json');let canonical;try{canonical=path.join(fs.realpathSync(path.dirname(path.resolve(input))),path.basename(input));}catch(error){if(error.code!=='ENOENT')throw error;}if(canonical!==file)throw new Error('Snapshot manifest path mismatch');const existing=fs.existsSync(file)?fs.lstatSync(file):null;if(existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('Snapshot manifest file invalid');const publish=()=>atomicWrite(file,manifest,{maxBytes});if(this.physicalFence)return this.physicalFence.withAdmission({writer:'snapshot-manifest',maximumWriteBytes:Buffer.byteLength(JSON.stringify(manifest,null,2))+(existing?.size??0)},publish);return publish();}
 scan(){
  const groups=Object.create(null);let total=0,files=0,entries=0;
  const visit=(location,group,depth)=>{
   if(depth>32||++entries>100000)throw new Error('Snapshot inventory exceeds scan bounds');
   const stat=fs.lstatSync(location);if(stat.isSymbolicLink())throw new Error('Snapshot inventory contains a symlink');
   if(stat.isFile()){bytes(stat.size);total=bytes(total+stat.size);groups[group]=bytes((groups[group]??0)+stat.size);files++;}
   else if(stat.isDirectory())for(const name of fs.readdirSync(location))visit(path.join(location,name),group??name,depth+1);
   else throw new Error('Snapshot inventory contains a non-regular entry');
  };
  let present=true;try{fs.lstatSync(this.root);}catch(error){if(error.code!=='ENOENT')throw error;present=false;}
  if(present)visit(this.root,undefined,0);
  return {retainedBytes:total,files,entries,groups};
 }
 usageFor(state,inventory=this.scan()){
  let reservedRemainingBytes=0;const pending=[];
  for(const [id,record] of Object.entries(state.requests))if(record.status==='reserved'){
   const observedBytes=inventory.groups[groupFor(id,record)]??0;reservedRemainingBytes=bytes(reservedRemainingBytes+Math.max(0,record.allowanceBytes-observedBytes));pending.push({id,worldId:record.worldId,allowanceBytes:record.allowanceBytes,observedBytes,...(record.kind==='import'?{kind:'import',storageGroup:record.storageGroup}:{})});
  }
  const chargedBytes=bytes(inventory.retainedBytes+reservedRemainingBytes);
  return {maxBytes:state.maxBytes,retainedBytes:inventory.retainedBytes,reservedRemainingBytes,chargedBytes,availableBytes:Math.max(0,state.maxBytes-chargedBytes),overBudget:chargedBytes>state.maxBytes,files:inventory.files,pending,scope:'Logical snapshot files and reserved future bytes; excludes control metadata, evidence, build staging and filesystem allocation overhead'};
 }
 status(){return this.locked(()=>this.usageFor(this.load()));}
 reserveImport(attemptId,{allowanceBytes,finalId}){importId(finalId);return this.reserve('s-'+attemptId,{worldId:'import-'+attemptId,allowanceBytes,importFinalId:finalId});}
 reserve(id,{worldId,allowanceBytes,importFinalId}){
  snapshotId(id);identifier(worldId);bytes(allowanceBytes);if(!allowanceBytes)throw new Error('Positive storage reservation required');
  if(importFinalId!==undefined)importId(importFinalId);const group=importFinalId?'.import-'+id.slice(2):id;
  return this.locked(()=>{const state=this.load();if(state.requests[id])throw new Error('Snapshot storage identity already used');if(Object.keys(state.requests).length>=10000)throw new Error('Snapshot storage request retention limit reached');
   try{fs.lstatSync(path.join(this.root,group));throw new Error('Snapshot storage path already exists');}catch(error){if(error.code!=='ENOENT')throw error;}
   const usage=this.usageFor(state);if(allowanceBytes>usage.availableBytes||usage.overBudget)throw Object.assign(new Error('Snapshot storage quota exhausted'),{code:'STORAGE_FULL'});
   const record={worldId,allowanceBytes,status:'reserved',fence:randomUUID(),ownerPid:process.pid,ownerInstance:this.instanceId,createdAt:new Date().toISOString(),...(importFinalId?{kind:'import',storageGroup:group,finalGroup:importFinalId}:{})};state.requests[id]=record;this.save(state);return {id,...record};});
 }
 settle(id,fence){
  snapshotId(id);return this.locked(()=>{const state=this.load(),record=state.requests[id];if(!record||record.fence!==fence)throw new Error('Snapshot storage fence mismatch');
   const inventory=this.scan(),observedBytes=inventory.groups[groupFor(id,record)]??0;if(observedBytes>record.allowanceBytes)throw new Error('Snapshot storage reservation exceeded; hold retained');
   record.status='settled';record.observedBytes=observedBytes;record.settledAt=new Date().toISOString();this.save(state);return this.usageFor(state,inventory);});
 }
 abort(id,fence){
  snapshotId(id);return this.locked(()=>{const state=this.load(),record=state.requests[id];if(!record||record.status!=='reserved'||record.fence!==fence||record.ownerInstance!==this.instanceId)throw new Error('Snapshot storage abort fence mismatch');delete state.requests[id];this.save(state);return {aborted:true,id};});
 }
 publishImport(id,fence){
  snapshotId(id);return this.locked(()=>{const state=this.load(),record=state.requests[id];if(record?.kind!=='import'||record.status!=='reserved'||record.fence!==fence||record.storageGroup!=='.import-'+id.slice(2))throw new Error('Import storage publication fence mismatch');
   const inventory=this.scan();if((inventory.groups[record.storageGroup]??0)>record.allowanceBytes)throw new Error('Import storage allowance exceeded');
   const destination=path.join(this.root,record.finalGroup);try{fs.lstatSync(destination);return false;}catch(error){if(error.code!=='ENOENT')throw error;}
   fs.renameSync(path.join(this.root,record.storageGroup),destination);syncDirectory(this.root);
   // If persistence fails after rename, the old staging hold overcounts until
   // settled. Global inventory still counts the published bytes independently.
   record.storageGroup=record.finalGroup;this.save(state);return true;});
 }
 recoverDeadImports(){
  return this.locked(()=>{const state=this.load(),inventory=this.scan(),recovered=[];
   for(const [id,record] of Object.entries(state.requests))if(record.kind==='import'&&record.status==='reserved'){
    try{process.kill(record.ownerPid,0);continue;}catch(error){if(error.code!=='ESRCH')throw error;}
    record.status='settled';record.observedBytes=inventory.groups[groupFor(id,record)]??0;record.settledAt=new Date().toISOString();record.reconciledAfterWriterDeath=true;recovered.push(id);
   }if(recovered.length)this.save(state);return {recovered,usage:this.usageFor(state,inventory)};});
 }
 hasPending(worldId){return this.locked(()=>Object.values(this.load().requests).some(r=>r.worldId===worldId&&r.status==='reserved'));}
 settleDestroyedWorld(worldId,{cleanupVerified}){
  identifier(worldId);if(cleanupVerified!==true)throw new Error('Verified world destruction required for storage reconciliation');
  return this.locked(()=>{const state=this.load(),inventory=this.scan();
   for(const record of Object.values(state.requests))if(record.worldId===worldId&&record.status==='reserved'&&record.ownerInstance!==this.instanceId){try{process.kill(record.ownerPid,0);throw new Error('Snapshot storage writer is still alive');}catch(error){if(error.code!=='ESRCH')throw error;}}
   for(const [id,record] of Object.entries(state.requests))if(record.worldId===worldId&&record.status==='reserved'){
   record.status='settled';record.observedBytes=inventory.groups[groupFor(id,record)]??0;record.settledAt=new Date().toISOString();record.reconciledAfterWorldCleanup=true;
  }this.save(state);return this.usageFor(state,inventory);});
 }
}
