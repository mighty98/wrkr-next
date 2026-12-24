import { createHash } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { GcpResourceFence, enrollPinnedGcpResourceFence, readGcloudPhysicalInstance, type GcpResourceControl, type GcpResourceIdentity } from './gcp-resource-fence.js';
import type { GcpPhysicalControlSnapshot, GcpPinnedShape } from './gcp-physical-bounds.js';
import type { PhysicalCostBoundsProvider } from './physical-cost-bridge.js';
import { loadOperatorHardTariffs, type PhysicalTariff } from './physical-cost-lease.js';

type Scope=Parameters<PhysicalCostBoundsProvider>[0];
const id=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value);
const whole=(value:unknown,min=0):value is number=>Number.isSafeInteger(value)&&(value as number)>=min;
const hash=(value:unknown)=>`sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const fail=(reason:string):never=>{throw Error(`GCP shared host budget: ${reason}`)};
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const shapeSeal=(value:GcpPlannedHostShape)=>hash(Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b))));
const micros=(units:number,tariff:PhysicalTariff):bigint=>(BigInt(units)*BigInt(tariff.microsPerMillionUnits)+999_999n)/1_000_000n;

export interface GcpOperatorHostPool {
  version:1; poolId:string; budgetId:string; source:'subscription'|'trial'; fundedMicros:number; contingencyPerHostMicros:number; digest:string;
}
export interface GcpHostFundingReceipt {
  version:1; hostId:string; fenceDigest:string; poolId:string; budgetId:string; source:'subscription'|'trial';
  shapeDigest:string; tariffDigest:string; computeUnits:number; storageDurationMs:number; contingencyMicros:number; maximumMicros:number; digest:string;
}
export type GcpPlannedHostShape=Omit<GcpPinnedShape,'instanceId'> & {diskName:string};
export interface GcpPlannedHostReceipt {
  version:1; nameKey:string; shape:GcpPlannedHostShape; poolId:string; budgetId:string; source:'subscription'|'trial';
  tariffDigest:string; contingencyMicros:number; maximumMicros:number; reservedAtMs:number; digest:string;
}
export interface GcpAmbiguousCreationRecovery {
  version:1; nameKey:string; planDigest:string; operationId:string; operationEndedAtMs:number; observedAbsentAtMs:number; digest:string;
}

export interface GcpHostBudgetReceipt {
  version:1; hostId:string; identity:GcpResourceIdentity; fenceDigest:string;
  enrolledAtMs:number; startedAtMs:number; vmDeletionAtMs:number; diskReclaimAtMs:number;
  vcpuCount:number; computeBudgetUnits:number; storageBudgetMs:number; fundingDigest:string; digest:string;
}
export type GcpAttemptBudgetReceipt = {
  version:1; hostId:string; leaseId:string; attemptId:string; scope:Scope;
  reservedAtMs:number; maxShutdownMs:number; maximumComputeUnits:number; maximumStorageDurationMs:number; digest:string;
} | {
  version:2; hostId:string; leaseId:string; attemptId:string; scope:Scope;
  reservedAtMs:number; maxShutdownMs:number; maximumComputeUnits:number; maximumStorageDurationMs:number;
  /** Operator-funded liability collateral, not a provider billing hard cap. */
  riskCollateralMicros:number; digest:string;
};

/** One VM/disk fence owns a finite future host budget. Attempt rows are
 * immutable and consume it atomically across restarts and concurrent issuers. */
export class GcpSharedHostBudget {
  readonly #db:DatabaseSync;
  readonly #fence:GcpResourceFence;
  readonly #control:GcpResourceControl;
  readonly #fundingFile:string;
  readonly #tariffsFile:string;
  private constructor(db:DatabaseSync,fence:GcpResourceFence,control:GcpResourceControl,fundingFile:string,tariffsFile:string){this.#db=db;this.#fence=fence;this.#control=control;this.#fundingFile=fundingFile;this.#tariffsFile=tariffsFile}
  static async open(directory:string,control:GcpResourceControl,options:{fundingFile:string;tariffsFile:string}):Promise<GcpSharedHostBudget>{
    if(typeof directory!=='string'||!directory.startsWith('/'))fail('state directory must be absolute');
    if(!options||typeof options.fundingFile!=='string'||!options.fundingFile.startsWith('/')||typeof options.tariffsFile!=='string'||!options.tariffsFile.startsWith('/'))fail('private operator funding and tariff files are required');
    await mkdir(directory,{recursive:true,mode:0o700});
    const fence=await GcpResourceFence.open(directory,control);
    try{
      const db=new DatabaseSync(join(directory,'gcp-resource-fence.sqlite'));
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS shared_hosts (host_id TEXT PRIMARY KEY, receipt TEXT NOT NULL); CREATE TABLE IF NOT EXISTS attempt_budget_reservations (lease_id TEXT PRIMARY KEY, host_id TEXT NOT NULL, receipt TEXT NOT NULL); CREATE INDEX IF NOT EXISTS attempt_budget_host ON attempt_budget_reservations(host_id); CREATE TABLE IF NOT EXISTS host_funding_pools (pool_id TEXT PRIMARY KEY, receipt TEXT NOT NULL); CREATE TABLE IF NOT EXISTS host_funding_holds (host_id TEXT PRIMARY KEY, pool_id TEXT NOT NULL, receipt TEXT NOT NULL); CREATE INDEX IF NOT EXISTS host_funding_pool ON host_funding_holds(pool_id); CREATE TABLE IF NOT EXISTS planned_host_holds (name_key TEXT PRIMARY KEY, pool_id TEXT NOT NULL, receipt TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN (\'held\',\'converted\',\'released\'))); CREATE INDEX IF NOT EXISTS planned_host_pool ON planned_host_holds(pool_id); CREATE TABLE IF NOT EXISTS host_creation_attempts (name_key TEXT PRIMARY KEY, plan_digest TEXT NOT NULL); CREATE TABLE IF NOT EXISTS ambiguous_creation_recovery (name_key TEXT PRIMARY KEY, receipt TEXT NOT NULL);');
      return new GcpSharedHostBudget(db,fence,control,options.fundingFile,options.tariffsFile);
    }catch(error){fence.close();throw error}
  }
  static hostId(identity:GcpResourceIdentity):string{return `host-${hash(identity).slice(7,47)}`}
  static nameKey(shape:GcpPlannedHostShape):string{return `${shape.projectId}:${shape.zone}:${shape.name}:${shape.diskName}`}
  plannedStatus(shape:GcpPlannedHostShape):{receipt:GcpPlannedHostReceipt;state:'held'|'converted'|'released';creationAttempted:boolean}|null{
    const nameKey=GcpSharedHostBudget.nameKey(shape);
    const row=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(nameKey) as {receipt:string;state:'held'|'converted'|'released'}|undefined;
    if(!row)return null;
    const receipt=JSON.parse(row.receipt) as GcpPlannedHostReceipt;
    const {digest,...body}=receipt;
    if(receipt.version!==1||hash(body)!==digest||shapeSeal(receipt.shape)!==shapeSeal(shape)||!['held','converted','released'].includes(row.state))fail('planned host status is corrupt or rebound');
    const creation=this.#db.prepare('SELECT plan_digest FROM host_creation_attempts WHERE name_key=?').get(nameKey) as {plan_digest:string}|undefined;
    if(creation&&creation.plan_digest!==receipt.digest)fail('creation attempt differs from planned host');
    return {receipt,state:row.state,creationAttempted:!!creation};
  }
  requireHostAdmission(identity:GcpResourceIdentity,startedAtMs:number,now=Date.now()):{host:GcpHostBudgetReceipt;heartbeatAtMs:number}{
    const state=this.hostStatus(GcpSharedHostBudget.hostId(identity));
    if(!state||!same(state.receipt.identity,identity)||state.receipt.startedAtMs!==startedAtMs)return fail('exact funded host is unavailable');
    const admitted=this.#fence.requireAdmission(state.receipt.hostId,identity,startedAtMs,new Date(state.receipt.vmDeletionAtMs-30_000).toISOString(),now);
    if(admitted.receipt.digest!==state.receipt.fenceDigest)fail('host differs from independent watchdog fence');
    return {host:state.receipt,heartbeatAtMs:admitted.heartbeatAtMs};
  }
  async #operatorPool():Promise<GcpOperatorHostPool>{
    const file=await open(this.#fundingFile,constants.O_RDONLY|constants.O_NOFOLLOW);
    try{
      const stat=await file.stat();
      if(!stat.isFile()||stat.size>16_384||(stat.mode&0o077)!==0||typeof process.getuid==='function'&&stat.uid!==process.getuid())fail('operator funding file is not private and bounded');
      const value:unknown=JSON.parse(await file.readFile({encoding:'utf8'}));
      if(!value||typeof value!=='object'||Array.isArray(value))fail('operator funding pool is malformed');
      const pool=value as Record<string,unknown>;
      if(Object.keys(pool).sort().join(',')!=='budgetId,contingencyPerHostMicros,fundedMicros,poolId,source,version'||pool.version!==1||!id(pool.poolId)||!id(pool.budgetId)
        ||!['subscription','trial'].includes(String(pool.source))||!whole(pool.fundedMicros,1)
        ||!whole(pool.contingencyPerHostMicros,1)||Number(pool.contingencyPerHostMicros)>Number(pool.fundedMicros))fail('operator funding pool is invalid');
      const body={version:1 as const,poolId:pool.poolId as string,budgetId:pool.budgetId as string,source:pool.source as 'subscription'|'trial',fundedMicros:pool.fundedMicros as number,contingencyPerHostMicros:pool.contingencyPerHostMicros as number};
      return {...body,digest:hash(body)};
    }finally{await file.close()}
  }
  poolStatus(poolId:string):{pool:GcpOperatorHostPool;heldMicros:number;remainingMicros:number;hosts:GcpHostFundingReceipt[];plans:GcpPlannedHostReceipt[]}|null{
    if(!id(poolId))fail('invalid operator pool identity');
    const row=this.#db.prepare('SELECT receipt FROM host_funding_pools WHERE pool_id=?').get(poolId) as {receipt:string}|undefined;
    if(!row)return null;
    const pool=JSON.parse(row.receipt) as GcpOperatorHostPool;
    const {digest,...body}=pool;
    if(pool.version!==1||pool.poolId!==poolId||hash(body)!==digest||!whole(pool.fundedMicros,1)
      ||!whole(pool.contingencyPerHostMicros,1)||pool.contingencyPerHostMicros>pool.fundedMicros)fail('durable operator pool is corrupt');
    let heldMicros=0;
    const hosts:GcpHostFundingReceipt[]=[];
    for(const item of this.#db.prepare('SELECT receipt FROM host_funding_holds WHERE pool_id=? ORDER BY host_id').all(poolId) as Array<{receipt:string}>){
      const receipt=JSON.parse(item.receipt) as GcpHostFundingReceipt;
      const {digest:fundingDigest,...fundingBody}=receipt;
      if(receipt.version!==1||receipt.poolId!==poolId||hash(fundingBody)!==fundingDigest||!whole(receipt.maximumMicros,1)
        ||!whole(receipt.contingencyMicros,1)||receipt.contingencyMicros!==pool.contingencyPerHostMicros)fail('durable host funding hold is corrupt');
      heldMicros+=receipt.maximumMicros;
      if(!whole(heldMicros)||heldMicros>pool.fundedMicros)fail('operator funding pool is overdrawn');
      hosts.push(receipt);
    }
    const plans:GcpPlannedHostReceipt[]=[];
    for(const item of this.#db.prepare("SELECT receipt FROM planned_host_holds WHERE pool_id=? AND state='held' ORDER BY name_key").all(poolId) as Array<{receipt:string}>){
      const plan=JSON.parse(item.receipt) as GcpPlannedHostReceipt;
      const {digest:planDigest,...planBody}=plan;
      if(plan.version!==1||plan.poolId!==poolId||hash(planBody)!==planDigest||!whole(plan.maximumMicros,1)
        ||!whole(plan.contingencyMicros,1)||plan.contingencyMicros!==pool.contingencyPerHostMicros)fail('durable planned host hold is corrupt');
      heldMicros+=plan.maximumMicros;
      if(!whole(heldMicros)||heldMicros>pool.fundedMicros)fail('operator funding pool is overdrawn');
      plans.push(plan);
    }
    return {pool,heldMicros,remainingMicros:pool.fundedMicros-heldMicros,hosts,plans};
  }
  /** A past-due host with no confirmed disk reclamation may continue to
   * accrue provider charges. Stop new spending from that operator pool until
   * the independent watchdog records both resources gone. This is a cleanup
   * admission fence, not a cloud-invoice reconciliation or provider bill cap. */
  requireNoOverdueFundedHosts(poolId:string,now=Date.now()):void{
    if(!id(poolId)||!whole(now,1))fail('operator cleanup admission scope is invalid');
    // A lost create response can leave a billable VM that was never enrolled
    // into the watchdog. Its pre-create hold remains, but that alone cannot
    // establish that the provider stopped charging at the funded deadline.
    const attempted=this.#db.prepare("SELECT p.receipt,a.plan_digest FROM planned_host_holds p JOIN host_creation_attempts a ON a.name_key=p.name_key WHERE p.pool_id=? AND p.state='held' ORDER BY p.name_key").all(poolId) as Array<{receipt:string;plan_digest:string}>;
    for(const row of attempted){
      const plan=JSON.parse(row.receipt) as GcpPlannedHostReceipt;
      const {digest,...body}=plan;
      if(plan.version!==1||plan.poolId!==poolId||hash(body)!==digest||row.plan_digest!==digest
        ||!whole(plan.reservedAtMs,1)||!whole(plan.shape?.maxRunDurationSeconds,1))
        fail('attempted host plan is corrupt');
      const deadline=plan.reservedAtMs+(plan.shape.maxRunDurationSeconds+300)*1000;
      if(!whole(deadline,1))fail('attempted host deadline is invalid');
      if(deadline<=now){
        const recovered=this.#db.prepare('SELECT receipt FROM ambiguous_creation_recovery WHERE name_key=?').get(plan.nameKey) as {receipt:string}|undefined;
        if(!recovered)return fail('ambiguous host creation passed its funded deadline without provider recovery; new spend is stopped');
        const receipt=JSON.parse(recovered.receipt) as GcpAmbiguousCreationRecovery;
        const {digest:recoveryDigest,...recoveryBody}=receipt;
        if(receipt.version!==1||receipt.nameKey!==plan.nameKey||receipt.planDigest!==plan.digest
          ||hash(recoveryBody)!==recoveryDigest||!/^\d+$/u.test(receipt.operationId)
          ||!whole(receipt.operationEndedAtMs,plan.reservedAtMs)||receipt.operationEndedAtMs>deadline
          ||!whole(receipt.observedAbsentAtMs,deadline+120_000))
          fail('ambiguous host recovery receipt is corrupt or premature');
      }
    }
    const rows=this.#db.prepare('SELECT f.host_id, h.receipt FROM host_funding_holds f LEFT JOIN shared_hosts h ON h.host_id=f.host_id WHERE f.pool_id=? ORDER BY f.host_id').all(poolId) as Array<{host_id:string;receipt:string|null}>;
    for(const row of rows){
      if(!row.receipt)return fail('funded host has no durable resource identity');
      const host=JSON.parse(row.receipt) as GcpHostBudgetReceipt;
      const {digest,...body}=host;
      if(host.version!==1||host.hostId!==row.host_id||hash(body)!==digest||!whole(host.diskReclaimAtMs,1))
        fail('funded host resource identity is corrupt');
      if(host.diskReclaimAtMs>now)continue;
      const fence=this.#fence.status(host.hostId);
      if(!fence||fence.receipt.digest!==host.fenceDigest
        ||!same(fence.receipt.identity,host.identity)
        ||!fence.vmGone||!fence.diskGone)
        fail('overdue funded host has no confirmed VM and disk reclamation; new spend is stopped');
    }
  }
  /** Durable boundary immediately before the cloud create call. Once reached,
   * even an ambiguous failed create may have incurred provider spend. */
  markCreationAttempt(shape:GcpPlannedHostShape,now=Date.now()):GcpPlannedHostReceipt{
    const nameKey=GcpSharedHostBudget.nameKey(shape);
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const row=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(nameKey) as {receipt:string;state:string}|undefined;
      if(!row||row.state!=='held')return fail('funded pre-creation plan is unavailable');
      const receipt=JSON.parse(row.receipt) as GcpPlannedHostReceipt;
      const {digest,...body}=receipt;
      if(receipt.version!==1||hash(body)!==digest||shapeSeal(receipt.shape)!==shapeSeal(shape)||!this.poolStatus(receipt.poolId))fail('funded pre-creation plan is corrupt');
      this.requireNoOverdueFundedHosts(receipt.poolId,now);
      const existing=this.#db.prepare('SELECT plan_digest FROM host_creation_attempts WHERE name_key=?').get(nameKey) as {plan_digest:string}|undefined;
      if(existing&&existing.plan_digest!==receipt.digest)fail('creation attempt was rebound');
      if(!existing)this.#db.prepare('INSERT INTO host_creation_attempts(name_key,plan_digest) VALUES(?,?)').run(nameKey,receipt.digest);
      this.#db.exec('COMMIT');
      return receipt;
    }catch(error){this.#db.exec('ROLLBACK');throw error}
  }
  /** Must run before the create call. The full worst-case VM/disk interval is
   * funded before the provider can bill even the first startup second. */
  async planPinnedHost(shape:GcpPlannedHostShape,now=Date.now()):Promise<GcpPlannedHostReceipt>{
    if(!shape||![shape.projectId,shape.zone,shape.name,shape.diskName,shape.machineType,shape.diskType].every(id)
      ||!whole(shape.vcpuCount,1)||!whole(shape.diskSizeGiB,1)||!whole(shape.provisionedIops,1)||!whole(shape.provisionedThroughputMb,1)
      ||!whole(shape.maxRunDurationSeconds,300)||shape.maxRunDurationSeconds>86_400||!whole(now,1))fail('planned provider shape is invalid');
    const nameKey=GcpSharedHostBudget.nameKey(shape);
    const previous=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(nameKey) as {receipt:string;state:string}|undefined;
    if(previous){
      const prior=JSON.parse(previous.receipt) as GcpPlannedHostReceipt;
      const {digest,...body}=prior;
      if(prior.version!==1||hash(body)!==digest||shapeSeal(prior.shape)!==shapeSeal(shape)||previous.state!=='held'||!this.poolStatus(prior.poolId))fail('planned host name or funding was rebound');
      this.requireNoOverdueFundedHosts(prior.poolId,now);
      return prior;
    }
    const pool=await this.#operatorPool();
    this.requireNoOverdueFundedHosts(pool.poolId,now);
    const tariffs=await loadOperatorHardTariffs(this.#tariffsFile,now);
    const end=now+(shape.maxRunDurationSeconds+300)*1000;
    const computeTariff=tariffs['guest-compute'],storageTariff=tariffs['storage-duration'];
    if(Date.parse(computeTariff.expiresAt)<end||Date.parse(storageTariff.expiresAt)<end)fail('operator tariff does not cover planned host lifetime');
    const durationMs=(shape.maxRunDurationSeconds+300)*1000,computeUnits=shape.vcpuCount*durationMs;
    if(!whole(computeUnits,1))fail('planned host cost overflows');
    const amount=micros(computeUnits,computeTariff)+micros(durationMs,storageTariff)+BigInt(pool.contingencyPerHostMicros);
    if(amount<1n||amount>BigInt(Number.MAX_SAFE_INTEGER))fail('planned host liability overflows');
    const body={version:1 as const,nameKey,shape:structuredClone(shape),poolId:pool.poolId,budgetId:pool.budgetId,source:pool.source,
      tariffDigest:hash({'guest-compute':computeTariff,'storage-duration':storageTariff}),contingencyMicros:pool.contingencyPerHostMicros,maximumMicros:Number(amount),reservedAtMs:now};
    const receipt:GcpPlannedHostReceipt={...body,digest:hash(body)};
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      this.requireNoOverdueFundedHosts(pool.poolId,now);
      const priorPool=this.#db.prepare('SELECT receipt FROM host_funding_pools WHERE pool_id=?').get(pool.poolId) as {receipt:string}|undefined;
      if(priorPool&&priorPool.receipt!==JSON.stringify(pool))fail('operator pool budget was rebound');
      if(!priorPool)this.#db.prepare('INSERT INTO host_funding_pools(pool_id,receipt) VALUES(?,?)').run(pool.poolId,JSON.stringify(pool));
      const prior=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(nameKey) as {receipt:string;state:string}|undefined;
      if(prior){
        const held=JSON.parse(prior.receipt) as GcpPlannedHostReceipt;
        if(prior.state!=='held'||shapeSeal(held.shape)!==shapeSeal(shape)||held.poolId!==pool.poolId)fail('planned host name or funding was rebound');
        this.#db.exec('COMMIT');
        return held;
      }else{
        if((this.poolStatus(pool.poolId)?.remainingMicros??0)<receipt.maximumMicros)fail('operator subscription or trial host budget is exhausted');
        this.#db.prepare("INSERT INTO planned_host_holds(name_key,pool_id,receipt,state) VALUES(?,?,?,'held')").run(nameKey,pool.poolId,JSON.stringify(receipt));
      }
      this.#db.exec('COMMIT');
      return receipt;
    }catch(error){this.#db.exec('ROLLBACK');throw error}
  }
  /** Only an authoritative absent VM+disk observation releases an uncreated
   * plan. Converted host expense remains charged to the operator pool. */
  async releaseUncreatedPlan(shape:GcpPlannedHostShape):Promise<void>{
    const nameKey=GcpSharedHostBudget.nameKey(shape);
    const row=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(nameKey) as {receipt:string;state:string}|undefined;
    if(!row)return fail('planned host hold is absent');
    const plan=JSON.parse(row.receipt) as GcpPlannedHostReceipt;
    if(shapeSeal(plan.shape)!==shapeSeal(shape)||row.state==='converted'||this.#db.prepare('SELECT 1 FROM host_creation_attempts WHERE name_key=?').get(nameKey))fail('attempted or converted host expense cannot be released');
    if(row.state==='released')return;
    const observed=await this.#control.observe({projectId:shape.projectId,zone:shape.zone,name:shape.name,instanceId:'0',diskName:shape.diskName,diskId:'0'});
    if(observed.instance||observed.disk)fail('planned host may have been created; funding stays held');
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const current=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(nameKey) as {receipt:string;state:string}|undefined;
      if(!current||current.receipt!==row.receipt||current.state!=='held'||this.#db.prepare('SELECT 1 FROM host_creation_attempts WHERE name_key=?').get(nameKey))fail('planned host changed before verified release');
      this.#db.prepare("UPDATE planned_host_holds SET state='released' WHERE name_key=?").run(nameKey);
      this.#db.exec('COMMIT');
    }catch(error){this.#db.exec('ROLLBACK');throw error}
  }
  /** Recovery from a lost VM-create response requires the exact provider
   * insert operation to be DONE and independent VM/disk absence after the
   * funded deadline. The full original hold remains charged to the pool. */
  async reconcileAmbiguousCreation(shape:GcpPlannedHostShape,now=Date.now()):Promise<GcpAmbiguousCreationRecovery>{
    const inspectCreation=this.#control.inspectCreation;
    if(!whole(now,1)||!inspectCreation)return fail('provider operation recovery is unavailable');
    const nameKey=GcpSharedHostBudget.nameKey(shape);
    const row=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(nameKey) as {receipt:string;state:string}|undefined;
    const attempt=this.#db.prepare('SELECT plan_digest FROM host_creation_attempts WHERE name_key=?').get(nameKey) as {plan_digest:string}|undefined;
    if(!row||row.state!=='held'||!attempt)return fail('exact ambiguous host creation is unavailable');
    const plan=JSON.parse(row.receipt) as GcpPlannedHostReceipt;
    const {digest,...body}=plan;
    const deadline=plan.reservedAtMs+(plan.shape.maxRunDurationSeconds+300)*1000;
    if(plan.version!==1||hash(body)!==digest||attempt.plan_digest!==digest||shapeSeal(plan.shape)!==shapeSeal(shape)
      ||!whole(deadline,1)||now<deadline+120_000)fail('ambiguous host plan is corrupt or still within its funded window');
    const operation=await inspectCreation({projectId:shape.projectId,zone:shape.zone,name:shape.name,
      requestedAtMs:plan.reservedAtMs,deadlineAtMs:deadline});
    if(!/^\d+$/u.test(operation.operationId)||!whole(operation.endedAtMs,plan.reservedAtMs)
      ||operation.endedAtMs>deadline)fail('provider creation operation is incomplete or mismatched');
    const observed=await this.#control.observe({projectId:shape.projectId,zone:shape.zone,name:shape.name,
      instanceId:'0',diskName:shape.diskName,diskId:'0'});
    if(observed.instance||observed.disk)fail('ambiguous host still owns a VM or disk; operator funding remains held');
    const recoveryBody={version:1 as const,nameKey,planDigest:plan.digest,operationId:operation.operationId,
      operationEndedAtMs:operation.endedAtMs,observedAbsentAtMs:now};
    const recovery:GcpAmbiguousCreationRecovery={...recoveryBody,digest:hash(recoveryBody)};
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const current=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(nameKey) as {receipt:string;state:string}|undefined;
      const currentAttempt=this.#db.prepare('SELECT plan_digest FROM host_creation_attempts WHERE name_key=?').get(nameKey) as {plan_digest:string}|undefined;
      if(!current||current.receipt!==row.receipt||current.state!=='held'||currentAttempt?.plan_digest!==plan.digest)
        fail('ambiguous creation changed during provider recovery');
      const prior=this.#db.prepare('SELECT receipt FROM ambiguous_creation_recovery WHERE name_key=?').get(nameKey) as {receipt:string}|undefined;
      if(prior){
        const retained=JSON.parse(prior.receipt) as GcpAmbiguousCreationRecovery;
        if(retained.planDigest!==plan.digest||retained.operationId!==operation.operationId)
          fail('ambiguous creation recovery was rebound');
        this.#db.exec('COMMIT');
        return retained;
      }
      this.#db.prepare('INSERT INTO ambiguous_creation_recovery(name_key,receipt) VALUES(?,?)').run(nameKey,JSON.stringify(recovery));
      this.#db.exec('COMMIT');
      return recovery;
    }catch(error){this.#db.exec('ROLLBACK');throw error}
  }
  hostStatus(hostId:string):{receipt:GcpHostBudgetReceipt;funding:GcpHostFundingReceipt;usedComputeUnits:number;usedStorageDurationMs:number;usedRiskCollateralMicros:number;remainingRiskCollateralMicros:number;attempts:GcpAttemptBudgetReceipt[]}|null{
    if(!id(hostId))fail('invalid host identity');
    const row=this.#db.prepare('SELECT receipt FROM shared_hosts WHERE host_id=?').get(hostId) as {receipt:string}|undefined;
    if(!row)return null;
    const receipt=JSON.parse(row.receipt) as GcpHostBudgetReceipt;
    const {digest,...body}=receipt;
    if(receipt.version!==1||receipt.hostId!==hostId||hash(body)!==digest)fail('durable host budget receipt is corrupt');
    const fundingRow=this.#db.prepare('SELECT receipt FROM host_funding_holds WHERE host_id=?').get(hostId) as {receipt:string}|undefined;
    if(!fundingRow)return fail('host has no operator-funded lifetime hold');
    const funding=JSON.parse(fundingRow.receipt) as GcpHostFundingReceipt;
    const {digest:fundingDigest,...fundingBody}=funding;
    if(funding.version!==1||funding.hostId!==hostId||funding.fenceDigest!==receipt.fenceDigest||funding.digest!==receipt.fundingDigest||hash(fundingBody)!==fundingDigest)fail('host funding differs from exact fence');
    const pool=this.poolStatus(funding.poolId);
    if(!pool||pool.pool.budgetId!==funding.budgetId||pool.pool.source!==funding.source)fail('operator funding pool is unavailable');
    const attempts: GcpAttemptBudgetReceipt[]=[];
    let usedComputeUnits=0,usedStorageDurationMs=0,usedRiskCollateralMicros=0;
    for(const item of this.#db.prepare('SELECT receipt FROM attempt_budget_reservations WHERE host_id=? ORDER BY lease_id').all(hostId) as Array<{receipt:string}>){
      const attempt=JSON.parse(item.receipt) as GcpAttemptBudgetReceipt;
      const {digest:attemptDigest,...attemptBody}=attempt;
      if((attempt.version!==1&&attempt.version!==2)||attempt.hostId!==hostId||hash(attemptBody)!==attemptDigest
        ||(attempt.version===2&&!whole(attempt.riskCollateralMicros,1)))fail('durable attempt budget receipt is corrupt');
      usedComputeUnits+=attempt.maximumComputeUnits;
      usedStorageDurationMs+=attempt.maximumStorageDurationMs;
      // A legacy reservation has no risk collateral. It consumes the entire
      // remaining contingency so new risk-backed attempts cannot borrow it.
      usedRiskCollateralMicros+=attempt.version===2?attempt.riskCollateralMicros:funding.contingencyMicros;
      if(!whole(usedComputeUnits)||!whole(usedStorageDurationMs)||!whole(usedRiskCollateralMicros))fail('durable host budget arithmetic overflow');
      attempts.push(attempt);
    }
    if(usedComputeUnits>receipt.computeBudgetUnits||usedStorageDurationMs>receipt.storageBudgetMs
      ||usedRiskCollateralMicros>funding.contingencyMicros)fail('durable attempt holds exceed host budget');
    return {receipt,funding,usedComputeUnits,usedStorageDurationMs,usedRiskCollateralMicros,
      remainingRiskCollateralMicros:funding.contingencyMicros-usedRiskCollateralMicros,attempts};
  }
  async enrollPinnedHost(input:{pinned:GcpPinnedShape;readInstance?:(pinned:GcpPinnedShape)=>Promise<GcpPhysicalControlSnapshot['instance']>;now?:number}):Promise<GcpHostBudgetReceipt>{
    const now=input.now??Date.now();
    const vm=input.readInstance?await input.readInstance(input.pinned):await readGcloudPhysicalInstance(input.pinned);
    const disk=vm.disks[0];
    if(!disk)return fail('live VM has no pinned disk');
    const identity={projectId:vm.projectId,zone:vm.zone,name:vm.name,instanceId:vm.id,diskName:disk.name,diskId:disk.id};
    const hostId=GcpSharedHostBudget.hostId(identity);
    const vmDeletionAtMs=vm.createdAtMs+(vm.maxRunDurationSeconds-120)*1000;
    if(!whole(vmDeletionAtMs,1)||vmDeletionAtMs<now+60_000)fail('live host has insufficient remaining lifetime');
    if(!whole(vm.terminationAtMs,now+1)
      ||vm.terminationAtMs<vm.createdAtMs+(vm.maxRunDurationSeconds-30)*1000
      ||vm.terminationAtMs+30_000>vm.createdAtMs+(vm.maxRunDurationSeconds+300)*1000)
      fail('provider termination exceeds the funded pre-creation fallback');
    const hostExpiresAt=new Date(vmDeletionAtMs-30_000).toISOString();
    // The existing independent watchdog enforces the single physical host
    // lifetime. Its internal lease ID is a host ID, never an attempt lease.
    const fence=await enrollPinnedGcpResourceFence({fence:this.#fence,pinned:input.pinned,leaseId:hostId,expiresAt:hostExpiresAt,readInstance:async()=>vm,now});
    const priorHost=this.hostStatus(hostId);
    if(priorHost){
      if(priorHost.receipt.fenceDigest!==fence.digest||!same(priorHost.receipt.identity,identity))fail('host enrollment was rebound');
      return priorHost.receipt;
    }
    const plannedShape:GcpPlannedHostShape={projectId:input.pinned.projectId,zone:input.pinned.zone,name:input.pinned.name,diskName:disk.name,
      machineType:input.pinned.machineType,vcpuCount:input.pinned.vcpuCount,diskType:input.pinned.diskType,diskSizeGiB:input.pinned.diskSizeGiB,
      provisionedIops:input.pinned.provisionedIops,provisionedThroughputMb:input.pinned.provisionedThroughputMb,maxRunDurationSeconds:input.pinned.maxRunDurationSeconds};
    const planRow=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(GcpSharedHostBudget.nameKey(plannedShape)) as {receipt:string;state:string}|undefined;
    if(!planRow||planRow.state!=='held')return fail('pre-creation host funding reservation is missing');
    const plan=JSON.parse(planRow.receipt) as GcpPlannedHostReceipt;
    const {digest:planDigest,...planBody}=plan;
    if(plan.version!==1||hash(planBody)!==planDigest||shapeSeal(plan.shape)!==shapeSeal(plannedShape))fail('planned host shape differs from live VM');
    const creation=this.#db.prepare('SELECT plan_digest FROM host_creation_attempts WHERE name_key=?').get(plan.nameKey) as {plan_digest:string}|undefined;
    if(!creation||creation.plan_digest!==plan.digest)fail('pre-creation host funding reservation has no creation attempt');
    const pool=await this.#operatorPool();
    const tariffs=await loadOperatorHardTariffs(this.#tariffsFile,now);
    const computeBudgetUnits=vm.vcpuCount*(fence.vmDeletionAtMs-vm.createdAtMs);
    const storageBudgetMs=fence.diskReclaimAtMs-vm.createdAtMs;
    if(!whole(computeBudgetUnits,1)||!whole(storageBudgetMs,1))fail('host budget arithmetic overflow');
    const computeTariff=tariffs['guest-compute'],storageTariff=tariffs['storage-duration'];
    if(Date.parse(computeTariff.effectiveAt)>vm.createdAtMs||Date.parse(storageTariff.effectiveAt)>vm.createdAtMs
      ||Date.parse(computeTariff.expiresAt)<fence.vmDeletionAtMs||Date.parse(storageTariff.expiresAt)<fence.diskReclaimAtMs)
      fail('operator host tariff does not cover the full VM and disk lifetime');
    // The watchdog's earlier deletion target is the admission/scheduling
    // window, not the provider's worst-case bill. GCP may begin automatic
    // termination after the configured duration and a watchdog can fail, so
    // preserve the pre-create funded fallback interval after conversion.
    const fundedDurationMs=(vm.maxRunDurationSeconds+300)*1000;
    const fundedComputeUnits=vm.vcpuCount*fundedDurationMs;
    if(!whole(fundedDurationMs,1)||!whole(fundedComputeUnits,1)
      ||Date.parse(computeTariff.expiresAt)<vm.createdAtMs+fundedDurationMs
      ||Date.parse(storageTariff.expiresAt)<vm.createdAtMs+fundedDurationMs)
      fail('operator host funding does not cover the provider fallback lifetime');
    const totalMicros=micros(fundedComputeUnits,computeTariff)+micros(fundedDurationMs,storageTariff)+BigInt(pool.contingencyPerHostMicros);
    if(totalMicros<1n||totalMicros>BigInt(Number.MAX_SAFE_INTEGER))fail('operator host liability overflows');
    const tariffDigest=hash({'guest-compute':computeTariff,'storage-duration':storageTariff});
    if(plan.poolId!==pool.poolId||plan.budgetId!==pool.budgetId||plan.source!==pool.source||plan.tariffDigest!==tariffDigest
      ||plan.contingencyMicros!==pool.contingencyPerHostMicros||Number(totalMicros)!==plan.maximumMicros)
      fail('live host exceeds pre-creation funded plan');
    const fundingBody={version:1 as const,hostId,fenceDigest:fence.digest,poolId:pool.poolId,budgetId:pool.budgetId,source:pool.source,shapeDigest:shapeSeal(plannedShape),
      tariffDigest,computeUnits:fundedComputeUnits,storageDurationMs:fundedDurationMs,
      contingencyMicros:pool.contingencyPerHostMicros,maximumMicros:plan.maximumMicros};
    const funding:GcpHostFundingReceipt={...fundingBody,digest:hash(fundingBody)};
    const body={version:1 as const,hostId,identity,fenceDigest:fence.digest,enrolledAtMs:fence.enrolledAtMs,startedAtMs:vm.createdAtMs,
      vmDeletionAtMs:fence.vmDeletionAtMs,diskReclaimAtMs:fence.diskReclaimAtMs,vcpuCount:vm.vcpuCount,computeBudgetUnits,storageBudgetMs,fundingDigest:funding.digest};
    const receipt:GcpHostBudgetReceipt={...body,digest:hash(body)};
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      const priorPool=this.#db.prepare('SELECT receipt FROM host_funding_pools WHERE pool_id=?').get(pool.poolId) as {receipt:string}|undefined;
      if(priorPool&&priorPool.receipt!==JSON.stringify(pool))fail('operator pool budget was rebound');
      if(!priorPool)this.#db.prepare('INSERT INTO host_funding_pools(pool_id,receipt) VALUES(?,?)').run(pool.poolId,JSON.stringify(pool));
      const currentPlan=this.#db.prepare('SELECT receipt,state FROM planned_host_holds WHERE name_key=?').get(plan.nameKey) as {receipt:string;state:string}|undefined;
      if(!currentPlan||currentPlan.receipt!==planRow.receipt||currentPlan.state!=='held')fail('pre-creation host reservation changed');
      this.#db.prepare("UPDATE planned_host_holds SET state='converted' WHERE name_key=?").run(plan.nameKey);
      const priorFunding=this.#db.prepare('SELECT receipt FROM host_funding_holds WHERE host_id=?').get(hostId) as {receipt:string}|undefined;
      if(priorFunding&&priorFunding.receipt!==JSON.stringify(funding))fail('host funding was rebound');
      if(!priorFunding){
        const remaining=this.poolStatus(pool.poolId)?.remainingMicros;
        if(remaining===undefined||remaining<funding.maximumMicros)fail('operator subscription or trial host budget is exhausted');
        this.#db.prepare('INSERT INTO host_funding_holds(host_id,pool_id,receipt) VALUES(?,?,?)').run(hostId,pool.poolId,JSON.stringify(funding));
      }
      const prior=this.#db.prepare('SELECT receipt FROM shared_hosts WHERE host_id=?').get(hostId) as {receipt:string}|undefined;
      if(prior&&prior.receipt!==JSON.stringify(receipt))fail('host budget was rebound');
      if(!prior)this.#db.prepare('INSERT INTO shared_hosts(host_id,receipt) VALUES(?,?)').run(hostId,JSON.stringify(receipt));
      this.#db.exec('COMMIT');
    }catch(error){this.#db.exec('ROLLBACK');throw error}
    return receipt;
  }
  /** Reserves a conservative vCPU-ms and disk-ms slice for one exact proof
   * attempt. Holds never expire or refund merely because a reply is lost. */
  reserveAttempt(input:{scope:Scope;identity:GcpResourceIdentity;startedAtMs:number;vcpuCount:number;maxShutdownMs:number;riskCollateralMicros:number;now?:number}):{host:GcpHostBudgetReceipt;attempt:GcpAttemptBudgetReceipt;heartbeatAtMs:number}{
    const now=input.now??Date.now(),scope=input.scope;
    if(!whole(now)||!whole(input.startedAtMs)||!whole(input.vcpuCount,1)||!whole(input.maxShutdownMs,1)
      ||!whole(input.riskCollateralMicros,1)
      ||input.maxShutdownMs>300_000||![scope.tenantId,scope.repositoryId,scope.revision,scope.sourceAccessRef,scope.attemptId,scope.leaseId].every(id)
      ||!whole(scope.grantGeneration,1)||!whole(scope.maxQuanta)||typeof scope.expiresAt!=='string'||!Number.isFinite(Date.parse(scope.expiresAt))
      ||new Date(scope.expiresAt).toISOString()!==scope.expiresAt||Date.parse(scope.expiresAt)<=now)fail('invalid exact attempt scope');
    const hostId=GcpSharedHostBudget.hostId(input.identity);
    const state=this.hostStatus(hostId);
    if(!state||!same(state.receipt.identity,input.identity)||state.receipt.startedAtMs!==input.startedAtMs||state.receipt.vcpuCount!==input.vcpuCount)return fail('exact live host budget is unavailable');
    this.requireNoOverdueFundedHosts(state.funding.poolId,now);
    const fence=this.#fence.requireAdmission(hostId,input.identity,input.startedAtMs,new Date(state.receipt.vmDeletionAtMs-30_000).toISOString(),now);
    if(fence.receipt.digest!==state.receipt.fenceDigest)fail('host budget differs from independent watchdog fence');
    this.#db.exec('BEGIN IMMEDIATE');
    try{
      this.requireNoOverdueFundedHosts(state.funding.poolId,now);
      const existing=this.#db.prepare('SELECT receipt FROM attempt_budget_reservations WHERE lease_id=?').get(scope.leaseId) as {receipt:string}|undefined;
      if(existing){
        const attempt=JSON.parse(existing.receipt) as GcpAttemptBudgetReceipt;
        const {digest,...body}=attempt;
        if(attempt.version!==2||hash(body)!==digest||attempt.hostId!==hostId||!same(attempt.scope,scope)
          ||attempt.maxShutdownMs!==input.maxShutdownMs||attempt.riskCollateralMicros!==input.riskCollateralMicros)
          fail('attempt lease was rebound or corrupted');
        this.#db.exec('COMMIT');
        return {host:state.receipt,attempt,heartbeatAtMs:fence.heartbeatAtMs};
      }
      const durationMs=Date.parse(scope.expiresAt)-now+input.maxShutdownMs;
      const computeUnits=input.vcpuCount*durationMs;
      if(!whole(durationMs,1)||!whole(computeUnits,1)||now+durationMs>state.receipt.vmDeletionAtMs-30_000)fail('attempt exceeds host deletion deadline');
      const held=this.#db.prepare('SELECT receipt FROM attempt_budget_reservations WHERE host_id=?').all(hostId) as Array<{receipt:string}>;
      let totalCompute=computeUnits,totalStorage=durationMs,totalRisk=input.riskCollateralMicros;
      for(const row of held){const previous=JSON.parse(row.receipt) as GcpAttemptBudgetReceipt;
        totalCompute+=previous.maximumComputeUnits;totalStorage+=previous.maximumStorageDurationMs;
        totalRisk+=previous.version===2?previous.riskCollateralMicros:state.funding.contingencyMicros}
      if(!whole(totalCompute)||!whole(totalStorage)||!whole(totalRisk)
        ||totalCompute>state.receipt.computeBudgetUnits||totalStorage>state.receipt.storageBudgetMs
        ||totalRisk>state.funding.contingencyMicros)fail('shared host resource or operator risk budget is exhausted');
      const body={version:2 as const,hostId,leaseId:scope.leaseId,attemptId:scope.attemptId,scope:structuredClone(scope),reservedAtMs:now,maxShutdownMs:input.maxShutdownMs,maximumComputeUnits:computeUnits,maximumStorageDurationMs:durationMs,riskCollateralMicros:input.riskCollateralMicros};
      const attempt:GcpAttemptBudgetReceipt={...body,digest:hash(body)};
      this.#db.prepare('INSERT INTO attempt_budget_reservations(lease_id,host_id,receipt) VALUES(?,?,?)').run(scope.leaseId,hostId,JSON.stringify(attempt));
      this.#db.exec('COMMIT');
      return {host:state.receipt,attempt,heartbeatAtMs:fence.heartbeatAtMs};
    }catch(error){this.#db.exec('ROLLBACK');throw error}
  }
  close():void{this.#db.close();this.#fence.close()}
}
