import {mkdirSync,readdirSync,lstatSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {contentDigest} from '@thewrkr/worlds-core/state/state';
import {atomicWrite,readJson,exclusiveLock} from '@thewrkr/worlds-store/core/persistence';
import {BuildRecordStore} from '@thewrkr/worlds-store/build/build-record-store';
import {BuildStagePool} from '@thewrkr/worlds-store/build/build-stage-pool';
import {DEFAULT_BUILD_STAGING_MAX_BYTES,BUILD_STAGING_CONTROL_BYTES} from '@thewrkr/worlds-store/build/build-staging';
import {buildSource} from '@thewrkr/worlds-worker/build/source-build';
import {compileBuildResources,recoverBuildLease} from '@thewrkr/worlds-worker/build/build-resources';

/** Daemon-owned asynchronous source builds. Interrupted keys never compile again. */
export class BuildJobs {
 constructor({directory,backend,scheduler,build=buildSource,maxActive=1,stagingStorageMaxBytes,recordStorageMaxBytes,physicalFence}) {
  if(!Number.isInteger(maxActive)||maxActive<1||maxActive>16)throw new Error('Invalid active build bound');
  this.directory=resolve(directory);mkdirSync(this.directory,{recursive:true,mode:0o700});
  if(physicalFence!==undefined&&(typeof physicalFence.withAdmissionAsync!=='function'||typeof physicalFence.withAdmission!=='function'))throw new Error('Build jobs physical fence must support admission');this.unlock=exclusiveLock(this.directory);Object.assign(this,{backend,scheduler,build,maxActive,physicalFence});this.active=new Map();this.controls=new Map();this.closed=false;this.submissions=new Set();this.pendingAdmissions=0;
  try{const recordRequired=this.list().some(r=>r.recordBudgetVersion===1);if(recordRequired&&!BuildRecordStore.configured(this.directory))throw new Error('Persisted build record policy is missing');if(recordStorageMaxBytes!==undefined||recordRequired||BuildRecordStore.configured(this.directory))this.recordStore=new BuildRecordStore({directory:this.directory,maxBytes:recordStorageMaxBytes});const required=this.list().some(record=>record.stagingReservation);if(stagingStorageMaxBytes!==undefined||required||BuildStagePool.configured(this.directory))this.stagePool=new BuildStagePool({directory:this.directory,maxBytes:stagingStorageMaxBytes,requireExisting:required});}catch(error){this.unlock();throw error;}
 }
 id(key){if(typeof key!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(key))throw new Error('Invalid build request key');return contentDigest(key).slice(7);}
 file(id){if(!/^[a-f0-9]{64}$/.test(id))throw new Error('Invalid build id');return join(this.directory,id+'.json');}
 receipt(id){return join(this.directory,id+'.source.json');}
 stage(id){this.file(id);return join(this.directory,id+'.stage');}
 cleanStage(record,allowLegacyUnstarted=false){
  if(record.stageVersion!==1){if(allowLegacyUnstarted)return true;throw new Error('Interrupted legacy build staging is unknown');}
  const stage=this.stage(record.id);let stat;
  try{stat=lstatSync(stage);}catch(error){if(error.code==='ENOENT')return true;throw error;}
  if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('Build staging identity changed');
  rmSync(stage,{recursive:true,force:false});
  try{lstatSync(stage);throw new Error('Build staging remains');}catch(error){if(error.code!=='ENOENT')throw error;}
  return true;
 }
 owner(id){return 'build:'+contentDigest(this.directory).slice(7)+':'+id;}
 get(id){const record=readJson(this.file(id));if(!record)throw new Error('Unknown build');return record;}
 list(){return readdirSync(this.directory).filter(name=>/^[a-f0-9]{64}\.json$/.test(name)).map(name=>this.get(name.slice(0,-5)));}
 publishFallback(file,value,writer){const existing=(()=>{try{return lstatSync(file)}catch(error){if(error.code==='ENOENT')return null;throw error}})();if(existing&&(!existing.isFile()||existing.isSymbolicLink()))throw new Error('Build record target must be regular');const publish=()=>atomicWrite(file,value),maximumWriteBytes=Buffer.byteLength(JSON.stringify(value,null,2))+(existing?.size??0);return this.physicalFence?this.physicalFence.withAdmission({writer,maximumWriteBytes},publish).result:publish();}
 save(record){if(this.recordStore)this.recordStore.write(record.id,'job',record);else this.publishFallback(this.file(record.id),record,'build-job-record');}
 recordWriter(id,role){return (file,value)=>{const expected=role==='source'?this.receipt(id):this.receipt(id)+'.lease.json';if(resolve(file)!==expected)throw new Error('Build record writer path mismatch');if(this.recordStore)this.recordStore.write(id,role,value);else this.publishFallback(file,value,role==='source'?'build-source-receipt':'build-lease-receipt');};}
 cancel(id){
  const active=this.controls.get(id);if(!active)return {...this.get(id),cancelAccepted:false};
  active.record.cancelRequested=true;active.record.cancelRequestedAt??=new Date().toISOString();this.save(active.record);
  active.controller.abort(new Error("Build cancelled"));return {...active.record,cancelAccepted:true};
 }
 submit(input){const work=this._submit(input);this.submissions.add(work);work.finally(()=>this.submissions.delete(work)).catch(()=>{});return work;}
 async settleStage(record){if(record.stagingReservation){if(!this.stagePool)throw new Error('Persisted build staging policy is missing');await this.stagePool.settle(record.id,record.stagingReservation.fence);}if(this.recordStore)return this.recordStore.settle(record.id);}
 async _submit(input){
  if(this.closed)throw new Error('Build submissions are closed');
  if(!input||Object.keys(input).some(k=>!['requestKey','contract','allowNetwork'].includes(k))||input.allowNetwork!==undefined&&typeof input.allowNetwork!=='boolean')throw new Error('Invalid build submission');
  const encoded=JSON.stringify(input);if(Buffer.byteLength(encoded)>1048576)throw new Error('Build submission exceeds 1 MiB');
  const snapshot=JSON.parse(encoded),id=this.id(snapshot.requestKey),inputDigest=contentDigest(snapshot);
  compileBuildResources(snapshot.contract?.resources);
  const prior=readJson(this.file(id));
  if(prior){
   if(prior.inputDigest!==inputDigest)throw Object.assign(new Error('Build key has different inputs'),{code:'CONFLICT'});
   if(prior.status==='completed'){
    if(prior.stageVersion===1){try{lstatSync(this.stage(id));throw new Error('Completed build staging remains');}catch(error){if(error.code!=='ENOENT')throw error;}}
    const receipt=readJson(this.receipt(id));if(!receipt||contentDigest(receipt)!==prior.receiptDigest||!receipt.buildResources?.cleanup?.verified||!receipt.buildResources?.scheduling?.released)throw new Error('Completed build receipt invalid');
    if(await this.backend.resolve(receipt.image)!==receipt.image)throw new Error('Completed build image unavailable');
   }
   if(prior.cleanupVerified)await this.settleStage(prior);
   return {...prior,reused:true};
  }
  if(this.active.size+this.pendingAdmissions>=this.maxActive)throw Object.assign(new Error('Active build limit reached'),{code:'BUSY'});
  if(this.list().length>=10000)throw new Error('Retained build request limit reached');
  try{lstatSync(this.stage(id));throw new Error('Build staging path already exists');}catch(error){if(error.code!=='ENOENT')throw error;}
  const record={kind:'BuildJob',id,inputDigest,status:'accepted',stageVersion:1,stagingCleanupVerified:false,cleanupVerified:false,submittedAt:new Date().toISOString()};
  if(this.recordStore){this.recordStore.reserve(id,inputDigest);record.recordBudgetVersion=1;}
  try{
  if(this.stagePool){
   const allowanceBytes=snapshot.contract.stagingMaxBytes??DEFAULT_BUILD_STAGING_MAX_BYTES;
   if(!Number.isSafeInteger(allowanceBytes)||allowanceBytes<=BUILD_STAGING_CONTROL_BYTES)throw new Error('Invalid build staging byte ceiling');
   this.pendingAdmissions++;
   try{const reservation=await this.stagePool.reserve(id,{allowanceBytes,inputDigest});record.stagingReservation={fence:reservation.fence,allowanceBytes};}finally{this.pendingAdmissions--;}
   if(this.closed){record.status='incomplete';record.reason='shutdown-before-build-dispatch';try{lstatSync(this.stage(id));}catch(error){if(error.code!=='ENOENT')throw error;record.cleanupVerified=true;record.stagingCleanupVerified=true;}this.save(record);if(record.cleanupVerified)await this.settleStage(record);return {...record,reused:false};}
  }
  }catch(error){if(this.recordStore){record.status='incomplete';record.reason='build-admission-failed';record.stagingCleanupVerified=this.cleanStage(record);record.cleanupVerified=record.stagingCleanupVerified&&!this.scheduler.active().some(r=>r.owner===this.owner(id));this.save(record);if(record.cleanupVerified)await this.settleStage(record);}throw error;}
  this.save(record);
  const controller=new AbortController();this.controls.set(id,{controller,record});
  const work=Promise.resolve().then(async()=>{
   try{
    record.status='running';this.save(record);
    controller.signal.throwIfAborted();
    const receipt=await this.build(snapshot.contract,{backend:this.backend,allowNetwork:snapshot.allowNetwork===true,receiptFile:this.receipt(id),scheduler:this.scheduler,schedulerOwner:this.owner(id),stagingDirectory:this.stage(id),signal:controller.signal,writeSourceReceipt:this.recordWriter(id,'source'),writeLeaseReceipt:this.recordWriter(id,'lease'),physicalFence:this.physicalFence});
    controller.signal.throwIfAborted();
    if(!receipt.buildResources?.cleanup?.verified||!receipt.buildResources?.scheduling?.released)throw new Error('Build cleanup or reservation incomplete');
    record.stagingCleanupVerified=this.cleanStage(record);record.receiptDigest=contentDigest(receipt);record.image=receipt.image;record.cleanupVerified=true;record.status='completed';
   }catch(error){
    const lease=readJson(this.receipt(id)+'.lease.json');record.status='incomplete';record.reason=controller.signal.aborted?'build-cancelled':'build-failed';
    record.failure={message:typeof error?.message==='string'?error.message.slice(0,2048):String(error).slice(0,2048)};
    record.cleanupVerified=lease?lease.cleanup?.verified===true&&(!lease.scheduling?.fence||lease.scheduling.released===true):!this.scheduler.active().some(r=>r.owner===this.owner(id));
   }
   try{record.stagingCleanupVerified=this.cleanStage(record);}catch{record.stagingCleanupVerified=false;record.status='incomplete';record.reason='staging-cleanup-failed';}
   record.cleanupVerified=record.cleanupVerified&&record.stagingCleanupVerified;
   record.finishedAt=new Date().toISOString();this.save(record);if(record.cleanupVerified)await this.settleStage(record);
  });
  // Retain a handled promise so failure to persist still reaches shutdown.
  const settled=work.catch(error=>{this.persistenceFailure=error;}).finally(()=>{this.active.delete(id);this.controls.delete(id);});this.active.set(id,settled);
  return {...record,reused:false};
 }
 async recover(){
  if(this.active.size||this.pendingAdmissions)throw new Error('Cannot recover active build jobs');
  if(this.recordStore)for(const [id,r]of Object.entries(this.recordStore.policy.reservations)){if(!readJson(this.file(id))){if(r.phase==='settled')throw new Error('Settled build record is missing');const staging=(await this.stagePool?.records())?.[id];this.save({kind:'BuildJob',id,inputDigest:r.inputDigest,status:'accepted',stageVersion:1,recordBudgetVersion:1,...(staging?{stagingReservation:{fence:staging.fence,allowanceBytes:staging.allowanceBytes}}:{}),cleanupVerified:false,stagingCleanupVerified:false,reason:'interrupted-record-admission'});}}
  if(this.stagePool)for(const [id,r]of Object.entries(await this.stagePool.records())){if(!readJson(this.file(id))){if(r.status==='settled')throw new Error('Settled build job record is missing');this.save({kind:'BuildJob',id,inputDigest:r.inputDigest,status:'accepted',stageVersion:1,stagingReservation:{fence:r.fence,allowanceBytes:r.allowanceBytes},cleanupVerified:false,stagingCleanupVerified:false,reason:'interrupted-staging-admission'});}}
  const results=[];
  for(const record of this.list()){
   if(record.status==='completed'||record.status==='incomplete'&&record.cleanupVerified){await this.settleStage(record);continue;}
   const neverStarted=record.status==='accepted';
   record.status='incomplete';record.reason='interrupted-build-not-replayed';record.cleanupVerified=false;this.save(record);
   try{
    const file=this.receipt(record.id)+'.lease.json',lease=readJson(file);
    if(lease){if(lease.scheduling?.owner!==this.owner(record.id))throw new Error('Build lease owner mismatch');const recovered=await recoverBuildLease({backend:this.backend,receiptFile:file,scheduler:this.scheduler,writeReceipt:this.recordWriter(record.id,'lease')});record.cleanupVerified=recovered.cleanup.verified===true;}
    else record.cleanupVerified=!this.scheduler.active().some(r=>r.owner===this.owner(record.id));
    record.stagingCleanupVerified=this.cleanStage(record,neverStarted);
    record.cleanupVerified=record.cleanupVerified&&record.stagingCleanupVerified;
   }catch{record.cleanupVerified=false;record.recoveryFailed=true;}
   this.save(record);if(record.cleanupVerified)await this.settleStage(record);results.push(record);
  }
  return results;
 }
 close(){return this.closing??=(async()=>{this.closed=true;for(const id of this.controls.keys()){try{this.cancel(id);}catch(error){this.persistenceFailure=error;}}await Promise.allSettled(this.submissions);await Promise.all(this.active.values());try{if(this.persistenceFailure)throw this.persistenceFailure;if(this.list().some(record=>record.cleanupVerified!==true))throw new Error("Build cleanup remains unverified");}finally{this.unlock();}})();}
}
