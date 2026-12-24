import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {hostname} from 'node:os';
import {atomicWrite,readJson,exclusiveLock} from '@thewrkr/worlds-store/core/persistence';
import {BuildStagingBudget} from '@thewrkr/worlds-store/build/build-staging';
import {contentDigest} from '@thewrkr/worlds-core/state/state';
const present=file=>{try{fs.lstatSync(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}};
const amount=value=>{if(!Number.isSafeInteger(value)||value<0)throw new Error('Invalid shared build staging amount');return value;};
const validId=id=>{if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))throw new Error('Invalid build staging reservation id');};
function regularJson(file,maxBytes){const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>maxBytes)throw new Error('Build staging control file invalid');return readJson(file);}
/** Persistent future-byte commitments for owned build stages, not external receipts. */
export class BuildStagePool {
 static configured(directory){return present(path.join(directory,'.build-stage-pool'));}
 constructor({directory,maxBytes,requireExisting=false,physicalFence}={}){
  if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('Invalid build staging physical directory fence');this.physicalFence=physicalFence;this.directory=path.resolve(directory);fs.mkdirSync(this.directory,{recursive:true,mode:0o700});const root=fs.lstatSync(this.directory);if(!root.isDirectory()||root.isSymbolicLink())throw new Error('Build staging pool root must be regular');this.directory=fs.realpathSync(this.directory);this.rootIdentity={dev:root.dev,ino:root.ino};
  const existed=BuildStagePool.configured(this.directory);if(!existed){if(requireExisting)throw new Error('Persisted build staging policy is missing');if(amount(maxBytes)<1)throw new Error('Positive shared build staging policy required');}this.control=path.join(this.directory,'.build-stage-pool');fs.mkdirSync(this.control,{recursive:true,mode:0o700});const control=fs.lstatSync(this.control);if(!control.isDirectory()||control.isSymbolicLink())throw new Error('Build staging pool control must be regular');this.controlIdentity={dev:control.dev,ino:control.ino};this.file=path.join(this.control,'budget.json');this.queue=Promise.resolve();
  const release=exclusiveLock(this.control);try{
   if(existed||present(this.file)){const state=this.load();if(maxBytes!==undefined&&maxBytes!==state.maxBytes)throw new Error('Shared build staging policy differs from persisted policy');}
   else{if(amount(maxBytes)<1)throw new Error('Positive shared build staging policy required');this.publish({kind:'BuildStagePoolPolicy',version:1,maxBytes,reservations:{}});}
  }finally{release();}
 }
 checkRoots(){
  const control=fs.lstatSync(this.control);if(!control.isDirectory()||control.isSymbolicLink()||control.dev!==this.controlIdentity.dev||control.ino!==this.controlIdentity.ino)throw new Error('Build staging policy directory identity changed');
  const root=fs.lstatSync(this.directory);if(root.dev!==this.rootIdentity.dev||root.ino!==this.rootIdentity.ino||!root.isDirectory()||root.isSymbolicLink())throw new Error('Build staging pool root identity changed');
 }
 load(){
  this.checkRoots();
  if(!present(this.file))throw new Error('Persisted build staging policy is missing');const state=regularJson(this.file,16*1024**2);
  if(state?.kind!=='BuildStagePoolPolicy'||state.version!==1||amount(state.maxBytes)<1||!state.reservations||typeof state.reservations!=='object'||Array.isArray(state.reservations)||Object.keys(state.reservations).length>10000)throw new Error('Invalid build staging policy');
  for(const [id,r]of Object.entries(state.reservations)){validId(id);if(!r||!['reserved','settled'].includes(r.status)||amount(r.allowanceBytes)<1||!/^sha256:[a-f0-9]{64}$/.test(r.inputDigest)||typeof r.fence!=='string'||!Number.isSafeInteger(r.ownerPid)||r.ownerPid<1||r.ownerHost!==hostname())throw new Error('Invalid build staging reservation');}
  return state;
 }
 locked(fn){const work=this.queue.then(async()=>{this.checkRoots();const release=exclusiveLock(this.control);try{return await fn();}finally{release();}});this.queue=work.catch(()=>{});return work;}
 publish(state){const existing=present(this.file)?fs.lstatSync(this.file):null;if(existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('Build staging policy file invalid');const operation=()=>atomicWrite(this.file,state);if(this.physicalFence)return this.physicalFence.withAdmission({writer:'build-stage-policy',maximumWriteBytes:Buffer.byteLength(JSON.stringify(state,null,2))+(existing?.size??0)},operation);return operation();}
 async usage(state){
  const groups={},names=await fs.promises.readdir(this.directory);if(names.length>100000)throw new Error('Build staging root entry bound exceeded');
  for(const name of names){const match=/^([a-f0-9]{64})\.stage$/.exec(name);if(!match)continue;const id=match[1],directory=path.join(this.directory,name);
   try{groups[id]=(await new BuildStagingBudget({directory,maxBytes:Number.MAX_SAFE_INTEGER,controlBytes:0}).status()).retainedBytes;}catch(error){if(error.code==='ENOENT'&&state.reservations[id]?.status==='reserved')continue;throw error;}
  }
  let retainedBytes=0,reservedRemainingBytes=0;const reservations=[],violations=[];
  for(const bytes of Object.values(groups))retainedBytes=amount(retainedBytes+bytes);
  for(const [id,r]of Object.entries(state.reservations)){const observedBytes=groups[id]??0;if(r.status==='reserved'){reservedRemainingBytes=amount(reservedRemainingBytes+Math.max(0,r.allowanceBytes-observedBytes));if(observedBytes>r.allowanceBytes)violations.push(id);}else if(present(path.join(this.directory,id+'.stage')))violations.push(id);reservations.push({id,...r,observedBytes});}
  const chargedBytes=amount(retainedBytes+reservedRemainingBytes);return {maxBytes:state.maxBytes,retainedBytes,reservedRemainingBytes,chargedBytes,availableBytes:Math.max(0,state.maxBytes-chargedBytes),overBudget:chargedBytes>state.maxBytes,violations,reservations,scope:'Owned build .stage logical bytes plus reserved future allowance; excludes receipts, policy/lock files, OCI storage and physical allocation'};
 }
 status(){return this.locked(()=>this.usage(this.load()));}
 records(){return this.locked(()=>structuredClone(this.load().reservations));}
 reserve(id,{allowanceBytes,inputDigest}){validId(id);if(amount(allowanceBytes)<1||!/^sha256:[a-f0-9]{64}$/.test(inputDigest))throw new Error('Invalid build staging reservation input');return this.locked(async()=>{
  const state=this.load();if(state.reservations[id])throw new Error('Build staging reservation identity already used');if(Object.keys(state.reservations).length>=10000)throw new Error('Build staging retention bound reached');
  const stage=path.join(this.directory,id+'.stage');if(present(stage))throw new Error('Build staging path already exists');const usage=await this.usage(state);
  if(usage.overBudget||usage.violations.length||allowanceBytes>usage.availableBytes)throw Object.assign(new Error('Shared build staging quota exhausted'),{code:'BUILD_STAGE_POOL_FULL'});
  if(present(stage))throw new Error('Build staging path appeared during admission');
  const record={inputDigest,allowanceBytes,fence:randomUUID(),ownerPid:process.pid,ownerHost:hostname(),status:'reserved',createdAt:new Date().toISOString()};state.reservations[id]=record;this.publish(state);return {id,...record};
 });}
 settle(id,fence){validId(id);return this.locked(async()=>{
  const state=this.load(),record=state.reservations[id];if(!record||record.fence!==fence)throw new Error('Build staging reservation fence mismatch');
  if(record.ownerPid!==process.pid){try{process.kill(record.ownerPid,0);throw new Error('Build staging writer remains alive');}catch(error){if(error.code!=='ESRCH')throw error;}}
  if(present(path.join(this.directory,id+'.stage')))throw new Error('Build staging absence is unverified');
  const job=regularJson(path.join(this.directory,id+'.json'),1024**2);if(job.id!==id||job.inputDigest!==record.inputDigest||!['completed','incomplete'].includes(job.status)||job.cleanupVerified!==true||job.stagingCleanupVerified!==true)throw new Error('Build terminal cleanup record is unverified');
  const leaseFile=path.join(this.directory,id+'.source.json.lease.json');if(present(leaseFile)){const lease=regularJson(leaseFile,2*1024**2);if(lease.cleanup?.verified!==true||lease.scheduling?.fence&&lease.scheduling.released!==true)throw new Error('Build resource cleanup is unverified');}
  if(job.status==='completed'){const receipt=regularJson(path.join(this.directory,id+'.source.json'),2*1024**2);if(contentDigest(receipt)!==job.receiptDigest||receipt.buildResources?.cleanup?.verified!==true||receipt.buildResources?.scheduling?.released!==true)throw new Error('Build completion receipt is unverified');}
  if(record.status!=='settled'){record.status='settled';record.settledAt=new Date().toISOString();this.publish(state);}return this.usage(state);
 });}
}
