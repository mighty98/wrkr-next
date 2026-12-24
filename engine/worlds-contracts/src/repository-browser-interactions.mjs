import {createHash} from 'node:crypto';
import {validateRepositoryBrowserInput} from './repository-browser-proof.mjs';

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const exact=(value,names)=>object(value)&&Object.keys(value).sort().join(',')===[...names].sort().join(',');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const fail=message=>{throw Error(`Browser interaction evidence ${message}`);};

/** Replays reviewed window ownership and binds each transfer to its exact
 * action. This checks controller observations, not target-authored narratives. */
export function validateRepositoryBrowserInteractions(input,receipt){
 validateRepositoryBrowserInput(input);
 if(!object(receipt)||typeof receipt.origin!=='string'||!Array.isArray(receipt.transfers)
  ||!Array.isArray(receipt.windows)||!Array.isArray(receipt.observations))fail('is missing');
 const transfers=receipt.transfers,events=receipt.windows;
 let transferIndex=0,eventIndex=0,active='product';
 const owned=new Map([['product',true]]);
 const observations=new Map();
 for(const observation of receipt.observations){
  if(!object(observation)||observations.has(observation.stepIndex))fail('duplicates an observation');
  observations.set(observation.stepIndex,observation);
 }
 const checkObservation=index=>{
  const observed=observations.get(index);
  if(!observed||observed.window!==active||owned.get(active)!==true||observed.origin!==receipt.origin)
   fail('does not identify its active owned window');
 };
 let checkpoints=0;
 for(let index=0;index<input.actions.length;index++){
  const action=input.actions[index];
  if(action.action==='upload'||action.action==='download'){
   const event=transfers[transferIndex++];
   if(!exact(event,['stepIndex','direction','name','mimeType','bytes','digest'])
    ||event.stepIndex!==index||event.direction!==action.action
    ||typeof event.name!=='string'||!event.name||event.name.length>4096||event.name.includes('\0')
    ||event.mimeType!==null&&(typeof event.mimeType!=='string'||event.mimeType.length>4096||event.mimeType.includes('\0'))
    ||!Number.isSafeInteger(event.bytes)||event.bytes<0||typeof event.digest!=='string'||!/^[a-f0-9]{64}$/u.test(event.digest))
    fail('has invalid transfer identity or bounds');
   if(action.action==='upload'){
    const bytes=Buffer.from(action.file.contentBase64,'base64');
    if(event.name!==action.file.name||event.mimeType!==action.file.mimeType||event.bytes!==bytes.length||event.digest!==digest(bytes))
     fail('does not match the reviewed upload bytes');
   }else if(event.bytes>action.maximumBytes||action.expectedName!==null&&event.name!==action.expectedName)
    fail('does not match the reviewed download bounds');
  }
  if(['open-window','identify-window','switch-window','close-window'].includes(action.action)){
   const event=events[eventIndex++],kind=action.action.slice(0,-7);
   if(!exact(event,['stepIndex','action','name','origin'])||event.stepIndex!==index
    ||event.action!==kind||event.name!==action.name||event.origin!==receipt.origin)
    fail('does not match a reviewed same-origin window action');
   if(kind==='open'){
    if(owned.has(action.name)||owned.size>=5)fail('reuses a window or exceeds owned capacity');
    owned.set(action.name,false);
   }else if(kind==='identify'){
    if(action.name==='product'||!owned.has(action.name)||action.origin!==receipt.origin)fail('identifies an unowned origin');
    owned.set(action.name,true);
   }else if(kind==='switch'){
    if(owned.get(action.name)!==true)fail('switches to an unidentified window');
    active=action.name;
   }else{
    if(action.name==='product'||action.name===active||!owned.has(action.name))fail('closes an unowned, product, or active window');
    owned.delete(action.name);
   }
  }
  if(action.action==='observe'){checkObservation(index);checkpoints++;}
 }
 if(transferIndex!==transfers.length||eventIndex!==events.length||observations.size!==checkpoints+1)
  fail('contains unreviewed transfers, windows or observations');
 checkObservation(null);
 return receipt;
}
