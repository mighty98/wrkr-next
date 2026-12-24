import fs from 'node:fs';
import {DurableJournal} from '@thewrkr/worlds-core/state/state';
const valid=p=>{if(p?.version!==1||!Number.isSafeInteger(p.maxBytes)||p.maxBytes<4096||p.maxBytes>67108864||p.reserveBytes!==1024||typeof p.exhaustOnFull!=='boolean'||p.poolBinding!==undefined&&!/^sha256:[a-f0-9]{64}$/.test(p.poolBinding))throw new Error('Invalid persisted journal budget');return p;};
function header(file){
 let stat;try{stat=fs.lstatSync(file);}catch(e){if(e.code==='ENOENT')return {size:0};throw e;}
 if(!stat.isFile()||stat.isSymbolicLink())throw new Error('Journal must be regular');
 const fd=fs.openSync(file,'r');try{const bytes=Buffer.alloc(Math.min(stat.size,65536)),n=fs.readSync(fd,bytes,0,bytes.length,0),end=bytes.subarray(0,n).indexOf(10);if(end<0)return {size:stat.size};const entry=JSON.parse(bytes.subarray(0,end));return {size:stat.size,policy:entry.type==='storage.policy'?valid(entry.data):undefined};}finally{fs.closeSync(fd);}
}
/** Optional bounded hash-chain journal. Storage markers are hidden from domain entries. */
export class AdmissionJournal{
 constructor(path,{maxBytes,exhaustOnFull,poolBinding,beforeWrite,physicalFence}={}){
  if(beforeWrite!==undefined&&typeof beforeWrite!=='function')throw new Error('Invalid journal pool admission callback');
  if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('Invalid journal physical directory fence');
  this.path=path;this.failed=false;this.terminal=false;this.physicalFence=physicalFence;const observed=header(path);
  this.policy=observed.policy;
  if(this.policy){if(maxBytes!==undefined&&maxBytes!==this.policy.maxBytes||exhaustOnFull!==undefined&&exhaustOnFull!==this.policy.exhaustOnFull)throw new Error('Journal budget differs from persisted policy');}
  else if(maxBytes!==undefined){if(observed.size)throw new Error('Existing journal requires explicit budget migration');this.policy=valid({version:1,maxBytes,reserveBytes:1024,exhaustOnFull:exhaustOnFull??false,...(poolBinding===undefined?{}:{poolBinding})});}
  if(this.policy?.poolBinding!==poolBinding||poolBinding!==undefined&&!beforeWrite)throw new Error('Matching journal pool binding and admission required');
  this.bytes=observed.size;
  this.journal=new DurableJournal(path,{...(this.policy?{maxReadBytes:this.policy.maxBytes}:{}),beforeAppend:({bytes})=>{beforeWrite?.();if(this.policy&&this.bytes+bytes>this.policy.maxBytes-(this.terminal?0:this.policy.reserveBytes))throw Object.assign(new Error('Journal storage quota exhausted'),{code:'JOURNAL_STORAGE_FULL'});}});
  try{
   this.bytes=fs.statSync(path).size;
   const first=this.journal.entries[0];
   if(this.policy){if(first){if(first.type!=='storage.policy'||JSON.stringify(first.data)!==JSON.stringify(this.policy))throw new Error('Journal policy identity changed');}else this.journal.append('storage.policy',this.policy);}
   else if(first?.type==='storage.policy')throw new Error('Journal policy appeared during open');
   this.bytes=fs.statSync(path).size;
  }catch(error){this.journal.close();throw error;}
 }
 get entries(){return this.journal.entries.filter(e=>!['storage.policy','storage.exhausted'].includes(e.type));}
 get head(){return this.journal.head;}
 get exhausted(){return this.failed||this.journal.entries.some(e=>e.type==='storage.exhausted');}
 status(){return {configured:!!this.policy,...(this.policy??{}),bytes:this.bytes,exhausted:this.exhausted,scope:'One logical journal with reserved exhaustion marker; not shared or physical capacity'};}
 invalidate(){
  if(this.journal.entries.some(e=>e.type==='storage.exhausted')){this.failed=true;return;}
  this.failed=true;this.terminal=true;
  try{this.journal.append('storage.exhausted',{reason:'incomplete-observation'});this.bytes=fs.statSync(this.path).size;}finally{this.terminal=false;}
 }
 append(type,data){
  if(['storage.policy','storage.exhausted'].includes(type))throw new Error('Reserved journal record type');
  if(this.exhausted)throw Object.assign(new Error('Journal is incomplete after storage exhaustion'),{code:'JOURNAL_INCOMPLETE'});
  try{const payload=JSON.stringify(data);const append=()=>this.journal.append(type,data);const result=this.physicalFence?this.physicalFence.withAdmission({writer:'admission-journal',maximumWriteBytes:Buffer.byteLength(payload)+1024},append).result:append();this.bytes=fs.statSync(this.path).size;return result;}
  catch(error){
   if(this.policy?.exhaustOnFull){this.failed=true;if(error.code==='JOURNAL_STORAGE_FULL'){this.terminal=true;try{this.journal.append('storage.exhausted',{reason:'quota-exhausted'});this.bytes=fs.statSync(this.path).size;}catch(terminalError){error.terminalError=terminalError.message;}finally{this.terminal=false;}}}
   throw error;
  }
 }
 close(){this.journal.close();}
}
