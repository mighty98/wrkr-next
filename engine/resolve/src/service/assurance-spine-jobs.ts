import { syntheticServiceProofAuthObjects } from "@thewrkr/worlds/service-proof-auth";
import {httpSourceSetScopes,requestHttpSourceSet} from '@thewrkr/worlds/http-source-set';
import type { ResolveVerifiedProcessBatch } from "./process-batch-verification.js";
import type { NetworkWorldNodeVerdict } from "./network-world-admission.js";
import type { StorageWorldNodeVerdict } from "./storage-world-admission.js";
import type { ComposedWorldNodeVerdict } from "./composed-world-verification.js";
import type { RetainedCompilerSupplements } from "./compiler-supplement-store.js";
import type {AttemptLease} from './attempt-lease.js';
import {parseWorldsIsolation,type WorldsIsolation} from './worlds-isolation.js';
import type { AdapterEvidenceReference } from "@thewrkr/worlds/adapter-evidence";
import type { VerifiedTemporalControlObservation } from "../simulation/temporal-control-observation.js";
import type { RetainedEvidenceObject, AssuranceEvidenceStore } from "./assurance-evidence-store.js";
import { DatabaseSync } from 'node:sqlite';
import { storageSeedRecords, syntheticCredentialHash } from "@thewrkr/worlds/storage-world";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, writeFile, stat, open } from "node:fs/promises";
import { replaceFile } from "../host-platform.js";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FIDELITY_BOUNDARIES } from "@thewrkr/worlds/world-fidelity";
import type { VerifiedProcessWorld } from "./process-world-verification.js";
import type { ResolveVerifiedServiceBatch, ResolveVerifiedServiceWorld } from "./service-world-verification.js";
import type { VerifiedServiceSourceObservation } from "./service-source-observation.js";
import type { VerifiedModuleWorld } from "./module-world-verification.js";
import type { VerifiedModuleTier } from "./module-tier-verification.js";

function requestUsesSource(request:AssuranceProofJobRequest,input:{tenantId:string;repositoryId:string;sourceAccessRef:string;generation:number}):boolean {
  return httpSourceSetScopes(request).some(scope=>scope.tenantId===input.tenantId&&scope.repositoryId===input.repositoryId
    &&(scope.sourceAccessRef===undefined||scope.sourceAccessRef===input.sourceAccessRef&&scope.grantGeneration===input.generation));
}
export interface AssuranceProofJobRequest {
  schemaVersion: 1;
  requestId: string;
  tenantId: string;
  repositoryId: string;
  revision: string;
  /** Required for provisioned grants; omitted only by legacy static source maps. */
  sourceAuthority?: { sourceAccessRef: string; grantGeneration: number };
  attemptLease?: AttemptLease;
  /** `operator`: private nonproduction funding. `dedicated-host`: a fixed-cost
   * operator host pinned to this tenant. Neither is a paid quote. */
  fundingMode?: 'paid' | 'operator' | 'dedicated-host';
  executionDeadline?: string;
  hostBoot?:string;
  analysisDigest: string;
  obligationIds: string[];
  proofNodeIds: string[];
  proofIntent: unknown;
}
export interface AssuranceProofJob {
  schemaVersion: 1;
  id: string;
  inputDigest: string;
  request: AssuranceProofJobRequest;
  /** Worlds's isolation report at admission, replaced at first dispatch. */
  isolation?: WorldsIsolation;
  status: "accepted" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  result: AssuranceProofResult | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}
export type JobAdapterEvidenceReference = AdapterEvidenceReference & {kind: "job-adapter-evidence"; version: 1};
export interface AssuranceProofNodeResult {
  httpSourceSet?: import('./http-source-set-verification.js').VerifiedHttpSourceSet;
  /** Independent kernel entry observations; never implies source/causal closure. */
  nativeEntryObservation?: import('./native-entry-verification.js').VerifiedNativeEntryObservation;
  nodeId: string; status: "passed" | "diverged" | "blocked"; durationMs: number; evidenceDigest: string;
  outputDigest?: string; output?: unknown; traceIds?: string[]; adapterEvidenceDigest?: string; adapterEvidence?: unknown;
  adapterEvidenceRef?: JobAdapterEvidenceReference;
  outputEvidenceRef?: {kind: "job-output-evidence"; version: 1; digest: string};
  /** Resolve independently verified the sealed raw device packet and cleanup. */
  deviceReceipt?: {kind:"resolve-verified-device-receipt";version:1;receiptDigest:string;adapterEvidenceDigest:string;
    platform:"linux-desktop-atspi-v2"|"android-emulator-v1";verdict:"passed"|"failed";
    integrityVerified:true;proofFidelity:"isolated-device-observed";cleanup:"closed"};
  /** Independent source/action/observation/cleanup verification of the owned browser run. */
  browserReceipt?: {kind:"resolve-verified-browser-receipt";version:1;receiptDigest:string;adapterEvidenceDigest:string;
    verdict:"passed"|"diverged";integrityVerified:true;proofFidelity:"owned-browser-observed";cleanup:"closed"};
  /** Derived from retained node membership. This summary alone is not a certificate. */
  temporalObservation?: {
    nodeReceiptDigest: string; adapterEvidenceDigest: string; outputDigest: string;
  } & ({status: "verified"; observation: VerifiedTemporalControlObservation} | {status: "unproven"; reason: "finite-temporal-domain-open"});
  /** The network world's verified receipt: per-cut outcome and fidelity, and escapes as gaps. */
  networkWorld?: NetworkWorldNodeVerdict;
  /** The storage world's verified receipt: per-cut engine, seed, state diff and receipt fidelity, and what it could not see as gaps. */
  storageWorld?: StorageWorldNodeVerdict;
  /** Resolve's admission of a repository script's process world: verified cuts, receipt fidelity and gaps. */
  processWorld?: VerifiedProcessWorld;
  /** Resolve's admission of the script's module tier: verified module cuts with receipt fidelity, escapes and open module boundaries as gaps. */
  moduleTier?: VerifiedModuleTier;
  /** A script's process world with its network and storage worlds verified as one admission with one receipt set; escapes of any tier are gaps. */
  composedWorld?: ComposedWorldNodeVerdict;
  /** Resolve's admission of a service's process world composed with its other tiers: verified cuts, request segments, both agreeing instances and gaps of every tier. */
  serviceWorld?: ResolveVerifiedServiceWorld;
  /** Request-scoped PHP file inclusion only; carries explicit causal and emitter provenance gaps. */
  serviceSourceObservation?: VerifiedServiceSourceObservation;
  /** Pinned Dockerfile digest of a verified owner HTTP delivery; no read credit. */
  ownerHttpEntryDigest?:string;
  serviceBatch?: ResolveVerifiedServiceBatch;
  processBatch?: ResolveVerifiedProcessBatch;
  /** Resolve's admission of a function's module world: verified cuts, receipt fidelity, the Nerve edges each stands on, and gaps. */
  moduleWorld?: VerifiedModuleWorld;
  /** Copied only after sealed node delivery membership is independently verified. */
  compilerSupplementDelivery?:{version:1;status:"complete"|"partial"|"unavailable";published:number;reason?:string};
  /** Private storage locators; never part of the public response. */
  retainedEvidence?: {adapter: RetainedEvidenceObject[]; output?: RetainedEvidenceObject; nativeCompiler?: {indexStatus:"retained";nodeReceiptDigest:string;adapterEvidenceDigest:string}; compilerSupplements?: RetainedCompilerSupplements & {nodeReceipt:RetainedEvidenceObject;indexStatus:"pending"|"retained"}};
}
export interface AssuranceProofResult { evidenceDigest: string; status: "passed" | "diverged" | "blocked"; proofNodeIds: string[]; receipt?: unknown; nodes?: AssuranceProofNodeResult[]; startedAt?: string; finishedAt?: string; evidenceView?: "references-v1" }

