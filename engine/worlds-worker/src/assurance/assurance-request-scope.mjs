import {AsyncLocalStorage} from 'node:async_hooks';
import fs from 'node:fs';
import {validFileIdPart} from '@thewrkr/worlds-store/core/file-identity';
import path from 'node:path';
import {hostname} from 'node:os';
import {createHash} from 'node:crypto';
import {atomicWrite} from '@thewrkr/worlds-store/core/persistence';
import {processOwnerIdentity} from '@thewrkr/worlds-worker/process/process-owner';
// Which cloud host this is (a GCP proof host's incarnation): ee/proof sets the observer; on a laptop or CI there is none.
let observeGcpHostIncarnation=async()=>null;
export function setHostIncarnationObserver(observe){observeGcpHostIncarnation=observe;}
const scopes=new AsyncLocalStorage();
export async function createAssuranceRequestScope(file,identity,engineId,writerFence,sourceAuthority,backend){
  const hostIncarnation=await observeGcpHostIncarnation(backend);
  if(hostIncarnation&&(!sourceAuthority||typeof sourceAuthority.sourceAccessRef!=='string'
    ||!Number.isSafeInteger(sourceAuthority.grantGeneration)||sourceAuthority.grantGeneration<1))
    throw new Error('GCP request needs an exact source grant epoch');
  const record={kind:'WorldsAssuranceResourceScope',version:1,identity,
    ...(sourceAuthority?{sourceAuthority}:{}),...(hostIncarnation?{hostIncarnation}:{}),
    ...(writerFence?{writerFence}:{}),...(engineId?{engineId}:{}),ownerPid:process.pid,
    ownerHost:hostname(),ownerIdentity:await processOwnerIdentity(process.pid),resources:[],pendingMutations:[],createdAt:new Date().toISOString()};
  if(hostIncarnation&&record.ownerIdentity?.split(':')[1]!==hostIncarnation.bootId)
    throw new Error('GCP host boot differs from daemon process owner');
  if(fs.existsSync(file))throw new Error('Request resource scope already exists');
  atomicWrite(file,record);
  return {file,record};
}
export const withAssuranceRequestScope=(scope,run)=>scopes.run(scope,run);
export const currentAssuranceRequestScope=()=>scopes.getStore()?.record.identity;
export function registerAssuranceResource(resource){
  const scope=scopes.getStore();if(!scope)return;
  validateResource(resource);
  if(scope.record.resources.some(item=>JSON.stringify(item)===JSON.stringify(resource)))return;
  if(scope.record.resources.length>=1024)throw new Error('Request resource manifest limit reached before allocation');
  scope.record.resources.push({...resource,...(!resource.engineId&&scope.record.engineId?{engineId:scope.record.engineId}:{})});atomicWrite(scope.file,scope.record);
}
/** An external Docker create may finish after the client process disappears.
 * Persist uncertainty before sending the create, and clear it only after the
 * command has definitively returned and owned cleanup can be verified. */
export function markAssuranceMutationPending(id){
  const scope=scopes.getStore();if(!scope)return;
  if(!/^[a-f0-9-]{36}$/u.test(id)||!Array.isArray(scope.record.pendingMutations)||scope.record.pendingMutations.length>=128)throw Error('Invalid request mutation identity');
  if(scope.record.pendingMutations.includes(id))throw Error('Request mutation is already pending');
  scope.record.pendingMutations.push(id);atomicWrite(scope.file,scope.record);
}
export function clearAssuranceMutationPending(id){
  const scope=scopes.getStore();if(!scope)return;
  const index=scope.record.pendingMutations?.indexOf(id);
  if(index===undefined||index<0)throw Error('Request mutation is not pending');
  scope.record.pendingMutations.splice(index,1);atomicWrite(scope.file,scope.record);
}
/** Read-only operator obligation. This never changes the settlement fence:
 * neither elapsed time nor a momentarily absent Docker name proves that an
 * already accepted Engine request cannot commit later. */
