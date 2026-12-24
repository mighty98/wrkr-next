import {validateJvmSourceFactsRequest,type JvmSourceRequest} from "@thewrkr/worlds/jvm-source-facts";
import {workerResourceFailure} from "@thewrkr/worlds/worker-resource-failure";
import { pairProcessBatches } from "./process-batch-verification.js";
import {isPhysicalEvidenceFailure,markAnalysisPreparationFailure} from './analysis-work-failure.js';
import {RejectedGoStartupProjection} from '../evidence/go-startup-flow.js';
import { applyModuleWorldCuts, withModuleCutProviders, type ModuleCutCoordinate } from "./module-world-verification.js";
import type {AttemptLease} from './attempt-lease.js';
import {createSourceGrantedGoSourceUnion,selectGoSourceEvidence} from './go-source-union.js';
import type {RustWorkspaceTargetStore} from './rust-workspace-target-store.js';
import {createRustWorkspaceTopologyAccumulator} from '../evidence/rust-workspace-topology.js';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import type {JvmBuildMembershipStore} from './jvm-build-membership-store.js';
import {attachObservedJvmMembershipSummary,createObservedJvmMembershipAccumulator} from '../evidence/jvm-build-membership.js';
import {assuranceDigest} from "@thewrkr/worlds";
import {createGoDependencySourceResolver,type GoDependencySourceRequest} from "../evidence/go-dependency-source.js";
import type {FrontierIdleDecision} from './analysis-frontier-executor.js';
import type {PreparedCompilerWriterAcquisition} from './compiler-writer-acquisition.js';
import type {FrontierReference} from './analysis-frontier-jobs.js';
import type {NativeEvaluationBaseline} from './go-native-evaluation-acquisition.js';
import {inheritBaseStaticEvidence,type InheritedStaticEvidence} from './inherited-static-evidence.js';
import type {NativeCompilerHistoryProgress} from './go-native-compiler-store.js';
import {open,realpath} from 'node:fs/promises';
import {readFileSync,realpathSync} from 'node:fs';
import {resolve as resolvePath,relative,isAbsolute,sep} from 'node:path';
import {GoDependencySourceUnavailableError,admitGoNativeCompilerAuthority,getGoNativeCompilerAuthority,verifyGoNativeCompilerEvidence,isGoNativeCompilerEvidence,type AdmittedGoNativeCompilerAuthority} from '../evidence/go-native-compiler-authority.js';
import type {GoCompilerCallProjection} from '../evidence/go-compiler-calls.js';
import type {CompilerWriterDelivery} from "./compiler-writer-acquisition.js";
import { compilerKnowledgeIdentity, type CompilerEvidenceStore, type RetainedCompilerBaseline } from "./compiler-evidence-store.js";
import type { CompilerSupplementStore } from "./compiler-supplement-store.js";
import { projectControlledExecution } from "../runtime/controlled-execution-projection.js";
import { createHash } from "node:crypto";
import { withRuntimeOperationSignal } from "../runtime/operation-ledger.js";
import { buildNerveProofExecutionGraph, buildNerveProofGraph, buildNerveRepositoryBaseline, deriveNerveGraphId, deriveNerveReachPlan, issueNerveGraphReceipt, NATIVE_COMPILER_HISTORY_PARTIAL, nerveCausalAssurance, nerveCertificationFailure, nerveGraphDigest, type NerveCausalAssurance, type NerveGraph, type NerveGraphReceipt, type NerveReachSite, type RuntimeTopologyEvidence, type NerveEvaluationSupplementInput } from "../runtime/nerve-graph.js";
import { deriveNerveProofObligations, type NerveProofObligation } from "../runtime/coverage-obligations.js";
import type { AssuranceProofJobs, AssuranceProofJobRequest, AssuranceProofJob } from "./assurance-spine-jobs.js";
import { pairServiceBatches } from "./service-world-verification.js";
import type { AssuranceAnalysisStore } from "./resolve-worlds-executor.js";

/**
 * The network contract used by product control planes such as QA.  A caller
 * names a pinned source coordinate and an opaque capability; it never passes
 * a checkout path, source bytes, git credential, simulator credential, or
 * container instruction to Resolve.
 */
export interface AssuranceSpineAnalysisRequest {
  schemaVersion: 1;
  requestId: string;
  tenantId: string;
  repositoryId: string;
  revision: string;
  sourceAccessRef: string;
  attemptLease?: AttemptLease;
  /** Nonproduction operator-funded frontier deadline, bound to query identity. */
  executionDeadline?: string;
  rootPaths?: string[];
  rootAnchors?: Array<{ path: string; symbol: string }>;
  scope: "global" | "bounded-cone";
  /** A proof validates an invoked export; an impact query follows callers too. */
  purpose?: "impact" | "proof";
  /** A bounded proof's first snapshot precedes execution; durable post-execution work may acquire static evidence. */
  acquisitionPhase?: "pre-execution" | "post-execution";
  /** The completed execution whose retained runtime observations may certify this proof. */
  proofJobId?: string;
  proofAnalysisDigest?: string;
  /** Resolve's own revision-scoped background job that acquires the static
   * enrichment a post-execution proof analysis deferred. It never answers a
   * verdict and is never accepted from a client. */
  staticEnrichment?: true;
  /** Exact reviewed simulator operations, never credentials or source bytes. */
  /** The module bindings a function proof's world cuts; external packages they wholly replace are discharged as module-cut. */
  moduleWorldCuts?: Array<{ language: string; importer: string; specifier: string; exportName: string }>;
  /** Owner-approved image execution has real behavior evidence but no source-read witness. */
  ownerDeclaredExecution?: {entryPath:string};
  controlledBoundaries?: { sourcePaths: string[]; operations: string[]; bindings?: Array<{ nodeId: string; importerPath: string; moduleSpecifier: string; exportName: string; controlId: string; sourceDigest: string }> };
  responseView?: "full" | "topology";
}

export interface AssuranceSpineAnalysisResult {
  schemaVersion: 1;
  kind: "resolve-assurance-analysis";
  requestId: string;
  repositoryId: string;
  revision: string;
  graph: NerveGraph;
  graphDigest: string;
  receipt: NerveGraphReceipt;
  obligations: NerveProofObligation[];
  /** Top-grade gate: null exactly when `causalAssurance.grade` is "certified". */
  certificationFailure: string | null;
  causalAssurance: NerveCausalAssurance;
  digest: string;
  compilerWriterDelivery?: CompilerWriterDelivery;
  nativeCompilerHistory?:NativeCompilerHistoryProgress;
  /** The settled native static evidence this bounded analysis admitted. A
   * post-execution analysis of the proof it planned admits no other. */
  nativeEvidencePlan?:{evidenceDigests:string[]};
  /** Base static evidence this candidate reused, each with its build-input proof. */
  inheritedStaticEvidence?:InheritedStaticEvidence;
  controlledBoundaryBindings?: NonNullable<AssuranceSpineAnalysisRequest["controlledBoundaries"]>["bindings"];
  /** The module cuts the proof named, with the package each Ruby gem constant is attributed to. */
  moduleWorldCuts?: ModuleCutCoordinate[];
  /** Per changed site, the entry routes that execute it and the resources its reaching path reads or writes — the
   * structural preconditions a downstream input generator drives multi-step setup from. Derived from the settled
   * graph's upstream cuts and resource edges (`deriveNerveReachPlan`); never model-authored. Surfaced so the gate
   * constructs inputs to reach a changed line it would otherwise bounce off (404/empty collection), without itself
   * computing reachability. */
  reachPlan?: NerveReachSite[];
}

/** The source broker is deployment-owned.  It resolves capability references
 * inside the trusted proof plane, after checking tenant/repository/revision.
 * It is deliberately impossible for an HTTP caller to select a host path. */
export interface AssuranceSpineSourceBroker {
  resolve(input: Pick<AssuranceSpineAnalysisRequest, "tenantId" | "repositoryId" | "revision" | "sourceAccessRef">): Promise<{
    root: string;
    revision: string;
    packageManifestPaths?: string[];
    cache?: { directory: string; sourceKey: string };
    /** Host-authenticated measured runtime observations selected only by the
     * source broker. API callers cannot supply or replace this evidence. */
    runtimeEvidence?: RuntimeTopologyEvidence | readonly RuntimeTopologyEvidence[];
    /** A materialized candidate names the granted base it was derived from.
     * Only a build-input comparison decides what of that base may be reused. */
    inheritance?: { baseRevision: string };
  }>;
}

export type CompilerWriterAcquisitionAction=((analysis:AssuranceSpineAnalysisResult)=>Promise<CompilerWriterDelivery>)&{prepare?:(analysis:AssuranceSpineAnalysisResult)=>Promise<PreparedCompilerWriterAcquisition>};
export type PrepareCompilerWriterAcquisition = (request:AssuranceSpineAnalysisRequest,inputs:readonly NerveEvaluationSupplementInput[],signal?:AbortSignal,facts?:readonly GoCompilerCallProjection[],nativeBaselines?:readonly NativeEvaluationBaseline[],runtimeBaselineDigests?:ReadonlySet<string>)=>Promise<CompilerWriterAcquisitionAction|{idle:FrontierIdleDecision;planningIncomplete?:boolean}|undefined>;

export type RecoverNativeSources = (request:AssuranceSpineAnalysisRequest,baseline:NativeEvaluationBaseline|RetainedCompilerBaseline,missing:readonly GoDependencySourceRequest[],signal?:AbortSignal)=>Promise<boolean>;

/** Deployment-owned admission for a deliberately narrow class of retained
 * runtime observations. The provider receives a completed static graph and
 * may return only receipts bound to that exact predecessor. */
export type RuntimeTopologyBootstrap = (input:{
  request: AssuranceSpineAnalysisRequest;
  source: {root:string;revision:string};
  graph: NerveGraph;
  signal?: AbortSignal;
})=>Promise<readonly RuntimeTopologyEvidence[]>;

