import fs from 'node:fs';
import path from 'node:path';
import {atomicWrite,exclusiveLock,readJson} from '@thewrkr/worlds-store/core/persistence';
import {scanEvidenceFiles} from '@thewrkr/worlds-store/evidence/evidence-files';
import {EvidencePool} from '@thewrkr/worlds-store/evidence/evidence-pool';

const amount=value=>{if(!Number.isSafeInteger(value)||value<0)throw new Error('Invalid evidence storage byte amount');return value;};
/** Single-journal-writer admission for one evidence store. No deletion. */
export class EvidenceStorage {
 static managed(directory){return EvidencePool.configured(path.dirname(path.resolve(directory)));}
 static configured(directory){try{fs.lstatSync(path.join(directory,'.evidence-storage'));return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
 constructor({directory,maxBytes,sealMetadataMaxBytes,physicalFence}){
  if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('Invalid evidence storage physical directory fence');this.physicalFence=physicalFence;
  this.directory=path.resolve(directory);const present=EvidenceStorage.configured(this.directory);
  if(EvidenceStorage.managed(this.directory)){this.pool=new EvidencePool({directory:path.dirname(this.directory)});this.storeId=path.basename(this.directory);this.pool.recoverSealed();this.pool.reserve(this.storeId);if(!present){maxBytes??=this.pool.policy.storeMaxBytes;sealMetadataMaxBytes??=this.pool.policy.sealMetadataMaxBytes;}}
  if(!present){if(amount(maxBytes)<1)throw new Error('Positive evidence storage policy required');sealMetadataMaxBytes??=4096;amount(sealMetadataMaxBytes);if(sealMetadataMaxBytes<2||sealMetadataMaxBytes>=maxBytes)throw new Error('Evidence seal metadata budget must fit storage policy');}
  fs.mkdirSync(this.directory,{recursive:true,mode:0o700});if(!fs.lstatSync(this.directory).isDirectory()||fs.lstatSync(this.directory).isSymbolicLink())throw new Error('Evidence directory must be regular');this.directory=fs.realpathSync(this.directory);
  const control=path.join(this.directory,'.evidence-storage');fs.mkdirSync(control,{recursive:true,mode:0o700});if(!fs.lstatSync(control).isDirectory()||fs.lstatSync(control).isSymbolicLink())throw new Error('Evidence policy directory must be regular');this.file=path.join(control,'policy.json');
  const release=exclusiveLock(control);try{
   if(present||fs.existsSync(this.file)){this.policy=this.load();if(maxBytes!==undefined&&maxBytes!==this.policy.maxBytes||sealMetadataMaxBytes!==undefined&&sealMetadataMaxBytes!==this.policy.sealMetadataMaxBytes)throw new Error('Evidence policy differs from persisted policy');}
   else{this.policy={kind:'EvidenceStoragePolicy',version:1,maxBytes,sealMetadataMaxBytes};const publish=()=>atomicWrite(this.file,this.policy),maximumWriteBytes=Buffer.byteLength(JSON.stringify(this.policy,null,2));if(this.physicalFence)this.physicalFence.withAdmission({writer:'evidence-storage-policy',maximumWriteBytes},publish);else publish();}
  }finally{release();}
  if(this.pool&&this.policy.maxBytes>this.pool.policy.storeMaxBytes)throw new Error('Evidence store policy exceeds shared commitment');
 }
 load(){let stat;try{stat=fs.lstatSync(this.file);}catch(error){if(error.code==='ENOENT')throw new Error('Persisted evidence policy is missing');throw error;}if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4096)throw new Error('Invalid evidence policy file');const value=readJson(this.file);if(value?.kind!=='EvidenceStoragePolicy'||value.version!==1||amount(value.maxBytes)<1||amount(value.sealMetadataMaxBytes)<2||value.sealMetadataMaxBytes>=value.maxBytes)throw new Error('Invalid evidence policy');return value;}
 scan(){return scanEvidenceFiles(this.directory);}

 status(tailBytes=0){const current=this.load();if(JSON.stringify(current)!==JSON.stringify(this.policy))throw new Error('Evidence policy changed while open');const inventory=this.scan();amount(tailBytes);const chargedBytes=amount(inventory.retainedBytes+tailBytes);return {...inventory,maxBytes:current.maxBytes,terminalReservedBytes:tailBytes,chargedBytes,availableBytes:Math.max(0,current.maxBytes-chargedBytes),overBudget:chargedBytes>current.maxBytes,scope:'One evidence journal and blob directory plus reserved case-failure/seal bytes; excludes claims, telemetry, browser staging, policy/lock files and filesystem allocation overhead'};}
 admit(newBytes,tailBytes){this.pool?.assertWritable(this.storeId);amount(newBytes);const status=this.status(tailBytes);if(newBytes>status.availableBytes||status.overBudget)throw Object.assign(new Error('Evidence storage quota exhausted'),{code:'EVIDENCE_STORAGE_FULL'});return status;}
 settleSeal(capsule){return this.pool?.settleSealed(this.storeId,capsule.digest);}
}
