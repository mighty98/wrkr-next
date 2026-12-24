import path from 'node:path';
import {createHash} from 'node:crypto';
import {atomicWrite,readJson,digest} from '@thewrkr/worlds-store/core/persistence';

const runPattern=/^explorer-[a-f0-9]{32}$/;
const scope=source=>[source.tenantId,source.repositoryId,source.revision];

/** A daemon-writer-owned, durable fence around the four browser passes of one
 * Explorer run. An uncertain pass is never converted into a cleanup claim. */
export function createRepositoryBrowserAdmission(directory){
 if(typeof directory!=='string'||!directory)throw new Error('Browser admission needs durable storage');
 const root=path.join(directory,'repository-browser-admissions');
 const file=(source,runId)=>path.join(root,`${createHash('sha256').update(JSON.stringify([...scope(source),runId])).digest('hex')}.json`);
 const identity=(source,runId)=>{
  if(!runPattern.test(runId)||scope(source).some(value=>typeof value!=='string'||!value))throw new Error('Invalid browser run identity');
  return {kind:'WorldsRepositoryBrowserAdmission',version:1,tenantId:source.tenantId,repositoryId:source.repositoryId,revision:source.revision,runId};
 };
 const load=(source,runId)=>{
  const expected=identity(source,runId),record=readJson(file(source,runId),null);
  if(!record)return {...expected,registered:false,sealed:false,operations:[]};
  if(Object.entries(expected).some(([key,value])=>record[key]!==value)||typeof record.registered!=='boolean'||typeof record.sealed!=='boolean'||!Array.isArray(record.operations))throw new Error('Browser admission identity changed');
  return record;
 };
 const save=(source,runId,record)=>atomicWrite(file(source,runId),record,{maxBytes:32768});
 const update=(source,runId,pass,change)=>{
  const record=load(source,runId),operation=record.operations.find(item=>item.pass===pass);
  if(!operation||operation.status!==change.from)throw new Error('Browser pass ownership changed');
  const operations=record.operations.map(item=>item.pass===pass?{...item,...change.value}:item);
  save(source,runId,{...record,operations});
 };
 return {
  key:(source,runId)=>JSON.stringify([...scope(source),runId]),
  begin(source,runId,pass,funding=null){
   if(!Number.isSafeInteger(pass)||pass<0||pass>3)throw new Error('Browser pass bound is invalid');
   const record=load(source,runId);
   if(record.registered && JSON.stringify(record.funding??null)!==JSON.stringify(funding))throw new Error('Browser funding binding changed');
   if(record.sealed)throw new Error('Browser run is sealed; late launch refused');
   if(record.operations.some(item=>item.pass===pass))throw new Error('Browser pass was already admitted; repeat dispatch refused');
   if(pass!==record.operations.length)throw new Error('Browser passes must stay on one ordered owner');
   save(source,runId,{...record,registered:true,funding,operations:[...record.operations,{pass,status:'launching'}]});
  },
  active(source,runId,pass,browserId,serviceId){update(source,runId,pass,{from:'launching',value:{status:'active',browserId,serviceId}});},
  preparationClosed(source,runId,pass,requestCleanup){
   if(requestCleanup?.kind!=='WorldsAssuranceRequestCleanup'||requestCleanup.version!==1||requestCleanup.verified!==true
    ||requestCleanup.identity?.tenantId!==source.tenantId||requestCleanup.identity?.repositoryId!==source.repositoryId
    ||!/^[a-f0-9-]{36}$/.test(requestCleanup.identity?.requestId??'')||!Array.isArray(requestCleanup.resources)
    ||requestCleanup.resources.some(item=>item?.result?.verified!==true))throw new Error('Browser preparation resource cleanup is unverified');
   const cleanup={kind:'WorldsBrowserPreparationCleanup',version:1,repositoryId:source.repositoryId,revision:source.revision,runId,pass,phase:'materialization',requestCleanup};
   update(source,runId,pass,{from:'launching',value:{status:'preparation-closed',cleanup,cleanupDigest:digest(cleanup)}});
  },
  failed(source,runId,pass,phase){
   if(!['service-preparation','browser-launch'].includes(phase))throw new Error('Invalid browser launch failure phase');
   const record=load(source,runId),operation=record.operations.find(item=>item.pass===pass);
   if(!operation||!['launching','active'].includes(operation.status))throw new Error('Browser launch failure ownership changed');
   update(source,runId,pass,{from:operation.status,value:{status:'launch-failed',failure:{phase,cleanupVerified:false}}});
  },
  closed(source,runId,pass,cleanup){
   if(!cleanup||!/^[a-f0-9-]{36}$/.test(cleanup.browserId??'')||!/^[a-f0-9-]{36}$/.test(cleanup.serviceId??'')||cleanup.browser?.removed!==true||cleanup.ownedService===true&&(cleanup.service?.status!=='closed'||cleanup.service.id!==cleanup.serviceId))throw new Error('Browser pass cleanup is unverified');
   const record=load(source,runId),operation=record.operations.find(item=>item.pass===pass);
   if(!operation||!['launching','active','launch-failed'].includes(operation.status))throw new Error('Browser pass closure changed');
   if(operation.browserId&&operation.browserId!==cleanup.browserId||operation.serviceId&&operation.serviceId!==cleanup.serviceId)throw new Error('Browser pass cleanup identity changed');
   const operations=record.operations.map(item=>item.pass===pass?{...item,status:'closed',browserId:cleanup.browserId,serviceId:cleanup.serviceId,cleanup,cleanupDigest:digest(cleanup)}:item);
   save(source,runId,{...record,operations});
  },
  seal(source,runId){const record=load(source,runId);if(!record.sealed)save(source,runId,{...record,sealed:true});},
  operations(source,runId){return load(source,runId).operations;},
  receipt(source,runId){
   // A fresh host cannot attest that an old host never received the request.
   // Reconciliation of an unknown run therefore remains unverified even after
   // this host seals its own empty ledger against late launches.
   const record=load(source,runId),verified=record.sealed&&record.registered&&record.operations.length>0&&record.operations.every((item,index)=>item.pass===index&&(item.status==='preparation-closed'&&item.cleanup?.kind==='WorldsBrowserPreparationCleanup'&&item.cleanup.repositoryId===source.repositoryId&&item.cleanup.revision===source.revision&&item.cleanup.runId===runId&&item.cleanup.pass===index&&item.cleanup.phase==='materialization'&&item.cleanup.requestCleanup?.verified===true&&digest(item.cleanup)===item.cleanupDigest||item.status==='closed'&&item.cleanup?.browserId===item.browserId&&item.cleanup?.serviceId===item.serviceId&&item.cleanup?.browser?.removed===true&&(!item.cleanup.ownedService||item.cleanup.service?.id===item.serviceId&&item.cleanup.service?.status==='closed')&&digest(item.cleanup)===item.cleanupDigest));
   const value={kind:'WorldsBrowserRunCleanup',version:1,repositoryId:source.repositoryId,revision:source.revision,runId,status:verified?'closed':'unverified',sealed:record.sealed,operations:record.operations.map(({pass,status,browserId,serviceId,cleanup,cleanupDigest,failure})=>({pass,status,...(failure?{failure}:{}),...(browserId?{browserId}:{}),...(serviceId?{serviceId}:{}),...(cleanup?{cleanup}:{}),...(cleanupDigest?{cleanupDigest}:{})}))};
   return {...value,digest:digest(value)};
  },
 };
}
