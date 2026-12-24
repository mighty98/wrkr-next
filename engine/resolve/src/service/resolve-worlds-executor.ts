import {verifyHttpSourceSet} from './http-source-set-verification.js';
import { verifyProcessBatchExecution } from "./process-batch-verification.js";
import { verifyDeviceReceipt } from "./device-receipt-verification.js";
import { verifyBrowserReceipt } from "./browser-receipt-verification.js";
import {markAnalysisPreparationFailure} from './analysis-work-failure.js';
import {verifyOwnedServiceStateReceipt} from './owned-service-state-receipt.js';
import {admitNetworkWorldIntent,verifyNetworkWorldResult} from './network-world-admission.js';
import {admitStorageWorldIntent,verifyStorageWorldResult} from './storage-world-admission.js';
import {verifyComposedWorldResult} from './composed-world-verification.js';
import {validateGoEvaluationDemandDescriptors} from "@thewrkr/worlds/go-evaluation-demand";
import {isGoNativeCompilerEvidence,verifyGoNativeCompilerEvidence,verifyGoNativeCompilerOutput,verifyGoCompilerEvidence} from "../evidence/go-native-compiler-authority.js";
import {assuranceDigest,canonicalAssuranceJson} from "@thewrkr/worlds";
import {verifyStaticCoordinateCatalog} from "../evidence/go-historical-coordinates.js";
import {readStaticCompilerBaseline,type StaticCompilerBaseline} from "./go-static-compiler-baseline.js";
import { verifyAssuranceProofIntent } from "@thewrkr/worlds";
import type { AssuranceEvidenceStore, RetainedEvidenceObject } from "./assurance-evidence-store.js";
import { createHash } from "node:crypto";
import { readAdapterEvidence, type AdapterEvidenceReference } from "@thewrkr/worlds/adapter-evidence";
import { readCompilerEvidenceSupplement } from "@thewrkr/worlds/compiler-supplement-transport";
import { validateCompilerSupplementOrClosureManifest } from "@thewrkr/worlds/compiler-evidence-closure";
import { createCompilerSupplementBaselineValidator } from "@thewrkr/worlds/compiler-evidence-supplement";
import { CompilerSupplementIndexWriteError, type RetainedCompilerSupplements } from "./compiler-supplement-store.js";
import { verifyGoCompilerCallEvidence } from "../evidence/go-compiler-calls.js";
import { materializeGoCompilerProjectionPages } from "../evidence/go-compiler-projection-pages.js";
import { parseInvocationPlan } from "@thewrkr/worlds/invocation-plan";
import { temporalControlDigest } from "@thewrkr/worlds/temporal-control";
import { verifyTemporalControlObservation, TemporalObservationUnprovenError, type TemporalControlContext } from "../simulation/temporal-control-observation.js";
import { compileNerveWorldsObservationClosure, type NerveWorldsClosure } from "../runtime/nerve-worlds-closure.js";
import { nerveGraphDigest, type NerveGraphReceipt } from "../runtime/nerve-graph.js";
import type { AssuranceSpineAnalysisResult } from "./assurance-spine.js";
import type { AssuranceProofExecutor, AssuranceProofJobRequest, AssuranceProofResult, AssuranceProofNodeResult } from "./assurance-spine-jobs.js";
import {verifyNativeEntryObservation,anchorNativeEntryObservation} from './native-entry-verification.js';
import { anchorProcessWorld, verifyOwnerContainerDeliveryExecution, verifyProcessWorldExecution } from "./process-world-verification.js";
import {verifyOwnerContainerHttpExecution} from './owner-container-http-verification.js';
import { admitModuleWorldIntent, anchorModuleWorld, moduleWorldNodeInput, verifyModuleCutDischarge, verifyModuleWorldExecution, type ModuleCutWorld } from "./module-world-verification.js";

/** A module world under an analysis that discharged module cuts must have run exactly them. */
function dischargedModuleWorld<World extends ModuleCutWorld>(cuts: Parameters<typeof verifyModuleCutDischarge>[0] | undefined, world: World): World {
  if (cuts) verifyModuleCutDischarge(cuts, world);
  return world;
}
import { admitServiceWorldIntent, anchorServiceWorld, serviceRequestCount, verifyServiceBatchExecution, verifyServiceWorldExecution } from "./service-world-verification.js";
import { anchorServiceSourceObservation, verifyServiceSourceObservation } from "./service-source-observation.js";
import { anchorModuleTier, verifyModuleTierExecution } from "./module-tier-verification.js";

export type StaticAcquisitionRequest=Omit<AssuranceProofJobRequest,'sourceAuthority'>&{sourceAuthority?:AssuranceProofJobRequest['sourceAuthority'];executionDeadline?:string;fundingMode?:'paid'|'operator'};
export type PrerequisiteAcquisitionRequest=Omit<AssuranceProofJobRequest,'schemaVersion'|'analysisDigest'|'sourceAuthority'>&{schemaVersion:2;sourceAccessRef:string;sourceAuthority?:AssuranceProofJobRequest['sourceAuthority']};
export type EvidenceAcquisitionRequest=AssuranceProofJobRequest|StaticAcquisitionRequest|PrerequisiteAcquisitionRequest;

export interface AssuranceAnalysisStore {
  get(digest: string, reusable?: AssuranceSpineAnalysisResult): Promise<AssuranceSpineAnalysisResult | null>;
  put(result: AssuranceSpineAnalysisResult): Promise<void>;
}
type WorldsAnalysisIdentity = Pick<AssuranceSpineAnalysisResult, "digest" | "repositoryId" | "revision" | "graphDigest">;

export interface WorldsExecutionPort {
  execute(input: { request: AssuranceProofJobRequest; analysis: WorldsAnalysisIdentity; closure: NerveWorldsClosure; obligationIds: string[]; signal: AbortSignal }): Promise<AssuranceProofResult>;
}

/** The proof authority between Resolve and Worlds. It verifies that a
 * requested proof is a subset of the exact retained analysis; QA cannot mint
 * a closure or broaden its obligation set by editing JSON. */
