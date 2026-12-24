import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {assuranceDigest,verifyAssuranceProofIntent} from '@thewrkr/worlds';
import {open,opendir,writeFile,unlink} from 'node:fs/promises';
import { replaceFile } from "../host-platform.js";
import {join} from 'node:path';
import {planGoNativeEvaluationDemand} from '@thewrkr/worlds/go-evaluation-demand-planning';
import {goEvaluationDemandActualKey,goEvaluationDemandSummaryKey,validateGoEvaluationDemandDescriptors} from '@thewrkr/worlds/go-evaluation-demand';
import {validateGoNativeEvaluationObservation} from '@thewrkr/worlds/go-native-evaluation-observation';
import {acquisitionIdentityBasis,verifyNativeAcquisitionDescriptor,validateStaticAcquisitionGeneration,type NativeEvaluationAcquisitionPlan,type NativeResourceRetry,type AcquisitionDescriptor,type StaticAcquisitionGeneration,type NativeImplementationRepair} from './compiler-writer-acquisition.js';
import type {NerveEvaluationSupplementInput} from '../runtime/nerve-graph.js';
import {goSourceWorld} from '../evidence/go-source-world.js';

export interface NativeEvaluationBaseline {
 evidence:unknown;
 evidenceDigest:string;
 nodeReceiptDigest:string;
}

export interface NativeEvaluationHistoryIndex {
 readonly kind:'NativeEvaluationHistoryIndex';
 readonly version:1;
 readonly recordCount:number;
}
type HistoryDisposition={attemptCounts:Map<string,number>;deferred:Set<string>;singleton:Set<string>};
const historyIndexes=new WeakMap<NativeEvaluationHistoryIndex,Map<string,HistoryDisposition>>();

/** Validate each retained envelope once, then retain only scheduling keys and
 * counts. This opaque index carries no source facts or delivered authority. */
export function indexNativeEvaluationHistory(history:readonly NativeEvaluationBaseline[]):NativeEvaluationHistoryIndex {
 const byBasis=new Map<string,HistoryDisposition>();
 for(const prior of history){
   if(assuranceDigest(prior.evidence)!==prior.evidenceDigest)throw Error('Native acquisition history digest differs.');
   const evidence=validateGoNativeEvaluationObservation(prior.evidence);
   const {kind: _kind,version: _version,actuals,summaries,...basis}=evidence.evaluationAcquisition.request;
   // A build proven identical under another revision shares its history.
   const basisKey=assuranceDigest({...basis,revision:goSourceWorld(basis.revision as string,basis.buildDigest as string)});
   const descriptors=validateGoEvaluationDemandDescriptors({...(_version===3?{version:3 as const}:{}),actuals,...(summaries===undefined?{}:{summaries})});
   const total=descriptors.actuals.length+(descriptors.summaries?.length??0);
   const disposition=byBasis.get(basisKey)??{attemptCounts:new Map<string,number>(),deferred:new Set<string>(),singleton:new Set<string>()};
   type Outcome={actual?:Parameters<typeof goEvaluationDemandActualKey>[0];summary?:Parameters<typeof goEvaluationDemandSummaryKey>[0];status:string};
   // The shared observation validator has checked exact descriptor membership
   // and every receipt status before these scheduling-only dispositions.
   const acquisition=evidence.evaluationAcquisition as unknown as {receipt:{outcomes:Outcome[]};summaryReceipts:Array<{outcomes:Outcome[]}>};
   for(const row of [...acquisition.receipt.outcomes,...acquisition.summaryReceipts.flatMap(receipt=>receipt.outcomes)]){
     const key=row.summary?'summary:'+goEvaluationDemandSummaryKey(row.summary):goEvaluationDemandActualKey(row.actual!);
     disposition.attemptCounts.set(key,(disposition.attemptCounts.get(key)??0)+1);
     if(['budget-unattempted','native-delivery-omitted'].includes(row.status)&&total>1)disposition.singleton.add(key);
     else disposition.deferred.add(key);
   }
   byBasis.set(basisKey,disposition);
 }
 const handle=Object.freeze({kind:'NativeEvaluationHistoryIndex' as const,version:1 as const,recordCount:history.length});
 historyIndexes.set(handle,byBasis);
 return handle;
}