export interface AssuranceProofExecutor { execute(request: AssuranceProofJobRequest, signal: AbortSignal): Promise<AssuranceProofResult>; }
export type AssuranceProofRecovery = AssuranceProofResult | { status: "pending" } | null;
/** Admission bound: an absolute abort time and the isolation it was admitted on. */
export interface AssuranceProofAdmission { expiresAt?: number; isolation?: WorldsIsolation }

/** This is diagnostic ownership, never authority to release a hold. Resolve
 * copies only the exact Worlds request/source/host epoch it can validate;
 * cleanup remains pending until Worlds itself acknowledges settlement. */
function readRecoveryObligation(value:unknown,
  request:{requestId:string;tenantId:string;repositoryId:string},
  expectedSource:AssuranceProofJobRequest['sourceAuthority']) {
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  const item=value as Record<string,unknown>;
  const identity=item.identity as Record<string,unknown>|null;
  const source=item.sourceAuthority as Record<string,unknown>|null;
  const host=item.hostIncarnation as Record<string,unknown>|null;
  if(item.kind!=='WorldsExternalMutationRecoveryObligation'||item.version!==1
    ||item.status!=='host-retirement-proof-required'||item.automaticDischargeAvailable!==Boolean(host)
    ||typeof item.epochDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(item.epochDigest)
    ||typeof item.engineId!=='string'||!item.engineId||item.engineId.length>256
    ||!Number.isSafeInteger(item.pendingMutationCount)||Number(item.pendingMutationCount)<1||Number(item.pendingMutationCount)>128
    ||!identity||identity.tenantId!==request.tenantId||identity.repositoryId!==request.repositoryId||identity.requestId!==request.requestId
    ||source!==null&&(source?.sourceAccessRef!==expectedSource?.sourceAccessRef||source?.grantGeneration!==expectedSource?.grantGeneration)
    ||host!==null&&(host?.kind!=='GcpProofHostIncarnation'||host.version!==1
      ||typeof host.projectId!=='string'||!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(host.projectId)
      ||typeof host.zone!=='string'||!/^[a-z]+-[a-z]+[0-9]+-[a-z]$/u.test(host.zone)
      ||typeof host.instanceId!=='string'||!/^[1-9][0-9]{0,19}$/u.test(host.instanceId)
      ||typeof host.bootId!=='string'||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(host.bootId)
      ||host.dockerSocket!=='/run/docker.sock'))return null;
  return {kind:'WorldsExternalMutationRecoveryObligation' as const,version:1 as const,
    requestId:request.requestId,epochDigest:item.epochDigest,engineId:item.engineId,
    pendingMutationCount:item.pendingMutationCount as number,
    sourceAuthority:source===null?null:{sourceAccessRef:source!.sourceAccessRef as string,grantGeneration:source!.grantGeneration as number},
    hostIncarnation:host===null?null:{kind:'GcpProofHostIncarnation' as const,version:1 as const,
      projectId:host!.projectId as string,zone:host!.zone as string,instanceId:host!.instanceId as string,
      bootId:host!.bootId as string,dockerSocket:'/run/docker.sock' as const},
    status:'host-retirement-proof-required' as const,automaticDischargeAvailable:item.automaticDischargeAvailable as boolean};
}

/** Operator-owned durable lifecycle for execution requests. A service restart
 * reattaches to a live remote world without dispatching it again. A world that
 * truly ended without a receipt remains explicit interrupted evidence. */