export class ResolveWorldsExecutor implements AssuranceProofExecutor {
  readonly #analyses: AssuranceAnalysisStore;
  readonly #key: Uint8Array;
  readonly #worlds: WorldsExecutionPort;
  constructor(input: { analyses: AssuranceAnalysisStore; receiptKey: Uint8Array; worlds: WorldsExecutionPort }) { this.#analyses = input.analyses; this.#key = input.receiptKey; this.#worlds = input.worlds; }
  async execute(request: AssuranceProofJobRequest, signal: AbortSignal): Promise<AssuranceProofResult> {
    // Preparation owns the full retained graph. Only its verified identity and
    // compiled closure cross the potentially long external execution wait.
    const { networkWorlds, storageWorlds, ...prepared } = await this.prepare(request, signal);
    const executed = await this.#worlds.execute(prepared);
    const result = await this.anchorWorlds(request, executed);
    // A verified network cut names the Nerve resources of its authority; only
    // those can be discharged by it.
    for (const node of result.nodes ?? []) for (const cut of node.networkWorld?.cuts ?? []) cut.nerveNodeIds = networkWorlds.get(node.nodeId)?.nerveNodeIds.get(cut.candidateId) ?? [];
    // A storage cut binds only the Nerve nodes its admission matched (none today).
    for (const node of result.nodes ?? []) for (const cut of node.storageWorld?.cuts ?? []) cut.nerveNodeIds = storageWorlds.get(node.nodeId)?.nerveNodeIds.get(cut.candidateId) ?? [];
    if (!Array.isArray(result.proofNodeIds) || new Set(result.proofNodeIds).size !== result.proofNodeIds.length || result.proofNodeIds.some(id => !request.proofNodeIds.includes(id))) throw new Error("Worlds result covers proof nodes outside the submitted plan.");
    if (result.status === "passed" && result.proofNodeIds.length !== request.proofNodeIds.length) throw new Error("Worlds passed without covering every submitted proof node.");
    return result;
  }
  /** Process- and module-world cuts must match the source this analysis read, at the same bytes. */
  private async anchorWorlds(request: AssuranceProofJobRequest, result: AssuranceProofResult): Promise<AssuranceProofResult> {
    if (!result.nodes?.some(node => node.processWorld || node.moduleWorld || node.moduleTier || node.serviceWorld || node.serviceSourceObservation || node.ownerHttpEntryDigest || node.nativeEntryObservation)) {
      const analysis = await this.#analyses.get(request.analysisDigest);
      if (analysis?.moduleWorldCuts && result.status !== "blocked") throw new Error("The analysis discharged module cuts that no verified module world ran.");
      return result;
    }
    const analysis = await this.#analyses.get(request.analysisDigest);
    if (!analysis || analysis.digest !== request.analysisDigest) throw new Error("World anchors need the retained analysis.");
    const files = new Map(analysis.graph.fileReceipts.map(receipt => [receipt.path, receipt.sha256] as const));
    const ownerNode=(request.proofIntent as {nodes?:Array<{id?:string;input?:{ownerHttp?:unknown;sourcePath?:unknown}}>})?.nodes?.find(node=>node.input?.ownerHttp!==undefined);
    return { ...result, nodes: result.nodes.map(node => ({ ...node,
      ...(node.ownerHttpEntryDigest ? (()=>{
        const entry=ownerNode?.id===node.nodeId?ownerNode.input?.sourcePath:undefined;
        const sourceDigest=typeof entry==='string'?files.get(entry):undefined;
        if(!sourceDigest||`sha256:${sourceDigest.replace(/^sha256:/u,'')}`!==node.ownerHttpEntryDigest)throw new Error('Owner HTTP Dockerfile differs from retained analysis source bytes.');
        return {ownerHttpEntryDigest:node.ownerHttpEntryDigest};
      })() : {}),
      ...(node.processWorld ? { processWorld: (()=>{
        const verified=anchorProcessWorld(node.processWorld, files);
        if(verified.ownerEntryDigest){
          const sourceDigest=files.get(verified.entryPath);
          if(!sourceDigest||`sha256:${sourceDigest.replace(/^sha256:/u,"")}`!==verified.ownerEntryDigest)
            throw new Error("Owner Dockerfile execution differs from the retained analysis source bytes.");
        }
        return verified;
      })() } : {}),
      ...(node.serviceWorld ? { serviceWorld: anchorServiceWorld(node.serviceWorld, files) } : {}),
      ...(node.serviceSourceObservation ? { serviceSourceObservation: anchorServiceSourceObservation(node.serviceSourceObservation, files) } : {}),
      ...(node.nativeEntryObservation ? {nativeEntryObservation:anchorNativeEntryObservation(node.nativeEntryObservation,files)} : {}),
      ...(node.moduleTier ? { moduleTier: dischargedModuleWorld(analysis.moduleWorldCuts, anchorModuleTier(node.moduleTier, files)) } : {}),
      ...(node.moduleWorld ? { moduleWorld: dischargedModuleWorld(analysis.moduleWorldCuts, anchorModuleWorld(node.moduleWorld, analysis.graph)) } : {}) })) };
  }
  private async prepare(request: AssuranceProofJobRequest, signal: AbortSignal): Promise<Parameters<WorldsExecutionPort["execute"]>[0] & { networkWorlds: ReturnType<typeof admitNetworkWorldIntent>; storageWorlds: ReturnType<typeof admitStorageWorldIntent> }> {
    if((request.proofIntent as {kind?:unknown})?.kind!=="qa-proof-intent")throw new Error("Evidence acquisition cannot satisfy a proof request.");
    const analysis = await this.#analyses.get(request.analysisDigest);
    if (!analysis || analysis.digest !== request.analysisDigest || analysis.repositoryId !== request.repositoryId || analysis.revision !== request.revision) throw new Error("Proof request does not name a retained analysis for this repository revision.");
    const ownerNodes=(request.proofIntent as {nodes?:Array<{driverId?:unknown;input?:{ownerDelivery?:unknown;ownerHttp?:unknown;scriptPath?:unknown;sourcePath?:unknown}}>})?.nodes?.filter(node=>node.input?.ownerDelivery!==undefined||node.input?.ownerHttp!==undefined)??[];
    if(ownerNodes.length&&(
      ownerNodes.length!==1||!((ownerNodes[0]?.driverId==="repository-runtime"&&typeof ownerNodes[0]?.input?.scriptPath==='string')||(ownerNodes[0]?.driverId==='http-service'&&typeof ownerNodes[0]?.input?.sourcePath==='string'))
      ||!analysis.graph.uncertainties.some(gap=>gap.kind==="owner-container-causality-unproven"&&gap.evidencePath===(ownerNodes[0]?.driverId==='http-service'?ownerNodes[0]?.input?.sourcePath:ownerNodes[0]?.input?.scriptPath))
      ||analysis.causalAssurance.grade==="certified"))throw new Error("Owner container proof lacks the retained partial-causality analysis for its Dockerfile entry.");
    if (nerveGraphDigest(analysis.graph) !== analysis.graphDigest || analysis.receipt.graphSha256 !== analysis.graphDigest) throw new Error("Retained analysis graph receipt is invalid.");
    verifyControlledBoundaryBindings(analysis, request.proofIntent);
    if (analysis.graph.controlledExecution) {
      verifyControlledBoundaryBindings({controlledBoundaryBindings: analysis.graph.controlledExecution.bindings}, request.proofIntent);
      const ids = new Set(analysis.graph.controlledExecution.bindings.map(binding => binding.nodeId));
      const nodes = (request.proofIntent as {nodes?: Array<{id:string;role:string;driverId:string}>})?.nodes;
      if (!nodes || nodes.filter(node => node.role === "trigger").length !== 1 || nodes.some(node => node.role === "trigger" && (!ids.has(node.id) || node.driverId !== "controlled-module-world"))) throw new Error("Controlled execution projection does not cover these invocation roots.");
    }
    const networkWorlds = admitNetworkWorldIntent(request.proofIntent, { revision: request.revision, graph: analysis.graph });
    admitServiceWorldIntent(request.proofIntent);
    const storageWorlds = admitStorageWorldIntent(request.proofIntent, { revision: request.revision, graph: analysis.graph });
    admitModuleWorldIntent(request.proofIntent, analysis.graph);
    const allowed = new Set(analysis.obligations.map(item => item.id));
    if (request.obligationIds.some(id => !allowed.has(id))) throw new Error("Proof request contains an obligation outside the retained Nerve closure.");
    const closure = compileNerveWorldsObservationClosure({ graph: analysis.graph, receipt: analysis.receipt as NerveGraphReceipt, key: this.#key });
    const { digest, repositoryId, revision, graphDigest } = analysis;
    return { request, analysis: { digest, repositoryId, revision, graphDigest }, closure, obligationIds: [...new Set(request.obligationIds)].sort(), signal, networkWorlds, storageWorlds };
  }
}

/** Analysis of a simulated import is valid only for the exact execution edge.
 * A caller cannot analyze one binding and submit another (or an unbound node). */
export function verifyControlledBoundaryBindings(analysis: Pick<AssuranceSpineAnalysisResult, "controlledBoundaryBindings">, intent: unknown): void {
  if (!analysis.controlledBoundaryBindings) return;
  const nodes = (intent as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes)) throw new Error("Controlled proof intent lacks nodes.");
  const actual: unknown[] = [];
  for (const node of nodes) {
    if (node?.driverId !== "controlled-module-world") continue;
    if (typeof node.id !== "string" || !Array.isArray(node.input?.boundaryBindings)) throw new Error("Controlled proof intent lacks bindings.");
    for (const binding of node.input.boundaryBindings) {
      if (!binding || typeof binding !== "object" || Object.keys(binding).some(key => !["importerPath", "moduleSpecifier", "exportName", "controlId", "sourceDigest"].includes(key))) throw new Error("Controlled proof binding is invalid.");
      actual.push({ ...binding, nodeId: node.id });
    }
  }
  const canonical = (values: unknown[]) => values.map(value => JSON.stringify(stableReceipt(value))).sort();
  if (JSON.stringify(canonical(actual)) !== JSON.stringify(canonical(analysis.controlledBoundaryBindings))) throw new Error("Proof bindings differ from the retained analysis.");
}

export class MemoryAssuranceAnalysisStore implements AssuranceAnalysisStore {
  readonly #entries = new Map<string, AssuranceSpineAnalysisResult>();
  async get(digest: string): Promise<AssuranceSpineAnalysisResult | null> { return structuredClone(this.#entries.get(digest) ?? null); }
  async put(result: AssuranceSpineAnalysisResult): Promise<void> { this.#entries.set(result.digest, structuredClone(result)); }
}


/** Production transport: Resolve submits only the retained signed analysis and
 * causal closure to Worlds's private daemon. The daemon owns source
 * materialization, world creation, execution, sealing, and teardown. */

export class WorldsDaemonExecutionPort implements WorldsExecutionPort {
  readonly #client: { assuranceProof(input: unknown, signal?: AbortSignal): Promise<unknown>; assuranceEvidenceAcquisition?(input:unknown,signal?:AbortSignal):Promise<unknown>; assuranceEvidenceAcquisitionAsync?(input:unknown,signal?:AbortSignal):Promise<unknown>; assuranceEvidenceAcquisitionCancel?(input:{requestId:string;tenantId:string;repositoryId:string},signal?:AbortSignal):Promise<unknown>; assuranceEvidence?(digest: string, signal?: AbortSignal, maxBytes?: number): Promise<unknown> };
  constructor(client: { assuranceProof(input: unknown, signal?: AbortSignal): Promise<unknown>; assuranceEvidenceAcquisition?(input:unknown,signal?:AbortSignal):Promise<unknown>; assuranceEvidenceAcquisitionAsync?(input:unknown,signal?:AbortSignal):Promise<unknown>; assuranceEvidenceAcquisitionCancel?(input:{requestId:string;tenantId:string;repositoryId:string},signal?:AbortSignal):Promise<unknown>; assuranceEvidence?(digest: string, signal?: AbortSignal, maxBytes?: number): Promise<unknown> }, readonly retainCompilerEvidence?: (request: EvidenceAcquisitionRequest, evidence: unknown, digest: string, traceIds: readonly string[], baseline?:{nodeReceiptDigest:string;nodeReceipt:unknown;objects:RetainedEvidenceObject[];sealedTransportDigest?:string}, signal?:AbortSignal) => Promise<void>, readonly evidenceStore?: AssuranceEvidenceStore, readonly retainCompilerSupplements?: (request: EvidenceAcquisitionRequest, evidence: RetainedCompilerSupplements, signal: AbortSignal) => Promise<void>, readonly retainPythonAttributeObservation?: (request: EvidenceAcquisitionRequest, evidence: unknown, digest: string, baseline:{nodeReceiptDigest:string;nodeReceipt:unknown;objects:RetainedEvidenceObject[]}) => Promise<void>, readonly retainPythonRegistryObservation?: (request: EvidenceAcquisitionRequest, evidence: unknown, digest: string, baseline:{nodeReceiptDigest:string;nodeReceipt:unknown;objects:RetainedEvidenceObject[]}) => Promise<void>, readonly retainBuildMembership?: (request: EvidenceAcquisitionRequest, evidence: unknown, digest: string, baseline:{nodeReceiptDigest:string;nodeReceipt:unknown;objects:RetainedEvidenceObject[]}) => Promise<void>) { this.#client = client; }
  async execute(input: { request: AssuranceProofJobRequest; analysis: WorldsAnalysisIdentity; closure: NerveWorldsClosure; obligationIds: string[]; signal: AbortSignal }): Promise<AssuranceProofResult> {
    if (input.signal.aborted) throw new Error("Worlds execution was cancelled before submission.");
    if((input.request.proofIntent as {kind?:unknown})?.kind!=="qa-proof-intent")throw new Error("Evidence acquisition requires its dedicated operation.");
    const value = await this.#client.assuranceProof({ request: input.request, analysis: { digest: input.analysis.digest, repositoryId: input.analysis.repositoryId, revision: input.analysis.revision, graphDigest: input.analysis.graphDigest }, closure: input.closure.plan, obligationIds: input.obligationIds }, input.signal);
    return this.verifyResult(value, input.request, input.signal);
  }

  async acquireEvidence(input:{request:StaticAcquisitionRequest;analysis:AssuranceSpineAnalysisResult;closure:NerveWorldsClosure;obligationIds:string[];signal:AbortSignal}){
    input.signal.throwIfAborted();
    if(!this.#client.assuranceEvidenceAcquisition||(input.request.proofIntent as {kind?:unknown})?.kind!=="qa-evidence-acquisition-intent")throw new Error("Dedicated evidence acquisition is unavailable.");
    verifyAssuranceProofIntent(input.request.proofIntent,input.request);
    if(input.analysis.digest!==input.request.analysisDigest||input.analysis.repositoryId!==input.request.repositoryId||input.analysis.revision!==input.request.revision||nerveGraphDigest(input.analysis.graph)!==input.analysis.graphDigest||input.analysis.receipt.graphSha256!==input.analysis.graphDigest||JSON.stringify(input.request.obligationIds)!==JSON.stringify(input.obligationIds)||input.obligationIds.some(id=>!input.analysis.obligations.some(obligation=>obligation.id===id)))throw new Error("Evidence acquisition differs from its retained analysis.");
    const value=await this.#client.assuranceEvidenceAcquisition({request:input.request,analysis:{digest:input.analysis.digest,repositoryId:input.analysis.repositoryId,revision:input.analysis.revision,graphDigest:input.analysis.graphDigest},closure:input.closure.plan,obligationIds:input.obligationIds},input.signal);
    return this.verifyAcquisitionResult(value,input.request,input.signal);
  }

  /** Static frontier submission never waits for a cold build. A running admission
   * is not evidence: only later reconciliation can produce a verified result. */
  async submitEvidence(input:{request:StaticAcquisitionRequest;analysis:AssuranceSpineAnalysisResult;closure:NerveWorldsClosure;obligationIds:string[];signal:AbortSignal}){
    input.signal.throwIfAborted();
    if(!this.#client.assuranceEvidenceAcquisitionAsync||(input.request.proofIntent as {kind?:unknown})?.kind!=="qa-evidence-acquisition-intent")throw Error('Durable evidence acquisition is unavailable.');
    verifyAssuranceProofIntent(input.request.proofIntent,input.request);
    if(input.analysis.digest!==input.request.analysisDigest||input.analysis.repositoryId!==input.request.repositoryId||input.analysis.revision!==input.request.revision||nerveGraphDigest(input.analysis.graph)!==input.analysis.graphDigest||input.analysis.receipt.graphSha256!==input.analysis.graphDigest||JSON.stringify(input.request.obligationIds)!==JSON.stringify(input.obligationIds)||input.obligationIds.some(id=>!input.analysis.obligations.some(obligation=>obligation.id===id)))throw Error('Evidence acquisition differs from its retained analysis.');
    const value=await this.#client.assuranceEvidenceAcquisitionAsync({request:input.request,analysis:{digest:input.analysis.digest,repositoryId:input.analysis.repositoryId,revision:input.analysis.revision,graphDigest:input.analysis.graphDigest},closure:input.closure.plan,obligationIds:input.obligationIds},input.signal);
    const admission=value as {kind?:unknown;version?:unknown;requestId?:unknown;status?:unknown;executionSettled?:unknown;result?:unknown};
    if(!admission||admission.kind!=='WorldsAssuranceAdmission'||admission.version!==1||admission.requestId!==input.request.requestId)throw Error('Worlds returned an invalid durable acquisition admission.');
    if(admission.status==='running'&&admission.executionSettled===false)return null;
    if(admission.status==='completed'&&admission.executionSettled===true&&admission.result)return this.verifyAcquisitionResult(admission.result,input.request,input.signal);
    throw Error('Worlds durable acquisition admission has no verifiable state.');
  }
  async cancelEvidence(request:StaticAcquisitionRequest,signal:AbortSignal){
    if(!this.#client.assuranceEvidenceAcquisitionCancel)throw Error('Worlds evidence cancellation is unavailable.');
    return this.#client.assuranceEvidenceAcquisitionCancel({requestId:request.requestId,tenantId:request.tenantId,repositoryId:request.repositoryId},signal);
  }

  async acquirePrerequisite(request:PrerequisiteAcquisitionRequest,signal:AbortSignal){
    signal.throwIfAborted();
    if(!this.#client.assuranceEvidenceAcquisition||request.schemaVersion!==2||'analysisDigest' in request||request.obligationIds.length)throw Error('Invalid static prerequisite request.');
    const intent=request.proofIntent as {schemaVersion?:number;kind?:string;acquisitionBasis?:unknown};
    if(intent?.schemaVersion!==2||intent.kind!=='qa-evidence-acquisition-intent')throw Error('Static prerequisite intent required.');
    verifyAssuranceProofIntent(request.proofIntent,request);
    const value=await this.#client.assuranceEvidenceAcquisition({request,prerequisite:intent.acquisitionBasis},signal);
    return this.verifyAcquisitionResult(value,request,signal);
  }

  async retainAcquisitionDerivedEvidence(request:EvidenceAcquisitionRequest,result:Omit<AssuranceProofResult,"status">&{purpose:"evidence-acquisition";proofSatisfied:false;operationStatus:AssuranceProofResult["status"]},signal:AbortSignal){
    if((request.proofIntent as {kind?:unknown})?.kind!=="qa-evidence-acquisition-intent"||result.purpose!=="evidence-acquisition"||result.proofSatisfied!==false)throw new Error("Evidence acquisition recovery purpose differs.");
    verifyAssuranceProofIntent(request.proofIntent,request);
    const {purpose,proofSatisfied,operationStatus,...retained}=result;
    const recovered=await this.retainDerivedEvidence(request,{...retained,status:operationStatus},signal);
    const {status,...updated}=recovered;
    return {...updated,purpose,proofSatisfied,operationStatus:status};
  }

  /** Retry only derived indexing from locally retained signed membership.
   * The completed execution is never dispatched again or relabeled failed. */
  async retainDerivedEvidence(request:EvidenceAcquisitionRequest,result:AssuranceProofResult,signal:AbortSignal):Promise<AssuranceProofResult>{
    if(!this.evidenceStore||!this.retainCompilerSupplements)return result;
    let changed=false;const nodes:AssuranceProofNodeResult[]=[];
    for(const node of result.nodes??[]){
      const retained=node.retainedEvidence?.compilerSupplements;
      if(!retained||retained.indexStatus!=="pending"){nodes.push(node);continue;}
      signal.throwIfAborted();
      const receipt=await this.evidenceStore.read(retained.nodeReceipt,1024*1024) as {source?:{repositoryId?:string;revision?:string};nodeId?:string;status?:string;adapterEvidenceDigest?:string;compilerSupplementRefs?:unknown;compilerSupplementBaseline?:unknown;traceIds?:unknown};
      if(retained.nodeReceipt.digest!==node.evidenceDigest||receipt.source?.repositoryId!==request.repositoryId||receipt.source.revision!==request.revision||receipt.nodeId!==node.nodeId||receipt.status!==node.status||receipt.adapterEvidenceDigest!==node.adapterEvidenceDigest||JSON.stringify(stableReceipt(receipt.compilerSupplementRefs))!==JSON.stringify(stableReceipt(retained.references))||JSON.stringify(receipt.traceIds??[])!==JSON.stringify(node.traceIds??[]))throw new Error("Pending compiler indexing lacks its exact sealed job membership.");
      if(receipt.compilerSupplementBaseline!==undefined){
        const members=new Map(retained.objects.map(object=>[object.digest,object]));
        const baseline=await readStaticCompilerBaseline(receipt.compilerSupplementBaseline,request,async(digest,readSignal)=>{readSignal.throwIfAborted();const object=members.get(digest);if(!object)throw new Error("Static baseline is outside retained membership.");return this.evidenceStore!.read(object,1024*1024);},signal);
        if(JSON.stringify(stableReceipt(baseline.reference))!==JSON.stringify(stableReceipt(retained.baselineReference))||JSON.stringify(baseline.traceIds)!==JSON.stringify(retained.traceIds))throw new Error("Pending static compiler baseline differs.");
      }else if(receipt.adapterEvidenceDigest!==retained.baselineReference.adapterEvidenceDigest||JSON.stringify(retained.traceIds)!==JSON.stringify(node.traceIds??[]))throw new Error("Pending compiler baseline differs.");
      const {nodeReceipt:_receipt,indexStatus:_status,...input}=retained;
      try{await this.retainCompilerSupplements(request,input,signal);nodes.push({...node,retainedEvidence:{...node.retainedEvidence!,compilerSupplements:{...retained,indexStatus:"retained"}}});changed=true;}
      catch(error){signal.throwIfAborted();if(!(error instanceof CompilerSupplementIndexWriteError))throw error;nodes.push(node);}
    }
    return changed?{...result,nodes}:result;
  }

  /** Normal completion and restart recovery must admit identical evidence. */
  async verifyResult(value: unknown, request: AssuranceProofJobRequest, signal: AbortSignal): Promise<AssuranceProofResult> {
    if((request.proofIntent as {kind?:unknown})?.kind!=="qa-proof-intent")throw new Error("Evidence acquisition cannot satisfy a proof request.");
    return this.verifyResultForPurpose(value,request,signal,false);
  }

  /** Rebuild derived compiler indexes from an existing job, never redispatch it.
   * The current verifier rechecks the original receipt, every node and adapter
   * member before the normal retention callback can write an index. */
  async reindexRetainedResult(request:AssuranceProofJobRequest,result:AssuranceProofResult,sourceAccessRef:string,evidenceDigests:readonly string[],signal:AbortSignal):Promise<void> {
    if(!this.#client.assuranceEvidence)throw Error("Retained proof evidence retrieval is unavailable.");
    const receipt=await this.#client.assuranceEvidence(result.evidenceDigest,signal) as {status?:unknown;nodes?:unknown;startedAt?:unknown;finishedAt?:unknown};
    verifyRetainedReceipt(receipt,result.evidenceDigest,request,result.status,result.proofNodeIds,false);
    let matched=false;
    for(const row of (receipt as {nodes:Array<{evidenceDigest:string}>}).nodes){
      const node=await this.#client.assuranceEvidence(row.evidenceDigest,signal) as {adapterEvidenceDigest?:string;adapterRetention?:{adapterId?:string;scope?:{tenantId?:string;repositoryId?:string;sourceAccessRef?:string}}};
      verifyEvidenceHash(node,row.evidenceDigest);
      if(!node.adapterEvidenceDigest||!evidenceDigests.includes(node.adapterEvidenceDigest))continue;
      const scope=node.adapterRetention?.scope;
      if(node.adapterRetention?.adapterId!=="http-service"||scope?.tenantId!==request.tenantId||scope.repositoryId!==request.repositoryId||scope.sourceAccessRef!==sourceAccessRef)throw Error("Compiler recovery lacks its original source grant.");
      matched=true;
    }
    if(!matched)throw Error("Compiler recovery target is absent from the original receipt.");
    await this.verifyResult({evidenceDigest:result.evidenceDigest,status:result.status,proofNodeIds:result.proofNodeIds,nodes:receipt.nodes,startedAt:receipt.startedAt,finishedAt:receipt.finishedAt},request,signal);
  }

  /** Acquisition success means evidence was delivered, never that a product proof passed. */
  async verifyAcquisitionResult(value:unknown,request:EvidenceAcquisitionRequest,signal:AbortSignal){
    if((request.proofIntent as {kind?:unknown})?.kind!=="qa-evidence-acquisition-intent")throw new Error("Evidence acquisition intent required.");
    const result=await this.verifyResultForPurpose(value,request,signal,true);
    const {status,...retained}=result;
    return {...retained,purpose:"evidence-acquisition" as const,proofSatisfied:false as const,operationStatus:status};
  }

  private async verifyResultForPurpose(value: unknown, request: EvidenceAcquisitionRequest, signal: AbortSignal, acquisition:boolean): Promise<AssuranceProofResult> {
    let receiptPhase='receipt-header';
    try{
    signal.throwIfAborted();
    const purpose=value as {purpose?:unknown;proofSatisfied?:unknown};
    if(acquisition ? purpose?.purpose!=="evidence-acquisition"||purpose.proofSatisfied!==false : purpose?.purpose!==undefined||purpose?.proofSatisfied!==undefined)throw new Error("Evidence result purpose differs from the requested operation.");
    verifyAssuranceProofIntent(request.proofIntent, request);
    if (!value || typeof value !== "object") throw new Error("Worlds daemon returned an invalid assurance result.");
    const result = value as { evidenceDigest?: unknown; status?: unknown; proofNodeIds?: unknown; nodes?: unknown; startedAt?: unknown; finishedAt?: unknown };
    if (typeof result.evidenceDigest !== "string" || !["passed", "diverged", "blocked"].includes(String(result.status)) || !Array.isArray(result.proofNodeIds) || result.proofNodeIds.length > request.proofNodeIds.length || result.proofNodeIds.some(item => typeof item !== "string" || !request.proofNodeIds.includes(item))) throw new Error("Worlds daemon returned an invalid assurance result.");
    if (new Set(result.proofNodeIds).size !== result.proofNodeIds.length || result.status === "passed" && result.proofNodeIds.length !== request.proofNodeIds.length) throw new Error("Worlds completion does not cover the exact submitted proof nodes.");
    if (!this.#client.assuranceEvidence) throw new Error("Worlds retained evidence retrieval is unavailable.");
    receiptPhase='receipt-retained-read';
    const receipt = await this.#client.assuranceEvidence(result.evidenceDigest, signal);
    receiptPhase='receipt-root-binding';
    verifyRetainedReceipt(receipt, result.evidenceDigest, request, result.status, result.proofNodeIds as string[],acquisition);
    const retained = receipt as { nodes: Array<{ nodeId: string; status: string; durationMs: number; evidenceDigest: string; outputDigest?: string; output?: unknown; traceIds?: string[]; adapterEvidenceDigest?: string; adapterEvidence?: unknown }>; startedAt: string; finishedAt: string };
    if (JSON.stringify(stableReceipt(result.nodes)) !== JSON.stringify(stableReceipt(retained.nodes))) throw new Error("Worlds response node evidence differs from its retained receipt.");
    const nodes = retained.nodes;
    if (nodes?.some(node => node.traceIds !== undefined && (!Array.isArray(node.traceIds) || node.traceIds.length > 64 || node.traceIds.some(id => typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id))))) throw new Error("Worlds trace identifiers are invalid.");
    if (nodes !== undefined && (!Array.isArray(nodes) || nodes.length !== result.proofNodeIds.length || new Set(nodes.map(node => node?.nodeId)).size !== nodes.length || nodes.some(node => !node || !(result.proofNodeIds as string[]).includes(node.nodeId) || !["passed", "diverged", "blocked"].includes(node.status) || !Number.isFinite(node.durationMs) || node.durationMs < 0 || !/^sha256:[a-f0-9]{64}$/u.test(node.evidenceDigest) || node.outputDigest !== undefined && !/^sha256:[a-f0-9]{64}$/u.test(node.outputDigest)))) throw new Error("Worlds returned invalid per-node evidence.");
    if (result.status === "passed" && nodes.some(node => node.status !== "passed")) throw new Error("Worlds passed receipt contains an incomplete node.");
    receiptPhase='receipt-node-shape';
    const observedNodes: AssuranceProofNodeResult[] = [];
    for (const node of nodes ?? []) {
    receiptPhase='receipt-node-read';
      const nodeEvidence = await this.#client.assuranceEvidence(node.evidenceDigest, signal);
      verifyEvidenceHash(nodeEvidence, node.evidenceDigest);
      const bound = nodeEvidence as {source?: {repositoryId?: string; revision?: string}; nodeId?: string; status?: string; outputDigest?: string; traceIds?: string[]; adapterEvidenceDigest?: string; adapterEvidenceStored?: boolean; adapterEvidenceTransport?: {kind:"chunked-json-v1";manifestDigest:string}; compilerSupplementRefs?: AdapterEvidenceReference[]; compilerSupplementBaseline?:unknown; compilerSupplementDelivery?: {version:1;status:"complete"|"partial"|"unavailable";published:number;reason?:string}};
      if (bound.source?.repositoryId !== request.repositoryId || bound.source.revision !== request.revision || bound.nodeId !== node.nodeId || bound.status !== node.status || bound.outputDigest !== node.outputDigest || JSON.stringify(bound.traceIds ?? []) !== JSON.stringify(node.traceIds ?? [])) throw new Error("Retained Worlds node evidence has a different source or observation binding.");
      const retainedObjects: RetainedEvidenceObject[] = [];
      let adapterEvidenceRef: AssuranceProofNodeResult["adapterEvidenceRef"];
      let adapterEvidence: unknown;
      let temporalEvidence: unknown;
      let nativeCompilerEvidence:unknown;
      let retainedNativeCompiler:NonNullable<AssuranceProofNodeResult["retainedEvidence"]>["nativeCompiler"];
      let deferredSupplementRetention:(()=>Promise<void>)|undefined;
      let temporalObservation: AssuranceProofNodeResult["temporalObservation"];
      let retainedSupplements: NonNullable<AssuranceProofNodeResult["retainedEvidence"]>["compilerSupplements"];
      if (bound.adapterEvidenceStored === true) {
        if (!/^sha256:[a-f0-9]{64}$/.test(bound.adapterEvidenceDigest ?? "")) throw new Error("Invalid retained adapter evidence reference.");
    receiptPhase='receipt-adapter-read';
        adapterEvidence = await readAdapterEvidence({ adapterEvidenceDigest: bound.adapterEvidenceDigest!, adapterEvidenceStored: true,
          ...(bound.adapterEvidenceTransport === undefined ? {} : { adapterEvidenceTransport: bound.adapterEvidenceTransport }) },
          { read: async (digest:string, readSignal:AbortSignal) => {
            const object = await this.#client.assuranceEvidence!(digest, readSignal, 1024 * 1024);
            if (this.evidenceStore) retainedObjects.push(await this.evidenceStore.retain(object, digest, 1024 * 1024));
            readSignal.throwIfAborted();
            return object;
          }, signal });
        // A paged compiler projection is still admitted through the ordinary
        // verifier below. Its page manifest lives inside this source-scoped
        // primary evidence, so the reader may fetch only manifest-named sealed
        // objects and records each one alongside the primary receipt.
        adapterEvidence = await materializeGoCompilerProjectionPages(adapterEvidence, async (digest, readSignal) => {
          const object = await this.#client.assuranceEvidence!(digest, readSignal, 1024 * 1024);
          if (this.evidenceStore) retainedObjects.push(await this.evidenceStore.retain(object, digest, 1024 * 1024));
          readSignal?.throwIfAborted();
          return object;
        }, signal);
        if (adapterEvidence && typeof adapterEvidence === "object" && Object.hasOwn(adapterEvidence, "temporalControl")) temporalEvidence = adapterEvidence;
        if(bound.compilerSupplementBaseline!==undefined){
          const intended=(request.proofIntent as {nodes?:Array<{id:string;driverId:string;role:string;code:string;input?:{baselineNodeDigest?:unknown;catalog?:unknown;owners?:unknown;effectRoots?:unknown;compilerUnits?:unknown;carrierOwners?:unknown;directory?:{offset?:unknown;pageCount?:unknown}}}>}).nodes?.find(item=>item.id===node.nodeId);
          const observation=adapterEvidence as {kind?:string;version?:number;observationKind?:string;source?:string;baselineNodeDigest?:string;baselineEvidenceDigest?:string;runtimeExecutionObserved?:boolean;sourceCatalog?:unknown;image?:unknown;acquisition?:{kind?:string;version?:number;requestedOwners?:unknown;requestedTargets?:unknown;requestedUnitKeys?:unknown;requestedUnits?:unknown;offset?:unknown;requestedPageCount?:unknown;writerSearchComplete?:unknown}};
          const baseline=bound.compilerSupplementBaseline as StaticCompilerBaseline;
          const acquisition=observation.acquisition, directory=intended?.input?.directory, effectRoots=intended?.input?.effectRoots, compilerUnits=intended?.input?.compilerUnits, carrierOwners=intended?.input?.carrierOwners;
          const sameSelection=(actual:unknown,expected:unknown)=>{
            if(!Array.isArray(actual)||!Array.isArray(expected)||!actual.length||actual.length>32||actual.length!==expected.length||[...actual,...expected].some(value=>typeof value!=="string")||new Set(actual).size!==actual.length||new Set(expected).size!==expected.length)return false;
            const order=(a:string,b:string)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
            return JSON.stringify([...actual].sort(order))===JSON.stringify([...expected].sort(order));
          };
          const selectionMatches=intended?.input?.catalog===true
            ? intended.input.owners===undefined&&directory===undefined&&effectRoots===undefined&&compilerUnits===undefined&&carrierOwners===undefined&&observation.sourceCatalog!==undefined
            : intended?.input?.catalog!==undefined ? false : directory!==undefined
            ? intended?.input?.owners===undefined&&effectRoots===undefined&&compilerUnits===undefined&&carrierOwners===undefined&&acquisition?.kind==="GoStaticOwnerDirectoryDelivery"&&acquisition.version===1&&acquisition.offset===directory.offset&&acquisition.requestedPageCount===directory.pageCount&&acquisition.writerSearchComplete===false
            : carrierOwners!==undefined
              ? intended?.input?.owners===undefined&&effectRoots===undefined&&compilerUnits===undefined&&Array.isArray(carrierOwners)&&carrierOwners.length>0&&carrierOwners.length<=32&&acquisition?.kind==="GoStaticCarrierUnitDelivery"&&acquisition.version===1&&acquisition.writerSearchComplete===false&&canonicalAssuranceJson(acquisition.requestedUnits)===canonicalAssuranceJson(carrierOwners)
            : effectRoots!==undefined
              ? intended?.input?.owners===undefined&&compilerUnits===undefined&&carrierOwners===undefined&&acquisition?.kind==="GoStaticEffectRootDelivery"&&acquisition.version===1&&acquisition.writerSearchComplete===false&&sameSelection(acquisition.requestedTargets,effectRoots)
              : compilerUnits!==undefined
                ? intended?.input?.owners===undefined&&carrierOwners===undefined&&acquisition?.kind==="GoStaticCompilerUnitDelivery"&&acquisition.version===1&&acquisition.writerSearchComplete===false&&sameSelection(acquisition.requestedUnitKeys,compilerUnits)
                : acquisition?.kind==="GoStaticWriterDelivery"&&acquisition.version===1&&acquisition.writerSearchComplete===false&&sameSelection(acquisition.requestedOwners,intended?.input?.owners);
          if(intended?.driverId!=="go-compiler-evidence"||intended.role!=="observation"||intended.code!=="extracted"||(node.traceIds??[]).length!==0||observation?.kind!=="GoCompilerEvidenceObservation"||observation.version!==1||observation.observationKind!=="static-native-artifact-read"||observation.source!==request.revision||observation.runtimeExecutionObserved!==false||observation.baselineNodeDigest!==baseline.nodeReceiptDigest||intended.input?.baselineNodeDigest!==baseline.nodeReceiptDigest||!selectionMatches||observation.baselineEvidenceDigest!==baseline.adapterReference?.adapterEvidenceDigest)throw new Error("Static compiler delivery cannot attest fresh application execution.");
        }
        if(bound.compilerSupplementBaseline!==undefined&&(adapterEvidence as {sourceCatalog?:unknown})?.sourceCatalog!==undefined){
    receiptPhase='receipt-native-baseline';
          const prior=await readStaticCompilerBaseline(bound.compilerSupplementBaseline,request,async(digest,active)=>{
            const object=await this.#client.assuranceEvidence!(digest,active,1024*1024);
            if(this.evidenceStore)retainedObjects.push(await this.evidenceStore.retain(object,digest,1024*1024));
            return object;
          },signal);
          verifyStaticCoordinateCatalog(adapterEvidence,prior.evidence,bound.compilerSupplementBaseline);
        }
        if((request.proofIntent as {nodes?:Array<{id:string;driverId:string}>}).nodes?.find(item=>item.id===node.nodeId)?.driverId==="go-native-evaluation"&&node.status==="passed"&&!isGoNativeCompilerEvidence(adapterEvidence))throw Error("Native acquisition cannot substitute runtime compiler evidence.");
        if(isGoNativeCompilerEvidence(adapterEvidence)){
          if(bound.compilerSupplementBaseline!==undefined)throw Error("Native compiler acquisition cannot reuse another baseline's authority.");
    receiptPhase='receipt-native-validation';
          const checked=verifyGoNativeCompilerEvidence(adapterEvidence,{revision:request.revision,traceIds:node.traceIds??[]});
          const intended=(request.proofIntent as {nodes?:Array<{id:string;driverId:string;role:string;code:string;input?:{revision?:unknown;baselineNodeDigest?:unknown;evaluationDemand?:{actuals?:unknown;summaries?:unknown}}}>}).nodes?.find(item=>item.id===node.nodeId);
          const q=checked.evidence.evaluationAcquisition.request as {actuals?:unknown;summaries?:unknown};
    receiptPhase='receipt-native-demand';
          const requestedDemand=validateGoEvaluationDemandDescriptors(intended?.input?.evaluationDemand);
          if(intended?.driverId!=="go-native-evaluation"||intended.role!=="observation"||intended.code!=="extracted"||intended.input?.revision!==request.revision||intended.input.baselineNodeDigest!==checked.evidence.nomination.nodeReceiptDigest||canonicalAssuranceJson(requestedDemand.actuals)!==canonicalAssuranceJson(q.actuals??[])||canonicalAssuranceJson(requestedDemand.summaries??[])!==canonicalAssuranceJson(q.summaries??[]))throw Error("Native compiler observation differs from its requested acquisition.");
          const read=async(digest:string,active:AbortSignal)=>{const object=await this.#client.assuranceEvidence!(digest,active,1024*1024);if(this.evidenceStore)retainedObjects.push(await this.evidenceStore.retain(object,digest,1024*1024));return object;};
    receiptPhase='receipt-native-predecessor';
          const previous=await read(checked.evidence.nomination.nodeReceiptDigest,signal) as {adapterRetention?:{adapterId?:string;scope?:{tenantId:string;repositoryId:string;sourceAccessRef:string}};adapterEvidenceDigest?:string;adapterEvidenceTransport?:{kind:"chunked-json-v1";manifestDigest:string};traceIds?:string[]};
          const retention=(nodeEvidence as {adapterRetention?:{adapterId?:string;scope?:unknown}}).adapterRetention;
          if(retention?.adapterId!=="go-native-evaluation"||!previous.adapterRetention||!["http-service","go-native-evaluation"].includes(previous.adapterRetention.adapterId??"")||canonicalAssuranceJson(retention.scope)!==canonicalAssuranceJson(previous.adapterRetention.scope)||previous.adapterEvidenceDigest!==checked.evidence.nomination.adapterEvidenceDigest)throw Error("Native compiler nomination changed source grant or adapter membership.");
    receiptPhase='receipt-native-baseline';
          const prior=await readStaticCompilerBaseline({version:1,observationKind:"retained-static",scope:previous.adapterRetention.scope,adapterId:previous.adapterRetention.adapterId,nodeReceiptDigest:checked.evidence.nomination.nodeReceiptDigest,adapterReference:{adapterEvidenceDigest:previous.adapterEvidenceDigest,adapterEvidenceStored:true,...(previous.adapterEvidenceTransport?{adapterEvidenceTransport:previous.adapterEvidenceTransport}:{})},traceIds:previous.traceIds??[]},request,read,signal);
    receiptPhase='receipt-native-build';
          const priorFacts=verifyGoCompilerEvidence(prior.evidence,request.revision,prior.traceIds);
          if(!priorFacts||priorFacts.compiler!==checked.facts.compiler||priorFacts.dependencyInventory?.buildDigest!==checked.facts.dependencyInventory.buildDigest||priorFacts.dependencyInventory?.target!==checked.facts.dependencyInventory.target||canonicalAssuranceJson(priorFacts.sourceDigests)!==canonicalAssuranceJson(checked.facts.sourceDigests))throw Error("Native compiler acquisition changed the nominated source build.");
          nativeCompilerEvidence=adapterEvidence;
        }else{
          const compilerFacts=verifyGoCompilerCallEvidence(adapterEvidence, request.revision, node.traceIds ?? []);
          // A runtime/service observation may carry source metadata, but it is
          // not a static catalog delivery.  Only an independently verified
          // compiler projection, or the explicit signed static-delivery path
          // above, is eligible for durable compiler indexing.
          const staticCatalogDelivery=bound.compilerSupplementBaseline!==undefined&&(adapterEvidence as {sourceCatalog?:unknown})?.sourceCatalog!==undefined;
          if(compilerFacts||staticCatalogDelivery){
            // The node seals the transport envelope; the reconstructed payload
            // is the independently hashed semantic evidence used for reuse.
            const semanticEvidenceDigest=assuranceDigest(adapterEvidence);
            await this.retainCompilerEvidence?.(request, adapterEvidence, semanticEvidenceDigest, node.traceIds ?? [], {nodeReceiptDigest:node.evidenceDigest,nodeReceipt:nodeEvidence,objects:[...retainedObjects],sealedTransportDigest:bound.adapterEvidenceDigest!},signal);
          }
        }
        // Build membership belongs to its own language-neutral retention path.
        // It is observed source grouping, not Go compiler or causal authority.
        if(this.retainBuildMembership&&adapterEvidence&&typeof adapterEvidence==='object'&&node.status==='passed'){
          const raw=adapterEvidence as {kind?:unknown;buildMembership?:unknown;rustNativeSelection?:{workspaceTargets?:unknown};rustWorkspaceObservation?:unknown};
          if((raw.kind==='JvmOperationObservation'&&raw.buildMembership!==undefined)||(raw.kind==='WorldsRepositoryExecutionEvidence'&&(raw.rustNativeSelection?.workspaceTargets!==undefined||raw.rustWorkspaceObservation!==undefined))){
            await this.retainBuildMembership(request,adapterEvidence,assuranceDigest(adapterEvidence),{nodeReceiptDigest:node.evidenceDigest,nodeReceipt:nodeEvidence,objects:[...retainedObjects]});
          }
        }
        // This is an independently retained, source-granted adapter packet.
        // Python capability telemetry is indexed only after the node receipt,
        // adapter transport and source binding above have all been verified.
        if(this.retainPythonAttributeObservation&&adapterEvidence&&typeof adapterEvidence==='object'&&node.status==='passed'){
          const raw=adapterEvidence as {kind?:unknown;attributeResolution?:unknown};
          if(raw.kind==='WorldsRepositoryExecutionEvidence'&&raw.attributeResolution!==undefined){
            const semanticEvidenceDigest=assuranceDigest(adapterEvidence);
            await this.retainPythonAttributeObservation(request,adapterEvidence,semanticEvidenceDigest,{nodeReceiptDigest:node.evidenceDigest,nodeReceipt:nodeEvidence,objects:[...retainedObjects]});
          }
        }
        // Finite registry telemetry is retained for independent future
        // analysis. It has no closure authority at this boundary.
        if(this.retainPythonRegistryObservation&&adapterEvidence&&typeof adapterEvidence==='object'&&node.status==='passed'){
          const raw=adapterEvidence as {kind?:unknown;registryResolution?:unknown};
          if(raw.kind==='WorldsRepositoryExecutionEvidence'&&raw.registryResolution!==undefined){
            const semanticEvidenceDigest=assuranceDigest(adapterEvidence);
            await this.retainPythonRegistryObservation(request,adapterEvidence,semanticEvidenceDigest,{nodeReceiptDigest:node.evidenceDigest,nodeReceipt:nodeEvidence,objects:[...retainedObjects]});
          }
        }
    receiptPhase='receipt-supplement';
        if (bound.compilerSupplementRefs !== undefined || bound.compilerSupplementDelivery !== undefined) {
          const refs = bound.compilerSupplementRefs ?? [], delivery = bound.compilerSupplementDelivery;
          if (!Array.isArray(refs) || refs.length > 32 || new Set(refs.map(ref => ref?.adapterEvidenceDigest)).size !== refs.length || !delivery || delivery.version !== 1 || !["complete","partial","unavailable"].includes(delivery.status) || delivery.published !== refs.length || Object.keys(delivery).some(key => !["version","status","published","reason"].includes(key)) || delivery.reason !== undefined && (typeof delivery.reason !== "string" || !/^[a-z][a-z0-9-]{0,127}$/u.test(delivery.reason)) || delivery.status === "unavailable" && refs.length !== 0) throw new Error("Invalid compiler supplement delivery receipt.");
          const supplementObjects: RetainedEvidenceObject[] = [];
          const read = async (digest: string, readSignal: AbortSignal) => {
            const object = await this.#client.assuranceEvidence!(digest, readSignal, 1024 * 1024);
            if (this.evidenceStore) supplementObjects.push(await this.evidenceStore.retain(object, digest, 1024 * 1024));
            readSignal.throwIfAborted(); return object;
          };
          // An unavailable/empty delivery has no supplement authority to
          // validate. Its ordinary service evidence can legitimately lack a
          // complete original-build identity; retain that limitation rather
          // than rejecting an otherwise sealed runtime proof.
          if (refs.length) {
            const baseline=bound.compilerSupplementBaseline===undefined?{evidence:adapterEvidence,reference:{adapterEvidenceDigest:bound.adapterEvidenceDigest!,adapterEvidenceStored:true as const,...(bound.adapterEvidenceTransport?{adapterEvidenceTransport:bound.adapterEvidenceTransport}:{})},traceIds:node.traceIds??[]}:await readStaticCompilerBaseline(bound.compilerSupplementBaseline,request,read,signal);
            const verifySupplementBinding=createCompilerSupplementBaselineValidator(baseline.evidence);
            for (const ref of refs) {
              if (!ref || ref.adapterEvidenceStored !== true || ref.adapterEvidenceTransport || !/^sha256:[a-f0-9]{64}$/u.test(ref.adapterEvidenceDigest)) throw new Error("Invalid compiler supplement manifest reference.");
              const manifest = validateCompilerSupplementOrClosureManifest(await read(ref.adapterEvidenceDigest, signal));
              verifySupplementBinding(manifest.binding);
              await readCompilerEvidenceSupplement(ref, {read, signal, expectedBinding: manifest.binding});
            }
          if (this.evidenceStore) {
            const objects=[...new Map([...retainedObjects,...supplementObjects].map(object=>[object.digest,object])).values()];
            const retained:RetainedCompilerSupplements={
              baselineReference:baseline.reference,
              references:refs,objects,traceIds:baseline.traceIds
            };
            retainedSupplements={...retained,nodeReceipt:await this.evidenceStore.retain(nodeEvidence,node.evidenceDigest,1024*1024),indexStatus:"pending"};
            const retain=async()=>{if(this.retainCompilerSupplements)try{await this.retainCompilerSupplements(request,retained,signal);retainedSupplements!.indexStatus="retained";}
            catch(error){signal.throwIfAborted();if(!(error instanceof CompilerSupplementIndexWriteError))throw error;}};
            if(nativeCompilerEvidence!==undefined)deferredSupplementRetention=retain;else await retain();
          }
          }
        }
        if (this.evidenceStore) {
          adapterEvidenceRef = {kind: "job-adapter-evidence", version: 1, adapterEvidenceDigest: bound.adapterEvidenceDigest!, adapterEvidenceStored: true,
            ...(bound.adapterEvidenceTransport ? {adapterEvidenceTransport: bound.adapterEvidenceTransport} : {})};
        }
      }
      if (bound.adapterEvidenceStored !== true && (bound.compilerSupplementRefs !== undefined || bound.compilerSupplementDelivery !== undefined || bound.compilerSupplementBaseline !== undefined)) throw new Error("Compiler supplements lack a sealed baseline.");
      if(bound.compilerSupplementBaseline!==undefined&&bound.compilerSupplementDelivery===undefined)throw new Error("Static baseline link lacks a supplement delivery receipt.");
      let output: unknown;
    receiptPhase='receipt-output';
      let retainedOutput: RetainedEvidenceObject | undefined;
      if (node.outputDigest) {
        output = await this.#client.assuranceEvidence(node.outputDigest, signal); verifyEvidenceHash(output, node.outputDigest);
        if(nativeCompilerEvidence!==undefined)verifyGoNativeCompilerOutput(nativeCompilerEvidence,output);
        if (temporalEvidence !== undefined) temporalObservation = verifySealedTemporalNode(temporalEvidence, output, request, node.nodeId, node.evidenceDigest, bound.adapterEvidenceDigest!, node.outputDigest);
        if (this.evidenceStore) retainedOutput = await this.evidenceStore.retain(output, node.outputDigest, 64 * 1024 * 1024);
      }
      const requestedNode = (request.proofIntent as {nodes?: Array<{id?:string; driverId?:string; input?: {invocationPlan?:unknown;workflow?:unknown;httpSourceSet?:unknown}}>})?.nodes?.find(item => item.id === node.nodeId);
      let deviceReceipt: AssuranceProofNodeResult['deviceReceipt'];
      let browserReceipt: AssuranceProofNodeResult['browserReceipt'];
      if (requestedNode?.driverId === 'playwright-browser' && (node.status === 'passed' || node.status === 'diverged')) {
        if (bound.adapterEvidenceStored !== true || !node.outputDigest || typeof output !== 'boolean'
          || !bound.adapterEvidenceDigest) throw Error('Browser proof lacks sealed source-bound evidence and observed output.');
        const verified = verifyBrowserReceipt(adapterEvidence, requestedNode.input,
          {repositoryId:request.repositoryId,revision:request.revision,requestId:request.requestId,nodeId:node.nodeId,intentDigest:(request.proofIntent as {digest:string}).digest,...(request.sourceAuthority?{sourceAuthority:request.sourceAuthority}:{}),...(request.hostBoot?{hostBoot:request.hostBoot}:{}),...(request.executionDeadline?{executionDeadline:request.executionDeadline}:{})}, output, node.status);
        browserReceipt = {kind:'resolve-verified-browser-receipt',version:1,
          receiptDigest:verified.receiptDigest,adapterEvidenceDigest:bound.adapterEvidenceDigest,
          verdict:verified.verdict,integrityVerified:true,proofFidelity:'owned-browser-observed',cleanup:'closed'};
      }
      if ((requestedNode?.driverId === 'device-atspi' || requestedNode?.driverId === 'device-android')
        && (node.status === 'passed' || node.status === 'diverged')) {
        const intended = requestedNode.input as {revision?:unknown;platform?:unknown;app?:unknown;plan?:unknown} | undefined;
        if (bound.adapterEvidenceStored !== true || !node.outputDigest || typeof output !== 'string'
          || intended?.revision !== request.revision || !Array.isArray(intended.plan))
          throw Error('Native proof lacks a sealed source-bound device receipt and observed output.');
        const verified = verifyDeviceReceipt(adapterEvidence, request.revision);
        const actions = verified.actions as Array<{oracle?:{observed?:unknown}}>, final = actions.at(-1);
        if (verified.platform !== (requestedNode.driverId === 'device-atspi' ? 'linux-desktop-atspi-v2' : 'android-emulator-v1')
          || verified.app !== intended.app || assuranceDigest(verified.plan) !== assuranceDigest(intended.plan)
          || verified.verdict !== (node.status === 'passed' ? 'passed' : 'failed')
          || final?.oracle?.observed !== output)
          throw Error('Native proof result differs from its reviewed device case or independent observation.');
        deviceReceipt={kind:'resolve-verified-device-receipt',version:1,
          receiptDigest:verified.digest as string,adapterEvidenceDigest:bound.adapterEvidenceDigest!,
          platform:verified.platform as 'linux-desktop-atspi-v2'|'android-emulator-v1',
          verdict:verified.verdict as 'passed'|'failed',integrityVerified:true,
          proofFidelity:'isolated-device-observed',cleanup:'closed'};
      }
      const sourceSetPlan=requestedNode?.driverId==='http-service'?requestedNode.input?.httpSourceSet:undefined;
      let httpSourceSet:AssuranceProofNodeResult['httpSourceSet'];
      if(sourceSetPlan!==undefined&&node.status==='passed'){
        if(bound.adapterEvidenceStored!==true||!request.sourceAuthority||output===undefined)throw Error('Source-set execution lacks sealed evidence and explicit source authority');
        httpSourceSet=verifyHttpSourceSet({plan:sourceSetPlan,consumer:{tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision,...request.sourceAuthority},evidence:adapterEvidence,output});
      }else if((adapterEvidence as {httpSourceSet?:unknown}|undefined)?.httpSourceSet!==undefined&&sourceSetPlan===undefined)throw Error('Unreviewed live source-set evidence appeared');
      const ownerHttpInput=requestedNode?.driverId==='http-service'?(requestedNode.input as {ownerHttp?:unknown;sourcePath?:unknown}|undefined):undefined;
      let ownerHttpEntryDigest:string|undefined;
      if(ownerHttpInput?.ownerHttp!==undefined&&node.status==='passed'){
        if(typeof ownerHttpInput.sourcePath!=='string'||!output)throw new Error('Owner HTTP execution lacks a Dockerfile path or response output.');
        ownerHttpEntryDigest=verifyOwnerContainerHttpExecution({requested:ownerHttpInput.ownerHttp,evidence:adapterEvidence,output,revision:request.revision,entryPath:ownerHttpInput.sourcePath});
      }else if((adapterEvidence as {kind?:unknown}|undefined)?.kind==='WorldsOwnerContainerHttpEvidence'&&node.status==='passed')throw new Error('Unreviewed owner HTTP execution appeared in service evidence.');
      let nativeEntryObservation: AssuranceProofNodeResult['nativeEntryObservation'];
      const nativeInput = requestedNode?.driverId === 'repository-runtime' ? requestedNode.input as {nativeGoTarget?:unknown}|undefined : undefined;
      if (nativeInput?.nativeGoTarget !== undefined && node.status === 'passed') {
        if (bound.adapterEvidenceStored !== true || !node.outputDigest || output === undefined) throw Error('Native entry observation lacks sealed adapter evidence and output');
        nativeEntryObservation = verifyNativeEntryObservation({evidence:adapterEvidence,output,repositoryId:request.repositoryId,revision:request.revision,invocation:nativeInput});
      } else if ((adapterEvidence as {kind?:unknown}|undefined)?.kind === 'WorldsNativeEntryWitness' && node.status === 'passed') throw Error('Unreviewed native entry observation appeared in runtime evidence');
      const networkWorld=(requestedNode?.input as {networkWorld?:unknown}|undefined)?.networkWorld!==undefined&&node.status!=='blocked'?verifyNetworkWorldResult({node:requestedNode as Parameters<typeof verifyNetworkWorldResult>[0]['node'],adapterEvidence,nerveNodeIds:new Map(),now:new Date()}):undefined;
      const storageWorld=(requestedNode?.input as {storageWorld?:unknown}|undefined)?.storageWorld!==undefined&&node.status!=='blocked'?verifyStorageWorldResult({node:requestedNode as Parameters<typeof verifyStorageWorldResult>[0]['node'],adapterEvidence,nerveNodeIds:new Map(),now:new Date()}):undefined;
      if(requestedNode?.driverId==='http-service'&&requestedNode.input?.workflow!==undefined&&node.status==='passed')verifyOwnedServiceStateReceipt({workflow:requestedNode.input.workflow,serviceInput:requestedNode.input,revision:request.revision,adapterEvidence,output});
      if(requestedNode?.driverId==="go-native-evaluation"&&node.status==="passed"&&nativeCompilerEvidence===undefined)throw Error("Native acquisition lacks its distinct static compiler observation.");
      if (requestedNode?.input?.invocationPlan !== undefined && node.status === "passed" && temporalObservation === undefined) throw new Error("Temporal execution lacks its sealed enforcement and output evidence.");
      if (temporalEvidence !== undefined && !node.outputDigest) throw new Error("Temporal enforcement lacks a sealed output.");
      // A repository script, or a command run in a world, passes only inside an admitted, replayed process world.
      const runtimeInput=requestedNode?.driverId==="repository-runtime"?requestedNode.input as {scriptPath?:unknown;entryPath?:unknown;runtimeId?:unknown;world?:unknown;terminal?:unknown;ownerDelivery?:unknown;batch?:unknown;moduleTier?:unknown}|undefined:undefined;
      const worldEntry=typeof runtimeInput?.scriptPath==="string"?runtimeInput.scriptPath:runtimeInput?.world!==undefined?runtimeInput.entryPath:undefined;
      if(runtimeInput?.world!==undefined&&node.status==="passed"&&typeof worldEntry!=="string")throw new Error("A repository process world names no entry.");
      const processWorld=typeof worldEntry==="string"&&node.status==="passed"
        ?verifyProcessWorldExecution({evidence:adapterEvidence,output,revision:request.revision,entryPath:worldEntry,plan:runtimeInput!.world,terminal:runtimeInput!.terminal,ownerDelivery:runtimeInput!.ownerDelivery,now:Date.parse(retained.finishedAt)||0})
        :undefined;
      if(runtimeInput?.ownerDelivery!==undefined&&node.status==="passed"){
        if(!processWorld||typeof worldEntry!=="string")throw new Error('Owner container delivery lacks a verified process world.');
        if(runtimeInput.runtimeId!==`container:${worldEntry}`)throw new Error('Owner container delivery names another Dockerfile target.');
        processWorld.gaps.push(...verifyOwnerContainerDeliveryExecution({requested:runtimeInput.ownerDelivery,terminal:runtimeInput.terminal,evidence:adapterEvidence,revision:request.revision,entryPath:worldEntry}));
        processWorld.ownerEntryDigest=(adapterEvidence as {entrypointDigest:string}).entrypointDigest;
      }else if((adapterEvidence as {ownerDelivery?:unknown}|undefined)?.ownerDelivery!==undefined&&node.status==="passed")throw new Error('Unreviewed owner delivery appeared in repository evidence.');
      const processBatch = runtimeInput?.batch !== undefined && processWorld ? verifyProcessBatchExecution({input: runtimeInput, evidence: adapterEvidence, revision: request.revision}) : undefined;
      // A script with a module tier ran it inside the same process world; it never passes without it.
      // A service session with a module tier ran it beside the session's network world, if any.
      const requestedInput=requestedNode?.input as {moduleTier?:unknown;networkWorld?:{inventory?:unknown;plan?:unknown};storageWorld?:unknown;sourcePath?:unknown;entrypointPath?:unknown}|undefined;
      const moduleTierRequested=requestedInput?.moduleTier!==undefined;
      const moduleEntry=requestedNode?.driverId==="repository-runtime"?worldEntry:requestedNode?.driverId==="http-service"?requestedInput?.entrypointPath??requestedInput?.sourcePath:undefined;
      const moduleTier=moduleTierRequested&&node.status==="passed"&&typeof moduleEntry==="string"&&(requestedNode?.driverId==="http-service"||processWorld)
        ?verifyModuleTierExecution({evidence:adapterEvidence,revision:request.revision,entryPath:moduleEntry,now:Date.parse(retained.finishedAt)||0,...(requestedInput?.networkWorld?{networkWorld:requestedInput.networkWorld}:{}),...(requestedInput?.storageWorld!==undefined?{storageWorld:requestedInput.storageWorld}:{})}):undefined;
      if(moduleTierRequested&&node.status==="passed"&&!moduleTier)throw new Error("A module tier passed without its verified module receipt.");
      // A function proof in a dynamic language passes only inside its admitted, replayed module world.
      const moduleWorld=requestedNode?.driverId==="module-world"&&node.status==="passed"
        ?verifyModuleWorldExecution({evidence:adapterEvidence,output,revision:request.revision,node:moduleWorldNodeInput(requestedNode.input),now:Date.parse(retained.finishedAt)||0})
        :undefined;
      // A script or command with a network or storage world ran every tier as one composed world.
      const composedWorld=processWorld&&(networkWorld||storageWorld)?verifyComposedWorldResult({node:requestedNode as Parameters<typeof verifyComposedWorldResult>[0]['node'],adapterEvidence,now:new Date()}):undefined;
      // A service that asked for a process world passes only inside its verified service world.
      const serviceInput=requestedNode?.driverId==="http-service"?requestedNode.input as Parameters<typeof verifyServiceWorldExecution>[0]["input"]|undefined:undefined;
      const serviceWorld=serviceInput?.processWorld!==undefined&&node.status==="passed"
        ?verifyServiceWorldExecution({input:serviceInput,evidence:adapterEvidence,output,revision:request.revision,now:Date.parse(retained.finishedAt)||0})
        :undefined;
      const serviceSourceObservation=requestedNode?.driverId==="http-service"&&ownerHttpInput?.ownerHttp===undefined&&node.status==="passed"
        ?verifyServiceSourceObservation({evidence:adapterEvidence,repositoryId:request.repositoryId,revision:request.revision,traceIds:node.traceIds??[],requestCount:serviceRequestCount(serviceInput??{})})
        :undefined;
      // Generated cases ride on the http-service node, in a service world or a plain session; each side is verified on its own receipt.
      const serviceBatch=serviceInput?.batch!==undefined&&node.status==="passed"?verifyServiceBatchExecution({input:serviceInput,evidence:adapterEvidence,revision:request.revision}):undefined;
      if (this.evidenceStore) { adapterEvidence = undefined; output = undefined; }
      signal.throwIfAborted();
    receiptPhase='receipt-native-retention';
      if(nativeCompilerEvidence!==undefined){
        if(!node.outputDigest)throw Error("Native compiler acquisition lacks sealed delivery output.");
        await deferredSupplementRetention?.();
        if(this.retainCompilerEvidence){
          await this.retainCompilerEvidence(request,nativeCompilerEvidence,bound.adapterEvidenceDigest!,[],{nodeReceiptDigest:node.evidenceDigest,nodeReceipt:nodeEvidence,objects:[...retainedObjects,...(retainedOutput?[retainedOutput]:[])]},signal);
          retainedNativeCompiler={indexStatus:"retained",nodeReceiptDigest:node.evidenceDigest,adapterEvidenceDigest:bound.adapterEvidenceDigest!};
        }
      }
      observedNodes.push({ nodeId: node.nodeId, status: node.status as AssuranceProofNodeResult["status"], durationMs: node.durationMs, evidenceDigest: node.evidenceDigest,
        ...(node.traceIds ? {traceIds: node.traceIds} : {}), ...(node.outputDigest ? {outputDigest: node.outputDigest} : {}),
        ...(node.outputDigest && !this.evidenceStore ? {output} : {}),
        ...(adapterEvidence !== undefined ? {adapterEvidence, adapterEvidenceDigest: bound.adapterEvidenceDigest!} : {}),
        ...(adapterEvidenceRef ? {adapterEvidenceRef, adapterEvidenceDigest: adapterEvidenceRef.adapterEvidenceDigest} : {}),
        ...(deviceReceipt ? {deviceReceipt} : {}),
        ...(browserReceipt ? {browserReceipt} : {}),
        ...(retainedOutput ? {outputEvidenceRef: {kind: "job-output-evidence", version: 1, digest: node.outputDigest!}} : {}),
        ...(temporalObservation ? {temporalObservation} : {}),
        ...(networkWorld ? {networkWorld} : {}),
        ...(storageWorld ? {storageWorld} : {}),
        ...(processWorld ? {processWorld} : {}),
        ...(moduleTier ? {moduleTier} : {}),
        ...(composedWorld ? {composedWorld} : {}),
        ...(serviceWorld ? {serviceWorld} : {}),
        ...(serviceSourceObservation ? {serviceSourceObservation} : {}),
        ...(nativeEntryObservation ? {nativeEntryObservation} : {}),
        ...(httpSourceSet?{httpSourceSet}:{}),
        ...(ownerHttpEntryDigest?{ownerHttpEntryDigest}:{}),
        ...(serviceBatch ? {serviceBatch} : {}),
        ...(processBatch ? {processBatch} : {}),
        ...(moduleWorld ? {moduleWorld} : {}),
        ...(bound.compilerSupplementDelivery?{compilerSupplementDelivery:{...bound.compilerSupplementDelivery}}:{}),
        ...(this.evidenceStore ? {retainedEvidence: {adapter: retainedObjects, ...(retainedNativeCompiler?{nativeCompiler:retainedNativeCompiler}:{}), ...(retainedOutput ? {output: retainedOutput} : {}), ...(retainedSupplements ? {compilerSupplements:retainedSupplements} : {})}} : {}) });
    }
    return { receipt, ...(this.evidenceStore ? {evidenceView: "references-v1" as const} : {}), evidenceDigest: result.evidenceDigest, status: result.status as "passed" | "diverged" | "blocked", proofNodeIds: [...new Set(result.proofNodeIds)].sort(), ...(nodes ? { nodes: observedNodes } : {}), ...(typeof retained.startedAt === "string" ? { startedAt: retained.startedAt } : {}), ...(typeof retained.finishedAt === "string" ? { finishedAt: retained.finishedAt } : {}) };
    }catch(error){if(acquisition)markAnalysisPreparationFailure(error,receiptPhase);throw error;}
  }
}

/** Called only after the daemon's retained execution/node membership and both
 * payload digests have been checked. Guest stdout cannot supply this context. */
function verifySealedTemporalNode(evidence: unknown, output: unknown, request: EvidenceAcquisitionRequest, nodeId: string, nodeReceiptDigest: string, adapterEvidenceDigest: string, outputDigest: string): NonNullable<AssuranceProofNodeResult["temporalObservation"]> {
  const object = (value: unknown, label: string): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid retained temporal ${label}.`);
    return value as Record<string, unknown>;
  };
  const adapter = object(evidence, "adapter"), source = object(adapter.source, "source");
  const intent = object(request.proofIntent, "intent");
  if (!Array.isArray(intent.nodes)) throw new Error("Temporal proof intent lacks nodes.");
  const matches = intent.nodes.filter(node => node && typeof node === "object" && node.id === nodeId);
  if (matches.length !== 1 || matches[0].driverId !== "controlled-module-world") throw new Error("Temporal evidence belongs to a different requested driver.");
  const input = object(matches[0].input, "input"), temporal = object(adapter.temporalControl, "control evidence");
  if (adapter.kind !== "WorldsRepositoryExecutionEvidence" || adapter.version !== 1 || source.repositoryId !== request.repositoryId || source.revision !== request.revision || adapter.outputDigest !== outputDigest) throw new Error("Temporal adapter differs from its sealed source or output.");
  const required = ["version", "plan", "controls", "installation", "sources", "enforcement", "hostActions"];
  if (temporal.version !== 1 || required.some(key => !Object.hasOwn(temporal, key)) || Object.keys(temporal).some(key => !required.includes(key))) throw new Error("Temporal adapter fields are invalid.");
  const submitted = parseInvocationPlan(input.invocationPlan).plan, observed = parseInvocationPlan(temporal.plan).plan;
  if (submitted.schemaVersion !== 2 || temporalControlDigest(submitted) !== temporalControlDigest(observed) || temporalControlDigest(input.controls) !== temporalControlDigest(temporal.controls)) throw new Error("Temporal plan or controls differ from the submitted node.");
  if (!Array.isArray(temporal.sources) || temporal.sources.length !== 1) throw new Error("Temporal source inventory is outside its supported domain.");
  const file = object(temporal.sources[0], "source file");
  if (typeof input.path !== "string" || file.path !== input.path || typeof file.source !== "string" || Buffer.byteLength(file.source, "utf8") > 1024 * 1024 || `sha256:${createHash("sha256").update(file.source).digest("hex")}` !== adapter.entrypointDigest) throw new Error("Temporal source differs from the pinned entrypoint.");
  const enforcement = object(temporal.enforcement, "enforcement");
  const context: TemporalControlContext = {
    plan: submitted, controls: input.controls,
    installation: temporal.installation as TemporalControlContext["installation"],
    sources: [{path: file.path as string, source: file.source}],
    enforcement, hostActions: temporal.hostActions,
    expected: {
      containerId: enforcement.containerId as string, processIdentity: enforcement.processIdentity,
      runnerDigest: enforcement.runnerDigest as string, controlContractDigest: enforcement.controlContractDigest as string,
      sourceInventoryDigest: enforcement.sourceInventoryDigest as string, sessionId: enforcement.sessionId as string,
    },
  };
  const membership = {nodeReceiptDigest, adapterEvidenceDigest, outputDigest};
  try { return {...membership, status: "verified", observation: verifyTemporalControlObservation(output, context)}; }
  catch (error) {
    if (!(error instanceof TemporalObservationUnprovenError)) throw error;
    return {...membership, status: "unproven", reason: "finite-temporal-domain-open"};
  }
}

function verifyRetainedReceipt(value: unknown, expected: string, request: EvidenceAcquisitionRequest, status: unknown, ids: string[], acquisition=false): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Retained Worlds receipt is invalid.");
  const receipt = value as Record<string, unknown>;
  const prerequisite=request.schemaVersion===2;
  if(prerequisite&&!acquisition)throw Error("Prerequisite cannot satisfy product proof.");
  const dedicatedHost = !acquisition && request.fundingMode === "dedicated-host";
  const requestedObligations = new Set(request.obligationIds);
  if (Object.keys(receipt).some(key => !["kind", "version", "status", "startedAt", "finishedAt", "source", ...(prerequisite?["prerequisiteDigest"]:["analysisDigest","closureDigest"]), "proofIntentDigest", "obligations", "nodes", ...(dedicatedHost ? ["fundingMode"] : []),...(acquisition?["observationKind","proofSatisfied","sourceAuthority"]:["sourceAuthority"])].includes(key)) || receipt.version !== (prerequisite?2:1)
    || typeof receipt.startedAt !== "string" || receipt.startedAt.length > 64 || typeof receipt.finishedAt !== "string" || receipt.finishedAt.length > 64
    || !Array.isArray(receipt.obligations) || receipt.obligations.length !== request.obligationIds.length || new Set(receipt.obligations).size !== request.obligationIds.length || receipt.obligations.some(item => typeof item !== "string" || !requestedObligations.has(item))
    || receipt.closureDigest !== undefined && (typeof receipt.closureDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(receipt.closureDigest))) throw new Error("Retained Worlds receipt metadata is invalid.");
  const hash = `sha256:${createHash("sha256").update(JSON.stringify(stableReceipt(value))).digest("hex")}`;
  const source = receipt.source as { repositoryId?: unknown; revision?: unknown } | undefined;
  const intent = request.proofIntent as { digest?: unknown; acquisitionBasis?:unknown; nodes?: Array<{id: string; driverId: string}> };
  const requestedDrivers = new Map(intent.nodes?.map(node => [node.id, node.driverId]));
  const acquisitionKind=intent.nodes?.length===1&&intent.nodes[0]!.driverId==="go-native-evaluation"?"static-native-acquisition":"retained-static";
  const nodes = receipt.nodes as Array<{ nodeId?: unknown }> | undefined;
  if (!source || Object.keys(source).some(key => !["repositoryId", "revision"].includes(key)) || !Array.isArray(nodes) || nodes.length > 1024 || nodes.some(node => !node || Object.keys(node).some(key => !["nodeId", "driverId", "status", "durationMs", "evidenceDigest", "outputDigest", "traceIds"].includes(key)) || typeof (node as {driverId?:unknown}).driverId !== "string" || ((node as {driverId:string}).driverId.length > 256) || requestedDrivers.get(String(node.nodeId)) !== (node as {driverId:string}).driverId)) throw new Error("Retained Worlds node metadata is invalid.");
  if (receipt.fundingMode !== (dedicatedHost ? "dedicated-host" : undefined) || hash !== expected || receipt.kind !== (acquisition?"WorldsEvidenceAcquisitionReceipt":"WorldsAssuranceExecutionReceipt") || acquisition && (receipt.observationKind!==acquisitionKind||receipt.proofSatisfied!==false) || JSON.stringify(stableReceipt(receipt.sourceAuthority))!==JSON.stringify(stableReceipt(request.sourceAuthority)) || receipt.status !== status || source?.repositoryId !== request.repositoryId || source.revision !== request.revision || (request.schemaVersion===2?receipt.prerequisiteDigest!==assuranceDigest(intent.acquisitionBasis):receipt.analysisDigest!==request.analysisDigest) || receipt.proofIntentDigest !== intent.digest || !Array.isArray(nodes) || nodes.length !== ids.length || new Set(nodes.map(node => node.nodeId)).size !== ids.length || nodes.some(node => typeof node.nodeId !== "string" || !ids.includes(node.nodeId))) throw new Error("Retained Worlds receipt does not bind this proof request and result.");
}
function stableReceipt(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableReceipt);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, stableReceipt(item)]));
  return value;
}

function verifyEvidenceHash(value: unknown, expected: string): void {
  if (`sha256:${createHash("sha256").update(JSON.stringify(stableReceipt(value))).digest("hex")}` !== expected) throw new Error("Retained Worlds evidence failed integrity verification.");
}
