import {contentDigest} from '@thewrkr/worlds-core/state/state';
const amount=(v,label)=>{if(!Number.isSafeInteger(v)||v<0)throw new Error('Invalid build record '+label);return v;};
const add=(a,b)=>amount(a+b,'byte total');
export const BUILD_RECORD_LIMITS=Object.freeze({job:65536,source:2097152,lease:65536});
const roles=Object.keys(BUILD_RECORD_LIMITS);
export function buildRecordFile(id,role){
 if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)||!roles.includes(role))throw new Error('Invalid build record identity');
 return id+({job:'.json',source:'.source.json',lease:'.source.json.lease.json'})[role];
}
/** Pure projection: callers must persist reservations before dispatch and bound every writer. */
export function projectBuildRecordBudget({policy,records}){
 if(policy?.kind!=='BuildRecordPolicy'||policy.version!==1||!policy.reservations||Array.isArray(policy.reservations)||!records||Array.isArray(records))throw new Error('Invalid build record policy');
 if(amount(policy.maxBytes,'ceiling')<1)throw new Error('Positive build record ceiling required');
 const limits=policy.limits;
 if(!limits||Object.keys(limits).length!==roles.length)throw new Error('Invalid build record limits');
 for(const role of roles)if(amount(limits[role],role+' ceiling')<1)throw new Error('Positive build record limits required');
 let retainedBytes=Buffer.byteLength(JSON.stringify(policy,null,2)),reservedRemainingBytes=0;const reservations=[];
 for(const [file,record]of Object.entries(records)){
  if(!/^[a-f0-9]{64}(\.json|\.source\.json|\.source\.json\.lease\.json)$/.test(file))throw new Error('Invalid build record filename');
  retainedBytes=add(retainedBytes,amount(record.bytes,'observed bytes'));
 }
 for(const [id,reservation]of Object.entries(policy.reservations)){
  buildRecordFile(id,'job');
  if(!reservation||!['active','settled'].includes(reservation.phase)||!/^sha256:[a-f0-9]{64}$/.test(reservation.inputDigest))throw new Error('Invalid build record reservation');
  let remainingBytes=0;
  for(const role of roles){const bytes=records[buildRecordFile(id,role)]?.bytes??0;if(bytes>limits[role])throw Object.assign(new Error('Build record exceeds reserved file allowance'),{code:'BUILD_RECORD_GROWTH_FULL',details:{id,role,bytes,maxBytes:limits[role]}});if(reservation.phase==='active')remainingBytes=add(remainingBytes,limits[role]-bytes);}
  // The phase transition uses padding: active + one byte = settled. No
  // settlement timestamp is added outside the already reserved job record.
  if(reservation.padding!==(reservation.phase==='active'?'x':''))throw new Error('Invalid build record transition padding');
  reservedRemainingBytes=add(reservedRemainingBytes,remainingBytes);reservations.push({id,phase:reservation.phase,remainingBytes});
 }
 const chargedBytes=add(retainedBytes,reservedRemainingBytes);
 return {maxBytes:policy.maxBytes,retainedBytes,reservedRemainingBytes,chargedBytes,availableBytes:Math.max(0,policy.maxBytes-chargedBytes),overBudget:chargedBytes>policy.maxBytes,reservations,scope:'Build job/source/lease logical files plus policy and future active file allowances; excludes staging, scheduler journals, lock files, temporary physical copies and OCI storage.'};
}
export function assertBuildRecordBudget(input){const status=projectBuildRecordBudget(input);if(status.overBudget)throw Object.assign(new Error('Build record storage quota exhausted'),{code:'BUILD_RECORD_STORAGE_FULL',details:status});return status;}
/** No backend claim: validates the durable prerequisites for settling a byte hold. */
export function assertBuildRecordSettlement(id,reservation,{job,source,lease}){
 buildRecordFile(id,'job');
 if(!job||job.id!==id||job.inputDigest!==reservation.inputDigest||!['completed','incomplete'].includes(job.status)||job.cleanupVerified!==true||job.stagingCleanupVerified!==true)throw new Error('Verified terminal build record required');
 if(lease&&(lease.cleanup?.verified!==true||lease.scheduling?.fence&&lease.scheduling.released!==true))throw new Error('Build resource cleanup and scheduler release required');
 if(job.status==='completed'&&(!source||contentDigest(source)!==job.receiptDigest||source.buildResources?.cleanup?.verified!==true||source.buildResources?.scheduling?.released!==true))throw new Error('Verified source receipt required');
}