export class AssuranceSpine {
  #activeAnalyses = 0;
  activity(): {activeAnalyses:number} { return {activeAnalyses:this.#activeAnalyses}; }
  readonly #broker: AssuranceSpineSourceBroker;
  readonly #receiptKey: Uint8Array;
  readonly #analyses: AssuranceAnalysisStore | null;
  readonly #compilerEvidence: CompilerEvidenceStore | undefined;
  readonly #compilerSupplements: CompilerSupplementStore | undefined;
  readonly #prepareWriterAcquisition: PrepareCompilerWriterAcquisition | undefined;
  readonly #recoverNativeSources: RecoverNativeSources | undefined;
  readonly #rustTargets:RustWorkspaceTargetStore|undefined;
  readonly #jvmMemberships:JvmBuildMembershipStore|undefined;
  readonly #runtimeTopologyBootstrap:RuntimeTopologyBootstrap|undefined;
  readonly #proofJobEvidence: ((request:AssuranceSpineAnalysisRequest)=>Promise<ReadonlySet<string>>)|undefined;
  readonly #scheduleStaticEnrichment:((request:AssuranceSpineAnalysisRequest)=>Promise<void>)|undefined;
  readonly #planningRuntimeEvidence:((request:AssuranceSpineAnalysisRequest,signal?:AbortSignal)=>Promise<ReadonlySet<string>|undefined>)|undefined;

  constructor(input: { rustTargets?:RustWorkspaceTargetStore; jvmMemberships?:JvmBuildMembershipStore; runtimeTopologyBootstrap?:RuntimeTopologyBootstrap; proofJobEvidence?: (request:AssuranceSpineAnalysisRequest)=>Promise<ReadonlySet<string>>; scheduleStaticEnrichment?: (request:AssuranceSpineAnalysisRequest)=>Promise<void>; planningRuntimeEvidence?: (request:AssuranceSpineAnalysisRequest,signal?:AbortSignal)=>Promise<ReadonlySet<string>|undefined>; broker: AssuranceSpineSourceBroker; receiptKey: Uint8Array; analyses?: AssuranceAnalysisStore; compilerEvidence?: CompilerEvidenceStore; compilerSupplements?: CompilerSupplementStore; prepareWriterAcquisition?:PrepareCompilerWriterAcquisition; recoverNativeSources?:RecoverNativeSources }) {
    if (!(input.receiptKey instanceof Uint8Array) || input.receiptKey.byteLength < 32) throw new Error("Assurance spine requires a 256-bit receipt key.");
    this.#broker = input.broker;
    this.#jvmMemberships=input.jvmMemberships;this.#rustTargets=input.rustTargets;
    this.#receiptKey = input.receiptKey;
    this.#analyses = input.analyses ?? null;
    this.#compilerEvidence = input.compilerEvidence;
    this.#compilerSupplements = input.compilerSupplements;
    this.#prepareWriterAcquisition = input.prepareWriterAcquisition;
    this.#recoverNativeSources = input.recoverNativeSources;
    this.#runtimeTopologyBootstrap=input.runtimeTopologyBootstrap;
    this.#proofJobEvidence=input.proofJobEvidence;
    this.#scheduleStaticEnrichment=input.scheduleStaticEnrichment;
    this.#planningRuntimeEvidence=input.planningRuntimeEvidence;
  }

  async analyze(request: AssuranceSpineAnalysisRequest, signal?: AbortSignal): Promise<AssuranceSpineAnalysisResult> {
    this.#activeAnalyses++;
    try { return await withRuntimeOperationSignal(signal, () => this.analyzeSource(request,signal)); }
    finally { this.#activeAnalyses--; }
  }

  async prepareAnalysis(request:AssuranceSpineAnalysisRequest,signal:AbortSignal,onAdmitted:(knowledge:readonly string[],complete:boolean)=>Promise<void>):Promise<{reference:FrontierReference;acquisition:PreparedCompilerWriterAcquisition|null;idle?:FrontierIdleDecision}> {
    let prepared:{reference:FrontierReference;acquisition:PreparedCompilerWriterAcquisition|null;idle?:FrontierIdleDecision}|undefined;
    this.#activeAnalyses++;
    try {
      await withRuntimeOperationSignal(signal,()=>this.analyzeSource(request,signal,true,undefined,{onAdmitted,finish:async(result,action,idle)=>{
        if(action&&!action.prepare)throw Error('Selected acquisition has no durable preparation.');
        prepared={reference:{analysisDigest:result.digest,graphDigest:result.graphDigest,certification:analysisCertification(result)},acquisition:action?await action.prepare!(result):null,...(!action?{idle}: {})};
      }}));
      if(!prepared)throw Error('Analysis preparation did not retain a result.');return prepared;
    }catch(error){markAnalysisPreparationFailure(error,'preparation');throw error;}finally{this.#activeAnalyses--;}
  }

  /** The native evidence the authorizing pre-execution analysis admitted, or
   * undefined when that analysis predates the record (then nothing is pinned). */
  async #plannedNativeEvidence(request:AssuranceSpineAnalysisRequest):Promise<ReadonlySet<string>|undefined>{
    if(!request.proofAnalysisDigest||!this.#analyses)return undefined;
    const planned=await this.#analyses.get(request.proofAnalysisDigest);
    // The completed job already bound this digest to its submission; the
    // retained analysis must still describe this exact source revision.
    if(!planned||planned.repositoryId!==request.repositoryId||planned.revision!==request.revision)throw Error('Post-execution proof plan is unavailable.');
    const digests=planned.nativeEvidencePlan?.evidenceDigests;
    if(digests===undefined)return undefined;
    if(!Array.isArray(digests)||digests.some(digest=>typeof digest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(digest)))throw Error('Post-execution proof plan records invalid native evidence.');
    return new Set(digests);
  }

  private async analyzeSource(request: AssuranceSpineAnalysisRequest, signal?: AbortSignal, acquire = true, delivery?:CompilerWriterDelivery,preparation?:{onAdmitted:(knowledge:readonly string[],complete:boolean)=>Promise<void>;finish:(result:AssuranceSpineAnalysisResult,action:CompilerWriterAcquisitionAction|undefined,idle:FrontierIdleDecision)=>Promise<void>}): Promise<AssuranceSpineAnalysisResult> {
    validateRequest(request);
    const timing = process.env.RESOLVE_ANALYSIS_TIMING === "1";
    const correlation = timing ? createHash("sha256").update(request.requestId).digest("hex").slice(0, 16) : "";
    let phase = "source-resolution", phaseStarted = timing ? performance.now() : 0, outcome = "completed";
    const emit = (event: "started" | "finished") => {
      if (!timing) return;
      // Diagnostics must never change admission or expose repository/source data.
      try {
        const memory = process.memoryUsage();
        console.error(JSON.stringify({kind:"ResolveAnalysisPhase",correlation,pass:acquire?"initial":"retained-reanalysis",phase,event,...(event==="finished"?{durationMs:Math.round(performance.now()-phaseStarted),outcome}:{}),rssBytes:memory.rss,heapUsedBytes:memory.heapUsed}));
      } catch { /* Logging failure cannot alter the proof result. */ }
    };
    const nextPhase = (next: string) => { if (!timing) {phase=next;return;}outcome="completed";emit("finished");phase=next;phaseStarted=performance.now();outcome="completed";emit("started"); };
    emit("started");
    try {
    const source = await this.#broker.resolve(request);
    if (!source.root || !source.revision || source.revision !== request.revision) throw new Error("Source broker did not resolve the requested immutable revision.");
    const roots = normalizePaths(request.rootPaths ?? []);
    const scope = { tenantId: request.tenantId, repositoryId: request.repositoryId, revision: request.revision };
    // Retained baseline evidence is never mutated within an analysis, and the
    // filters below match each supplement to its baseline many times.
    const baselineDigests=new WeakMap<object,string>();
    const digestOfBaseline=(value:unknown):string=>{if(!value||typeof value!=='object')return assuranceDigest(value);let known=baselineDigests.get(value);if(known===undefined){known=assuranceDigest(value);baselineDigests.set(value,known);}return known;};
    const jobEvidence=request.proofJobId ? await this.#proofJobEvidence?.(request) : undefined;
    if(request.proofJobId && !jobEvidence)throw Error('Post-execution proof job authority is unavailable.');
    // A pre-execution proof plan admits only the retained executions relevant
    // to it, by the same exact-transport selection a post-execution analysis
    // uses for its own job. Without a selection every execution is admitted.
    const planningEvidence=!jobEvidence&&request.purpose==='proof'&&request.scope==='bounded-cone'&&request.acquisitionPhase!=='post-execution'&&roots.length?await this.#planningRuntimeEvidence?.(request,signal):undefined;
    const runtimeSelection=jobEvidence??(planningEvidence?.size?planningEvidence:undefined);
    const jvmAccumulator=createObservedJvmMembershipAccumulator(request.revision,roots),rustAccumulator=createRustWorkspaceTopologyAccumulator(request.revision);
    if((this.#jvmMemberships&&await this.#jvmMemberships.has(scope))||(this.#rustTargets&&await this.#rustTargets.has(scope))){
      const active=signal??new AbortController().signal,root=await realpath(source.root);
      const {stdout}=await promisify(execFile)('git',['-C',root,'rev-parse',`${request.revision}^{tree}`],{signal:active,maxBuffer:1024,timeout:30000});
      const readSource=async(path:string,maxBytes:number)=>{
        active.throwIfAborted();const expected=resolvePath(root,path),file=await realpath(expected),local=relative(root,file);
        if(file!==expected||!local||isAbsolute(local)||local==='..'||local.startsWith(`..${sep}`))throw Error('JVM source escapes or aliases pinned checkout.');
        const handle=await open(file,'r');try{const before=await handle.stat();if(!before.isFile()||before.size>maxBytes)throw Error('JVM source exceeds preallocation bound.');const bytes=Buffer.alloc(before.size+1);let count=0;while(count<bytes.length){active.throwIfAborted();const part=await handle.read(bytes,count,bytes.length-count,count);if(!part.bytesRead)break;count+=part.bytesRead;}const after=await handle.stat();if(count!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw Error('JVM source changed during admission.');return bytes.subarray(0,count);}finally{await handle.close();}
      };
      // A post-execution proof may use only build observations carried by its
      // completed job. Other operations against the same commit can select a
      // different Gradle project or Cargo target and are not premises for it.
      if(this.#jvmMemberships)for await(const value of this.#jvmMemberships.get(scope,request.sourceAccessRef,stdout.trim(),readSource,active)){
        if(!runtimeSelection||runtimeSelection.has(value.adapterEvidenceDigest))jvmAccumulator.add(value);
      }
      if(this.#rustTargets)for await(const value of this.#rustTargets.get(scope,request.sourceAccessRef,stdout.trim(),readSource,active)){
        if(!runtimeSelection||runtimeSelection.has(value.adapterEvidenceDigest))rustAccumulator.add(value);
      }
    }
    const jvmMembership=jvmAccumulator.finish(),rustTopology=rustAccumulator.finish();
    const selectedBaselines:RetainedCompilerBaseline[]=[],otherRuntimeTransports=new Set<string>();
    // Only the completed job's own baselines are premises of a post-execution
    // analysis. Read and verify those; every other retained execution is named
    // by its transport digest solely so its supplements stay excluded.
    if(runtimeSelection&&roots.length&&this.#compilerEvidence)for await(const baseline of this.#compilerEvidence.baselines(scope,request.sourceAccessRef,signal,undefined,{adapterEvidenceDigests:runtimeSelection,skipped:digest=>otherRuntimeTransports.add(digest)})){
      if(runtimeSelection.has(baseline.adapterEvidenceDigest))selectedBaselines.push(baseline);
      else otherRuntimeTransports.add(baseline.adapterEvidenceDigest);
    }
    nextPhase("supplement-admission");
    const supplemental = roots.length ? await this.#compilerSupplements?.get(scope,signal,runtimeSelection?{excludedBaselineTransportDigests:otherRuntimeTransports}:undefined) ?? {facts:[],inputs:[]} : {facts:[],inputs:[]};
    // The store verifies each exact baseline/revision/trace binding before
    // returning aligned facts and inputs. Reuse that admission within this
    // analysis instead of decoding and verifying the same runtime payload twice.
    if(supplemental.facts.length!==supplemental.inputs.length)throw Error('Compiler supplement admission alignment differs.');
    // A candidate whose change provably cannot reach its base's compiled
    // program reuses that base's settled static native evidence. Admission
    // below repeats every ordinary check against the candidate's own bytes.
    let inheritance:Awaited<ReturnType<typeof inheritBaseStaticEvidence>>|undefined;
    if(source.inheritance&&roots.length&&this.#compilerEvidence){
      nextPhase("inherited-evidence-admission");
      inheritance=await inheritBaseStaticEvidence({compilerEvidence:this.#compilerEvidence,compilerSupplements:this.#compilerSupplements,scope,baseRevision:source.inheritance.baseRevision,sourceAccessRef:request.sourceAccessRef,root:source.root,signal,
        planning:!jobEvidence&&request.purpose==='proof'&&request.scope==='bounded-cone'&&request.acquisitionPhase!=='post-execution'});
      const present=new Set(supplemental.inputs.map(input=>digestOfBaseline(input.baselineEvidence)));
      inheritance.supplements.inputs.forEach((input,index)=>{if(!present.has(digestOfBaseline(input.baselineEvidence))){supplemental.inputs.push(input);supplemental.facts.push(inheritance!.supplements.facts[index]!);}});
    }
    // Source-compatible supplements may enrich the selected execution, but a
    // different retained execution is never a second root of this proof.
    if(runtimeSelection){
      const selected=new Set(selectedBaselines.map(baseline=>baseline.evidenceDigest));
      for(let index=supplemental.inputs.length-1;index>=0;index--)if(!selected.has(digestOfBaseline(supplemental.inputs[index]!.baselineEvidence))&&!isGoNativeCompilerEvidence(supplemental.inputs[index]!.baselineEvidence)){
        supplemental.inputs.splice(index,1);supplemental.facts.splice(index,1);
      }
    }
    const runtimeSupplementFacts=supplemental.inputs.flatMap((input,index)=>{
      if(isGoNativeCompilerEvidence(input.baselineEvidence))return [];
      const facts=supplemental.facts[index]!;
      if(facts.kind!=='GoCompilerCallProjection'||facts.scope!=='typed-call-sites-only'||typeof facts.traceId!=='string'||typeof facts.requestDigest!=='string'||typeof facts.sessionId!=='string'||!Array.isArray(facts.roots))throw Error('Runtime compiler supplement lacks verified runtime fields.');
      // load() used the runtime verifier for this non-native baseline. The
      // shared store type also includes static facts with optional runtime fields.
      return [facts as GoCompilerCallProjection];
    });
    const supplementedKnowledge = new Set(runtimeSupplementFacts.map(compilerKnowledgeIdentity));
    nextPhase("baseline-admission");
    const baselineFacts = runtimeSelection ? selectedBaselines.map(baseline=>baseline.facts) : roots.length ? await this.#compilerEvidence?.get(scope,supplementedKnowledge) ?? [] : [];
    if(inheritance?.runtimeFacts.length){const known=new Set(baselineFacts.map(compilerKnowledgeIdentity));for(const facts of inheritance.runtimeFacts)if(!known.has(compilerKnowledgeIdentity(facts))&&!supplementedKnowledge.has(compilerKnowledgeIdentity(facts)))baselineFacts.push(facts);}
    const compilerFacts = [...baselineFacts.filter(facts => !supplementedKnowledge.has(compilerKnowledgeIdentity(facts))), ...runtimeSupplementFacts];
    nextPhase("catalog-admission");
    await this.#compilerEvidence?.attachCatalogs(scope,compilerFacts,request.sourceAccessRef,signal);
    if(inheritance?.runtimeFacts.length)await this.#compilerEvidence?.attachCatalogs(inheritance.baseScope,compilerFacts.filter(facts=>facts.revision===inheritance!.baseScope.revision),request.sourceAccessRef,signal);
    nextPhase("native-source-admission");
    const nativeCompilerAuthorities:AdmittedGoNativeCompilerAuthority[]=[],nativeBaselines:NativeEvaluationBaseline[]=[],withdrawnInheritance=new Map<string,string>();
    const invalidNativeEvidence=new Set<string>(),invalidNativeKnowledge=new Set<string>(),unplannedNativeEvidence=new Set<string>();
    // Only a client's post-execution proof defers; Resolve's own enrichment
    // job keeps the exhaustive durable acquisition path.
    const deferEnrichment=!!preparation&&!!this.#scheduleStaticEnrichment&&request.purpose==='proof'&&request.scope==='bounded-cone'&&request.acquisitionPhase==='post-execution'&&!!request.proofJobId&&request.staticEnrichment!==true;
    let nativeCompilerHistory:NativeCompilerHistoryProgress|undefined;
    if(roots.length&&this.#compilerEvidence){
      const root=await realpath(source.root);
      const readNativeSource=async(path:string):Promise<Buffer>=>{
        signal?.throwIfAborted();
        if(!path||isAbsolute(path)||path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..'))throw Error('Native compiler source path is invalid.');
        const file=await realpath(resolvePath(root,path)),local=relative(root,file);
        if(!local||isAbsolute(local)||local==='..'||local.startsWith(`..${sep}`))throw Error('Native compiler source escapes repository.');
        const handle=await open(file,'r');
        try{
          const before=await handle.stat();if(!before.isFile()||before.size>16_000_000)throw Error('Native compiler source exceeds file bound.');
          const bytes=Buffer.alloc(before.size+1);let offset=0;
          while(offset<bytes.length){signal?.throwIfAborted();const read=await handle.read(bytes,offset,bytes.length-offset,offset);if(!read.bytesRead)break;offset+=read.bytesRead;}
          const after=await handle.stat();
          if(offset!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw Error('Native compiler source changed during admission.');
          return bytes.subarray(0,offset);
        }finally{await handle.close();}
      };
      // Gather only source-granted authenticated envelopes before physical
      // admission. A later repair may carry the exact bytes an earlier one lacks.
      // A deferred post-execution proof admits exactly the native evidence its
      // own plan admitted. Later enrichment is real evidence, but admitting it
      // here could only add obligations the executed plan never carried; it is
      // instead named as pending and leaves the proof partial.
      const pinned=deferEnrichment?await this.#plannedNativeEvidence(request):undefined;
      for await(const baseline of this.#compilerEvidence.nativeEvidence(scope,request.sourceAccessRef,signal,progress=>{nativeCompilerHistory=progress;}))if(!pinned||pinned.has(baseline.evidenceDigest))nativeBaselines.push(baseline);else unplannedNativeEvidence.add(baseline.evidenceDigest);
      const known=new Set(nativeBaselines.map(baseline=>baseline.evidenceDigest));
      for(const baseline of inheritance?.natives??[])if(!known.has(baseline.evidenceDigest)){known.add(baseline.evidenceDigest);if(!pinned||pinned.has(baseline.evidenceDigest))nativeBaselines.push(baseline);else unplannedNativeEvidence.add(baseline.evidenceDigest);}
      // Sidecars of unadmitted native evidence leave with it.
      if(unplannedNativeEvidence.size)for(let index=supplemental.inputs.length-1;index>=0;index--)if(unplannedNativeEvidence.has(digestOfBaseline(supplemental.inputs[index]!.baselineEvidence))){supplemental.inputs.splice(index,1);supplemental.facts.splice(index,1);}
      const sourceBaselines=[...nativeBaselines],sourceInputs=new Map(supplemental.inputs.map(input=>[digestOfBaseline(input.baselineEvidence),input]));
      let repairedSource=createSourceGrantedGoSourceUnion(sourceBaselines,supplemental.inputs,request.revision);
      for(const baseline of nativeBaselines){
        const admit=async()=>{
          const sourceInput=sourceInputs.get(baseline.evidenceDigest),dependencySources=sourceInput?.sourceSupplements?.length?createGoDependencySourceResolver(baseline.evidence,verifyGoNativeCompilerEvidence(baseline.evidence,{revision:request.revision,traceIds:[]}).facts,sourceInput.sourceSupplements):undefined;
          return admitGoNativeCompilerAuthority(baseline.evidence,{revision:request.revision,traceIds:[],source:readNativeSource,dependencySource:missing=>dependencySources?.dependencySource(missing)??repairedSource(missing)});
        };
        try{nativeCompilerAuthorities.push(await admit());}
        catch(error){
          // Inherited evidence is never repaired or recovered in the candidate's
          // name. Any admission failure only withdraws the reuse.
          if(inheritance?.record.admitted.some(row=>row.evidenceDigest===baseline.evidenceDigest)){withdrawnInheritance.set(baseline.evidenceDigest,error instanceof Error?error.message.slice(0,200):'admission failed');continue;}
          if(isPhysicalEvidenceFailure(error)){
            // This sealed baseline is reproducibly inconsistent with original
            // source. Never promote any of its facts or supplements, and never
            // retry it as if another quantum could change its immutable bytes.
            invalidNativeEvidence.add(baseline.evidenceDigest);
            invalidNativeKnowledge.add(compilerKnowledgeIdentity(verifyGoNativeCompilerEvidence(baseline.evidence,{revision:request.revision,traceIds:[]}).facts));
            continue;
          }
          // Only missing delivery is recoverable. Invalid hashes, membership,
          // or physical source never enter this path or create an authority.
          if(!(error instanceof GoDependencySourceUnavailableError)||!this.#compilerSupplements||!this.#recoverNativeSources||!await this.#recoverNativeSources(request,baseline,error.requests,signal))throw error;
          const refreshed=await this.#compilerSupplements.get(scope,signal);

          if(refreshed.facts.length!==refreshed.inputs.length)throw Error('Recovered compiler supplement admission alignment differs.');
          // Repair may publish a new native baseline. Merge aligned source
          // deliveries, then authenticate that baseline through the same scoped
          // store. Never append to this attempt's physical admission queue.
          for(let index=0;index<refreshed.inputs.length;index++){
            const input=refreshed.inputs[index]!;if(!input.sourceSupplements?.length)continue;
            const digest=digestOfBaseline(input.baselineEvidence),previous=supplemental.inputs.findIndex(row=>digestOfBaseline(row.baselineEvidence)===digest);sourceInputs.set(digest,input);
            if(previous<0){supplemental.inputs.push(input);supplemental.facts.push(refreshed.facts[index]!);}
            else{supplemental.inputs[previous]=input;supplemental.facts[previous]=refreshed.facts[index]!;}
          }
          const knownSources=new Set(sourceBaselines.map(value=>value.evidenceDigest));
          for await(const candidate of this.#compilerEvidence.nativeEvidence(scope,request.sourceAccessRef,signal,undefined,{evidenceDigests:selectGoSourceEvidence(refreshed.inputs,error.requests)})){
            if(!knownSources.has(candidate.evidenceDigest)){knownSources.add(candidate.evidenceDigest);sourceBaselines.push(candidate);}
          }
          repairedSource=createSourceGrantedGoSourceUnion(sourceBaselines,supplemental.inputs,request.revision);
          nativeCompilerAuthorities.push(await admit());
        }
      }
    }
    if(inheritance&&withdrawnInheritance.size){
      for(let index=supplemental.inputs.length-1;index>=0;index--)if(withdrawnInheritance.has(digestOfBaseline(supplemental.inputs[index]!.baselineEvidence))){supplemental.inputs.splice(index,1);supplemental.facts.splice(index,1);}
      for(let index=nativeBaselines.length-1;index>=0;index--)if(withdrawnInheritance.has(nativeBaselines[index]!.evidenceDigest))nativeBaselines.splice(index,1);
      const record=inheritance.record;record.admitted=record.admitted.filter(row=>!withdrawnInheritance.has(row.evidenceDigest));
      record.refused=[...record.refused,...[...withdrawnInheritance].map(([evidenceDigest,reason])=>({evidenceDigest,reasons:[`admission:${reason}`]}))].sort((a,b)=>a.evidenceDigest<b.evidenceDigest?-1:1);
      record.supplementBaselines=record.supplementBaselines.filter(digest=>!withdrawnInheritance.has(digest));
    }
    if(invalidNativeEvidence.size){
      for(let index=supplemental.inputs.length-1;index>=0;index--)if(invalidNativeEvidence.has(digestOfBaseline(supplemental.inputs[index]!.baselineEvidence))){supplemental.inputs.splice(index,1);supplemental.facts.splice(index,1);}
      for(let index=compilerFacts.length-1;index>=0;index--)if(invalidNativeKnowledge.has(compilerKnowledgeIdentity(compilerFacts[index]!)))compilerFacts.splice(index,1);
      for(let index=nativeBaselines.length-1;index>=0;index--)if(invalidNativeEvidence.has(nativeBaselines[index]!.evidenceDigest))nativeBaselines.splice(index,1);
    }
    // A retained runtime projection may be structurally authenticated yet
    // omit the source owner for an instance membership. Physical admission
    // cannot succeed for that immutable payload, regardless of retry count.
    // Exclude the whole projection and its sidecars before graph construction;
    // an explicit blocker below preserves the lost authority as uncertainty.
    const invalidRuntimeFacts=new Set<string>();
    for(let index=compilerFacts.length-1;index>=0;index--){
      const fact=compilerFacts[index]!;
      const owners=new Map(fact.symbols.map(symbol=>[symbol.id,symbol.path]));
      if(fact.callInstantiationIndex?.memberships.some(member=>owners.get(member.owner)!==member.path||fact.sourceDigests[member.path]!==member.fileDigest)){
        invalidRuntimeFacts.add(compilerKnowledgeIdentity(fact));
        compilerFacts.splice(index,1);
      }
    }
    if(invalidRuntimeFacts.size)for(let index=supplemental.facts.length-1;index>=0;index--)if(invalidRuntimeFacts.has(compilerKnowledgeIdentity(supplemental.facts[index]!))){supplemental.facts.splice(index,1);supplemental.inputs.splice(index,1);}
    // Runtime Go projections can cite dependency declarations too. Their
    // original-build identity is not enough to attest the declaration body:
    // acquire the exact retained source files before constructing the graph.
    if(roots.length&&this.#compilerEvidence&&this.#compilerSupplements&&this.#recoverNativeSources){
      const retained=new Map<string,RetainedCompilerBaseline>();
      for await(const baseline of this.#compilerEvidence.baselines(scope,request.sourceAccessRef,signal,compilerFacts))retained.set(baseline.knowledge,baseline);
      const inheritedPlan=inheritance?.runtimeFacts.length?inheritance:undefined,withdrawn=new Set<string>();
      if(inheritedPlan)for await(const baseline of this.#compilerEvidence.baselines(inheritedPlan.baseScope,request.sourceAccessRef,signal,compilerFacts))if(!retained.has(baseline.knowledge))retained.set(baseline.knowledge,baseline);
      for(const facts of compilerFacts){
        if(facts.scope!=="typed-call-sites-only"||!facts.declarationIdentities?.records.some(row=>row.ref.domain==="dependency"))continue;
        const baseline=retained.get(compilerKnowledgeIdentity(facts));
        if(!baseline)throw Error('Runtime compiler source prerequisite lacks its retained baseline.');
        const baselineDigest=baseline.evidenceDigest;
        let input=supplemental.inputs.find(row=>digestOfBaseline(row.baselineEvidence)===baselineDigest);
        const missing=()=>{
          const sources=input?.sourceSupplements?.length?createGoDependencySourceResolver(input.baselineEvidence,facts,input.sourceSupplements):undefined;
          const files=new Map<string,GoDependencySourceRequest>();
          for(const {ref,record} of facts.declarationIdentities?.records??[]){
            if(ref.domain!=="dependency"||!record.path||!record.fileDigest)continue;
            const file={package:record.package,packageSourceDigest:record.packageSourceDigest,path:record.path,fileDigest:record.fileDigest};
            if(sources?.dependencySource(file)===undefined)files.set(JSON.stringify(file),file);
          }
          return [...files.values()];
        };
        let files=missing();
        // A base execution plans this proof only with the sources it already
        // carries; nothing is acquired in the candidate's name for it.
        if(files.length&&inheritedPlan&&facts.revision===inheritedPlan.baseScope.revision){withdrawn.add(compilerKnowledgeIdentity(facts));continue;}
        while(files.length){
          if(!await this.#recoverNativeSources(request,baseline,files.slice(0,32),signal))throw new GoDependencySourceUnavailableError(files);
          const refreshed=await this.#compilerSupplements.get(scope,signal);
          const replacement=refreshed.inputs.find(row=>digestOfBaseline(row.baselineEvidence)===baselineDigest);
          if(!replacement)throw Error('Recovered runtime source supplement lacks its original baseline.');
          const verified=refreshed.facts[refreshed.inputs.indexOf(replacement)];
          if(!verified||assuranceDigest(verified)!==assuranceDigest(facts))throw Error('Recovered runtime compiler facts differ from the retained projection.');
          input=replacement;
          const prior=supplemental.inputs.findIndex(row=>digestOfBaseline(row.baselineEvidence)===baselineDigest);
          if(prior<0){supplemental.inputs.push(replacement);supplemental.facts.push(verified);}
          else{supplemental.inputs[prior]=replacement;supplemental.facts[prior]=verified;}
          const remaining=missing();
          if(remaining.length>=files.length)throw new GoDependencySourceUnavailableError(remaining);
          files=remaining;
        }
      }
      if(withdrawn.size){
        for(let index=compilerFacts.length-1;index>=0;index--)if(withdrawn.has(compilerKnowledgeIdentity(compilerFacts[index]!)))compilerFacts.splice(index,1);
        for(let index=supplemental.facts.length-1;index>=0;index--)if(withdrawn.has(compilerKnowledgeIdentity(supplemental.facts[index]!))){supplemental.facts.splice(index,1);supplemental.inputs.splice(index,1);}
        const plan=inheritance!.record.planning;if(plan)plan.runtimeKnowledge=plan.runtimeKnowledge.filter(id=>!withdrawn.has(id.slice(7)));
      }
    }
    if(preparation)await preparation.onAdmitted([
      ...(jvmMembership.modelCount?[jvmMembership.digest]:[]),...(rustTopology.modelCount?[rustTopology.digest]:[]),
      ...compilerFacts.map(fact=>`sha256:${compilerKnowledgeIdentity(fact)}`),
      ...nativeBaselines.map(baseline=>baseline.evidenceDigest),
      ...supplemental.inputs.map(input=>`sha256:${createHash("sha256").update(JSON.stringify(input)).digest("hex")}`),
    ],nativeCompilerHistory?.status!=="partial");
    nextPhase("acquisition-planning");
    const preExecutionProof=request.purpose==='proof'&&request.scope==='bounded-cone'&&request.acquisitionPhase!=='post-execution';
    const selection = acquire && roots.length && !preExecutionProof ? await this.#prepareWriterAcquisition?.(request,supplemental.inputs,signal,compilerFacts,nativeBaselines,jobEvidence?new Set(selectedBaselines.map(baseline=>baseline.evidenceDigest)):undefined) : undefined;
    const pendingAcquisition=typeof selection==='function'?selection:undefined;
    const planningIncomplete=selection&&typeof selection!=='function'&&selection.planningIncomplete===true;
    // A proof must first execute its reviewed operation against the pinned
    // source. Optional static enrichment is not an execution prerequisite and
    // can be arbitrarily large on a new repository. Return a signed, explicitly
    // incomplete snapshot instead of holding the customer behind that queue.
    // Impact/closure work retains the exhaustive acquisition path.
    const deferredProofAcquisition=request.purpose==='proof'&&request.scope==='bounded-cone'&&(preExecutionProof||!!pendingAcquisition||!!planningIncomplete||unplannedNativeEvidence.size>0);
    const acquireWriters=deferredProofAcquisition?undefined:pendingAcquisition;
    // A deferring proof hands its acquisitions to the revision's background
    // job and settles now, graded by what has settled.
    const durableAcquisition=preparation&&request.acquisitionPhase==='post-execution'&&!deferEnrichment?pendingAcquisition:acquireWriters;
    let idle:FrontierIdleDecision=invalidNativeEvidence.size||invalidRuntimeFacts.size?{outcome:'fixedpoint'}:nativeCompilerHistory?.status==='partial'||('pendingClosures' in supplemental&&supplemental.pendingClosures?.length)?{outcome:'retry'}:selection&&typeof selection!=='function'?selection.idle:{outcome:'fixedpoint'};
    nextPhase("graph-construction");
    const buildGraph=async(runtimeEvidence:RuntimeTopologyEvidence|readonly RuntimeTopologyEvidence[]|undefined)=>roots.length
      ? await (request.purpose === "proof" ? buildNerveProofExecutionGraph : buildNerveProofGraph)(source.root, roots, source.packageManifestPaths ?? [], source.cache, undefined, undefined, normalizeAnchors(request.rootAnchors ?? []), runtimeEvidence, undefined, request.revision, [], false, [], [], undefined, [], "impact", compilerFacts, supplemental.inputs, nativeCompilerAuthorities,rustTopology)
      : await buildNerveRepositoryBaseline(source.root, source.packageManifestPaths ?? [], source.cache, undefined, undefined, runtimeEvidence, undefined, request.revision,rustTopology);
    // One immutable projection can fail its own original-source transfer
    // checks. Exclude that exact projection and its sidecars, then retain an
    // explicit blocking gap. A transport, source read or unknown graph failure
    // is not an evidence refusal and keeps its ordinary retry behavior.
    const invalidStartupEvidence=new Set<string>();
    const buildAdmittedGraph=async(runtimeEvidence:RuntimeTopologyEvidence|readonly RuntimeTopologyEvidence[]|undefined)=>{
      for(;;)try{return await buildGraph(runtimeEvidence);}catch(error){
        if(!(error instanceof RejectedGoStartupProjection)||invalidStartupEvidence.has(error.projectionDigest))throw error;
        let matched=false;
        for(let index=compilerFacts.length-1;index>=0;index--)if(assuranceDigest(compilerFacts[index])===error.projectionDigest){compilerFacts.splice(index,1);matched=true;}
        for(let index=nativeCompilerAuthorities.length-1;index>=0;index--)if(assuranceDigest(getGoNativeCompilerAuthority(nativeCompilerAuthorities[index]!).facts)===error.projectionDigest){
          const baseline=nativeBaselines.findIndex(item=>item.evidenceDigest===nativeCompilerAuthorities[index]!.evidenceDigest);if(baseline<0)throw error;
          nativeCompilerAuthorities.splice(index,1);nativeBaselines.splice(baseline,1);matched=true;
        }
        if(!matched)throw error;
        invalidStartupEvidence.add(error.projectionDigest);
        for(let supplement=supplemental.facts.length-1;supplement>=0;supplement--)if(assuranceDigest(supplemental.facts[supplement])===error.projectionDigest){supplemental.facts.splice(supplement,1);supplemental.inputs.splice(supplement,1);}
      }
    };
    const staticRuntime=source.runtimeEvidence;
    let graph=await buildAdmittedGraph(staticRuntime);
    const issued=await this.#runtimeTopologyBootstrap?.({request,source:{root:source.root,revision:source.revision},graph,...(signal?{signal}:{})})??[];
    if(issued.length){
      for(const evidence of issued)if(evidence.expectedBaseGraphId!==graph.graphId||evidence.expectedBaseGraphSha256!==nerveGraphDigest(graph))throw Error('Runtime topology bootstrap was not bound to the exact static predecessor graph.');
      const existing=staticRuntime===undefined?[]:Array.isArray(staticRuntime)?staticRuntime:[staticRuntime];
      graph=await buildGraph([...existing,...issued]);
    }
    attachObservedJvmMembershipSummary(graph,jvmMembership);
    nextPhase("controlled-projection");
    if (request.purpose === "proof" && request.controlledBoundaries) {
      if (request.controlledBoundaries.bindings) await projectControlledExecution(source.root, graph, request.controlledBoundaries.bindings);
      applyControlledProofBoundaries(graph, request.controlledBoundaries);
    }
    // Ruby cuts of gem constants are attributed to a gem of the Gemfile.lock that governs their importer; the module world must prove it.
    const moduleWorldCuts = request.purpose === "proof" && request.moduleWorldCuts ? withModuleCutProviders(graph, request.moduleWorldCuts, importer => governingLock(source.root, importer, "Gemfile.lock")) : undefined;
    if (moduleWorldCuts) applyModuleWorldCuts(graph, moduleWorldCuts);
    if(request.ownerDeclaredExecution){
      const entryPath=request.ownerDeclaredExecution.entryPath;
      if(request.purpose!=="proof"||typeof entryPath!=="string"||!/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/u.test(entryPath)||!roots.includes(entryPath))
        throw new Error("Owner-declared analysis requires its exact committed Dockerfile proof root.");
      const reason="The owner-declared image entry and inputs can produce a behavioral verdict, but no trusted source observer witnesses which code read them.";
      const id=`gap:${createHash("sha256").update(`owner-container-causality-unproven\0null\0${entryPath}\0${reason}\0`).digest("hex").slice(0,24)}`;
      const gap:NerveGraph["uncertainties"][number]={id,kind:"owner-container-causality-unproven",blocking:true,nodeId:null,evidencePath:entryPath,reason,closure:"runtime-trace"};
      graph.uncertainties=[...graph.uncertainties.filter(item=>item.id!==id),gap].sort((left,right)=>left.id.localeCompare(right.id));
      graph.certifiable=false;
      graph.graphId=deriveNerveGraphId(graph);
    }
    if (invalidStartupEvidence.size) idle={outcome:'fixedpoint'};
    if (deferredProofAcquisition||invalidNativeEvidence.size||invalidRuntimeFacts.size||invalidStartupEvidence.size) {
      const evidencePath=roots[0]??graph.fileReceipts[0]?.path??".";
      const reason=invalidStartupEvidence.size?"Retained compiler startup flow failed its original-source transfer admission and was excluded; this analysis cannot certify causal closure.":invalidNativeEvidence.size||invalidRuntimeFacts.size?"Retained compiler evidence lacks original-source physical authority and was excluded; this analysis cannot certify causal closure.":planningIncomplete?"Optional compiler writer planning could not finish; this proof snapshot cannot certify causal closure.":unplannedNativeEvidence.size&&!pendingAcquisition?"Static enrichment settled after this proof was planned is not admitted by its post-execution analysis; this proof snapshot does not establish exhaustive causal closure.":preExecutionProof?"Pre-execution proof snapshot defers static causal enrichment until post-execution analysis; this snapshot cannot certify exhaustive causal closure.":"Compiler writer/effect authority remains to be acquired; this proof snapshot does not establish exhaustive causal closure.";
      const id=`gap:${createHash("sha256").update(`analysis-incomplete\0null\0${evidencePath}\0${reason}\0`).digest("hex").slice(0,24)}`;
      const gap:NerveGraph["uncertainties"][number]={id,kind:"analysis-incomplete",blocking:true,nodeId:null,evidencePath,reason,closure:"source-inspection"};
      graph.uncertainties=[...graph.uncertainties.filter(item=>item.id!==id),gap].sort((left,right)=>left.id.localeCompare(right.id));
      graph.certifiable=false;
      graph.graphId=deriveNerveGraphId(graph);
    }
    nextPhase("graph-certification");
    const receipt = issueNerveGraphReceipt(graph, this.#receiptKey);
    const obligations = deriveNerveProofObligations(graph);
    const nativeHistoryPartial=nativeCompilerHistory?.status==="partial";
    // Reach preconditions per changed site, projected from the settled graph's upstream cuts and resource edges. Pure,
    // additive, and emitted at analysis time so the gate roots input construction at this (already granted) revision.
    const reachPlan = deriveNerveReachPlan(graph);
    const body = {
      schemaVersion: 1 as const, kind: "resolve-assurance-analysis" as const, requestId: request.requestId,
      repositoryId: request.repositoryId, revision: request.revision, graph, graphDigest: receipt.graphSha256, receipt,
      ...(request.controlledBoundaries?.bindings ? { controlledBoundaryBindings: request.controlledBoundaries.bindings } : {}),
      ...(moduleWorldCuts ? { moduleWorldCuts } : {}),
      ...(delivery ? {compilerWriterDelivery:delivery} : {}),
      ...(nativeCompilerHistory?{nativeCompilerHistory}:{}),
      ...(roots.length&&this.#compilerEvidence?{nativeEvidencePlan:{evidenceDigests:[...new Set(nativeBaselines.map(baseline=>baseline.evidenceDigest))].sort()}}:{}),
      ...(inheritance?{inheritedStaticEvidence:inheritance.record}:{}),
      obligations, certificationFailure: nerveCertificationFailure(graph, request.scope) ?? (nativeHistoryPartial?NATIVE_COMPILER_HISTORY_PARTIAL:null),
      causalAssurance: nerveCausalAssurance(graph, request.scope, { nativeCompilerHistoryPartial: nativeHistoryPartial, preExecutionProof }),
      ...(reachPlan.length ? { reachPlan } : {}),
    };
    const result = { ...body, digest: digest(body) };
    nextPhase("analysis-retention");
    await this.#analyses?.put(result);
    if(deferEnrichment&&pendingAcquisition&&!invalidStartupEvidence.size){
      nextPhase("enrichment-scheduling");
      // Scheduling is idempotent and best effort: a later proof of this
      // revision schedules again, and this grade already says what is pending.
      try{await this.#scheduleStaticEnrichment!(request);}catch(error){console.error(JSON.stringify({kind:'ResolveStaticEnrichmentScheduling',outcome:'failed',reason:error instanceof Error?error.message.slice(0,200):'unknown'}));}
    }
    if(preparation){await preparation.finish(result,invalidStartupEvidence.size?undefined:durableAcquisition,idle);return result;}
    if(acquireWriters&&!invalidStartupEvidence.size){
      nextPhase("native-acquisition");
      const outcome=await acquireWriters(result);
      if(outcome.status!=="retained"){
        const pendingBody={...body,compilerWriterDelivery:outcome},pending={...pendingBody,digest:digest(pendingBody)};
        nextPhase("pending-retention");
        await this.#analyses?.put(pending);return pending;
      }
      // The retained static observation is independently admitted on this reload.
      // Exactly one batch per analysis; no application action is repeated.
      nextPhase("retained-reanalysis-handoff");
      return this.analyzeSource(request,signal,false,outcome);
    }
    return result;
    } catch (error) { if(preparation)markAnalysisPreparationFailure(error,phase);outcome=signal?.aborted?"cancelled":"failed";throw error; }
    finally { emit("finished"); }
  }
}

/** Framework-neutral endpoint for Cloud Run, a local self-host, or any other
 * HTTP host. Authentication is host-owned and checked before request parsing;
 * this module never accepts a repository credential as a substitute. */
/** The shape of reviewed network observations: at most 16, each an authority, a receipt digest, an attempt count and one to eight caller sites. */
function reviewedObservationsShape(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 16 && value.every(item => item && typeof item === "object" && !Array.isArray(item)
    && Object.keys(item).sort().join(",") === "attempts,authority,callers,protocol,receiptDigest"
    && ["grpc", "http", "https", "tls"].includes((item as { protocol: unknown }).protocol as string) && typeof (item as { authority: unknown }).authority === "string" && ((item as { authority: string }).authority).length <= 260
    && /^sha256:[a-f0-9]{64}$/u.test(String((item as { receiptDigest: unknown }).receiptDigest)) && Number.isSafeInteger((item as { attempts: unknown }).attempts)
    && Array.isArray((item as { callers: unknown }).callers) && ((item as { callers: unknown[] }).callers).length >= 1 && ((item as { callers: unknown[] }).callers).length <= 8
    && ((item as { callers: unknown[] }).callers).every(caller => caller && typeof caller === "object" && Object.keys(caller).sort().join(",") === "line,path" && typeof (caller as { path: unknown }).path === "string" && Number.isSafeInteger((caller as { line: unknown }).line)));
}

export function createAssuranceSpineHttpHandler(input: { awsApplePreflight?: (authorities: unknown, iosVmQualification?: unknown) => Promise<unknown>; awsAppleProof?: (dispatch: unknown) => Promise<unknown>; appleProof?: (dispatch: unknown, githubToken: string) => Promise<unknown>; spine: AssuranceSpine; jobs?: AssuranceProofJobs; frontier?: (action:string,id:string|undefined,body:unknown)=>Promise<unknown>; admitAnalysis?: (request:AssuranceSpineAnalysisRequest)=>Promise<number|undefined>; activity?: () => unknown; authorizeEvidence?: (input: {tenantId: string; repositoryId: string; revision: string; sourceAccessRef: string}) => Promise<unknown>; grant?: (action:'issue'|'observe'|'revoke',body:unknown)=>Promise<unknown>|unknown; authenticateGrant?: (authorization:string|null)=>Promise<boolean>; checkSourceCapability?: (input:{tenantId:string;repositoryId:string;sourceAccessRef:string;revision:string;generation?:number})=>Promise<unknown>; baseReadiness?: (input:{tenantId:string;repositoryId:string;sourceAccessRef:string;grantGeneration:number},signal:AbortSignal)=>Promise<unknown>; repositoryAssessment?: (input:{tenantId:string;repositoryId:string;sourceAccessRef:string;revision:string;grantGeneration:number},signal:AbortSignal)=>Promise<unknown>; surface?: (action: string, input: { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; sourcePath?: string; sourcePaths?: string[]; sessionId?: string }, signal: AbortSignal) => Promise<unknown>; capabilities?: () => Promise<unknown>; jvmSource?: (input: JvmSourceRequest, signal: AbortSignal) => Promise<unknown>; moduleResources?: (input: { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; entrypointPath: string }, signal: AbortSignal) => Promise<unknown>; processBoundaries?: (input: { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; entryPath: string }, signal: AbortSignal) => Promise<unknown>; moduleBoundaries?: (input: { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; entryPath: string; symbol: string }, signal: AbortSignal) => Promise<unknown>; rebindModuleWorld?: (input: { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; inventory: unknown; plan: unknown }, signal: AbortSignal) => Promise<unknown>; rebindCandidate?: (input: { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; boundaryBindings: unknown; controls: unknown }) => Promise<unknown>; admitCandidate?: (input: { tenantId: string; repositoryId: string; sourceAccessRef: string; baseRevision: string; patch: string; patchDigest: string; expectedTree?: string; fundingMode?: string; executionDeadline?: string }) => Promise<unknown>; authenticate(authorization: string | null): Promise<boolean> }): (request: Request) => Promise<Response> {
  return async request => {
    const path = new URL(request.url).pathname;
    const grantRoute=path==='/v1/assurance/source-grants'?'issue':path==='/v1/assurance/source-grants/observe'?'observe':path==='/v1/assurance/source-grants/revoke'?'revoke':null;
    if(grantRoute){
      if(!input.grant||!input.authenticateGrant)return new Response('Source grant provisioning unavailable',{status:503});
      if(!await input.authenticateGrant(request.headers.get('authorization')))return new Response('Unauthorized',{status:401});
      if(request.method!=='POST')return new Response('Method not allowed',{status:405});
      try{
        const result=await input.grant(grantRoute,await request.json());
        // A revoked grant is immediately unusable, but the operator must not
        // treat it as fully settled while remote proof cleanup is uncertain.
        const drain=(result as {proofJobDrain?:{status?:unknown}})?.proofJobDrain;
        return json(result,grantRoute==='revoke'&&drain?.status!=='settled'?409:200);
      }catch(error){return json({error:error instanceof Error?error.message:'Invalid source grant request'},400);}
    }
    if (!await input.authenticate(request.headers.get("authorization"))) return new Response("Unauthorized", { status: 401 });
    try {
      if (request.method === "POST" && path === "/v1/assurance/apple/aws/preflight") {
        if (!input.awsApplePreflight) return json({ error: "AWS Apple verifier unavailable." }, 503);
        const body = await request.json() as { authorities?: unknown; iosVmQualification?: unknown };
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(",") !== (body.iosVmQualification === undefined ? "authorities" : "authorities,iosVmQualification"))
          throw Error("Exact AWS Apple verifier authorities are required.");
        return json(await input.awsApplePreflight(body.authorities, body.iosVmQualification));
      }
      if (request.method === "POST" && path === "/v1/assurance/apple/aws/verify") {
        if (!input.awsAppleProof) return json({ error: "AWS Apple verifier unavailable." }, 503);
        const body = await request.json() as { dispatch?: unknown };
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).join(",") !== "dispatch")
          throw Error("Exact AWS Apple verification authority is required.");
        return json(await input.awsAppleProof(body.dispatch));
      }
      if (request.method === "POST" && path === "/v1/assurance/apple/verify") {
        if (!input.appleProof) return json({ error: "Apple verifier unavailable." }, 503);
        const body = await request.json() as { dispatch?: unknown; githubToken?: unknown };
        if (!body || typeof body !== "object" || Array.isArray(body)
          || Object.keys(body).sort().join(",") !== "dispatch,githubToken"
          || typeof body.githubToken !== "string" || body.githubToken.length < 10
          || body.githubToken.length > 2048 || /[\r\n\0]/u.test(body.githubToken))
          throw Error("Exact Apple verification authority is required.");
        return json(await input.appleProof(body.dispatch, body.githubToken));
      }
      const frontierRoute=/^\/v1\/assurance\/analysis-work(?:\/([a-f0-9]{64})\/(observe|detach|cancel|resume))?$/u.exec(path);
      if(request.method==="POST"&&frontierRoute){if(!input.frontier)return json({error:"Durable analysis unavailable."},503);return json(await input.frontier(frontierRoute[2]??"join",frontierRoute[1],await request.json()));}
      if (request.method === "GET" && path === "/v1/assurance/activity") return input.activity ? json(input.activity()) : json({error:"Activity observation unavailable."},503);
      if (request.method === "GET" && path === "/v1/assurance/capabilities") return json(input.capabilities ? await input.capabilities() : { assurance: { adapters: [] } });
      if(request.method==='POST'&&path==='/v1/assurance/source-capability/check'){
        if(!input.checkSourceCapability)return json({error:'Source capability check unavailable.'},503);
        const body=await request.json() as {tenantId:string;repositoryId:string;sourceAccessRef:string;revision:string;generation?:number};
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!['tenantId','repositoryId','sourceAccessRef','revision','generation'].includes(key)))throw Error('Source capability check identity is invalid.');
        return json(await input.checkSourceCapability(body));
      }
      if(request.method==='POST'&&path==='/v1/assurance/base-artifact-readiness'){
        if(!input.baseReadiness)return json({error:'Physical base readiness unavailable.'},503);
        const body=await request.json() as {tenantId:string;repositoryId:string;sourceAccessRef:string;grantGeneration:number};
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!=='grantGeneration,repositoryId,sourceAccessRef,tenantId'
          ||[body.tenantId,body.repositoryId,body.sourceAccessRef].some(value=>typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value))
          ||!Number.isSafeInteger(body.grantGeneration)||body.grantGeneration<1)throw Error('Physical base readiness scope is invalid.');
        return json(await input.baseReadiness(body,request.signal));
      }
      if(request.method==='POST'&&path==='/v1/assurance/repository-assessment'){
        if(!input.repositoryAssessment)return json({error:'Repository assessment unavailable.'},503);
        const body=await request.json() as {tenantId:string;repositoryId:string;sourceAccessRef:string;revision:string;grantGeneration:number};
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!=='grantGeneration,repositoryId,revision,sourceAccessRef,tenantId'
          ||[body.tenantId,body.repositoryId,body.sourceAccessRef].some(value=>typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value))
          ||typeof body.revision!=='string'||!/^[a-f0-9]{40,64}$/u.test(body.revision)
          ||!Number.isSafeInteger(body.grantGeneration)||body.grantGeneration<1)throw Error('Repository assessment scope is invalid.');
        try{return json(await input.repositoryAssessment(body,request.signal));}
        catch(error){if((error as {status?:unknown}).status===503)return json({error:'Repository assessment capacity is unavailable.'},503);throw error;}
      }
      if (request.method === 'POST' && /^\/v1\/assurance\/surfaces\/(capability|launch|close|browserLaunch|browserReadDownload|browserClose|browserReconcile|browserActor|browserActorRevoke|deviceCapability|deviceLaunch|deviceAct|deviceClose)$/u.test(path)) {
        const body = await request.json() as {tenantId: string;repositoryId: string;sourceAccessRef: string;revision: string;sourcePath?:string;sessionId?:string};
        if(!input.surface||!body||Object.keys(body).some(key=>!['tenantId','repositoryId','sourceAccessRef','revision','sourcePath','sourcePaths','runtimeId','sessionId','browserId','guid','maximumBytes','runId','pass','fundingMode','executionDeadline','hostBoot','origin','platform','plan','deviceId','requestId','nodeId','intentDigest','actorProfile','environment','stateJson','grantGeneration'].includes(key)))throw new Error('Invalid repository surface request');
        return json(await input.surface(path.split('/').at(-1)!,body,request.signal));
      }
      if (request.method === "POST" && path === "/v1/assurance/boundaries/discover") {
        const body = await request.json() as { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; entryPath: string; observed?: unknown };
        // `observed` names refused calls of a previous run a reviewer accepted; Worlds re-proves their caller sites.
        if (body && typeof body === "object" && !Array.isArray(body) && body.observed !== undefined && !reviewedObservationsShape(body.observed)) throw new Error("Invalid reviewed network observations.");
        if (!input.processBoundaries || !body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).filter(key => key !== "observed").sort().join(",") !== "entryPath,repositoryId,revision,sourceAccessRef,tenantId" || [body.tenantId, body.repositoryId, body.sourceAccessRef].some(value => typeof value !== "string" || !value || value.length > 512) || !/^[a-f0-9]{40,64}$/u.test(body.revision) || typeof body.entryPath !== "string" || !body.entryPath || body.entryPath.length > 1024 || body.entryPath.startsWith("/") || body.entryPath.includes("\\") || body.entryPath.includes("\0") || body.entryPath.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid process boundary discovery request.");
        return json(await input.processBoundaries(body, request.signal));
      }
      if (request.method === "POST" && path === "/v1/assurance/module-boundaries/discover") {
        const body = await request.json() as { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; entryPath: string; symbol: string };
        if (!input.moduleBoundaries || !body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(",") !== "entryPath,repositoryId,revision,sourceAccessRef,symbol,tenantId" || [body.tenantId, body.repositoryId, body.sourceAccessRef].some(value => typeof value !== "string" || !value || value.length > 512) || !/^[a-f0-9]{40,64}$/u.test(body.revision) || typeof body.entryPath !== "string" || !body.entryPath || body.entryPath.length > 1024 || body.entryPath.startsWith("/") || body.entryPath.includes("\\") || body.entryPath.includes("\0") || body.entryPath.split("/").some(part => !part || part === "." || part === "..") || typeof body.symbol !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(body.symbol)) throw new Error("Invalid module boundary discovery request");
        return json(await input.moduleBoundaries(body, request.signal));
      }
      if (request.method === "POST" && path === "/v1/assurance/module-worlds/rebind") {
        const body = await request.json() as { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; inventory: unknown; plan: unknown };
        if (!input.rebindModuleWorld || !body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(",") !== "inventory,plan,repositoryId,revision,sourceAccessRef,tenantId" || [body.tenantId, body.repositoryId, body.sourceAccessRef].some(value => typeof value !== "string" || !value || value.length > 512) || !/^[a-f0-9]{40,64}$/u.test(body.revision)) throw new Error("Invalid module world rebinding");
        return json(await input.rebindModuleWorld(body, request.signal));
      }
      if (request.method === "POST" && path === "/v1/assurance/jvm-source/discover") {
        const body=validateJvmSourceFactsRequest(await request.json());
        if(!input.jvmSource)throw Error("Java authoring unavailable");
        return json(await input.jvmSource(body,request.signal));
      }
      if (request.method === "POST" && path === "/v1/assurance/module-resources/discover") {
        const body = await request.json() as { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; entrypointPath: string };
        if (!input.moduleResources || !body || Object.keys(body).some(key => !["tenantId", "repositoryId", "sourceAccessRef", "revision", "entrypointPath"].includes(key)) || [body.tenantId, body.repositoryId, body.sourceAccessRef].some(value => typeof value !== "string" || !value || value.length > 512) || !/^[a-f0-9]{40,64}$/u.test(body.revision) || typeof body.entrypointPath !== "string" || !body.entrypointPath || body.entrypointPath.length > 2000 || body.entrypointPath.startsWith("/") || body.entrypointPath.split(/[\\/]/u).includes("..") || body.entrypointPath.includes("\0")) throw new Error("Invalid module resource discovery request.");
        return json(await input.moduleResources(body, request.signal));
      }
      if (request.method === "POST" && path === "/v1/assurance/candidates/rebind") {
        const body = await request.json() as { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; boundaryBindings: unknown; controls: unknown };
        if (!input.rebindCandidate || !body || Object.keys(body).some(key => !["tenantId", "repositoryId", "sourceAccessRef", "revision", "boundaryBindings", "controls"].includes(key))) throw new Error("Invalid candidate rebinding request.");
        return json(await input.rebindCandidate(body));
      }
      if (request.method === "POST" && path === "/v1/assurance/candidates") {
        const body = await request.json() as { tenantId: string; repositoryId: string; sourceAccessRef: string; baseRevision: string; patch: string; patchDigest: string; expectedTree?: string; fundingMode?: string; executionDeadline?: string };
        if (!input.admitCandidate || !body || Object.keys(body).some(key => !["tenantId", "repositoryId", "sourceAccessRef", "baseRevision", "patch", "patchDigest", "expectedTree", "fundingMode", "executionDeadline"].includes(key))) throw new Error("Invalid candidate admission request.");
        return json(await input.admitCandidate(body));
      }
      if (request.method === "POST" && path === "/v1/assurance/analyze") {
        const body = await request.json() as AssuranceSpineAnalysisRequest;
        if (body.responseView !== undefined && body.responseView !== "full" && body.responseView !== "topology") throw new Error("Unsupported assurance analysis response view.");
        if ((body as {staticEnrichment?:unknown}).staticEnrichment !== undefined) throw new Error("Static enrichment is scheduled by Resolve only.");
        const expiresAt = await input.admitAnalysis?.(body);
        const signal=expiresAt===undefined?request.signal:AbortSignal.any([request.signal,AbortSignal.timeout(Math.max(1,expiresAt-Date.now()))]);
        const result = await input.spine.analyze(body, signal);
        signal.throwIfAborted();
        return json(body.responseView === "topology" ? topologyResponse(result) : result);
      }
      if (!input.jobs) return new Response("Proof service unavailable", { status: 503 });
      const evidenceMatch = /^\/v1\/assurance\/proofs\/([a-f0-9]{64})\/nodes\/([^/]+)\/evidence$/u.exec(path);
      if (request.method === "POST" && evidenceMatch) {
        const body = await request.json() as {tenantId: string; sourceAccessRef: string; digest: string; kind: "adapter" | "output"};
        if (!input.authorizeEvidence || !body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !["tenantId", "sourceAccessRef", "digest", "kind"].includes(key)) || ![body.tenantId, body.sourceAccessRef].every(value => typeof value === "string" && value.length > 0 && value.length <= 512) || !/^sha256:[a-f0-9]{64}$/u.test(body.digest) || !["adapter", "output"].includes(body.kind)) throw new Error("Invalid job evidence request.");
        const job = await input.jobs.get(evidenceMatch[1]!);
        if (body.tenantId !== job.request.tenantId) throw new Error("Job evidence scope mismatch.");
        // Operator bearer authenticates the trusted control plane; the source
        // broker independently checks its configured tenant/repository grant.
        // Repository and revision are always taken from the retained job.
        await input.authorizeEvidence({tenantId: job.request.tenantId, repositoryId: job.request.repositoryId, revision: job.request.revision, sourceAccessRef: body.sourceAccessRef});
        return json(await input.jobs.evidenceObject(job, decodeURIComponent(evidenceMatch[2]!), body.kind, body.digest, request.signal));
      }
      if (request.method === "POST" && path === "/v1/assurance/proofs/reconcile") {
        const result = await input.jobs.reconcile(await request.json());
        return json({...result, job: result.job ? publicProofJob(result.job, request) : null});
      }
      if (request.method === "POST" && path === "/v1/assurance/batches/pair") {
        const body = await request.json() as { tenantId?: unknown; base?: unknown; head?: { proofJobId?: unknown; nodeId?: unknown } };
        const side = (value: { proofJobId?: unknown; nodeId?: unknown } | undefined) => {
          if (typeof value?.proofJobId !== "string" || !/^[a-f0-9]{64}$/u.test(value.proofJobId) || typeof value.nodeId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(value.nodeId)) throw new Error("A batch pair names a proof job and node on each side.");
          return { proofJobId: value.proofJobId, nodeId: value.nodeId };
        };
        if (!Array.isArray(body.base) || body.base.length < 1 || body.base.length > 8 || Object.keys(body).sort().join(",") !== "base,head,tenantId") throw new Error("A batch pair names one head and one to eight base proofs.");
        const baseRefs = (body.base as Array<{ proofJobId?: unknown; nodeId?: unknown }>).map(side), headRef = side(body.head);
        const jobs = input.jobs!;
        const [head, ...bases] = await Promise.all([jobs.get(headRef.proofJobId), ...baseRefs.map(ref => jobs.get(ref.proofJobId))]);
        if (typeof body.tenantId !== "string" || [head!, ...bases].some(job => job.request.tenantId !== body.tenantId || job.request.repositoryId !== head!.request.repositoryId)) throw new Error("Batch pair scope mismatch.");
        if ([head!, ...bases].some(job => job.status !== "completed")) throw new Error("Every proof must have completed before its batches pair.");
        const processBatch = (job: AssuranceProofJob, nodeId: string) => job.result?.nodes?.find(node => node.nodeId === nodeId)?.processBatch;
        if (processBatch(head!, headRef.nodeId)) return json(pairProcessBatches(bases.map((job, index) => processBatch(job, baseRefs[index]!.nodeId)), processBatch(head!, headRef.nodeId)));
        const batch = (job: AssuranceProofJob, nodeId: string) => job.result?.nodes?.find(node => node.nodeId === nodeId)?.serviceBatch;
        return json(pairServiceBatches(bases.map((job, index) => batch(job, baseRefs[index]!.nodeId)), batch(head!, headRef.nodeId)));
      }
      if (request.method === "POST" && path === "/v1/assurance/proofs") return json(publicProofJob(await input.jobs.submit(await request.json() as AssuranceProofJobRequest), request), 202);
      const match = /^\/v1\/assurance\/proofs\/([a-f0-9]{64})(?:\/(cancel))?$/u.exec(path);
      if (match && request.method === "GET" && !match[2]) return json(publicProofJob(await input.jobs.get(match[1]!), request));
      if (match && request.method === "POST" && match[2] === "cancel") return json(publicProofJob(await input.jobs.cancel(match[1]!), request));
      return new Response("Not found", { status: 404 });
    } catch (error) {
      if (error instanceof Error && error.name === "EvidenceViewRequiredError") return json({error: error.message}, 406);
      if(error instanceof Error&&error.name==="FrontierObserverExpired")return json({error:"FrontierObserverExpired"},410);
      if (path.startsWith("/v1/assurance/surfaces/") && error && typeof error === "object") {
        const failure = error as { code?: unknown; details?: unknown };
        const code = typeof failure.code === "string" ? failure.code : null;
        const resourceFailure = workerResourceFailure(code);
        if (resourceFailure) return json(resourceFailure, resourceFailure.status);
        if (code === "BROWSER_SURFACE_UNAVAILABLE" || code === "GATEWAY_ENDPOINT_UNAVAILABLE" || code?.startsWith("SERVICE_LAUNCH_") && code.endsWith("_FAILED"))
          return json({ error: "Repository surface launch is unavailable.", code,
            ...(failure.details && typeof failure.details === "object" && !Array.isArray(failure.details) ? { details: failure.details } : {}) }, 503);
      }
      if (error instanceof Error && ["ControlPlaneTransportError", "TimeoutError"].includes(error.name)) {
        return json({ error: "Proof execution service is temporarily unavailable." }, 503);
      }
      return json({ error: error instanceof Error ? error.message : "Invalid assurance spine request." }, 400);
    }
  };
}

/** Storage locators stay private. Old clients must explicitly negotiate this
 * representation rather than mistake absent inline evidence for no evidence. */
function publicProofJob(job: AssuranceProofJob, request: Request): AssuranceProofJob {
  if (!job.result) return job;
  if (job.result.evidenceView === "references-v1" && request.headers.get("x-assurance-evidence-view") !== "references-v1") throw Object.assign(new Error("This proof requires evidence reference delivery version 1."), {name: "EvidenceViewRequiredError"});
  return {...job, result: {...job.result, ...(job.result.nodes ? {nodes: job.result.nodes.map(({retainedEvidence: _private, ...node}) => node)} : {})}};
}

/** Digests below refer to the full retained artifacts, never these projected bytes. */
export function topologyResponse(result: AssuranceSpineAnalysisResult) {
  return {
    schemaVersion: result.schemaVersion, kind: result.kind, responseView: "topology" as const,
    requestId: result.requestId, repositoryId: result.repositoryId, revision: result.revision,
    ...(result.compilerWriterDelivery ? {compilerWriterDelivery:result.compilerWriterDelivery} : {}),
    ...(result.reachPlan ? { reachPlan: result.reachPlan } : {}),
    analysisRef: { digest: result.digest, graphDigest: result.graphDigest, representation: "full" as const },
    graph: {
      graphId: result.graph.graphId, sourceCoordinate: result.graph.sourceCoordinate,
      // `location` (path + line span) lets a consumer derive the exact
      // source refs a change reaches — e.g. which HTTP routes — from the cone
      // instead of a local symbol walk. Omitted for nodes without a source
      // location (resource/external nodes).
      nodes: result.graph.nodes.map(({ id, kind, name, owner, evidencePaths, location }) => ({ id, kind, name, owner, evidencePaths, ...(location ? { location } : {}) })),
      edges: result.graph.edges.map(({ from, to, kind, evidencePath }) => ({ from, to, kind, evidencePath })),
      // The impact cone Resolve already computed over this bounded graph. A
      // consumer uses these node-id sets as the certified blast radius instead
      // of re-deriving one from the flattened node/edge list. Projected bytes:
      // the analysisRef digests still bind the full retained graph.
      rootNodeIds: result.graph.rootNodeIds, priorityRootNodeIds: result.graph.priorityRootNodeIds,
      upstreamNodeIds: result.graph.upstreamNodeIds, downstreamNodeIds: result.graph.downstreamNodeIds,
      impactedNodeIds: result.graph.impactedNodeIds,
      // Open-world gaps on the cone, blocking flag preserved so a consumer can
      // separate a hard barrier from an informational qualification.
      uncertainties: result.graph.uncertainties.map(({ id, kind, blocking, nodeId, evidencePath, reason }) => ({ id, kind, blocking, nodeId, evidencePath, reason })),
    },
    obligations: result.obligations.map(({ id, observationDigest }) => ({ id, ...(observationDigest ? { observationDigest } : {}) })), certificationFailure: result.certificationFailure,
    causalAssurance: result.causalAssurance,
    dischargedUncertainties: (result.graph.dischargedUncertainties ?? []).map(({ id, by }) => {
      const gap = result.graph.uncertainties.find(item => item.id === id)!;
      return { id, by, kind: gap.kind, reason: gap.reason, nodeId: gap.nodeId, evidencePath: gap.evidencePath };
    }),
  };
}

/** Durable frontier certification is the causal grade's top tier. */
export function analysisCertification(result: Pick<AssuranceSpineAnalysisResult, "causalAssurance">): "certified" | "incomplete" {
  // Analyses retained before causal grading carry no grade; they must be re-run, not guessed.
  if (!result.causalAssurance) throw new Error("Retained analysis predates causal grading; submit a fresh analysis.");
  return result.causalAssurance.grade === "certified" ? "certified" : "incomplete";
}

function json(value: unknown, status = 200): Response { return Response.json(value, { status, headers: { "cache-control": "no-store" } }); }

/** Shared admission normalization for synchronous and durable analysis work. */
export function normalizeAssuranceSpineAnalysisRequest(value:AssuranceSpineAnalysisRequest):AssuranceSpineAnalysisRequest {
  validateRequest(value);
  return {...value,purpose:value.purpose??"impact",rootPaths:normalizePaths(value.rootPaths??[]),rootAnchors:normalizeAnchors(value.rootAnchors??[])};
}

function validateRequest(value: AssuranceSpineAnalysisRequest): void {
  if (value.schemaVersion !== 1) throw new Error("Unsupported assurance spine request version.");
  if(value.executionDeadline!==undefined&&(value.purpose!=='proof'||value.attemptLease!==undefined||typeof value.executionDeadline!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value.executionDeadline)||!Number.isFinite(Date.parse(value.executionDeadline))||new Date(value.executionDeadline).toISOString()!==value.executionDeadline))throw Error('Operator proof analysis requires an exact absolute deadline and no paid lease.');
  for (const [name, item] of Object.entries({ requestId: value.requestId, tenantId: value.tenantId, repositoryId: value.repositoryId, revision: value.revision, sourceAccessRef: value.sourceAccessRef })) {
    if (typeof item !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(item)) throw new Error(`Assurance spine ${name} is invalid.`);
  }
  if (value.scope !== "global" && value.scope !== "bounded-cone") throw new Error("Assurance spine scope is invalid.");
  if (value.purpose !== undefined && value.purpose !== "impact" && value.purpose !== "proof") throw new Error("Assurance spine purpose is invalid.");
  if(value.acquisitionPhase!==undefined&&(value.purpose!=="proof"||value.scope!=="bounded-cone"||!["pre-execution","post-execution"].includes(value.acquisitionPhase)))throw Error("Acquisition phase requires a bounded proof query.");
  if(value.ownerDeclaredExecution!==undefined){
    const owner=value.ownerDeclaredExecution;
    if(value.purpose!=="proof"||value.scope!=="bounded-cone"||!owner||typeof owner!=="object"||Object.keys(owner).join(",")!=="entryPath"
      ||typeof owner.entryPath!=="string"||normalizePaths([owner.entryPath])[0]!==owner.entryPath
      ||!/(?:^|\/)Dockerfile(?:\.[A-Za-z0-9_.-]+)?$/u.test(owner.entryPath)||!(value.rootPaths??[]).includes(owner.entryPath))
      throw Error("Owner-declared proof entry must name its exact committed Dockerfile root.");
  }
  if(value.proofJobId!==undefined||value.proofAnalysisDigest!==undefined){
    if(value.acquisitionPhase!=="post-execution"||typeof value.proofJobId!=="string"||!/^[a-f0-9]{64}$/u.test(value.proofJobId)||typeof value.proofAnalysisDigest!=="string"||!/^sha256:[a-f0-9]{64}$/u.test(value.proofAnalysisDigest))throw Error('Post-execution proof identity is invalid.');
  }else if(value.acquisitionPhase==="post-execution")throw Error('Post-execution analysis requires the completed proof job and its authorizing analysis.');
  if(value.staticEnrichment!==undefined&&(value.staticEnrichment!==true||value.acquisitionPhase!=="post-execution"||value.proofJobId===undefined))throw Error('Static enrichment is a post-execution proof job only.');
  if (value.controlledBoundaries !== undefined) {
    const controls = value.controlledBoundaries;
    if (value.purpose !== "proof" || !controls || !Array.isArray(controls.sourcePaths) || !Array.isArray(controls.operations) || !controls.sourcePaths.length || !controls.operations.length || controls.sourcePaths.length > 16 || controls.operations.length > 64 || controls.sourcePaths.some(path => typeof path !== "string" || normalizePaths([path])[0] !== path) || controls.operations.some(operation => typeof operation !== "string" || !/^[A-Za-z0-9_.:-]{1,512}$/u.test(operation))) throw new Error("Controlled proof boundaries are invalid.");
  }
  if (value.moduleWorldCuts !== undefined) {
    const cuts = value.moduleWorldCuts;
    if (value.purpose !== "proof" || !Array.isArray(cuts) || !cuts.length || cuts.length > 64 || cuts.some(cut => !cut || typeof cut !== "object" || Object.keys(cut).sort().join(",") !== "exportName,importer,language,specifier"
      || !["php", "python", "ruby"].includes(cut.language) || typeof cut.importer !== "string" || normalizePaths([cut.importer])[0] !== cut.importer || typeof cut.specifier !== "string" || !cut.specifier || cut.specifier.length > 512 || /[\0-\x1f]/u.test(cut.specifier)
      || typeof cut.exportName !== "string" || !/^[A-Za-z_$][\w$]*(?:(?:::|[.:])[A-Za-z_$][\w$]*){0,7}$/u.test(cut.exportName))) throw new Error("Module world cuts are invalid.");
  }
  const bindings = value.controlledBoundaries?.bindings;
  if (bindings !== undefined && (!Array.isArray(bindings) || !bindings.length || bindings.length > 64 || bindings.some(binding => !binding || typeof binding !== "object"
    || ["nodeId", "importerPath", "moduleSpecifier", "exportName", "controlId", "sourceDigest"].some(key => typeof (binding as unknown as Record<string, unknown>)[key] !== "string")
    || !binding.nodeId || !binding.controlId || !binding.moduleSpecifier || binding.moduleSpecifier.includes("\0") || normalizePaths([binding.importerPath])[0] !== binding.importerPath
    || !/^(?:default|[A-Za-z_$][\w$]*)$/u.test(binding.exportName) || !/^sha256:[a-f0-9]{64}$/u.test(binding.sourceDigest)))) throw new Error("Controlled proof binding provenance is invalid.");
  normalizePaths(value.rootPaths ?? []); normalizeAnchors(value.rootAnchors ?? []);
}

function applyControlledProofBoundaries(graph: NerveGraph, controls: { sourcePaths: string[]; operations: string[]; bindings?: Array<{ nodeId: string; importerPath: string; moduleSpecifier: string; exportName: string; controlId: string; sourceDigest: string }> }): void {
  const paths = new Set(controls.sourcePaths), operations = new Set(controls.operations.map(normalizeOperation));
  const roots = new Set(graph.priorityRootNodeIds);
  const direct = new Set(graph.edges.filter(edge => edge.kind === "calls" && roots.has(edge.from) && paths.has(edge.evidencePath)).map(edge => edge.to));
  if (!direct.size) throw new Error("Controlled proof boundary has no direct source operation in the execution cone.");
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  let matched = 0;
  const discharged = new Map((graph.dischargedUncertainties ?? []).map(item => [item.id, item]));
  graph.uncertainties = graph.uncertainties.map(gap => {
    const node = gap.nodeId ? nodes.get(gap.nodeId) : undefined;
    const operation = node ? normalizeOperation(node.name) : "";
    if ((gap.kind === "external-visibility" || gap.kind === "resource-authority") && gap.nodeId && direct.has(gap.nodeId) && operations.has(operation)) {
      matched++;
      if (gap.blocking) discharged.set(gap.id, { id: gap.id, by: "controlled-boundary" });
      return { ...gap, blocking: false };
    }
    // A source-contract gap on the invoked export is discharged only by the
    // subsequent Worlds result, which must execute this exact revision.
    if (gap.kind === "analysis-incomplete" && gap.nodeId && roots.has(gap.nodeId)) {
      if (gap.blocking) discharged.set(gap.id, { id: gap.id, by: "executed-root" });
      return { ...gap, blocking: false };
    }
    return gap;
  });
  if (!matched) throw new Error("Controlled proof operations do not match the execution cone.");
  // Record every downgrade in the signed graph so it is listed, never silent.
  if (discharged.size) graph.dischargedUncertainties = [...discharged.values()].sort((left, right) => left.id.localeCompare(right.id));
  graph.certifiable = !graph.uncertainties.some(gap => gap.blocking);
  graph.graphId = deriveNerveGraphId(graph);
}

function normalizeOperation(value: string): string {
  const rpc = /(?:^|:)rpc:([^#@]+)/u.exec(value)?.[1] ?? value;
  return rpc.replace(/#(?:request|response|error)$/u, "").replace(/\.(?:query|mutation|mutate|request)$/u, "");
}

function normalizePaths(paths: string[]): string[] {
  if (!Array.isArray(paths) || paths.length > 128) throw new Error("Assurance spine root paths are invalid.");
  const output = [...new Set(paths.map(path => path.replace(/\\/gu, "/").replace(/^\.\//u, "").trim()))].sort();
  if (output.some(path => !path || path.startsWith("/") || path.split("/").includes("..") || path.includes("\0"))) throw new Error("Assurance spine root paths must be repository-relative.");
  return output;
}

function normalizeAnchors(anchors: Array<{ path: string; symbol: string }>): Array<{ path: string; symbol: string }> {
  if (!Array.isArray(anchors) || anchors.length > 128) throw new Error("Assurance spine root anchors are invalid.");
  const values = anchors.map(anchor => ({ path: normalizePaths([anchor.path])[0]!, symbol: anchor.symbol?.trim() ?? "" }));
  if (values.some(anchor => !anchor.symbol || anchor.symbol.length > 512 || /[\0\r\n]/u.test(anchor.symbol))) throw new Error("Assurance spine anchor symbol is invalid.");
  return values.sort((left, right) => left.path.localeCompare(right.path) || (left.symbol ?? "").localeCompare(right.symbol ?? ""));
}

function digest(value: unknown): string { return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`; }

/** The lock file nearest above a repository file (its own directory first), or null. A lock that resolves outside the repository is not read. */
function governingLock(root: string, file: string, name: string): string | null {
  const directories = file.split("/").slice(0, -1);
  for (let depth = directories.length; depth >= 0; depth -= 1) {
    let real: string;
    try { real = realpathSync(resolvePath(root, ...directories.slice(0, depth), name)); } catch { continue; }
    const local = relative(realpathSync(root), real);
    if (!local || isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)) return null;
    return readFileSync(real, "utf8");
  }
  return null;
}