/** Every nomination belongs to one authenticated node. Completed requests are
 * scheduling history only; neither unavailable work nor a delivered forest
 * grants causal completeness here. Graph admission remains independent. */
export function planNativeEvaluationAcquisition(baseline:NativeEvaluationBaseline,inputs:readonly NerveEvaluationSupplementInput[],history:readonly NativeEvaluationBaseline[]|NativeEvaluationHistoryIndex,failedKeys:ReadonlySet<string>=new Set()):NativeEvaluationAcquisitionPlan|null {
 if(assuranceDigest(baseline.evidence)!==baseline.evidenceDigest)throw Error('Native nomination baseline digest differs.');
 const indexed=historyIndexes.get(Array.isArray(history)?indexNativeEvaluationHistory(history):history as NativeEvaluationHistoryIndex);
 if(!indexed)throw Error('Native acquisition history index is unavailable.');
 const batches=inputs.filter(input=>assuranceDigest(input.baselineEvidence)===baseline.evidenceDigest).flatMap(input=>[...input.supplements]);
 const initial=planGoNativeEvaluationDemand({evidence:baseline.evidence,batches});
 const prior=indexed.get(assuranceDigest({...initial.schedulingBasis,revision:goSourceWorld(initial.schedulingBasis.revision,initial.schedulingBasis.buildDigest)}));
 const attemptCounts=new Map(prior?.attemptCounts),deferred=new Set<string>([...(prior?.deferred??[]),...failedKeys]),singleton=new Set(prior?.singleton);
 // Deferral is not delivery. Deterministic unavailable/admitted-but-unpublished
 // work needs prerequisite/publication repair, not identical native rebuilds.
 for(const key of deferred){singleton.delete(key);attemptCounts.set(key,Number.MAX_SAFE_INTEGER);}
 const selected=planGoNativeEvaluationDemand({evidence:baseline.evidence,batches,attemptCounts});
 const candidates=[...selected.actuals.map(actual=>({actual,key:goEvaluationDemandActualKey(actual)})),...selected.summaries.map(summary=>({summary,key:'summary:'+goEvaluationDemandSummaryKey(summary)}))].filter(row=>!deferred.has(row.key));
 const isolated=candidates.find(row=>singleton.has(row.key)),page=isolated?[isolated]:candidates;
 const demand={...('version' in selected&&selected.version===3?{version:3 as const}:{}),actuals:page.flatMap(row=>'actual' in row?[row.actual]:[]),summaries:page.flatMap(row=>'summary' in row?[row.summary]:[])};
 if(!demand.actuals.length&&!demand.summaries.length)return null;
 return {baseline,owners:[],evaluationDemand:demand};
}

type NativeScope={tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string};
export const nativeNominationKey=(baseline:Pick<NativeEvaluationBaseline,'evidenceDigest'|'nodeReceiptDigest'>)=>assuranceDigest({evidence:baseline.evidenceDigest,node:baseline.nodeReceiptDigest});
/** Local terminal notes only schedule other work. They cannot remove a graph
 * uncertainty or stand in for an authenticated successful observation. */
export async function readNativeAcquisitionFailures(directory:string,scope:NativeScope,baselineKey:string,signal?:AbortSignal):Promise<Set<string>>{return (await readNativeAcquisitionSchedule(directory,scope,signal)).failuresFor(baselineKey);}

