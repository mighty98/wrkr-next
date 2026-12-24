import {markAnalysisPreparationFailure,analysisWorkFailure,validAnalysisWorkFailure,type AnalysisWorkFailure} from './analysis-work-failure.js';
import {DatabaseSync} from 'node:sqlite';
import {createHash,createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {mkdir,open,opendir,unlink} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import type {AssuranceSpineAnalysisRequest} from './assurance-spine.js';
import {syncDirectory,replaceFile} from '../host-platform.js';

export type FrontierQuery=Omit<AssuranceSpineAnalysisRequest,'requestId'|'responseView'>;
export interface FrontierIdentity {frontierDigest:string;implementationGeneration:string;}
export interface FrontierReference {analysisDigest:string;graphDigest:string;certification:'certified'|'incomplete';}
export interface FrontierQuantumResult extends FrontierIdentity {ownership:'settled';retryAt?:number;outcome:'progress'|'retry'|'fixedpoint';reference?:FrontierReference;}
export interface FrontierWork extends FrontierIdentity {
  version:1;id:string;query:FrontierQuery;epoch:number;status:'pending'|'running'|'fixedpoint'|'cancelled';
  nextAt:number;attempts:number;unchanged:number;lastFailure?:AnalysisWorkFailure;acquisitionRef?:string;acquisitionIdentity?:(FrontierIdentity&{epoch:number});acquisitionExpiresAt?:number;reconcileRequired?:boolean;reference?:FrontierReference;
}
interface Checkpoint extends FrontierWork {ownerHash:string;observers:Array<{hash:string;expiresAt:number;attachment?:string}>;}
export interface FrontierOptions {
  directory:string;
  /** Shared public request validator/normalizer; invalid queries must fail before durable admission. */
  normalizeQuery:(query:FrontierQuery)=>FrontierQuery;
  /** Must derive identity from authenticated, source-scoped retained evidence. */
  readFrontier:(query:FrontierQuery,signal:AbortSignal)=>Promise<FrontierIdentity>;
  /** Exactly one static acquisition quantum. Resolve must verify remote settlement before returning ownership=settled; otherwise throw and reconcile the saved exact reference. Never return a graph or application action.
   * `admittedFrontierDigest` is the frontier the prepared analysis itself
   * established by reconciling exactly the evidence it read; it is returned
   * only when no other retention overlapped that analysis. */
  prepareQuantum:(work:Readonly<FrontierWork>,signal:AbortSignal)=>Promise<{acquisitionRef:string;admittedFrontierDigest?:string}>;
  reconcileQuantum:(work:Readonly<FrontierWork>,signal:AbortSignal)=>Promise<{state:"pending"|"settled";result?:FrontierQuantumResult}>;
  cancelQuantum?:(work:Readonly<FrontierWork>,signal:AbortSignal)=>Promise<void>;
  executeQuantum:(work:Readonly<FrontierWork>,signal:AbortSignal)=>Promise<FrontierQuantumResult|{ownership:'pending'}>;
  beforeQuantum?:(work:Readonly<FrontierWork>,nextAttempt:number)=>Promise<number|undefined>;
  quantumTimeoutMs?:number;retryBaseMs?:number;observerLeaseMs?:number;
  /** Maximum distinct repository scopes preparing or reconciling concurrently.
   * Each slot may hold a large graph; set to 1 on memory-constrained hosts. */
  maxConcurrentScopes?:number;
}
const compare=(a:string,b:string):number=>a<b?-1:a>b?1:0;
const digestPattern=/^sha256:[a-f0-9]{64}$/u;
const canonical=(v:unknown):string=>JSON.stringify(v,(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.entries(value).sort(([a],[b])=>compare(a,b))):value);
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const token=()=>randomBytes(32).toString('hex');
function identity(value:FrontierIdentity):FrontierIdentity {if(!value||typeof value.frontierDigest!=='string'||typeof value.implementationGeneration!=='string'||!digestPattern.test(value.frontierDigest)||!digestPattern.test(value.implementationGeneration))throw Error('Invalid authenticated frontier identity.');return {frontierDigest:value.frontierDigest,implementationGeneration:value.implementationGeneration};}
function reference(value:FrontierReference):FrontierReference {if(!value||!digestPattern.test(value.analysisDigest)||!/^[a-f0-9]{64}$/u.test(value.graphDigest)||!['certified','incomplete'].includes(value.certification))throw Error('Invalid verified frontier reference.');return {analysisDigest:value.analysisDigest,graphDigest:value.graphDigest,certification:value.certification};}
function normalize(query:FrontierQuery,normalizeQuery:FrontierOptions['normalizeQuery']):FrontierQuery {
  const copy=JSON.parse(canonical(normalizeQuery(structuredClone(query)))) as FrontierQuery;
  if(Object.keys(copy).some(k=>!['schemaVersion','tenantId','repositoryId','revision','sourceAccessRef','attemptLease','executionDeadline','rootPaths','rootAnchors','scope','purpose','acquisitionPhase','proofJobId','proofAnalysisDigest','staticEnrichment','ownerDeclaredExecution','controlledBoundaries'].includes(k)))throw Error('Unexpected frontier query field.');
  copy.purpose??='impact';copy.rootPaths=[...new Set(copy.rootPaths??[])].sort();
  if(copy.controlledBoundaries){const b=copy.controlledBoundaries;b.sourcePaths=[...new Set(b.sourcePaths)].sort();b.operations=[...new Set(b.operations)].sort();if(b.bindings)b.bindings=[...b.bindings].sort((a,b)=>compare(canonical(a),canonical(b)));}
  if(copy.rootAnchors)copy.rootAnchors=[...new Map(copy.rootAnchors.map(a=>[canonical(a),a])).values()].sort((a,b)=>compare(canonical(a),canonical(b)));
  if(Buffer.byteLength(canonical(copy))>65536)throw Error('Frontier query exceeds bound.');
  return copy;
}
function publicWork(value:Checkpoint):FrontierWork {const {ownerHash:_owner,observers:_observers,...work}=value;return structuredClone(work);}
function authorized(saved:string,value:string):boolean {if(typeof value!=='string'||!/^[a-f0-9]{64}$/u.test(value))return false;const actual=hash(value);return /^[a-f0-9]{64}$/u.test(saved)&&timingSafeEqual(Buffer.from(saved),Buffer.from(actual));}
function executionDeadline(query:FrontierQuery):number|undefined {return query.purpose==='proof'&&query.executionDeadline?Date.parse(query.executionDeadline):undefined;}
function deadlineExpired(query:FrontierQuery):boolean {const deadline=executionDeadline(query);return deadline!==undefined&&deadline<=Date.now();}
/** A pre-execution proof plan is a function of its query without funding,
 * of the authenticated evidence frontier and of the implementation. Proofs
 * that differ only in their operator deadline share that plan. Paid leases
 * and post-execution work (whose job binds its funding) never share one. */
/** Unobserved work on a scope (background enrichment, a precomputed plan,
 * detached history) waits while any query of that scope has an observer, so
 * its retentions cannot move the frontier under the answer a caller is about
 * to read. Binds `now` twice. */
const observedFirst='(observedUntil>? OR scope NOT IN (SELECT scope FROM frontier_index WHERE observedUntil>?))';
function planKey(query:FrontierQuery):string|undefined {
  if(query.purpose!=='proof'||query.acquisitionPhase!=='pre-execution'||query.attemptLease!==undefined||query.proofJobId!==undefined)return undefined;
  const {executionDeadline:_deadline,...plan}=query;return hash(canonical(plan));
}

/** Single-process durable static-work coordinator. SQLite holds only an OS-backed
 * writer lock; committed JSON checkpoints survive process death. A caller
 * disconnect never cancels shared work, and snapshots are not lifecycle leases. */
export class AnalysisFrontierJobs {
  readonly #options:FrontierOptions;readonly #directory:string;readonly #lock:DatabaseSync;
  readonly #records=new Map<string,Checkpoint>();#serial:Promise<unknown>=Promise.resolve();
  // Preparation can take longer than a remote quantum. Bounded slots admit
  // independent repositories without cancelling a valid graph build. One
  // repository occupies at most one slot, so proof and impact do not double
  // its graph memory. Checkpoint writes remain serialized.
  #timer:ReturnType<typeof setTimeout>|undefined;
  readonly #active=new Map<string,{scope:string;controller:AbortController;done:Promise<void>}>();
  #closing=false;
  // The newest pre-execution plan query joined per scope, which a settled
  // post-execution proof refreshes ahead of the revision's next proof once
  // two consecutive proofs of the revision asked for the same plan.
  readonly #latestPlans=new Map<string,{id:string;key:string;repeated:boolean}>();readonly #refreshUnobserved=new Set<string>();
  private constructor(options:FrontierOptions,directory:string,lock:DatabaseSync){this.#options=options;this.#directory=directory;this.#lock=lock;}
  static async open(options:FrontierOptions):Promise<AnalysisFrontierJobs>{
    for(const n of [options.quantumTimeoutMs??120000,options.retryBaseMs??1000])if(!Number.isSafeInteger(n)||n<10||n>120000)throw Error('Invalid frontier scheduling bound.');
    if(!Number.isSafeInteger(options.observerLeaseMs??1800000)||(options.observerLeaseMs??1800000)<1000||(options.observerLeaseMs??1800000)>86400000)throw Error('Invalid observer lease bound.');
    if(!Number.isSafeInteger(options.maxConcurrentScopes??1)||(options.maxConcurrentScopes??1)<1||(options.maxConcurrentScopes??1)>4)throw Error('Invalid frontier concurrency bound.');
    const directory=resolve(options.directory);await mkdir(directory,{recursive:true,mode:0o700});
    const lock=new DatabaseSync(join(directory,'writer.sqlite'));try{lock.exec('PRAGMA busy_timeout=0; PRAGMA temp_store=FILE; PRAGMA cache_size=-1024; BEGIN EXCLUSIVE; CREATE TEMP TABLE frontier_index(id TEXT PRIMARY KEY,scope TEXT NOT NULL,status TEXT NOT NULL,nextAt REAL NOT NULL,eligible INTEGER NOT NULL,unsettled INTEGER NOT NULL,observedUntil REAL NOT NULL,plan TEXT); CREATE INDEX frontier_due ON frontier_index(eligible,nextAt,id); CREATE INDEX frontier_plan ON frontier_index(plan,status); PRAGMA temp.cache_size=-1024;');}catch(error){lock.close();throw Error('Frontier writer is already owned.',{cause:error});}
    const service=new AnalysisFrontierJobs(options,directory,lock);
    try{
      // Stream the durable directory; terminal history stays on disk, not in a
      // lifetime-sized Map. The rebuildable SQLite index pages metadata to disk.
      for await(const entry of await opendir(directory)){
        if(!/^[a-f0-9]{64}\.json$/u.test(entry.name))continue;
        const record=await service.#read(entry.name.slice(0,-5));
        if(record.status==='running'){record.status='pending';record.reconcileRequired=!!record.acquisitionRef;record.nextAt=0;await service.#save(record);}
        else {service.#index(record);if(record.status==='fixedpoint')service.#lock.prepare('UPDATE frontier_index SET eligible=1,nextAt=0 WHERE id=? AND observedUntil>?').run(record.id,Date.now());}
      }
      service.#wake();return service;
    }catch(error){lock.exec('ROLLBACK');lock.close();throw error;}
  }
  activity():{activeFrontierQuanta:number;pendingFrontierJobs:number;unsettledFrontierOwnership:number}{
    const counts=this.#lock.prepare("SELECT COALESCE(SUM(eligible),0) AS pending,COALESCE(SUM(unsettled),0) AS unsettled FROM frontier_index").get()!;
    return {activeFrontierQuanta:this.#active.size,pendingFrontierJobs:Number(counts.pending),unsettledFrontierOwnership:Number(counts.unsettled)};
  }
  // A settled answer is refreshed eagerly only while an observer is attached.
  // Join and observe refresh it on demand, so detached history cannot occupy
  // the scope's slot ahead of the query a caller is actually waiting on.
  scopeEvidenceChanged(scope:{tenantId:string;repositoryId:string;revision:string}):Promise<void>{return this.#locked(async()=>{this.#assertOpen();this.#lock.prepare("UPDATE frontier_index SET eligible=1,nextAt=0 WHERE scope=? AND status='fixedpoint' AND observedUntil>?").run(hash(canonical({tenantId:scope.tenantId,repositoryId:scope.repositoryId,revision:scope.revision})),Date.now());this.#wake();});}
  /** Status of durable work by identity, for Resolve's own scheduling only. */
  async status(id:string):Promise<FrontierWork['status']|undefined>{return this.#locked(async()=>{this.#assertOpen();return (await this.#load(id))?.status;});}
  storageStats():{cachedFrontierRecords:number}{return {cachedFrontierRecords:this.#records.size};}
  async authorizedQuery(id:string,credential:string,owner=false):Promise<FrontierQuery>{return this.#locked(async()=>{this.#assertOpen();const record=owner?await this.#load(id):await this.#authorizedObserver(id,credential);if(!record||owner&&!authorized(record.ownerHash,credential))throw Error("Frontier owner authority differs.");return structuredClone(record.query);});}
  async join(queryInput:FrontierQuery,observerId?:string):Promise<{work:FrontierWork;observerToken:string;ownerToken?:string}>{return this.#locked(async()=>{
    this.#assertOpen();const query=normalize(queryInput,this.#options.normalizeQuery),id=hash(canonical(query)),current=identity(await this.#options.readFrontier(query,AbortSignal.timeout(15000)));let record=await this.#load(id),ownerToken:string|undefined;
    if(!record){ownerToken=token();record={version:1,id,query,...current,epoch:1,status:deadlineExpired(query)?'cancelled':'pending',nextAt:0,attempts:0,unchanged:0,ownerHash:hash(ownerToken),observers:[]};}
    else {
      this.#refresh(record,current);
      // A cancelled query with no outstanding acquisition has no live owner
      // to resume it. A fresh authorized join starts a new epoch, while any
      // unsettled external work keeps its original fenced owner and cannot be
      // silently replaced by the next proof attempt.
      if(record.status==='cancelled'&&!deadlineExpired(query)&&!record.acquisitionRef&&!record.reconcileRequired&&!this.#active.has(id)){
        ownerToken=token();record.ownerHash=hash(ownerToken);record.observers=[];
        record.epoch++;record.status='pending';record.nextAt=0;record.attempts=0;record.unchanged=0;
        delete record.reference;delete record.lastFailure;
      }
    }
    const plan=planKey(query);
    if(plan){const scope=hash(canonical({tenantId:query.tenantId,repositoryId:query.repositoryId,revision:query.revision})),prior=this.#latestPlans.get(scope);if(prior?.id!==id)this.#latestPlans.set(scope,{id,key:plan,repeated:prior?.key===plan});}
    record.observers=record.observers.filter(v=>v.expiresAt>Date.now());
    if(observerId!==undefined&&(typeof observerId!=='string'||!observerId||observerId.length>256))throw Error('Invalid observer attachment identity.');
    const attachment=observerId===undefined?undefined:hash(observerId),observerToken=attachment?createHmac('sha256',record.ownerHash).update('observer:'+attachment).digest('hex'):token();
    const existing=attachment?record.observers.find(v=>v.attachment===attachment):undefined;
    if(existing)existing.expiresAt=Date.now()+(this.#options.observerLeaseMs??1800000);
    else {if(record.observers.length>=128)throw Error('Frontier observer capacity reached; detach an existing observer.');record.observers.push({hash:hash(observerToken),expiresAt:Date.now()+(this.#options.observerLeaseMs??1800000),...(attachment?{attachment}:{})});}await this.#save(record);this.#cache(record);this.#wake();return {work:publicWork(record),observerToken,...(ownerToken?{ownerToken}:{})};
  });}
  async rejoinTerminal(queryInput:FrontierQuery,observerId:string):Promise<{work:FrontierWork;observerToken:string}>{return this.#locked(async()=>{
    this.#assertOpen();const query=normalize(queryInput,this.#options.normalizeQuery),record=await this.#load(hash(canonical(query)));
    if(!record||record.status!=='cancelled'||record.acquisitionRef||record.reconcileRequired||this.#active.has(record.id)||!deadlineExpired(query))throw Error('Expired proof frontier is not terminally settled for this exact query.');
    if(typeof observerId!=='string'||!observerId||observerId.length>256)throw Error('Invalid observer attachment identity.');
    const attachment=hash(observerId),observerToken=createHmac('sha256',record.ownerHash).update('observer:'+attachment).digest('hex');
    record.observers=record.observers.filter(v=>v.expiresAt>Date.now());
    const existing=record.observers.find(v=>v.attachment===attachment);
    if(existing)existing.expiresAt=Date.now()+(this.#options.observerLeaseMs??1800000);
    else {if(record.observers.length>=128)throw Error('Frontier observer capacity reached; detach an existing observer.');record.observers.push({hash:hash(observerToken),expiresAt:Date.now()+(this.#options.observerLeaseMs??1800000),attachment});}
    await this.#save(record);return {work:publicWork(record),observerToken};
  });}
  async evidenceChanged(queryInput:FrontierQuery):Promise<void>{await this.#locked(async()=>{this.#assertOpen();const query=normalize(queryInput,this.#options.normalizeQuery),record=await this.#load(hash(canonical(query)));if(!record)return;const current=identity(await this.#options.readFrontier(query,AbortSignal.timeout(15000)));if(this.#refresh(record,current)){await this.#save(record);this.#wake();}});}
  async observe(id:string,observerToken:string):Promise<FrontierWork>{return this.#locked(async()=>{this.#assertOpen();const record=await this.#authorizedObserver(id,observerToken);const current=identity(await this.#options.readFrontier(record.query,AbortSignal.timeout(15000)));if(this.#refresh(record,current)){await this.#save(record);this.#wake();}return publicWork(record);});}
  async detach(id:string,observerToken:string):Promise<void>{await this.#locked(async()=>{this.#assertOpen();const record=await this.#authorizedObserver(id,observerToken);record.observers=record.observers.filter(v=>!authorized(v.hash,observerToken)&&v.expiresAt>Date.now());await this.#save(record);this.#wake();});}
  async cancelWork(id:string,ownerToken:string):Promise<void>{let active:Promise<void>|undefined;await this.#locked(async()=>{this.#assertOpen();const record=await this.#load(id);if(!record||!authorized(record.ownerHash,ownerToken))throw Error('Frontier cancellation requires work-owner authority.');record.status='cancelled';if(record.acquisitionRef)record.reconcileRequired=true;await this.#save(record);const running=this.#active.get(id);if(running){running.controller.abort(Error('Authorized frontier cancellation.'));active=running.done;}});await active;}
  async resumeWork(id:string,ownerToken:string):Promise<FrontierWork>{return this.#locked(async()=>{this.#assertOpen();const record=await this.#load(id);if(!record||!authorized(record.ownerHash,ownerToken))throw Error('Frontier resume requires work-owner authority.');if(this.#active.has(id))throw Error('Previous quantum has not settled.');if(deadlineExpired(record.query))throw Error('Expired proof frontier cannot resume.');if(record.status==='cancelled'){record.status='pending';record.nextAt=0;await this.#save(record);this.#wake();}return publicWork(record);});}
  async close():Promise<void>{this.#closing=true;if(this.#timer)clearTimeout(this.#timer);const active=[...this.#active.values()];for(const running of active)running.controller.abort(Error('Frontier coordinator closing.'));await Promise.allSettled(active.map(running=>running.done));await this.#serial;this.#lock.exec('ROLLBACK');this.#lock.close();}
  #assertOpen(){if(this.#closing)throw Error('Frontier coordinator is closing.');}
  async #authorizedObserver(id:string,value:string):Promise<Checkpoint>{
    const record=await this.#load(id),observer=record?.observers.find(v=>v.expiresAt>Date.now()&&authorized(v.hash,value));
    if(!record||!observer)throw Object.assign(Error('Invalid or expired frontier observer.'),{name:'FrontierObserverExpired'});
    const lease=this.#options.observerLeaseMs??1800000;
    if(observer.expiresAt-Date.now()<lease/2){observer.expiresAt=Date.now()+lease;await this.#save(record);}
    return record;
  }
  async #read(id:string):Promise<Checkpoint>{
    if(!/^[a-f0-9]{64}$/u.test(id))throw Error('Invalid frontier work identity.');
    const file=await open(join(this.#directory,id+'.json'),'r');let record:Checkpoint;
    try{if((await file.stat()).size>131072)throw Error('Frontier checkpoint exceeds bound.');record=JSON.parse(await file.readFile('utf8')) as Checkpoint;}finally{await file.close();}
    identity(record);const query=normalize(record.query,this.#options.normalizeQuery);
    if(record.version!==1||record.id!==id||record.id!==hash(canonical(query))||!Number.isSafeInteger(record.epoch)||record.epoch<1||!Number.isSafeInteger(record.attempts)||record.attempts<0||!Number.isSafeInteger(record.unchanged)||record.unchanged<0||!Number.isFinite(record.nextAt)||!['pending','running','fixedpoint','cancelled'].includes(record.status)||!Array.isArray(record.observers)||record.observers.length>128||typeof record.ownerHash!=='string'||!/^[a-f0-9]{64}$/u.test(record.ownerHash)||record.observers.some(v=>!v||typeof v.hash!=='string'||!/^[a-f0-9]{64}$/u.test(v.hash)||!Number.isFinite(v.expiresAt)||v.attachment!==undefined&&!/^[a-f0-9]{64}$/u.test(v.attachment)))throw Error('Invalid frontier checkpoint.');
    if(record.lastFailure!==undefined&&!validAnalysisWorkFailure(record.lastFailure))throw Error('Invalid frontier failure status.');
    if(record.reference)reference(record.reference);
    if(record.acquisitionIdentity){identity(record.acquisitionIdentity);if(!Number.isSafeInteger(record.acquisitionIdentity.epoch)||record.acquisitionIdentity.epoch<1)throw Error('Invalid original acquisition epoch.');}
    if(!!record.acquisitionRef!==!!record.acquisitionIdentity)throw Error('Missing original acquisition identity.');
    if(record.acquisitionRef!==undefined&&!digestPattern.test(record.acquisitionRef)||record.reconcileRequired!==undefined&&typeof record.reconcileRequired!=='boolean'||record.acquisitionExpiresAt!==undefined&&(!Number.isSafeInteger(record.acquisitionExpiresAt)||record.acquisitionExpiresAt<0))throw Error('Invalid acquisition ownership checkpoint.');
    return record;
  }
  async #load(id:string):Promise<Checkpoint|undefined>{
    if(!/^[a-f0-9]{64}$/u.test(id))throw Error('Invalid frontier work identity.');
    const cached=this.#records.get(id);if(cached){this.#cache(cached);return structuredClone(cached);}
    if(!this.#lock.prepare('SELECT id FROM frontier_index WHERE id=?').get(id))return undefined;
    const record=await this.#read(id);this.#cache(record);return record;
  }
  #cache(record:Checkpoint):void{
    this.#records.delete(record.id);this.#records.set(record.id,structuredClone(record));
    while(this.#records.size>128){const oldest=[...this.#records.keys()].find(id=>!this.#active.has(id));if(!oldest)break;this.#records.delete(oldest);}
  }
  #index(record:Checkpoint):void{
    const unsettled=!!record.acquisitionRef||record.reconcileRequired===true,eligible=record.status==='pending'||record.status==='cancelled'&&unsettled;
    this.#lock.prepare('INSERT OR REPLACE INTO frontier_index(id,scope,status,nextAt,eligible,unsettled,observedUntil,plan) VALUES(?,?,?,?,?,?,?,?)').run(record.id,hash(canonical({tenantId:record.query.tenantId,repositoryId:record.query.repositoryId,revision:record.query.revision})),record.status,record.nextAt,Number(eligible),Number(unsettled),Math.max(0,...record.observers.map(v=>v.expiresAt)),planKey(record.query)??null);
  }
  /** A quantum still answers its record when the epoch is unchanged, or when
   * every later refresh only moved the record to the exact frontier the
   * quantum's own analysis established (same implementation generation). */
  #current(record:Checkpoint,work:FrontierWork,admitted:string|undefined):boolean{return record.epoch===work.epoch||admitted!==undefined&&record.epoch>work.epoch&&record.frontierDigest===admitted&&record.implementationGeneration===work.implementationGeneration;}
  #refresh(record:Checkpoint,current:FrontierIdentity):boolean{if(record.frontierDigest===current.frontierDigest&&record.implementationGeneration===current.implementationGeneration)return false;Object.assign(record,current);record.epoch++;record.unchanged=0;record.nextAt=0;delete record.reference;delete record.lastFailure;if(record.status!=='cancelled')record.status='pending';return true;}
  async #save(record:Checkpoint):Promise<void>{const bytes=canonical(record);if(Buffer.byteLength(bytes)>131072)throw Error('Frontier checkpoint exceeds bound.');const temporary=join(this.#directory,`${record.id}.${randomUUID()}.tmp`),handle=await open(temporary,'wx',0o600);try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}try{await replaceFile(temporary,join(this.#directory,record.id+'.json'));await syncDirectory(this.#directory);this.#index(record);this.#cache(record);}catch(error){await unlink(temporary).catch(()=>{});throw error;}}
  #locked<T>(action:()=>Promise<T>):Promise<T>{const task=this.#serial.catch(()=>{}).then(action);this.#serial=task;return task;}
  #wake():void{
    if(this.#closing||this.#active.size>=(this.#options.maxConcurrentScopes??1))return;if(this.#timer)clearTimeout(this.#timer);
    const activeScopes=[...new Set([...this.#active.values()].map(value=>value.scope))];
    const placeholders=activeScopes.map(()=>'?').join(',');
    const now=Date.now(),next=this.#lock.prepare(`SELECT nextAt FROM frontier_index WHERE eligible=1 ${activeScopes.length?`AND scope NOT IN (${placeholders})`:''} AND ${observedFirst} ORDER BY nextAt,id LIMIT 1`).get(...activeScopes,now,now);
    if(!next){
      // Unobserved work held back by an observed scope resumes when its
      // observers detach; poll in case a lease lapses without a detach.
      if(this.#lock.prepare('SELECT id FROM frontier_index WHERE eligible=1 LIMIT 1').get()){this.#timer=setTimeout(()=>{this.#timer=undefined;this.#wake();},5000);this.#timer.unref();}
      return;
    }
    const delay=Math.max(0,Math.min(60000,Number(next.nextAt)-Date.now()));
    this.#timer=setTimeout(()=>{this.#timer=undefined;void this.#start().catch(()=>{if(!this.#closing){this.#timer=setTimeout(()=>{this.#timer=undefined;this.#wake();},1000);this.#timer.unref();}});},delay);this.#timer.unref();
  }
  async #start():Promise<void>{await this.#locked(async()=>{
    if(this.#closing||this.#active.size>=(this.#options.maxConcurrentScopes??1))return;
    const activeScopes=[...new Set([...this.#active.values()].map(value=>value.scope))];
    const placeholders=activeScopes.map(()=>'?').join(',');
    // Due work with an attached observer goes first; detached work still
    // settles, since a caller disconnect never cancels shared work.
    const now=Date.now(),selected=this.#lock.prepare(`SELECT id FROM frontier_index WHERE eligible=1 AND nextAt<=? ${activeScopes.length?`AND scope NOT IN (${placeholders})`:''} AND ${observedFirst} ORDER BY observedUntil<=?,nextAt,id LIMIT 1`).get(now,...activeScopes,now,now,now);
    const record=selected?await this.#load(String(selected.id)):undefined;if(!record){this.#wake();return;}
    const speculative=this.#refreshUnobserved.delete(record.id);
    if(record.status==='fixedpoint'&&deadlineExpired(record.query)){this.#index(record);this.#wake();return;}
    if(deadlineExpired(record.query)&&record.status!=='cancelled'){
      record.status='cancelled';if(record.acquisitionRef)record.reconcileRequired=true;
      await this.#save(record);
      if(!record.acquisitionRef){this.#wake();return;}
    }
    if(record.status==='fixedpoint'&&!speculative&&!record.observers.some(v=>v.expiresAt>Date.now())){this.#index(record);this.#wake();return;}
    if(record.status==='fixedpoint'){
      let current:FrontierIdentity;
      try{current=identity(await this.#options.readFrontier(record.query,AbortSignal.timeout(15000)));}
      catch(error){
        // A settled checkpoint owns no source reader. Revocation must retire
        // its scheduled refresh instead of retrying unauthorized reads forever.
        // Preserve any exceptional retained acquisition for normal cancellation.
        if(!(error instanceof Error)||error.name!=='SourceAuthorityChangedError')throw error;
        record.status='cancelled';record.lastFailure=analysisWorkFailure(error,record.attempts+1);
        if(record.acquisitionRef)record.reconcileRequired=true;
        await this.#save(record);this.#wake();return;
      }
      if(!this.#refresh(record,current)){this.#index(record);this.#wake();return;}
      await this.#save(record);
    }
    // Adoption is an optimisation; any failure falls through to computing it.
    if(await this.#adoptPlan(record).catch(()=>false)){this.#wake();return;}
    const priorStatus=record.status;
    let expiresAt:number|undefined;
    if(!record.acquisitionRef){
      try{expiresAt=await this.#options.beforeQuantum?.(publicWork(record),record.attempts+1);}
      catch(error){record.status='cancelled';record.lastFailure=analysisWorkFailure(error,record.attempts+1);await this.#save(record);this.#wake();return;}
    }
    if(!record.acquisitionRef&&expiresAt!==undefined)record.acquisitionExpiresAt=expiresAt;
    if(record.status!=='cancelled')record.status='running';record.attempts++;try{await this.#save(record);}catch(error){record.status=priorStatus;throw error;}const controller=new AbortController(),work=publicWork(record);
    const activeExpiry=record.acquisitionExpiresAt;
    const deadline=executionDeadline(record.query);
    const activeExpiryAt=record.acquisitionRef?undefined:deadline===undefined?activeExpiry:activeExpiry===undefined?deadline:Math.min(activeExpiry,deadline);
    const expiryTimer=activeExpiryAt===undefined?undefined:setTimeout(()=>controller.abort(Error('Attempt lease or proof deadline expired during analysis quantum.')),Math.max(1,activeExpiryAt-Date.now()));expiryTimer?.unref();
    const done=this.#run(work,controller);this.#active.set(record.id,{scope:hash(canonical({tenantId:record.query.tenantId,repositoryId:record.query.repositoryId,revision:record.query.revision})),controller,done});
    void done.finally(()=>{if(expiryTimer)clearTimeout(expiryTimer);this.#active.delete(record.id);this.#wake();}).catch(()=>{});
    this.#wake();
  });}
  /** A plan query adopts the settled analysis of an equal plan query at the
   * exact current frontier and implementation, instead of recomputing it. */
  async #adoptPlan(record:Checkpoint):Promise<boolean>{
    const key=planKey(record.query);if(!key||record.acquisitionRef||record.reconcileRequired||record.status!=='pending')return false;
    const candidates=this.#lock.prepare("SELECT id FROM frontier_index WHERE plan=? AND status='fixedpoint' AND id<>? LIMIT 64").all(key,record.id);
    if(!candidates.length)return false;
    const current=identity(await this.#options.readFrontier(record.query,AbortSignal.timeout(15000)));
    for(const row of candidates){
      const other=await this.#load(String(row.id));
      if(!other?.reference||other.status!=='fixedpoint'||other.frontierDigest!==current.frontierDigest||other.implementationGeneration!==current.implementationGeneration)continue;
      if(record.frontierDigest!==current.frontierDigest||record.implementationGeneration!==current.implementationGeneration){Object.assign(record,current);record.epoch++;}
      record.reference=reference(other.reference);record.status='fixedpoint';record.unchanged=0;delete record.lastFailure;
      await this.#save(record);return true;
    }
    return false;
  }
  /** After a proof's post-execution analysis settles, refresh the revision's
   * newest operator-funded plan query even if nobody observes it, so the
   * revision's next proof can adopt its plan instead of waiting for it. */
  #precomputeNextPlan(record:Checkpoint):void{
    if(record.query.acquisitionPhase!=='post-execution'||record.query.staticEnrichment)return;
    const latest=this.#latestPlans.get(hash(canonical({tenantId:record.query.tenantId,repositoryId:record.query.repositoryId,revision:record.query.revision})));
    if(!latest?.repeated)return;
    this.#refreshUnobserved.add(latest.id);
    this.#lock.prepare("UPDATE frontier_index SET eligible=1,nextAt=0 WHERE id=? AND status='fixedpoint'").run(latest.id);
  }
  async #run(work:FrontierWork,controller:AbortController):Promise<void>{
    let result:FrontierQuantumResult|undefined,current:FrontierIdentity|undefined,settled=false,failure:AnalysisWorkFailure|undefined,admitted:string|undefined;
    let diagnosticPhase='frontier-prepare';
    try{
      // Local preparation owns its lifecycle until it actually settles. A remote
      // quantum deadline must not repeatedly discard a longer valid graph build.
      let signal=controller.signal;
      if(work.acquisitionRef){
        signal=AbortSignal.any([controller.signal,AbortSignal.timeout(this.#options.quantumTimeoutMs??120000)]);
        if(work.status==='cancelled'||deadlineExpired(work.query)||work.acquisitionExpiresAt!==undefined&&work.acquisitionExpiresAt<=Date.now()){
          diagnosticPhase='frontier-cancel-expired-ownership';
          if(!this.#options.cancelQuantum)throw Error('Remote acquisition cancellation is unavailable.');
          await this.#options.cancelQuantum(Object.freeze(work),AbortSignal.timeout(this.#options.quantumTimeoutMs??120000));
        }
        diagnosticPhase='frontier-reconcile';
        const recovery=await this.#options.reconcileQuantum(Object.freeze(work),signal);
        if(recovery.state==='settled'){settled=true;result=recovery.result;}
      }else{
        diagnosticPhase='frontier-prepare';
        const prepared=await this.#options.prepareQuantum(Object.freeze(work),signal);
        if(!digestPattern.test(prepared.acquisitionRef)||prepared.admittedFrontierDigest!==undefined&&!digestPattern.test(prepared.admittedFrontierDigest))throw Error('Invalid prepared acquisition reference.');
        admitted=prepared.admittedFrontierDigest;
        work={...work,acquisitionRef:prepared.acquisitionRef,acquisitionIdentity:{...identity(work),epoch:work.epoch},reconcileRequired:true};
        diagnosticPhase='frontier-checkpoint';
        // The analysis' own reconciliation advances the frontier while it runs,
        // and an observer then refreshes the epoch. That refresh describes
        // exactly what this quantum read, so it does not supersede it.
        await this.#locked(async()=>{const record=(await this.#load(work.id))!;if(this.#closing||record.status==='cancelled'||!this.#current(record,work,admitted)||deadlineExpired(record.query))throw Error('Quantum superseded or expired before dispatch.');record.acquisitionRef=prepared.acquisitionRef;record.acquisitionIdentity={...identity(work),epoch:work.epoch};record.reconcileRequired=true;await this.#save(record);});
        signal=AbortSignal.any([controller.signal,AbortSignal.timeout(this.#options.quantumTimeoutMs??120000)]);
        diagnosticPhase='frontier-execute';
        signal.throwIfAborted();const delivery=await this.#options.executeQuantum(Object.freeze(work),signal);
        if(delivery.ownership==='pending'){
          // The exact durable request remains attached. A short later quantum
          // reconciles it; the foreground deadline cannot cancel remote work.
          result=undefined;
        }else {result=delivery;settled=true;}
      }
      diagnosticPhase='frontier-result-validation';
      if(result){if(Object.keys(result).some(k=>!['frontierDigest','implementationGeneration','outcome','reference','ownership','retryAt'].includes(k))||Buffer.byteLength(canonical(result))>4096)throw Error('Quantum result must contain small references only.');identity(result);if(result.retryAt!==undefined&&(!Number.isSafeInteger(result.retryAt)||result.retryAt<0||result.retryAt>Date.now()+86400000))throw Error('Invalid bounded frontier retry time.');if(result.ownership!=='settled')throw Error('Quantum returned without verified settlement.');if(!['progress','retry','fixedpoint'].includes(result.outcome))throw Error('Invalid frontier outcome.');if(result.reference)reference(result.reference);if(result.outcome==='fixedpoint'&&!result.reference)throw Error('Fixedpoint requires a verified analysis reference.');}
      diagnosticPhase='frontier-read';
      current=identity(await this.#options.readFrontier(work.query,signal));
    }catch(error){markAnalysisPreparationFailure(error,diagnosticPhase);result=undefined;failure=analysisWorkFailure(error,work.attempts);}
    await this.#locked(async()=>{
      const record=(await this.#load(work.id))!;
      // A prior acquisition remains attached until the trusted adapter confirms
      // settlement, even when evidence/generation changes or an owner cancels.
      if(settled&&record.acquisitionRef===work.acquisitionRef){delete record.acquisitionRef;delete record.acquisitionIdentity;delete record.acquisitionExpiresAt;delete record.reconcileRequired;}
      if(!record.acquisitionRef)delete record.acquisitionExpiresAt;
      if(deadlineExpired(record.query))record.status='cancelled';
      if(record.status==='cancelled'){if(settled&&result?.reference)record.reference=reference(result.reference);if(record.acquisitionRef){record.unchanged++;record.nextAt=Date.now()+Math.min(60000,(this.#options.retryBaseMs??1000)*2**Math.min(record.unchanged-1,6));}await this.#save(record);return;}
      if(!this.#current(record,work,result?.frontierDigest)){record.status='pending';await this.#save(record);return;}
      const changed=current?this.#refresh(record,current):false;
      if(failure)record.lastFailure=failure;else delete record.lastFailure;
      if(result&&current&&result.frontierDigest===current.frontierDigest&&result.implementationGeneration===current.implementationGeneration){if(result.reference)record.reference=reference(result.reference);if(result.outcome==='fixedpoint'){record.status='fixedpoint';this.#precomputeNextPlan(record);}else record.status='pending';}
      else record.status='pending';
      if(failure?.code==='source-checkout-mismatch')record.nextAt=Date.now()+60000;
      if(record.status==='pending'){record.unchanged=changed?0:record.unchanged+1;record.nextAt=Math.max(failure?.code==='source-checkout-mismatch'?record.nextAt:0,result?.retryAt??0,Date.now()+(changed?0:Math.min(60000,(this.#options.retryBaseMs??1000)*2**Math.min(record.unchanged-1,6))));}
      await this.#save(record);
    });
  }
}
