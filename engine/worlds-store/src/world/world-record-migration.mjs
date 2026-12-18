import fs from 'node:fs';
import path from 'node:path';
import {atomicWrite,digest,exclusiveLock} from '@thewrkr/worlds-store/core/persistence';
import {assertWorldRecordAdmission} from '@thewrkr/worlds-store/world/world-record-budget';

/** Preserve every retained world/key/event; migration never certifies cleanup. */
export function planWorldRecordMigration(state,policy){
 if(!state||state.version!==1||!state.coordinatorId||!state.recordRetention||!state.creationRequests||Array.isArray(state.creationRequests))throw new Error('Initialized runtime records required for budget migration');
 if(Object.hasOwn(state,'worldRecordStorage')||Object.hasOwn(state,'worldRecordLimits'))throw new Error('Existing budget provenance cannot be replaced by migration');
 const {maxBytes,worldAllowanceBytes=1048576,cleanupBytes=262144,controlReserveBytes=0}=policy??{};
 for(const value of [maxBytes,worldAllowanceBytes,cleanupBytes,controlReserveBytes])if(!Number.isSafeInteger(value)||value<0)throw new Error('Invalid migration budget');
 if(!maxBytes||worldAllowanceBytes<=cleanupBytes||!Number.isSafeInteger(state.maxRetainedEventBytes)||state.maxRetainedEventBytes<4096)throw new Error('Invalid migration limits');
 if(!state.worlds||Array.isArray(state.worlds)||!Array.isArray(state.events))throw new Error('Invalid retained world records');
 const candidate=structuredClone(state),reservations={};
 for(const [id,world]of Object.entries(candidate.worlds)){
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(id)||!world||world.id!==id)throw new Error('Invalid retained world identity');
  // Retain an obligation even for a destroyed record: only runtime recovery may
  // reconcile its scheduler fence and settle the allowance.
  Object.defineProperty(reservations,id,{value:{allowanceBytes:worldAllowanceBytes,cleanupBytes,phase:'active',phasePadding:'x'},enumerable:true,writable:true,configurable:true});
 }
 for(const request of Object.values(candidate.creationRequests)){
  if(!request||!['pending','completed','failed'].includes(request.status))throw new Error('Invalid retained request status');
  request.terminalPadding=request.status==='pending'?'xx':'';
 }
 candidate.worldRecordLimits={allowanceBytes:worldAllowanceBytes,cleanupBytes};
 candidate.worldRecordStorage={version:1,maxBytes,eventMaxBytes:state.maxRetainedEventBytes,controlReserveBytes,reservations};
 const projection=assertWorldRecordAdmission(candidate,candidate.worldRecordStorage);
 return {state:candidate,projection};
}

/** Offline only: uses the same ownership lock as the daemon and an exact review hash. */
export function migrateWorldRecordBudget({directory,expectedDigest,policy}){
 directory=path.resolve(directory);const root=fs.lstatSync(directory);
 if(!root.isDirectory()||root.isSymbolicLink())throw new Error('Migration directory must be regular');
 if(typeof expectedDigest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(expectedDigest))throw new Error('Exact reviewed record digest required');
 const unlock=exclusiveLock(directory);
 try{
  const file=path.join(directory,'worlds.json'),stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink())throw new Error('Migration file must be regular');
  const bytes=fs.readFileSync(file);if(digest(bytes)!==expectedDigest)throw new Error('Reviewed world records changed');
  const planned=planWorldRecordMigration(JSON.parse(bytes),policy);
  const currentRoot=fs.lstatSync(directory),current=fs.lstatSync(file);
  if(currentRoot.dev!==root.dev||currentRoot.ino!==root.ino||current.dev!==stat.dev||current.ino!==stat.ino||digest(fs.readFileSync(file))!==expectedDigest)throw new Error('Migration identity changed');
  atomicWrite(file,planned.state,{maxBytes:planned.projection.maxBytes});
  return {beforeDigest:expectedDigest,afterDigest:digest(fs.readFileSync(file)),projection:planned.projection};
 }finally{unlock();}
}