export function readAssuranceMutationObligation(file,identity){
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw new Error('Invalid request resource scope file');
  const record=JSON.parse(fs.readFileSync(file,'utf8'));
  if(record.kind!=='WorldsAssuranceResourceScope'||record.version!==1
    ||JSON.stringify(record.identity)!==JSON.stringify(identity)
    ||!Array.isArray(record.pendingMutations)||record.pendingMutations.length>128
    ||record.pendingMutations.some(id=>typeof id!=='string'||!/^[a-f0-9-]{36}$/u.test(id))
    ||typeof record.engineId!=='string'||!record.engineId
    ||typeof record.ownerHost!=='string'||!record.ownerHost
    ||typeof record.ownerIdentity!=='string'||!record.ownerIdentity
    ||!Number.isSafeInteger(record.ownerPid)||record.ownerPid<1
    ||typeof record.writerFence?.id!=='string'||!record.writerFence.id)
    throw new Error('Request mutation recovery identity mismatch');
  if(record.pendingMutations.length===0)return null;
  const epoch={identity,engineId:record.engineId,ownerHost:record.ownerHost,
    ownerPid:record.ownerPid,ownerIdentity:record.ownerIdentity,writerFence:record.writerFence,
    sourceAuthority:record.sourceAuthority??null,hostIncarnation:record.hostIncarnation??null,
    pendingMutations:[...record.pendingMutations]};
  const gcpPinned=record.hostIncarnation?.kind==='GcpProofHostIncarnation';
  return Object.freeze({kind:'WorldsExternalMutationRecoveryObligation',version:1,
    identity,epochDigest:`sha256:${createHash('sha256').update(JSON.stringify(epoch)).digest('hex')}`,
    engineId:record.engineId,pendingMutationCount:record.pendingMutations.length,
    sourceAuthority:record.sourceAuthority??null,hostIncarnation:record.hostIncarnation??null,
    status:'host-retirement-proof-required',
    requiredAction:gcpPinned
      ? 'Stop the exact provisioned GCP VM through control, then restart that same numeric instance. Worlds independently re-reads provider metadata and the new kernel boot before exact owned-resource cleanup can settle this request.'
      : 'This request has no provider-pinned host incarnation. Keep it unsettled; a shared Docker engine restart or an empty resource listing cannot discharge it.',
    automaticDischargeAvailable:gcpPinned});
}
export async function recoverAssuranceRequestScope(file,{identity,recover,settledOwner=false,engineId,writerFence,backend}){
  const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>1024*1024)throw new Error('Invalid request resource scope file');
  const record=JSON.parse(fs.readFileSync(file,'utf8'));
  if(record.kind!=='WorldsAssuranceResourceScope'||record.version!==1||JSON.stringify(record.identity)!==JSON.stringify(identity)||!Array.isArray(record.resources)||record.resources.length>1024
    ||record.pendingMutations!==undefined&&(!Array.isArray(record.pendingMutations)||record.pendingMutations.length>128||record.pendingMutations.some(id=>typeof id!=='string'||!/^[a-f0-9-]{36}$/u.test(id))))throw new Error('Request resource scope identity mismatch');
  if(record.engineId&&record.engineId!==engineId)throw new Error('Request engine identity changed');
  const fenced=Boolean(writerFence&&record.writerFence&&JSON.stringify(writerFence)===JSON.stringify(record.writerFence));
  if(record.ownerHost!==hostname()&&!fenced)throw new Error('Request resource owner is on a different host');
  let alive=!fenced;try{if(!fenced)process.kill(record.ownerPid,0);}catch(error){if(error.code==='ESRCH')alive=false;else throw error;}
  if(alive&&record.ownerIdentity){const now=await processOwnerIdentity(record.ownerPid);if(now&&now!==record.ownerIdentity)alive=false;}
  if(alive&&!fenced&&!(settledOwner&&record.ownerPid===process.pid&&record.ownerIdentity===await processOwnerIdentity(process.pid)))throw new Error('Request resource owner remains live');
  const resources=[];
  const order={world:0,container:1,"docker-container":1,"docker-volume":2,build:2,"image-write":2,"source-image-custody":3,"build-storage":3,"docker-image":4,materialization:4,source:5,"temporary-file":6,"temporary-directory":7};
  for(const resource of [...record.resources].sort((a,b)=>(order[a.kind]??99)-(order[b.kind]??99))){validateResource(resource);const result=await recover(resource);if(result?.verified!==true)throw new Error('Request resource cleanup remains unconfirmed');resources.push({resource,result});}
  if(record.pendingMutations?.length){
    const old=record.hostIncarnation,current=await observeGcpHostIncarnation(backend);
    if(old?.kind!=='GcpProofHostIncarnation'||old.version!==1||!current
      ||old.projectId!==current.projectId||old.zone!==current.zone||old.instanceId!==current.instanceId
      ||old.dockerSocket!=='/run/docker.sock'||old.dockerSocket!==current.dockerSocket
      ||old.bootId===current.bootId||record.ownerIdentity?.split(':')[1]!==old.bootId
      ||typeof record.sourceAuthority?.sourceAccessRef!=='string'
      ||!Number.isSafeInteger(record.sourceAuthority?.grantGeneration)||record.sourceAuthority.grantGeneration<1)
      throw new Error('External Docker mutation may still commit after request owner stopped');
    // The same provider VM now runs a different kernel boot. Old dockerd and
    // containerd processes cannot survive it, and every exact owned resource
    // above was removed or verified absent on this new boot.
    record.recoveredMutation={kind:'GcpProofHostBootRetirement',version:1,
      previous:old,current,sourceAuthority:record.sourceAuthority,
      mutationIds:[...record.pendingMutations],verifiedAt:new Date().toISOString()};
    record.pendingMutations=[];atomicWrite(file,record);
  }
  const receipt={kind:'WorldsAssuranceRequestCleanup',version:1,identity,verified:true,resources,
    ...(record.recoveredMutation?{recoveredMutation:record.recoveredMutation}:{}),finishedAt:new Date().toISOString()};
  atomicWrite(file+'.cleanup.json',receipt);return receipt;
}

