import fs from 'node:fs';
import path from 'node:path';
import {atomicWrite,digest} from '@thewrkr/worlds-store/core/persistence';
import {assertWorldRecordAdmission,projectWorldRecordBudget} from '@thewrkr/worlds-store/world/world-record-budget';
const present=file=>{try{fs.lstatSync(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}};
const policyKeys=['maxBytes','eventMaxBytes','controlReserveBytes'];
/** Single-writer store; caller must hold coordinator ownership across its lifetime. */
export class WorldRecordStore {
 constructor({file,initialState,policy,physicalFence}){
  this.file=path.resolve(file);this.directory=path.dirname(this.file);
  const root=fs.lstatSync(this.directory);if(!root.isDirectory()||root.isSymbolicLink())throw new Error('World record directory must be regular');this.rootIdentity={dev:root.dev,ino:root.ino};
  if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('World record physical directory fence must support admission');this.physicalFence=physicalFence;
  if(present(this.file)){
   this.reload();if(!this.current.worldRecordStorage)throw new Error('Existing world records require explicit budget migration');
   this.validatePolicy(this.current.worldRecordStorage);
   if(policy)for(const key of policyKeys)if(policy[key]!==undefined&&policy[key]!==this.current.worldRecordStorage[key])throw new Error('World record policy differs from persisted policy');
   projectWorldRecordBudget(this.current,this.current.worldRecordStorage);
  }else{
   if(!policy||!initialState)throw new Error('New world record state and policy required');
   const metadata={version:1,maxBytes:policy.maxBytes,eventMaxBytes:policy.eventMaxBytes,controlReserveBytes:policy.controlReserveBytes??0,reservations:{}};
   this.validatePolicy(metadata);this.current=null;this.fileDigest=null;
   this.#publish({...structuredClone(initialState),worldRecordStorage:metadata});
  }
 }
 checkRoot(){const root=fs.lstatSync(this.directory);if(!root.isDirectory()||root.isSymbolicLink()||root.dev!==this.rootIdentity.dev||root.ino!==this.rootIdentity.ino)throw new Error('World record directory identity changed');}
 validatePolicy(p){if(p?.version!==1||!p.reservations||Array.isArray(p.reservations))throw new Error('Invalid persisted world record policy');for(const key of policyKeys)if(!Number.isSafeInteger(p[key])||p[key]<0)throw new Error('Invalid persisted world record policy');if(!p.maxBytes||p.eventMaxBytes<2)throw new Error('Invalid persisted world record policy');}
 read(){this.checkRoot();const stat=fs.lstatSync(this.file);if(!stat.isFile()||stat.isSymbolicLink())throw new Error('World record file must be regular');const bytes=fs.readFileSync(this.file);return {state:JSON.parse(bytes),hash:digest(bytes)};}
 reload(){const read=this.read();this.current=read.state;this.fileDigest=read.hash;}
 state(){return structuredClone(this.current);}
 status(){return projectWorldRecordBudget(this.current,this.current.worldRecordStorage);}
 #publish(candidate){
  this.checkRoot();
  if(this.fileDigest===null){if(present(this.file))throw new Error('World record file appeared before publication');}
  else if(this.read().hash!==this.fileDigest)throw new Error('World record file changed outside its writer');
  assertWorldRecordAdmission(candidate,candidate.worldRecordStorage);
  const existing=present(this.file)?fs.lstatSync(this.file):null;if(existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('World record file must be regular');const publish=()=>atomicWrite(this.file,candidate,{maxBytes:candidate.worldRecordStorage.maxBytes});
  try{if(this.physicalFence)this.physicalFence.withAdmission({writer:'world-record',maximumWriteBytes:Buffer.byteLength(JSON.stringify(candidate,null,2))+(existing?.size??0)},publish);else publish();this.reload();}
  catch(error){try{this.reload();}catch(recovery){error.recordRecoveryError=recovery.message;}throw error;}
  return this.state();
 }
 commit(candidate){
  if(JSON.stringify(candidate.worldRecordStorage)!==JSON.stringify(this.current.worldRecordStorage))throw new Error('Candidate cannot change world record reservations or policy');
  return this.#publish(structuredClone(candidate));
 }
 reserve(id,{allowanceBytes,cleanupBytes}){
  if(typeof id!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(id))throw new Error('Invalid world reservation identity');
  const candidate=this.state(),reservations=candidate.worldRecordStorage.reservations;
  if(Object.hasOwn(reservations,id)||Object.hasOwn(candidate.worlds,id))throw new Error('World record reservation identity already retained');
  if(Object.keys(reservations).length>=10000)throw new Error('World record reservation count exhausted');
  // One padding byte keeps active -> cleanup metadata growth neutral at capacity.
  reservations[id]={allowanceBytes,cleanupBytes,phase:'active',phasePadding:'x'};
  return this.#publish(candidate);
 }
 admitWorld(candidate,id,{allowanceBytes,cleanupBytes}){
  if(JSON.stringify(candidate.worldRecordStorage)!==JSON.stringify(this.current.worldRecordStorage))throw new Error('Candidate cannot change world record reservations or policy');
  if(!Object.hasOwn(candidate.worlds,id)||Object.hasOwn(this.current.worlds,id)||Object.hasOwn(this.current.worldRecordStorage.reservations,id))throw new Error('New world record identity required');
  const next=structuredClone(candidate);next.worldRecordStorage.reservations[id]={allowanceBytes,cleanupBytes,phase:'active',phasePadding:'x'};return this.#publish(next);
 }
 settleDestroyed(id,{schedulerLease,schedulerAbsent=false}={}){
  const candidate=this.state(),world=candidate.worlds[id];
  if(!world||world.status!=='destroyed'||world.cleanup?.verified!==true||world.cleanup?.additionalCleanup?.verified===false||Object.keys(world.containers??{}).length||Object.keys(world.endpoints??{}).length)throw new Error('Verified terminal world cleanup required');
  if(candidate.schedulerConfigured&&!schedulerLease&&!schedulerAbsent)throw new Error('Scheduler reconciliation required before record settlement');
  if(schedulerLease){
    if(schedulerLease.id!==id||schedulerLease.status!=='released')throw new Error('Released matching scheduler lease required');
    if(world.reservation&&(schedulerLease.fence!==world.reservation.fence||schedulerLease.owner!==world.reservation.owner))throw new Error('Scheduler fence differs from world reservation');
  }else if(world.reservation)throw new Error('World scheduler lease is missing');
  if(!Object.hasOwn(candidate.worldRecordStorage.reservations,id))return candidate;
  delete candidate.worldRecordStorage.reservations[id];return this.#publish(candidate);
 }
 beginCleanup(id){
  const candidate=this.state(),reservation=Object.hasOwn(candidate.worldRecordStorage.reservations,id)?candidate.worldRecordStorage.reservations[id]:null;if(!reservation)throw new Error('Unknown world record reservation');
  reservation.phase='cleanup';reservation.phasePadding='';return this.#publish(candidate);
 }
}