async function readNativeAcquisitionScheduleOwned(directory:string,scope:NativeScope,signal?:AbortSignal,eligible?:(descriptor:AcquisitionDescriptor,resultDigest:string|null,signal:AbortSignal,onDeferred?:(retryAt:number)=>void)=>Promise<NativeResourceRetry|undefined>,implementation?:{current:StaticAcquisitionGeneration;eligible:(descriptor:AcquisitionDescriptor,resultDigest:string|null,signal:AbortSignal)=>Promise<NativeImplementationRepair|undefined>}):Promise<{failuresFor:(baselineKey:string)=>Set<string>;failedBaselineCount:number;retries:Map<string,NativeEvaluationAcquisitionPlan>;repairs:Map<string,NativeEvaluationAcquisitionPlan>;scanPending:boolean;retryAt?:number}>{
 let inventoryHandle;
 try{inventoryHandle=await opendir(directory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {failuresFor:()=>new Set(),failedBaselineCount:0,retries:new Map(),repairs:new Map(),scanPending:false};throw error;}
 // Durable advisory pagination retains failed units and highest generations across pages.
 let bytes=0,byteLimit=4194304,scanPending=false;let retryAt:number|undefined;
 const workBound=Symbol('native-scheduling-byte-bound');
 const read=async(name:string)=>{
   schedulingSignal.throwIfAborted();const handle=await open(join(directory,name),'r');
   try{
     const stat=await handle.stat();if(!stat.isFile()||stat.size>1048576)throw Error('Invalid native scheduling file.');
     if(bytes+stat.size>byteLimit)throw workBound;bytes+=stat.size;
     // Reserve one overflow byte: a concurrently growing descriptor must not
     // turn a bounded scheduling scan into an unbounded allocation.
     const body=Buffer.alloc(stat.size+1);let length=0;
     while(length<body.length){schedulingSignal.throwIfAborted();const part=await handle.read(body,length,body.length-length,length);if(!part.bytesRead)break;length+=part.bytesRead;}
     const after=await handle.stat();if(length!==stat.size||after.size!==stat.size||after.mtimeMs!==stat.mtimeMs)throw Error('Native scheduling file changed during read.');
     return JSON.parse(body.subarray(0,length).toString('utf8'));
   }finally{await handle.close();}
 };
 const schedulingSignal=signal?AbortSignal.any([signal,AbortSignal.timeout(120000)]):AbortSignal.timeout(120000);
 const retries=new Map<string,NativeEvaluationAcquisitionPlan>(),repairs=new Map<string,NativeEvaluationAcquisitionPlan>(),latest=new Map<string,{descriptor:AcquisitionDescriptor;resultDigest:string|null}>();
 const indexPath=join(directory,`.native-terminal-${assuranceDigest(scope).slice(7)}.sqlite`);
 let index:DatabaseSync;try{index=new DatabaseSync(indexPath);}catch(error){await inventoryHandle.close();throw error;}
 try{
 index.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA cache_size=-1024;
 CREATE TABLE IF NOT EXISTS inventory(name TEXT PRIMARY KEY,kind TEXT NOT NULL,seen TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS terminal_index(name TEXT PRIMARY KEY,entry TEXT NOT NULL,digest TEXT NOT NULL,baseline TEXT NOT NULL,original TEXT NOT NULL,generation INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS terminal_baseline ON terminal_index(baseline);
 CREATE INDEX IF NOT EXISTS terminal_generation ON terminal_index(original,generation DESC,name);
 CREATE TABLE IF NOT EXISTS cursors(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
 // File discovery streams without an open transaction across filesystem awaits.
 // Unseen rows are removed only after a complete inventory pass. Partial discovery
 // cannot authorize dispatch, delete failed units, or establish a fixed point.
 const inventoryEpoch=randomUUID(),seen=index.prepare('INSERT INTO inventory VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET seen=excluded.seen');
 const discovered:Array<[string,string]>=[];
 const flushInventory=()=>{if(!discovered.length)return;index.exec('BEGIN IMMEDIATE');try{for(const [name,kind] of discovered)seen.run(name,kind,inventoryEpoch);index.exec('COMMIT');discovered.length=0;}catch(error){index.exec('ROLLBACK');throw error;}};
 for await(const file of inventoryHandle){schedulingSignal.throwIfAborted();const kind=/^native-evaluation-[a-f0-9]{64}\.terminal\.json$/u.test(file.name)?'terminal':/^native-evaluation-[a-f0-9]{64}\.json$/u.test(file.name)?'descriptor':null;if(kind)discovered.push([file.name,kind]);if(discovered.length===256)flushInventory();}flushInventory();
 index.exec('BEGIN IMMEDIATE');
 try{index.prepare('DELETE FROM inventory WHERE seen<>?').run(inventoryEpoch);index.exec("DELETE FROM terminal_index WHERE name NOT IN (SELECT name FROM inventory WHERE kind='terminal')");index.exec('COMMIT');}catch(error){index.exec('ROLLBACK');throw error;}
 // All-history aggregation stays in SQLite. Only bounded pages and the currently
 // nominated baseline's failed units are materialized in JavaScript.
 const failuresFor=(baselineKey:string)=>{
  if(!/^sha256:[a-f0-9]{64}$/u.test(baselineKey))throw Error('Invalid native baseline key.');
  const db=new DatabaseSync(indexPath,{readOnly:true}),units=new Set<string>();
  try{db.exec('PRAGMA cache_size=-1024');for(const row of db.prepare('SELECT name,entry,digest FROM terminal_index WHERE baseline=?').iterate(baselineKey)){
   const entry=JSON.parse(String(row.entry));if(assuranceDigest(entry)!==row.digest||entry.name!==row.name||entry.key!==baselineKey)throw Error('Native terminal scheduling index differs.');for(const unit of entry.units)units.add(unit);
  }}finally{db.close();}return units;
 };
 const inventoryDigest=(sql:string)=>{const hash=createHash('sha256');for(const row of index.prepare(sql).iterate())hash.update(JSON.stringify(row)+'\n');return 'sha256:'+hash.digest('hex');};
 const page=(sql:string,key:string,after:string,limit:number)=>{
  const rows=index.prepare(`SELECT * FROM (${sql}) WHERE ${key}>? COLLATE BINARY ORDER BY ${key} COLLATE BINARY LIMIT ?`).all(after,limit);
  if(rows.length<limit)rows.push(...index.prepare(`SELECT * FROM (${sql}) WHERE ${key}<=? COLLATE BINARY ORDER BY ${key} COLLATE BINARY LIMIT ?`).all(after,limit-rows.length));return rows;
 };
 async function terminalRecord(name:string){
   const note=await read(name);
   if(note.version!==1||note.authority!=='scheduling-only'||!['blocked','no-new-delivery'].includes(note.status))throw Error('Invalid native terminal scheduling note.');
   if(assuranceDigest(note.scope)!==assuranceDigest(scope))throw Error('Native terminal scope differs.');
   const descriptor=await read(name.replace('.terminal.json','.json'));
   if(assuranceDigest(descriptor)!==note.descriptorDigest||descriptor.version!==1||Object.keys(descriptor).sort().join(',')!==['baselineEvidenceDigest','baselineNodeDigest','evaluationDemand','owners','request','scope','version',...(descriptor.sourceAuthority?['sourceAuthority']:[]),...(descriptor.executionDeadline?['executionDeadline']:[]),...(descriptor.fundingMode?['fundingMode']:[]),...(descriptor.resourceRetry?['resourceRetry']:[]),...(descriptor.staticAcquisitionGeneration?['staticAcquisitionGeneration']:[]),...(descriptor.implementationRepair?['implementationRepair']:[])].sort().join(','))throw Error('Native terminal descriptor differs.');
   verifyNativeAcquisitionDescriptor(descriptor);
   const {request}=descriptor,basis=acquisitionIdentityBasis(descriptor);
   if(name!==`native-evaluation-${assuranceDigest(basis).slice(7)}.terminal.json`||request.requestId!==name.replace('.terminal.json','')||assuranceDigest(basis.scope)!==assuranceDigest(scope)||request.tenantId!==scope.tenantId||request.repositoryId!==scope.repositoryId||request.revision!==scope.revision||request.obligationIds?.length!==0||!Array.isArray(basis.owners)||basis.owners.length)throw Error('Native terminal scope differs.');
   for(const key of Object.keys(basis))if(assuranceDigest(basis[key as keyof typeof basis])!==assuranceDigest(note[key]))throw Error('Native terminal nomination differs.');
   verifyAssuranceProofIntent(request.proofIntent,request);
   const node=request.proofIntent.nodes[0];
   if(request.proofIntent.kind!=='qa-evidence-acquisition-intent'||node.driverId!=='go-native-evaluation'||node.input.baselineNodeDigest!==basis.baselineNodeDigest||assuranceDigest(node.input.evaluationDemand)!==assuranceDigest(basis.evaluationDemand)||assuranceDigest(node.input.staticAcquisitionGeneration??null)!==assuranceDigest(basis.staticAcquisitionGeneration??null))throw Error('Native terminal intent differs.');
   if(descriptor.staticAcquisitionGeneration)validateStaticAcquisitionGeneration(descriptor.staticAcquisitionGeneration);
   const descriptors=validateGoEvaluationDemandDescriptors(basis.evaluationDemand),key=nativeNominationKey({evidenceDigest:basis.baselineEvidenceDigest,nodeReceiptDigest:basis.baselineNodeDigest}),units=new Set<string>();
   for(const actual of descriptors.actuals)units.add(goEvaluationDemandActualKey(actual));
   for(const summary of descriptors.summaries??[])units.add('summary:'+goEvaluationDemandSummaryKey(summary));
   const generation=descriptor.resourceRetry?.attempt??0;
   if(!Number.isSafeInteger(generation)||generation<0||generation>3||descriptor.resourceRetry&&(!/^native-evaluation-[a-f0-9]{64}$/.test(descriptor.resourceRetry.previousRequestId)||!/^sha256:[a-f0-9]{64}$/.test(descriptor.resourceRetry.previousResultDigest)))throw Error('Native terminal retry generation differs.');
   if(note.resultDigest!==null&&!/^sha256:[a-f0-9]{64}$/.test(note.resultDigest))throw Error('Native terminal result digest differs.');
   const {resourceRetry:_retry,...originalBasis}=basis,originalKey=assuranceDigest(originalBasis);
   return {descriptor,entry:{name,descriptorDigest:note.descriptorDigest,originalKey,generation,key,units:[...units],resultDigest:note.resultDigest as string|null}};
 }
 type TerminalEntry=Awaited<ReturnType<typeof terminalRecord>>['entry'];
 const pendingSql="SELECT inventory.name FROM inventory LEFT JOIN terminal_index ON inventory.name=terminal_index.name WHERE kind='terminal' AND terminal_index.name IS NULL";
 const pending=index.prepare(pendingSql+' ORDER BY inventory.name COLLATE BINARY LIMIT 4096').all();
 try{for(const row of pending){const name=String(row.name),{entry}=await terminalRecord(name);index.prepare('INSERT INTO terminal_index VALUES(?,?,?,?,?,?)').run(name,JSON.stringify(entry),assuranceDigest(entry),entry.key,entry.originalKey,entry.generation);}}catch(error){if(error!==workBound)throw error;scanPending=true;}
 scanPending=scanPending||!!index.prepare('SELECT 1 FROM ('+pendingSql+') LIMIT 1').get();
 const highestSql='SELECT t.name,t.digest,t.original FROM terminal_index t WHERE NOT EXISTS (SELECT 1 FROM terminal_index n WHERE n.original=t.original AND (n.generation>t.generation OR (n.generation=t.generation AND n.name<t.name)))';
 const terminalCount=Number(index.prepare('SELECT COUNT(*) AS total FROM ('+highestSql+')').get()!.total),terminalInventory=inventoryDigest(highestSql+' ORDER BY t.original COLLATE BINARY'),terminalCursorKey=assuranceDigest({scope,generation:implementation?.current??null});
 const cursorRow=index.prepare('SELECT value FROM cursors WHERE key=?').get(terminalCursorKey),terminalCursor=cursorRow?JSON.parse(String(cursorRow.value)):undefined;
 if(terminalCursor&&(!/^sha256:[a-f0-9]{64}$/u.test(terminalCursor.inventory)||!Number.isSafeInteger(terminalCursor.remaining)||terminalCursor.remaining<0||typeof terminalCursor.after!=='string'))throw Error('Invalid terminal eligibility cursor.');
 const terminalRemaining=terminalCursor?.inventory===terminalInventory&&terminalCursor.remaining>0?Math.min(terminalCursor.remaining,terminalCount):terminalCount;
 const terminalOrder=page(highestSql,'original',terminalCursor?.after??'',Math.min(4096,terminalRemaining));
 // Independently re-read the exact retained request before any remote eligibility;
 // advisory cached failures can never authorize dispatch or evidence admission.
 byteLimit=8388608;
 if(eligible||implementation){try{for(const row of terminalOrder){
  const cached=index.prepare('SELECT entry FROM terminal_index WHERE name=?').get(String(row.name));const entry=JSON.parse(String(cached?.entry)) as TerminalEntry;if(assuranceDigest(entry)!==row.digest||entry.name!==row.name||entry.originalKey!==row.original)throw Error('Native terminal scheduling index differs.');
  const checked=await terminalRecord(entry.name);if(assuranceDigest(checked.entry)!==assuranceDigest(entry))throw Error('Terminal scheduling cache no longer matches retained request.');
  latest.set(entry.originalKey,{descriptor:checked.descriptor,resultDigest:entry.resultDigest});
 }}catch(error){if(error!==workBound)throw error;scanPending=true;}}
 // Reader success predating publication accounting has no terminal note. A
 // durable advisory cursor visits every descriptor across bounded passes; it
 // never authorizes repair or removes an uncertainty. Keep total reads <=16MiB.
 if(implementation){
  byteLimit=16777216;
  const scopeDigest=assuranceDigest(scope),generationDigest=assuranceDigest(implementation.current),cursorFile=join(directory,`.native-publication-scan-${assuranceDigest({scopeDigest,generationDigest}).slice(7)}.json`);
  let after:string|null=null,priorInventory:string|undefined,priorRemaining:number|undefined;
  try{const cursor=await read(cursorFile.slice(directory.length+1));if(cursor.version!==1||cursor.scopeDigest!==scopeDigest||cursor.generationDigest!==generationDigest||cursor.after!==null&&!/^native-evaluation-[a-f0-9]{64}\.json$/u.test(cursor.after))throw Error('Invalid native publication scheduling cursor.');after=cursor.after;if(cursor.inventoryDigest!==undefined){if(!/^sha256:[a-f0-9]{64}$/u.test(cursor.inventoryDigest)||!Number.isSafeInteger(cursor.remaining)||cursor.remaining<0)throw Error('Invalid native publication scan cycle.');priorInventory=cursor.inventoryDigest;priorRemaining=cursor.remaining;}}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const candidateSql="SELECT d.name FROM inventory d WHERE d.kind='descriptor' AND NOT EXISTS (SELECT 1 FROM inventory t WHERE t.name=substr(d.name,1,length(d.name)-5)||'.terminal.json')";
  const candidateCount=Number(index.prepare('SELECT COUNT(*) AS total FROM ('+candidateSql+')').get()!.total),inventoryDigestValue=inventoryDigest(candidateSql+' ORDER BY d.name COLLATE BINARY');
  const remaining=priorInventory===inventoryDigestValue&&priorRemaining!==undefined&&priorRemaining>0?Math.min(priorRemaining,candidateCount):candidateCount,ordered=page(candidateSql,'name',after??'',Math.min(4096,remaining));
  let visited:string|null=null,processed=0;const refusals:Array<{name:string;reason:string}>=[];let refusalCount=0;
  try{for(const row of ordered){const name=String(row.name);
   schedulingSignal.throwIfAborted();
   let descriptor:AcquisitionDescriptor;
   try{
    descriptor=await read(name) as AcquisitionDescriptor;
    if(assuranceDigest(descriptor.scope)!==scopeDigest)throw Error('Native publication descriptor scope differs.');
    verifyNativeAcquisitionDescriptor(descriptor);
    if(name!==descriptor.request.requestId+'.json')throw Error('Native publication descriptor filename differs.');
   }catch(error){
    if(error===workBound)break;
    signal?.throwIfAborted();schedulingSignal.throwIfAborted();
    // Invalid local scheduling data is a refusal, never a delivered authority.
    // Advancing this advisory cursor prevents one malformed record starvation.
    refusalCount++;if(refusals.length<32)refusals.push({name,reason:'invalid-local-descriptor'});visited=name;processed++;continue;
   }
   const key=nativeNominationKey({evidenceDigest:descriptor.baselineEvidenceDigest,nodeReceiptDigest:descriptor.baselineNodeDigest});
   const implementationRepair=await implementation.eligible(descriptor,null,schedulingSignal);
   // Commit progress only after remote eligibility completed. An interrupted
   // verifier leaves this exact candidate first for the next bounded pass.
   visited=name;processed++;
   if(implementationRepair){repairs.set(key,{baseline:{evidenceDigest:descriptor.baselineEvidenceDigest,nodeReceiptDigest:descriptor.baselineNodeDigest},owners:[],evaluationDemand:descriptor.evaluationDemand!,staticAcquisitionGeneration:implementation.current,implementationRepair});break;}
  }}finally{scanPending=scanPending||processed<remaining;if(visited!==null){const temporary=cursorFile+'.'+randomUUID()+'.tmp';try{await writeFile(temporary,JSON.stringify({version:1,scopeDigest,generationDigest,after:visited,inventoryDigest:inventoryDigestValue,remaining:remaining-processed,refusalCount,refusals})+'\n',{flag:'wx',mode:0o600});await replaceFile(temporary,cursorFile);}finally{await unlink(temporary).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});}}}
 }
 // Cursor advances only after both remote eligibility checks complete.
 let terminalProcessed=0,terminalAfter:string|undefined;
 try{for(const [originalKey,{descriptor,resultDigest}] of latest){
  schedulingSignal.throwIfAborted();const key=nativeNominationKey({evidenceDigest:descriptor.baselineEvidenceDigest,nodeReceiptDigest:descriptor.baselineNodeDigest});
  if(eligible&&!retries.has(key)){
   const resourceRetry=await eligible(descriptor,resultDigest,schedulingSignal,value=>{if(!Number.isFinite(value)||value<=0)throw Error('Invalid native retry deadline.');retryAt=retryAt===undefined?value:Math.min(retryAt,value);});
   if(resourceRetry)retries.set(key,{baseline:{evidenceDigest:descriptor.baselineEvidenceDigest,nodeReceiptDigest:descriptor.baselineNodeDigest},owners:[],evaluationDemand:descriptor.evaluationDemand!,resourceRetry,...(implementation?.current?{staticAcquisitionGeneration:implementation.current}:descriptor.staticAcquisitionGeneration?{staticAcquisitionGeneration:descriptor.staticAcquisitionGeneration}:{})});
  }
  if(implementation&&!repairs.has(key)){
   validateStaticAcquisitionGeneration(implementation.current);
   const implementationRepair=await implementation.eligible(descriptor,resultDigest,schedulingSignal);
   if(implementationRepair)repairs.set(key,{baseline:{evidenceDigest:descriptor.baselineEvidenceDigest,nodeReceiptDigest:descriptor.baselineNodeDigest},owners:[],evaluationDemand:descriptor.evaluationDemand!,staticAcquisitionGeneration:implementation.current,implementationRepair});
  }
  terminalProcessed++;terminalAfter=originalKey;
 }}finally{if(eligible||implementation){scanPending=scanPending||terminalProcessed<terminalRemaining;if(terminalAfter!==undefined)index.prepare('INSERT OR REPLACE INTO cursors VALUES(?,?)').run(terminalCursorKey,JSON.stringify({inventory:terminalInventory,after:terminalAfter,remaining:terminalRemaining-terminalProcessed}));}}

 return {failuresFor,failedBaselineCount:Number(index.prepare('SELECT COUNT(DISTINCT baseline) AS total FROM terminal_index').get()!.total),retries,repairs,scanPending,...(retryAt===undefined?{}:{retryAt})};
 }finally{index.close();await inventoryHandle.close().catch(error=>{if((error as NodeJS.ErrnoException).code!=='ERR_DIR_CLOSED')throw error;});}
}

const nativeScheduleWriters=new Map<string,Promise<void>>();
export async function readNativeAcquisitionSchedule(...args:Parameters<typeof readNativeAcquisitionScheduleOwned>):Promise<Awaited<ReturnType<typeof readNativeAcquisitionScheduleOwned>>>{
 const directory=args[0],previous=nativeScheduleWriters.get(directory)??Promise.resolve();let release!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),tail=previous.catch(()=>{}).then(()=>gate);nativeScheduleWriters.set(directory,tail);
 await previous.catch(()=>{});
 try{return await readNativeAcquisitionScheduleOwned(...args);}finally{release();if(nativeScheduleWriters.get(directory)===tail)nativeScheduleWriters.delete(directory);}
}
