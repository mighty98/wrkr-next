import fs from 'node:fs';
import path from 'node:path';
import {DurableJournal,contentDigest} from '@thewrkr/worlds-core/state/state';
/** Explicit consumer references. Pins never certify artifact availability or fidelity. */
export class RetentionPins {
 #journal;
 constructor({directory,maxPins,physicalFence}){
  this.physicalFence=physicalFence;
  this.directory=path.resolve(directory);const existed=fs.existsSync(this.directory);fs.mkdirSync(this.directory,{recursive:true,mode:0o700});const root=fs.lstatSync(this.directory);if(!root.isDirectory()||root.isSymbolicLink())throw new Error('Pin directory must be regular');this.directory=fs.realpathSync(this.directory);const file=path.join(this.directory,'pins.jsonl');
  if(existed&&!fs.existsSync(file))throw new Error('Retained pin journal missing');
  if(fs.existsSync(file)){const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>64*1024**2)throw new Error('Pin journal invalid or exceeds read bound');}
  this.#journal=new DurableJournal(file,{physicalFence,physicalWriter:'retention-pin'});
  try{if(!this.#journal.entries.length){const limit=maxPins??10000;if(!Number.isSafeInteger(limit)||limit<1||limit>10000)throw new Error('Invalid retained pin limit');this.#journal.append('pins.open',{version:1,maxPins:limit});}
   const first=this.#journal.entries[0];if(first.type!=='pins.open'||first.data.version!==1||!Number.isSafeInteger(first.data.maxPins)||first.data.maxPins<1||first.data.maxPins>10000)throw new Error('Invalid retained pin policy');this.maxPins=first.data.maxPins;if(maxPins!==undefined&&maxPins!==this.maxPins)throw new Error('Pin policy differs from persisted policy');this.records();
  }catch(error){this.#journal.close();throw error;}
 }
 key(value){if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value))throw new Error('Invalid pin request key');return contentDigest(value);}
 input(value){if(!value||Object.keys(value).some(k=>!['artifact','consumer','reason'].includes(k)))throw new Error('Invalid pin input');const {artifact,consumer,reason}=value;if(!artifact||Object.keys(artifact).some(k=>!['kind','digest'].includes(k))||!['checkpoint','evidence-capsule','build-receipt'].includes(artifact.kind)||!/^sha256:[a-f0-9]{64}$/.test(artifact.digest))throw new Error('Pin requires exact artifact identity');for(const text of [consumer,reason])if(typeof text!=='string'||text.length<1||Buffer.byteLength(text)>512||/[\0\r\n]/.test(text))throw new Error('Invalid pin consumer or reason');return structuredClone({artifact,consumer,reason});}
 records(){const records=new Map();for(const e of this.#journal.entries.slice(1)){const d=e.data;if(e.type==='pin.acquire'){const input=this.input(d.input);if(records.has(d.id)||!/^sha256:[a-f0-9]{64}$/.test(d.id)||contentDigest(input)!==d.inputDigest)throw new Error('Invalid pin acquisition');records.set(d.id,{id:d.id,input,inputDigest:d.inputDigest,status:'active'});}else if(e.type==='pin.release'){const record=records.get(d.id);if(!record||record.status!=='active'||d.inputDigest!==record.inputDigest)throw new Error('Invalid pin release');record.status='released';}else throw new Error('Unknown pin event');}if(records.size>this.maxPins)throw new Error('Retained pin limit exceeded');return records;}
 acquire(requestKey,input){const id=this.key(requestKey),value=this.input(input),inputDigest=contentDigest(value),records=this.records(),prior=records.get(id);if(prior){if(prior.inputDigest!==inputDigest)throw new Error('Pin key has different inputs');return {...prior,reused:true};}if(records.size>=this.maxPins)throw Object.assign(new Error('Retained pin limit reached'),{code:'PIN_STORAGE_FULL'});this.#journal.append('pin.acquire',{id,input:value,inputDigest});return {...this.records().get(id),reused:false};}
 release(requestKey){const id=this.key(requestKey),record=this.records().get(id);if(!record)throw new Error('Unknown pin');if(record.status==='released')return {...record,reused:true};this.#journal.append('pin.release',{id,inputDigest:record.inputDigest});return {...this.records().get(id),reused:false};}
 status(){const records=[...this.records().values()];return {maxPins:this.maxPins,retained:records.length,active:records.filter(r=>r.status==='active'),released:records.filter(r=>r.status==='released').length,journalHead:this.#journal.head,scope:'Explicit immutable artifact references; released keys remain non-reusable tombstones. Does not verify availability or perform pruning.'};}
 close(){this.#journal.close();}
}