export class AssuranceProofJobs {
  readonly #directory: string;
  readonly #executor: AssuranceProofExecutor;
  readonly #authorizeSource: (request: AssuranceProofJobRequest) => Promise<void>;
  readonly #admitLease: ((request:AssuranceProofJobRequest)=>Promise<AssuranceProofAdmission>)|undefined;
  readonly #evidence: AssuranceEvidenceStore | undefined;
  #writer: DatabaseSync | null = null;
  #closing = false;
  readonly #cleanup: ((identity: {requestId:string;tenantId:string;repositoryId:string;revision:string}) => Promise<{executionSettled?:boolean;recoveryObligation?:unknown}>) | undefined;
  readonly #recover: ((request: AssuranceProofJobRequest, signal: AbortSignal) => Promise<AssuranceProofRecovery>) | undefined;
  readonly #retainDerived: ((request:AssuranceProofJobRequest,result:AssuranceProofResult,signal:AbortSignal)=>Promise<AssuranceProofResult>) | undefined;
  readonly #derivedRetry = new Map<string,{nextAt:number;delayMs:number}>();
  readonly #serial = new Map<string, Promise<unknown>>();
  readonly #active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  readonly #submissions = new Map<string, Promise<AssuranceProofJob>>();
  readonly #submissionRequests = new Map<string, AssuranceProofJobRequest>();
  constructor(input: { authorizeSource: (request: AssuranceProofJobRequest) => Promise<void>; admitLease?:(request:AssuranceProofJobRequest)=>Promise<AssuranceProofAdmission>; retainDerived?: (request: AssuranceProofJobRequest,result:AssuranceProofResult,signal:AbortSignal)=>Promise<AssuranceProofResult>; directory: string; executor: AssuranceProofExecutor; evidence?: AssuranceEvidenceStore; cleanup?: (identity: {requestId:string;tenantId:string;repositoryId:string;revision:string}) => Promise<{executionSettled?:boolean;recoveryObligation?:unknown}>; recover?: (request: AssuranceProofJobRequest, signal: AbortSignal) => Promise<AssuranceProofRecovery> }) { this.#directory = resolve(input.directory); this.#evidence = input.evidence; this.#executor = input.executor; this.#authorizeSource=input.authorizeSource; this.#admitLease=input.admitLease; this.#cleanup = input.cleanup; this.#recover = input.recover; this.#retainDerived=input.retainDerived; }
  activity(): {activeJobs:number;pendingSubmissions:number;activeLocks:number} { return {activeJobs:this.#active.size,pendingSubmissions:this.#submissions.size,activeLocks:this.#serial.size}; }
  async locked<T>(id:string, action:()=>Promise<T>):Promise<T> {
    const prior=this.#serial.get(id) ?? Promise.resolve(); const next=prior.catch(()=>{}).then(action);this.#serial.set(id,next);
    try{return await next;}finally{if(this.#serial.get(id)===next)this.#serial.delete(id);}
  }
  async close():Promise<void> {
    this.#closing=true;
    await Promise.allSettled([...this.#submissions.values()]);
    const active=[...this.#active.values()];
    for(const item of active)item.controller.abort(new Error('Assurance service shutting down'));
    await Promise.allSettled(active.map(item=>item.done));
    this.#writer?.close();this.#writer=null;
  }


  async initialize(): Promise<void> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    this.#writer = new DatabaseSync(join(this.#directory, "writer.sqlite"));
    try { this.#writer.exec("PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS writer (id INTEGER PRIMARY KEY); BEGIN EXCLUSIVE"); }
    catch(error){this.#writer.close();this.#writer=null;throw new Error("Assurance job directory already has a live writer",{cause:error});}
    for (const id of await this.ids()) {
      // Startup must inspect old records even when their grants were revoked;
      // public reads below still require current source authority.
      const job = await this.maybeGet(id);
      if (!job) continue;
      if (!this.#active.has(id) && (job.status === "accepted" || job.status === "running")) {
        let authorized=true;
        try{await this.#authorizeSource(job.request);}catch{authorized=false;}
        if (!authorized) {
          let settled=false;
          try{settled=(await this.#cleanup?.(job.request))?.executionSettled===true;}catch{/* Prior effects remain uncertain. */}
          await this.write({ ...job, status: "interrupted", error: settled?"Proof source authority changed or became unavailable; remote cleanup settled, but this cannot become a current pass.":"Proof source authority changed or became unavailable; prior execution or cleanup remains uncertain.", updatedAt: new Date().toISOString() });
          continue;
        }
        if (this.#recover) {
          const controller = new AbortController(), done = this.resume(job, controller);
          this.#active.set(id, { controller, done });
          void done.catch(error => console.error(`Proof job ${id} recovery failed:`, error instanceof Error ? error.message : "unknown error"));
          continue;
        }
        await this.write({ ...job, status: "interrupted", error: "Proof service restarted before this world reached a terminal receipt; remote cleanup must be reconciled.", updatedAt: new Date().toISOString() });
        await this.reconcile({requestId:job.request.requestId,tenantId:job.request.tenantId,repositoryId:job.request.repositoryId,revision:job.request.revision,action:'cancel'});
      }
    }
  }
  private async resume(retained: AssuranceProofJob, controller: AbortController): Promise<void> {
    let job: AssuranceProofJob = { ...retained, status: "running", error: null, updatedAt: new Date().toISOString() };
    try {
      await this.write(job);
      if (await this.readCancellation(job.id)) controller.abort("Previously cancelled by caller");
      while (!controller.signal.aborted) {
        await this.#authorizeSource(job.request);
        const recovered = await this.#recover!(job.request, controller.signal);
        if (recovered?.status === "pending") {
          await delay(1000, undefined, { signal: controller.signal });
          continue;
        }
        if (recovered) await this.#authorizeSource(job.request);
        job = recovered
          ? { ...job, status: "completed", result: recovered, error: null, updatedAt: new Date().toISOString() }
          : { ...job, status: "interrupted", error: "Remote execution settled without a recoverable terminal receipt or was not admitted.", updatedAt: new Date().toISOString() };
        break;
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        if(error instanceof Error&&error.name==='SourceAuthorityChangedError'){
          try{await this.#cleanup?.(job.request);}catch{/* Keep remote effect uncertainty explicit. */}
        }
        job = { ...job, status: "interrupted", error: error instanceof Error ? error.message.slice(0, 2048) : "Proof recovery failed.", updatedAt: new Date().toISOString() };
      }
    }
    try {
      // A service shutdown detaches observation; its next process resumes the
      // same durable request. Only caller cancellation cancels the owned world.
      if (this.#closing) return;
      if (controller.signal.aborted) {
        let settled = false;
        try { settled = (await this.#cleanup?.(job.request))?.executionSettled === true; } catch { /* Keep cleanup uncertainty explicit. */ }
        job = { ...job, status: settled ? "cancelled" : "interrupted", result: null, error: settled ? "Cancelled by caller" : "Cancellation cleanup remains unconfirmed.", updatedAt: new Date().toISOString() };
      }
      await this.write(job);
    } finally { this.#active.delete(retained.id); }
  }
  async submit(request: AssuranceProofJobRequest): Promise<AssuranceProofJob> {
    if(this.#closing||!this.#writer)throw new Error("Assurance job writer is not accepting admissions.");
    validate(request);
    // Snapshot before yielding: callers cannot mutate the input after its identity
    // has been calculated, and simultaneous retries share one durable admission.
    const snapshot = structuredClone(request), id = jobId(snapshot.requestId), inputDigest = digest(snapshot);
    await this.#authorizeSource(snapshot);
    const pending = this.#submissions.get(id);
    if (pending) {
      const prior = await pending;
      if (prior.inputDigest !== inputDigest) throw new Error("Proof job idempotency key has different input.");
      return prior;
    }
    const admission = this.locked(id, () => this.admit(snapshot, id, inputDigest));
    this.#submissions.set(id, admission);
    this.#submissionRequests.set(id, snapshot);
    try { return await admission; }
    finally { this.#submissions.delete(id); this.#submissionRequests.delete(id); }
  }
  private async admit(request: AssuranceProofJobRequest, id: string, inputDigest: string): Promise<AssuranceProofJob> {
    await this.#authorizeSource(request);
    const prior = await this.maybeGet(id);
    if (prior) { if (prior.inputDigest !== inputDigest) throw new Error("Proof job idempotency key has different input."); await this.#admitLease?.(prior.request); return prior; }
    const cancellation=await this.readCancellation(id);
    if(cancellation){this.checkIdentity(cancellation,request);throw new Error("Proof request was cancelled before admission.");}
    const admission=await this.#admitLease?.(request);
    const now = new Date().toISOString(), job: AssuranceProofJob = { schemaVersion: 1, id, inputDigest, request, ...(admission?.isolation?{isolation:admission.isolation}:{}), status: "accepted", result: null, error: null, createdAt: now, updatedAt: now };
    await this.write(job);
    const controller = new AbortController();
    const done = this.run(job, controller);
    this.#active.set(id, { controller, done });
    // Keep failures observable to cancel() while also handling detached execution.
    // If persistence itself fails, the durable nonterminal record is recovered as
    // interrupted at restart; it must never be advertised as a completed receipt.
    void done.catch(error => console.error(`Proof job ${id} lifecycle failed:`, error instanceof Error ? error.message : "unknown error"));
    return job;
  }
  private checkIdentity(left: {requestId:string;tenantId:string;repositoryId:string;revision:string}, right: {requestId:string;tenantId:string;repositoryId:string;revision:string}) { if(["requestId","tenantId","repositoryId","revision"].some(key=>left[key as keyof typeof left]!==right[key as keyof typeof right]))throw new Error("Proof reconciliation identity mismatch."); }
  private async readCancellation(id:string):Promise<{requestId:string;tenantId:string;repositoryId:string;revision:string}|null>{try{return JSON.parse(await readFile(join(this.#directory,`${id}.cancel.json`),"utf8"));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}}
  async reconcile(input:{requestId:string;tenantId:string;repositoryId:string;revision:string;action:'observe'|'cancel'},internalDrain=false) {
    if(!input||Object.keys(input).some(key=>!["requestId","tenantId","repositoryId","revision","action"].includes(key))||!["observe","cancel"].includes(input.action)||[input.requestId,input.tenantId,input.repositoryId,input.revision].some(value=>typeof value!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/.test(value)))throw new Error("Invalid proof reconciliation identity.");
    const id=jobId(input.requestId);
    const admitted=await this.locked(id,async()=>{
      const job=await this.maybeGet(id), prior=await this.readCancellation(id);if(job)this.checkIdentity(job.request,input);if(prior)this.checkIdentity(prior,input);
      if(input.action==='cancel'&&!prior){const file=join(this.#directory,`${id}.cancel.json`),temporary=`${file}.${randomUUID()}.tmp`;await writeFile(temporary,JSON.stringify(input),{flag:'wx',mode:0o600});await replaceFile(temporary,file);}
      return {job,cancelled:Boolean(prior)||input.action==='cancel'};
    });
    let job=admitted.job, cleanup:'pending'|'confirmed'|'not-required'=job?'pending':'not-required';
    let recoveryObligation:ReturnType<typeof readRecoveryObligation>=null;
    if(job&&input.action==='cancel'){
      job=await this.cancel(id,internalDrain);
      if(job.status==='completed')cleanup='not-required';
      else if(this.#cleanup){try{const result=await this.#cleanup(input);if(result.executionSettled===true)cleanup='confirmed';
        else recoveryObligation=readRecoveryObligation(result.recoveryObligation,input,job.request.sourceAuthority);
      }catch{cleanup='pending';}}
    } else if(job?.status==='completed')cleanup='not-required';
    if(job?.status==='completed'&&!internalDrain)await this.#authorizeSource(job.request);
    return {kind:'resolve-proof-reconciliation' as const,version:1 as const,requestId:input.requestId,jobId:id,admission:job?'present' as const:admitted.cancelled?'cancelled-before-admission' as const:'absent' as const,cleanup,job,
      ...(recoveryObligation?{recoveryObligation}:{})};
  }

  /** Called only after the local source grant has been revoked. That first
   * blocks new proof admission; this bounded sweep then settles already owned
   * remote worlds before the operator may revoke the Worlds grant. An
   * interrupted or unobserved remote effect is never reported as drained. */
  async drainGrant(input:{tenantId:string;repositoryId:string;sourceAccessRef:string;generation:number}):Promise<{status:'settled'|'unsettled';scanned:number;cancelled:number;uncertain:number;scanComplete:boolean}> {
    const names=await this.ids(),deadline=Date.now()+30000;
    let scanned=0,cancelled=0,uncertain=0,scanComplete=true;
    for(const id of names){
      if(Date.now()>=deadline){scanComplete=false;break;}
      scanned++;
      let job:AssuranceProofJob|null;
      try{job=await this.maybeGet(id);}catch{uncertain++;continue;}
      if(!job)continue;
      try{if(!requestUsesSource(job.request,input))continue;}catch{uncertain++;continue;}
      // A failed or cancelled local record does not prove that an earlier
      // remote dispatch was settled. Ask the remote owner to confirm cleanup.
      if(job.status==='completed')continue;
      const identity={requestId:job.request.requestId,tenantId:job.request.tenantId,repositoryId:job.request.repositoryId,revision:job.request.revision,action:'cancel' as const};
      try{
        const left=Math.max(1,deadline-Date.now());
        const timer=new AbortController();
        const result=await Promise.race([this.reconcile(identity,true),delay(left,undefined,{signal:timer.signal}).then(()=>{throw Error('Proof cleanup deadline exceeded.');})]).finally(()=>timer.abort());
        if(result.cleanup==='confirmed'||result.cleanup==='not-required'){cancelled++;continue;}
      }catch{/* A pending remote effect remains explicit. */}
      uncertain++;
    }
    // A concurrent submission that passed an earlier read cannot prove a
    // settled revoke until its own admission/dispatch lifecycle terminates.
    if([...this.#submissionRequests.values()].some(request=>requestUsesSource(request,input)))uncertain++;
    if(this.#active.size){
      const pending=await Promise.allSettled([...new Set([...this.#submissions.keys(),...this.#active.keys()])].map(id=>this.maybeGet(id)));
      if(pending.some(item=>{if(item.status==='rejected'||item.value===null)return true;try{return requestUsesSource(item.value.request,input);}catch{return true;}}))uncertain++;
    }
    return {status:scanComplete&&uncertain===0?'settled':'unsettled',scanned,cancelled,uncertain,scanComplete};
  }
  async get(id: string): Promise<AssuranceProofJob> {
    const job = await this.maybeGet(id); if (!job) throw new Error("Proof job is unavailable.");
    if(job.status==='completed')await this.#authorizeSource(job.request);
    // Historical settled evidence remains readable after the admission lease
    // expires. A read must not silently start optional derived reindex work.
    if(job.request.attemptLease&&Date.parse(job.request.attemptLease.expiresAt)<=Date.now())return job;
    if (!this.#retainDerived || job.status !== "completed" || !job.result?.nodes?.some(node=>node.retainedEvidence?.compilerSupplements?.indexStatus === "pending")) return job;
    if((this.#derivedRetry.get(id)?.nextAt??0)>Date.now())return job;
    return this.locked(id,async()=>{
      const current=await this.maybeGet(id);if(!current)throw new Error("Proof job is unavailable.");
      if(current.status!=="completed"||!current.result||(this.#derivedRetry.get(id)?.nextAt??0)>Date.now())return current;
      const result=await this.#retainDerived!(current.request,current.result,AbortSignal.timeout(120000));
      await this.#authorizeSource(current.request);
      if(result.nodes?.some(node=>node.retainedEvidence?.compilerSupplements?.indexStatus==="pending")){
        const delayMs=Math.min(60000,(this.#derivedRetry.get(id)?.delayMs??5000)*2);this.#derivedRetry.set(id,{nextAt:Date.now()+delayMs,delayMs});
      }else this.#derivedRetry.delete(id);
      if(result===current.result)return current;
      const retained={...current,result,updatedAt:new Date().toISOString()};await this.write(retained);return retained;
    });
  }

  /** Missing derived indexes can outlive a successful original execution. Scan
   * only this job directory with a durable cursor; current receipt verification
   * owns admission, and failures remain unresolved rather than becoming proof. */
  async recoverCompilerBaselines(input:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string;evidenceDigests:readonly string[];signal:AbortSignal;reindex:(request:AssuranceProofJobRequest,result:AssuranceProofResult,signal:AbortSignal)=>Promise<void>}):Promise<{visited:number;reindexed:number;refused:number;scanComplete:boolean}> {
    const wanted=[...new Set(input.evidenceDigests)].sort();
    if(wanted.length>4096||wanted.some(value=>!/^sha256:[a-f0-9]{64}$/u.test(value)))throw Error("Compiler recovery targets are invalid.");
    if(!wanted.length)return {visited:0,reindexed:0,refused:0,scanComplete:true};
    const scope={tenantId:input.tenantId,repositoryId:input.repositoryId,revision:input.revision,sourceAccessRef:input.sourceAccessRef};
    const key=createHash("sha256").update(canonical({version:1,scope,wanted})).digest("hex"),file=join(this.#directory,`compiler-recovery-${key}.json`);
    return this.locked(`compiler-recovery-${key}`,async()=>{
      input.signal.throwIfAborted();
      let cursor:{version:number;scope:typeof scope;wanted:string[];after:string;nextAt:number;refusals?:Array<{id:string;reason:string}>}={version:1,scope,wanted,after:"",nextAt:0};
      try{if((await stat(file)).size>1024*1024)throw Error("Compiler recovery cursor exceeds its bound.");const saved=JSON.parse(await readFile(file,"utf8"));if(saved.version!==1||canonical(saved.scope)!==canonical(scope)||canonical(saved.wanted)!==canonical(wanted)||typeof saved.after!=="string"||saved.after!==""&&!/^[a-f0-9]{64}$/u.test(saved.after)||!Number.isFinite(saved.nextAt))throw Error("Compiler recovery cursor differs.");cursor=saved;}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
      if(cursor.nextAt>Date.now())return {visited:0,reindexed:0,refused:0,scanComplete:false};
      const save=async()=>{const temporary=`${file}.${randomUUID()}.tmp`;await writeFile(temporary,JSON.stringify(cursor),{flag:"wx",mode:0o600});await replaceFile(temporary,file);};
      const signal=AbortSignal.any([input.signal,AbortSignal.timeout(30000)]),names=(await this.ids()).sort().filter(id=>id>cursor.after);let bytes=0,visited=0,reindexed=0,refused=0;cursor.refusals=[];
      for(const id of names){
        input.signal.throwIfAborted();if(signal.aborted||visited>=32)break;
        visited++;let job:AssuranceProofJob|null=null;
        try{
          const handle=await open(this.file(id),'r');
          try{
            const info=await handle.stat();
            if(!info.isFile()||info.size>1024*1024)throw Error('metadata-bound');
            if(bytes+info.size>8*1024*1024)break;
            const buffer=Buffer.alloc(1024*1024+1);let length=0;
            while(length<buffer.length){signal.throwIfAborted();const read=await handle.read(buffer,length,buffer.length-length,null);if(!read.bytesRead)break;length+=read.bytesRead;}
            bytes+=length;if(length>1024*1024)throw Error('metadata-bound');
            job=verify(JSON.parse(buffer.subarray(0,length).toString('utf8')));
            if(job.id!==id)throw Error('Compiler recovery job filename differs.');
          }finally{await handle.close();}
        }catch(error){job=null;input.signal.throwIfAborted();refused++;cursor.refusals.push({id,reason:(error as NodeJS.ErrnoException).code==='ENOENT'?'missing-metadata':error instanceof Error&&error.message==='metadata-bound'?'metadata-bound':'metadata-unavailable-or-invalid'});}
        if(job?.status==="completed"&&job.result&&job.request.tenantId===scope.tenantId&&job.request.repositoryId===scope.repositoryId&&job.request.revision===scope.revision&&job.result.nodes?.some(node=>node.adapterEvidenceDigest&&wanted.includes(node.adapterEvidenceDigest))){
          try{await this.#authorizeSource(job.request);await input.reindex(job.request,job.result,signal);reindexed++;}catch(error){input.signal.throwIfAborted();refused++;cursor.refusals.push({id,reason:'current-verifier-refused-or-unavailable'});}
        }
        cursor.after=id;cursor.nextAt=0;await save();
      }
      const scanComplete=names.every(id=>id<=cursor.after);
      if(scanComplete){cursor.after="";cursor.nextAt=Date.now()+60000;await save();}
      return {visited,reindexed,refused,scanComplete};
    });
  }
  /** Authentication and the deployment source grant are checked by the route
   * before this membership lookup. No caller selects an object-store locator. */
  async evidenceObject(job: AssuranceProofJob, nodeId: string, kind: "adapter" | "output", digest: string, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if (!this.#evidence || job.status !== "completed" || job.result?.evidenceView !== "references-v1" || !job.result.proofNodeIds.includes(nodeId)) throw new Error("Job evidence is unavailable.");
    const matches = job.result.nodes?.filter(node => node.nodeId === nodeId) ?? [];
    if (matches.length !== 1) throw new Error("Job evidence node is unavailable.");
    const node = matches[0]!;
    const members = kind === "adapter" ? node.retainedEvidence?.adapter ?? [] : node.retainedEvidence?.output ? [node.retainedEvidence.output] : [];
    if (kind === "adapter" ? !node.adapterEvidenceRef || node.adapterEvidenceRef.adapterEvidenceDigest !== node.adapterEvidenceDigest : !node.outputEvidenceRef || node.outputEvidenceRef.digest !== node.outputDigest || digest !== node.outputDigest) throw new Error("Job evidence reference is invalid.");
    const member = members.find(item => item.digest === digest);
    if (!member) throw new Error("Object does not belong to this job node and evidence kind.");
    const value = await this.#evidence.read(member, kind === "adapter" ? 1024 * 1024 : 64 * 1024 * 1024);
    signal.throwIfAborted();
    return value;
  }
  async cancel(id: string, internalDrain=false): Promise<AssuranceProofJob> {
    validId(id);
    await this.#submissions.get(id);
    const active = this.#active.get(id);
    if (active) {
      active.controller.abort("Cancelled by caller");
      // Executor settlement includes its finally/cleanup work. Only the durable
      // terminal record may declare cancellation complete.
      await active.done;
    }
    if(internalDrain){const job=await this.maybeGet(id);if(!job)throw Error('Proof job disappeared during grant drain.');return job;}
    return this.get(id);
  }
  private async run(accepted: AssuranceProofJob, controller: AbortController): Promise<void> {
    let job: AssuranceProofJob = { ...accepted, status: "running", updatedAt: new Date().toISOString() };
    let expiryTimer:ReturnType<typeof setTimeout>|undefined;
    try {
      await this.write(job);
      if (controller.signal.aborted) throw new Error("Cancelled by caller");
      await this.#authorizeSource(job.request);
      // The accepted record may have waited across a lease expiry. Recheck
      // immediately before first remote dispatch; the same reservation is
      // idempotent and cannot be refreshed by a changed request ID.
      const admission=await this.#admitLease?.(job.request),expiresAt=admission?.expiresAt;
      if(admission){const {isolation:_admitted,...rest}=job;job={...rest,...(admission.isolation?{isolation:admission.isolation}:{})};await this.write(job);}
      if(expiresAt!==undefined){expiryTimer=setTimeout(()=>controller.abort(Error('Attempt lease expired during proof execution.')),Math.max(1,expiresAt-Date.now()));expiryTimer.unref();}
      const result = await this.#executor.execute(job.request, controller.signal);
      await this.#authorizeSource(job.request);
      job = { ...job, status: controller.signal.aborted ? "cancelled" : "completed", result: controller.signal.aborted ? null : result, error: controller.signal.aborted ? "Proof was cancelled before a terminal receipt." : null, updatedAt: new Date().toISOString() };
    } catch (error) { job = { ...job, status: error instanceof Error && ["WorldsCleanupUnconfirmedError", "SourceAuthorityChangedError"].includes(error.name) ? "interrupted" : controller.signal.aborted ? "cancelled" : "failed", error: error instanceof Error ? error.message.slice(0, 2048) : "Proof execution failed.", updatedAt: new Date().toISOString() }; }
    try { await this.write(job); }
    finally {if(expiryTimer)clearTimeout(expiryTimer);this.#active.delete(accepted.id);}
  }
  /** Completed executions of one revision, newest first, for planning only.
   * Settled job records do not change which adapter evidence a node retained,
   * so their summaries are cached; anything unreadable is simply not offered. */
  async completedExecutions(scope:{tenantId:string;repositoryId:string;revision:string}):Promise<Array<{id:string;createdAt:string;request:AssuranceProofJobRequest;nodes:Array<{nodeId:string;adapterEvidenceDigest:string}>}>> {
    const rows:Array<{id:string;createdAt:string;request:AssuranceProofJobRequest;nodes:Array<{nodeId:string;adapterEvidenceDigest:string}>}>=[];
    for(const id of await this.ids()){
      let summary=this.#executionSummaries.get(id);
      if(summary===undefined){
        let job:AssuranceProofJob|null;try{job=await this.maybeGet(id);}catch{continue;}
        if(!job||job.status!=='completed'){continue;}
        summary=job.result&&['passed','diverged'].includes(job.result.status)?{id,createdAt:job.createdAt,request:job.request,nodes:(job.result.nodes??[]).flatMap(node=>typeof node.adapterEvidenceDigest==='string'&&/^sha256:[a-f0-9]{64}$/u.test(node.adapterEvidenceDigest)?[{nodeId:node.nodeId,adapterEvidenceDigest:node.adapterEvidenceDigest}]:[])}:null;
        this.#executionSummaries.set(id,summary);
      }
      if(summary&&summary.request.tenantId===scope.tenantId&&summary.request.repositoryId===scope.repositoryId&&summary.request.revision===scope.revision&&summary.nodes.length)rows.push(summary);
    }
    return rows.sort((a,b)=>a.createdAt<b.createdAt?1:a.createdAt>b.createdAt?-1:a.id<b.id?1:-1);
  }
  readonly #executionSummaries=new Map<string,{id:string;createdAt:string;request:AssuranceProofJobRequest;nodes:Array<{nodeId:string;adapterEvidenceDigest:string}>}|null>();
  private async ids(): Promise<string[]> { return (await readdir(this.#directory)).filter(name => /^[a-f0-9]{64}\.json$/u.test(name)).map(name => name.slice(0, -5)); }
  private async maybeGet(id: string): Promise<AssuranceProofJob | null> { validId(id); try { return verify(JSON.parse(await readFile(this.file(id), "utf8")) as unknown); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; } }
  private file(id: string): string { validId(id); return join(this.#directory, `${id}.json`); }
  private async write(job: AssuranceProofJob): Promise<void> { const file = this.file(job.id), temporary = `${file}.${process.pid}.${randomUUID()}.tmp`; await writeFile(temporary, JSON.stringify(job), { mode: 0o600, flag: "wx" }); await replaceFile(temporary, file); }
}

function validSourceAuthority(value:unknown):value is NonNullable<AssuranceProofJobRequest['sourceAuthority']>{return !!value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')==='grantGeneration,sourceAccessRef'&&typeof (value as {sourceAccessRef?:unknown}).sourceAccessRef==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test((value as {sourceAccessRef:string}).sourceAccessRef)&&Number.isSafeInteger((value as {grantGeneration?:unknown}).grantGeneration)&&(value as {grantGeneration:number}).grantGeneration>=1;}
function validate(value: AssuranceProofJobRequest): void { requestHttpSourceSet(value); if (value.schemaVersion !== 1 || !Array.isArray(value.obligationIds) || value.obligationIds.length < 1 || value.obligationIds.length > 65536 || new Set(value.obligationIds).size !== value.obligationIds.length || Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024 || !Array.isArray(value.proofNodeIds) || value.proofNodeIds.length < 1 || value.proofNodeIds.length > 1024 || new Set(value.proofNodeIds).size !== value.proofNodeIds.length || value.sourceAuthority!==undefined&&!validSourceAuthority(value.sourceAuthority)) throw new Error("Proof job request is invalid."); if(value.fundingMode==='operator'||value.fundingMode==='dedicated-host'){
  if(value.attemptLease!==undefined||typeof value.executionDeadline!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value.executionDeadline)||!Number.isFinite(Date.parse(value.executionDeadline))||new Date(value.executionDeadline).toISOString()!==value.executionDeadline)throw Error(`${value.fundingMode==='operator'?'Operator-funded':'Dedicated-host'} proof requires an exact absolute deadline and no paid lease.`);
} else if(value.fundingMode==='paid'){
  if(!value.attemptLease||value.executionDeadline!==undefined)throw Error('Paid proof requires a paid lease and no operator execution deadline.');
} else if(value.fundingMode!==undefined||value.executionDeadline!==undefined)throw Error('Invalid proof funding mode or execution deadline.'); for (const item of [value.requestId, value.tenantId, value.repositoryId, value.revision, value.analysisDigest, ...value.obligationIds, ...value.proofNodeIds]) if (typeof item !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/.test(item)) throw new Error("Proof job identity is invalid."); if(value.hostBoot!==undefined&&(value.fundingMode!=='dedicated-host'||!(/^[a-f0-9-]{36}$/u.test(value.hostBoot))))throw Error('Invalid funded proof host identity');validateIntent(value.proofIntent, value.revision, value.proofNodeIds); }
function validateIntent(value: unknown, revision: string, proofNodeIds: string[]): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Proof intent is invalid.");
  const intent = value as { schemaVersion?: unknown; kind?: unknown; graphDigest?: unknown; revision?: unknown; nodes?: unknown; digest?: unknown };
  if (Object.keys(intent).some(key => !["schemaVersion", "kind", "graphDigest", "revision", "nodes", "digest"].includes(key)) || intent.schemaVersion !== 1 || intent.kind !== "qa-proof-intent" || typeof intent.graphDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(intent.graphDigest) || intent.revision !== revision || typeof intent.digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(intent.digest) || !Array.isArray(intent.nodes) || intent.nodes.length !== proofNodeIds.length || new Set(intent.nodes.map(item => (item as { id?: unknown })?.id)).size !== proofNodeIds.length || intent.nodes.some(item => !validIntentNode(item, proofNodeIds))) throw new Error("Proof intent is invalid.");
  if (Buffer.byteLength(canonical(intent)) > 512 * 1024) throw new Error("Proof intent exceeds the service boundary.");
  const { digest: declared, ...body } = intent;
  if (proofIntentDigest(body) !== declared) throw new Error("Proof intent integrity validation failed.");
}
function validIntentNode(value: unknown, proofNodeIds: string[]): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !["id", "role", "driverId", "component", "fidelity", "code", "dependsOn", "input"].includes(key))) return false;
  const node = value as { id?: unknown; role?: unknown; driverId?: unknown; component?: unknown; fidelity?: unknown; code?: unknown; dependsOn?: unknown; input?: unknown };
  let syntheticAuth = new Set<object>();
  if (["http-service", "repository-runtime"].includes(String(node.driverId))) {
    try { syntheticAuth = syntheticServiceProofAuthObjects(node.input); }
    catch { return false; }
  }
  return typeof node.id === "string" && proofNodeIds.includes(node.id) && [node.driverId, node.component].every(item => typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(item)) && ["setup", "trigger", "observation", "oracle", "assertion", "cleanup"].includes(String(node.role)) && (FIDELITY_BOUNDARIES as readonly string[]).includes(String(node.fidelity)) && ["none", "extracted", "executed"].includes(String(node.code)) && Array.isArray(node.dependsOn) && node.dependsOn.every(item => typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(item)) && safeJson(node.input, 0, storageSeedRecords(node.input), syntheticAuth);
}
function safeJson(value: unknown, depth = 0, seeds: Set<object> = new Set(), syntheticAuth: Set<object> = new Set()): boolean {
  if (depth > 32) return false;
  if (value === null || ["string", "number", "boolean"].includes(typeof value)) return true;
  if (Array.isArray(value)) return value.every(item => safeJson(item, depth + 1, seeds, syntheticAuth));
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  if (syntheticAuth.has(value)) return true;
  return Object.entries(value as Record<string, unknown>).every(([key, item]) => {
    if (!/(?:secret|token|password|credential|authorization|api[-_]?key)/iu.test(key)) return safeJson(item, depth + 1, seeds, syntheticAuth);
    // Match Worlds's transport boundary: a plan may refer to an engine-
    // generated value or a value captured inside the same sandbox, but cannot
    // transport a credential itself.
    if (key === "authorizationFrom" && typeof item === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(item)) return true;
    // A seeded record's hashed-credential column may hold a well-formed one-way hash, never the credential.
    if (seeds.has(value as object) && syntheticCredentialHash(key, item)) return true;
    return typeof item === "string" && /^\{\{value:[A-Za-z][A-Za-z0-9_.-]{0,63}\}\}$/u.test(item);
  });
}
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
function proofIntentDigest(value: unknown): string { return `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`; }
function verify(value: unknown): AssuranceProofJob { if (!value || typeof value !== "object") throw new Error("Proof job record is invalid."); const job = value as AssuranceProofJob; validate(job.request); if (job.isolation !== undefined) parseWorldsIsolation(job.isolation); if (job.schemaVersion !== 1 || job.id !== jobId(job.request.requestId) || job.inputDigest !== digest(job.request) || !["accepted", "running", "completed", "failed", "cancelled", "interrupted"].includes(job.status)) throw new Error("Proof job record failed integrity validation."); return job; }
function validId(id: string): void { if (!/^[a-f0-9]{64}$/u.test(id)) throw new Error("Proof job identity is invalid."); }
function jobId(key: string): string { return createHash("sha256").update(key).digest("hex"); }
function digest(value: unknown): string { return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`; }
