import {recentEventBytes} from '@thewrkr/worlds-store/core/recent-events';
const amount=(value,label)=>{if(!Number.isSafeInteger(value)||value<0)throw new Error('Invalid '+label);return value;};
const add=(a,b)=>amount(a+b,'record byte total');
/** Byte contribution of an object value nested in the root worlds map. */
export function worldRecordBytes(value){
 if(value===undefined)return 0;
 const text=JSON.stringify(value,null,2);if(text===undefined)throw new Error('Invalid world record');
 return Buffer.byteLength(text,'utf8')+4*(text.split('\n').length-1);
}
/**
 * Pure admission projection. Reservations must be persisted with the candidate
 * state by the coordinator. This function grants no lease and certifies no cleanup.
 */
export function projectWorldRecordBudget(state,{maxBytes,eventMaxBytes,controlReserveBytes=0,reservations={}}){
 amount(maxBytes,'record ceiling');amount(eventMaxBytes,'event ceiling');amount(controlReserveBytes,'control reserve');
 if(maxBytes<1||eventMaxBytes<2||!state||!state.worlds||!Array.isArray(state.events)||!reservations||Array.isArray(reservations))throw new Error('Invalid world record budget input');
 for(const [id,world]of Object.entries(state.worlds))if(!Object.hasOwn(reservations,id)&&(world?.status!=='destroyed'||world?.cleanup?.verified!==true))throw Object.assign(new Error('Live or uncertain world lacks a record reservation'),{code:'WORLD_RECORD_RESERVATION_MISSING',details:{id}});
 const retainedBytes=Buffer.byteLength(JSON.stringify(state,null,2),'utf8');
 const eventBytes=recentEventBytes(state.events);if(eventBytes>eventMaxBytes)throw new Error('Event array exceeds reserved ceiling');
 const sequenceReserveBytes=state.sequence===undefined?0:String(Number.MAX_SAFE_INTEGER).length-String(amount(state.sequence,'event sequence')).length;
 let reservedRemainingBytes=add(add(eventMaxBytes-eventBytes,controlReserveBytes),sequenceReserveBytes);const records=[];
 for(const [id,reservation]of Object.entries(reservations)){
  if(!reservation||!['active','cleanup'].includes(reservation.phase))throw new Error('Invalid world record reservation phase');
  const allowanceBytes=amount(reservation.allowanceBytes,'world allowance'),cleanupBytes=amount(reservation.cleanupBytes,'cleanup reserve');
  if(!allowanceBytes||cleanupBytes>=allowanceBytes)throw new Error('Cleanup reserve must fit world allowance');
  const usedBytes=worldRecordBytes(Object.hasOwn(state.worlds,id)?state.worlds[id]:undefined);
  const writableBytes=reservation.phase==='cleanup'?allowanceBytes:allowanceBytes-cleanupBytes;
  if(usedBytes>writableBytes)throw Object.assign(new Error('World record growth exceeds reserved phase allowance'),{code:'WORLD_RECORD_GROWTH_FULL',details:{id,usedBytes,writableBytes}});
  const remainingBytes=allowanceBytes-usedBytes;reservedRemainingBytes=add(reservedRemainingBytes,remainingBytes);
  records.push({id,phase:reservation.phase,allowanceBytes,cleanupBytes,usedBytes,remainingBytes});
 }
 const chargedBytes=add(retainedBytes,reservedRemainingBytes);
 return {maxBytes,retainedBytes,eventBytes,sequenceReserveBytes,reservedRemainingBytes,chargedBytes,availableBytes:Math.max(0,maxBytes-chargedBytes),overBudget:chargedBytes>maxBytes,records,scope:'Candidate worlds.json logical bytes plus unconsumed world/event/control allowances. Not persisted admission, physical space, writer memory or cleanup certification.'};
}
export function assertWorldRecordAdmission(state,policy){
 const result=projectWorldRecordBudget(state,policy);
 if(result.overBudget)throw Object.assign(new Error('World record storage quota exhausted'),{code:'WORLD_RECORD_STORAGE_FULL',details:{chargedBytes:result.chargedBytes,maxBytes:result.maxBytes}});
 return result;
}