function validateResource(resource){
 if(!resource||!['container','source','build','build-storage','image-write','world','docker-container','docker-volume','docker-image','temporary-file','temporary-directory','materialization','source-image-custody'].includes(resource.kind))throw new Error('Invalid request resource kind');
 if(resource.kind==='materialization'&&(!path.isAbsolute(resource.recordFile??'')||!/^[a-f0-9-]{36}$/.test(resource.id??'')||!/^sha256:[a-f0-9]{64}$/.test(resource.identityDigest??'')||path.basename(resource.recordFile)!==resource.id+'.json'||path.basename(path.dirname(resource.recordFile))!=='operations'))throw new Error('Invalid materialization resource identity');
 if(['container','source','build','build-storage','image-write','source-image-custody','world'].includes(resource.kind)&&(!path.isAbsolute(resource.recordFile??'')||typeof resource.id!=='string'||resource.id.length>256))throw new Error('Invalid request lease identity');
 if(['temporary-file','temporary-directory'].includes(resource.kind)&&(!path.isAbsolute(resource.path??'')||!validFileIdPart(resource.device)||!validFileIdPart(resource.inode)||String(resource.inode)==='0'))throw new Error('Invalid temporary resource identity');
 if(['docker-container','docker-volume','docker-image'].includes(resource.kind)&&(!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(resource.name??resource.tag??'')||typeof resource.engineId!=='string'||!resource.engineId||resource.label?.key!=='dev.worlds.request-resource'||!/^[a-f0-9-]{36}$/.test(resource.label?.value??'')))throw new Error('Invalid Docker resource ownership');
}
