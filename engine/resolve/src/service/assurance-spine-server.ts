import {availableParallelism,totalmem} from "node:os";
import {httpSourceSetScopes,requestHttpSourceSet} from '@thewrkr/worlds/http-source-set';
import {validateJvmSourceFacts,verifyJvmSourceBytes} from "@thewrkr/worlds/jvm-source-facts";
import {validProcessControlGuests} from "@thewrkr/worlds/process-control-readiness";
import { inspectAwsAppleVerifier, awsAppleVerificationCredentials, verifyAwsAppleHostedProvenance } from "./aws-apple-hosted-provenance.js";
import {SourceCheckoutMismatch} from './analysis-work-failure.js';
import {verifyDeviceReceipt} from './device-receipt-verification.js';
import {createSourceGrantedGoSourceUnion,selectGoSourceEvidence} from './go-source-union.js';
import {RustWorkspaceTargetStore} from './rust-workspace-target-store.js';
import {JvmBuildMembershipStore} from './jvm-build-membership-store.js';
import {PythonAttributeObservationStore} from './python-attribute-observation-store.js';
import {PythonRegistryObservationStore} from './python-registry-observation-store.js';
import {createGoSourcePrerequisiteRecovery,readGoSourcePrerequisiteCapabilities} from './go-source-prerequisite.js';
import {AnalysisFrontierJobs,type FrontierQuery} from './analysis-frontier-jobs.js';
import {fileURLToPath} from 'node:url';
import {dirname} from 'node:path';
import {AnalysisFrontierLedger,resolveAnalysisImplementationDigest} from './analysis-frontier-ledger.js';
import {createAnalysisFrontierExecutor} from './analysis-frontier-executor.js';
import {normalizeAssuranceSpineAnalysisRequest,topologyResponse} from './assurance-spine.js';
import {verifyNerveGraphReceipt,type RuntimeTopologyEvidence} from '../runtime/nerve-graph.js';
import {prepareCompilerWriterAcquisition,type CompilerWriterAcquisitionRecovery,type PreparedCompilerWriterAcquisition} from './compiler-writer-acquisition.js';
import type {AssuranceSpineAnalysisResult,AssuranceSpineAnalysisRequest} from './assurance-spine.js';
import {planNativeEvaluationAcquisition,indexNativeEvaluationHistory,readNativeAcquisitionSchedule,nativeNominationKey,type NativeEvaluationBaseline} from './go-native-evaluation-acquisition.js';
import {assuranceDigest} from "@thewrkr/worlds";
import {planCompilerWriterAcquisition,planCarrierAcquisition,eligibleNativeResourceRetry,eligibleNativeImplementationRepair,validateStaticAcquisitionGeneration,acquireCompilerWriters,readCompilerWriterBlockedOwners,readCompilerWriterDirectorySchedule,readCompilerWriterEffectRepair} from "./compiler-writer-acquisition.js";
import { AssuranceEvidenceStore } from "./assurance-evidence-store.js";
import { CompilerEvidenceStore, type RetainedCompilerBaseline } from "./compiler-evidence-store.js";
import {goCoordinateEvidenceDigest,hasGoCoordinateCatalog} from '../evidence/go-historical-coordinates.js';
import {createGoDependencySourceResolver} from '../evidence/go-dependency-source.js';
import {hasGoBindingShards,type GoCompilerCallProjection} from '../evidence/go-compiler-calls.js';
import { CompilerSupplementStore } from "./compiler-supplement-store.js";
import {proxyHttpUpgrade} from '@thewrkr/worlds/http-upgrade-proxy';
import { materializeSourceCandidate, findSourceCandidate, importSourceCandidateDelta, retireSourceCandidate } from "@thewrkr/worlds/source-candidates";
import { timingSafeEqual, randomUUID, createPublicKey } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { GIT_EXACT_BYTES } from "../host-platform.js";
import { promisify } from "node:util";
import { AssuranceSpine, createAssuranceSpineHttpHandler, type AssuranceSpineSourceBroker } from "./assurance-spine.js";
import { verifyAppleHostedProvenance } from "./apple-hosted-provenance.js";
import { AssuranceProofJobs, type AssuranceProofAdmission, type AssuranceProofExecutor, type AssuranceProofJobRequest } from "./assurance-spine-jobs.js";
import { FileAssuranceAnalysisStore } from "./file-assurance-analysis-store.js";
import { WorldsDaemonClient, type WorldsDaemonOptions } from "./worlds-daemon.js";
import { WorldsDaemonExecutionPort, ResolveWorldsExecutor } from "./resolve-worlds-executor.js";
import {SourceGrantRegistry} from './source-grant-registry.js';
import {AttemptLeaseLedger,validateAttemptLease} from './attempt-lease.js';
import {parseWorldsIsolation,requireDedicatedTenantHost,type WorldsIsolation} from './worlds-isolation.js';
import type {AttemptLease} from './attempt-lease.js';
import {PhysicalCostLedger} from './physical-cost-lease.js';
import {PhysicalCostBridge,requireReservedPhysicalCostLease,type PhysicalCostBoundsProvider} from './physical-cost-bridge.js';
import {PhysicalCandidateLeaseIssuer,requireReservedCandidateLease,type CandidateBoundsProvider} from './physical-candidate-lease.js';
import {requireCandidateLeaseRequest} from '@thewrkr/worlds-contracts/candidate-lease';
import {receiveGuestCandidateProjection} from './guest-candidate-projection.js';
import {requireCandidateProjectionReservation,type CandidateProjectionReserve} from './candidate-projection-reservation.js';
import {verifySharedCandidateProjection} from './candidate-projection-readiness.js';
import { verifyProcessWorldDiscovery } from "./process-world-verification.js";
import { verifyModuleWorldDiscovery, verifyModuleWorldRebinding } from "./module-world-verification.js";

const exec = promisify(execFile);
const sourceId=/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u;

/** Repair the missing catalog of the actual historical witness before acquiring
 * unrelated native units. Only authenticated baseline iteration supplies work;
 * a newer empty trace cannot replace the historical catalog or its gaps. */
export async function planMissingCoordinateCatalog(input:{facts:readonly GoCompilerCallProjection[];rootPaths:readonly string[];baselines:()=>AsyncIterable<RetainedCompilerBaseline>;blocked:(baseline:RetainedCompilerBaseline)=>Promise<ReadonlySet<string>>;signal?:AbortSignal}) {
  const wanted=new Set(input.facts.filter(fact=>fact.coordinateGaps?.length&&!hasGoCoordinateCatalog(fact)).map(goCoordinateEvidenceDigest).filter((digest):digest is string=>typeof digest==='string'));
  if(!wanted.size)return null;
  for await(const baseline of input.baselines()){
    input.signal?.throwIfAborted();
    if(!wanted.has(baseline.evidenceDigest)||hasGoCoordinateCatalog(baseline.facts))continue;
    const sourcePath=(baseline.evidence as {sourcePath?:unknown})?.sourcePath;
    if(typeof sourcePath!=='string'||!input.rootPaths.includes(sourcePath))continue;
    const plan=planCompilerWriterAcquisition(baseline,[],await input.blocked(baseline));
    if(plan?.catalog)return plan;
  }
  return null;
}

/** Python attribute packets are retained for diagnostics, but the current
 * observer runs inside customer Python and reports no native coverage. It can
 * be modified or forged by that process, so it must not mint a complete
 * topology receipt. A future out-of-process collector needs its own admitted
 * trust contract before this bootstrap can be restored. */
export interface LocalSpineCapability {
  tenantId: string;
  repositoryId: string;
  sourceAccessRef: string;
  revision: string;
  root: string;
  packageManifestPaths?: string[];
  cacheDirectory?: string;
  /**
   * Exact is the safe default.  An operator may grant immutable ancestors of
   * the configured checkout for historical defect/fix replay.  This never
   * accepts another branch, a moving ref, or a caller-selected working path.
   */
  revisionPolicy?: "exact" | "reachable-history";
  /** Host-owned runtime observations. Their signed receipt and trust binding
   * are evaluated by Nerve; callers cannot inject them through HTTP. */
  runtimeEvidence?: RuntimeTopologyEvidence | RuntimeTopologyEvidence[];
}

/** Local and self-hosted source broker. Its mapping is operator configuration,
 * never a request field. The selected checkout is pinned to the configured
 * Git commit before Resolve reads it. */
export class LocalAssuranceSpineSourceBroker implements AssuranceSpineSourceBroker {
  readonly #capabilities: LocalSpineCapability[];
  readonly #candidateDirectory: string | undefined;
  readonly #historyDirectory: string | undefined;
  readonly #dynamic: SourceGrantRegistry | undefined;
  constructor(capabilities: LocalSpineCapability[], candidateDirectory?: string, dynamic?: SourceGrantRegistry) {
    this.#candidateDirectory = candidateDirectory;
    this.#historyDirectory = candidateDirectory ? resolve(candidateDirectory, "..", "historical-source-worktrees") : undefined;
    this.#dynamic=dynamic;
    this.#capabilities = capabilities.map(item => {
      if (item.revisionPolicy !== undefined && item.revisionPolicy !== "exact" && item.revisionPolicy !== "reachable-history") throw new Error("Local source capability revisionPolicy is invalid.");
      return { ...item, ...(item.packageManifestPaths ? { packageManifestPaths: [...item.packageManifestPaths] } : {}), ...(item.runtimeEvidence ? { runtimeEvidence: structuredClone(item.runtimeEvidence) } : {}) };
    });
  }

  private matches(input:{tenantId:string;repositoryId:string;sourceAccessRef:string;revision:string}):LocalSpineCapability[]{
    const granted=this.#dynamic?.get(input);
    if(this.#dynamic?.contains(input))return granted&&(granted.revision===input.revision||granted.revisionPolicy==='reachable-history')?[granted]:[];
    return this.#capabilities.filter(item=>item.tenantId===input.tenantId&&item.repositoryId===input.repositoryId&&item.sourceAccessRef===input.sourceAccessRef&&(item.revision===input.revision||item.revisionPolicy==='reachable-history'));
  }

  private candidateDirectory(input:{tenantId:string;repositoryId:string;sourceAccessRef:string}):string|undefined{
    if(!this.#candidateDirectory)return undefined;
    const current=this.#dynamic?.current(input);
    // A reissued grant gets a fresh candidate namespace. A candidate built
    // under a revoked epoch must be readmitted from the new authorized base.
    return current?resolve(this.#candidateDirectory,`grant-${current.generation}`):this.#candidateDirectory;
  }

  staticProofSourceRef(input:{tenantId:string;repositoryId:string}):string{
    if(this.#dynamic)throw Error('Dynamic proof requires source authority.');
    const matches=this.#capabilities.filter(item=>item.tenantId===input.tenantId&&item.repositoryId===input.repositoryId);
    if(matches.length!==1)throw Error('Static proof source authority is ambiguous or unavailable.');
    return matches[0]!.sourceAccessRef;
  }

  async check(input:{tenantId:string;repositoryId:string;sourceAccessRef:string;revision:string;generation?:number}){
    if(![input.tenantId,input.repositoryId,input.sourceAccessRef].every(value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value))||typeof input.revision!=='string'||!/^[a-f0-9]{40,64}$/u.test(input.revision)||input.generation!==undefined&&(!Number.isSafeInteger(input.generation)||input.generation<1))throw Error('Source capability check identity is invalid.');
    const current=this.#dynamic?.current(input);
    // Candidate heads are materialized from a granted base, so membership is
    // decided by the same pinned-source resolver used for execution. A source
    // epoch must still match the current dynamic grant before that lookup.
    let active=false;
    if(input.generation===undefined||current?.status==='active'&&current.generation===input.generation){
      try{await this.resolve(input);active=true;}
      catch(error){
        if(!(error instanceof Error)||!['Source capability does not grant this tenant, repository, and revision.','Candidate base is outside the granted source capability.'].includes(error.message))throw error;
      }
    }
    const latest=this.#dynamic?.current(input);
    if(current&&(latest?.generation!==current.generation||latest.status!=='active'))active=false;
    return {status:active?'active':'awaiting-provisioning',tenantId:input.tenantId,repositoryId:input.repositoryId,sourceAccessRef:input.sourceAccessRef,revision:input.revision,generation:this.#dynamic?.current(input)?.generation??null};
  }

  /** Reading an already retained proof needs the current operator grant, not
   * rematerialization of an old checkout. Historical/candidate extensions still
   * use the existing provenance checks before granting the requested revision. */
  async authorizeRetainedEvidence(input: {tenantId: string; repositoryId: string; revision: string; sourceAccessRef: string}): Promise<void> {
    const matches = this.matches(input);
    if (matches.length === 1 && matches[0]!.revision === input.revision) return;
    await this.resolve(input);
  }

  async admitCandidate(input: { tenantId: string; repositoryId: string; sourceAccessRef: string; baseRevision: string; patch: string; patchDigest: string }) {
    // Clone/apply spends local storage and compute before Worlds receives
    // the request. A proof AttemptLease cannot authorize this distinct work.
    if (Boolean(this.#dynamic)) throw Object.assign(new Error('Provisioned candidate materialization requires its own reserved source- and patch-bound monetary lease.'), { code: 'CANDIDATE_LEASE_REQUIRED' });
    const directory=this.candidateDirectory(input);
    if (!directory) throw new Error("Candidate admission requires durable operator storage.");
    const before=this.#dynamic?.current(input);
    if(await findSourceCandidate({tenantId:input.tenantId,repositoryId:input.repositoryId,revision:input.baseRevision,directory}))throw Error('A derived candidate cannot be used as another candidate base.');
    const base = await this.resolve({ tenantId: input.tenantId, repositoryId: input.repositoryId, sourceAccessRef: input.sourceAccessRef, revision: input.baseRevision });
    if(before&&(this.#dynamic?.current(input)?.generation!==before.generation||this.#dynamic?.current(input)?.status!=='active'))throw Error('Source grant rotated during candidate admission.');
    const sourceAuthority=before?{sourceAccessRef:input.sourceAccessRef,grantGeneration:before.generation}:undefined;
    const { repository, ...receipt } = await materializeSourceCandidate({ ...input, ...(sourceAuthority?{sourceAuthority}:{}), repository: base.root, directory });
    if(before&&(this.#dynamic?.current(input)?.generation!==before.generation||this.#dynamic?.current(input)?.status!=='active'))throw Error('Source grant rotated during candidate materialization.');
    return receipt;
  }

  /** A selected change (a pull-request merge) on a dedicated tenant VM, which
   * the worker funds by holding the VM's compute before starting it; the
   * caller checks the host, tenant and deadline. The candidate is built only
   * from the active grant's exact revision, bound to its epoch, and kept only
   * when its tree is the worker's provider-verified merge tree. */
  async admitDedicatedHostCandidate(input: { tenantId: string; repositoryId: string; sourceAccessRef: string; baseRevision: string; patch: string; patchDigest: string; expectedTree: string }) {
    return this.admitBoundedCandidate(input);
  }

  async admitOperatorCandidate(input: { tenantId: string; repositoryId: string; sourceAccessRef: string; baseRevision: string; patch: string; patchDigest: string; expectedTree: string }) {
    return this.admitBoundedCandidate(input);
  }

  private async admitBoundedCandidate(input: { tenantId: string; repositoryId: string; sourceAccessRef: string; baseRevision: string; patch: string; patchDigest: string; expectedTree: string }) {
    const grant=this.#dynamic?.current(input),capability=this.#dynamic?.get(input),directory=this.candidateDirectory(input);
    if(!grant||grant.status!=='active'||!capability||!directory)throw Error('Dedicated-host candidate requires the active provisioned source grant.');
    if(input.baseRevision!==capability.revision)throw Error('Dedicated-host candidate base must be the exact granted base revision.');
    const base=await this.resolve({tenantId:input.tenantId,repositoryId:input.repositoryId,sourceAccessRef:input.sourceAccessRef,revision:input.baseRevision});
    const sourceAuthority={sourceAccessRef:input.sourceAccessRef,grantGeneration:grant.generation};
    const {expectedTree,...candidate}=input;
    const {repository:_repository,...receipt}=await materializeSourceCandidate({...candidate,sourceAuthority,repository:base.root,directory} as Parameters<typeof materializeSourceCandidate>[0]);
    if(receipt.tree!==expectedTree){
      await retireSourceCandidate({tenantId:input.tenantId,repositoryId:input.repositoryId,sourceAuthority,baseRevision:input.baseRevision,patchDigest:input.patchDigest,directory:await realpath(directory)});
      throw Object.assign(Error('Dedicated-host candidate tree differs from the expected merge tree.'),{code:'CANDIDATE_TREE_MISMATCH'});
    }
    if(this.#dynamic?.current(input)?.generation!==grant.generation||this.#dynamic?.current(input)?.status!=='active')throw Error('Source grant rotated during candidate materialization.');
    return receipt;
  }

  /** Accept only a guest-derived commit under the currently active grant.
   * Transport and physical receiver storage admission are owned by the caller. */
  async importGuestCandidate(input:{tenantId:string;repositoryId:string;sourceAccessRef:string;grantGeneration:number;
    baseRevision:string;patchDigest:string;revision:string;tree:string;bundleFile:string;bundleBytes:number;
    bundleDigest:string;maxProjectedBytes:number;maxEntries:number}){
    const grant=this.#dynamic?.current(input),directory=this.candidateDirectory(input);
    if(!grant||grant.status!=='active'||grant.generation!==input.grantGeneration||!directory)
      throw Error('Candidate projection requires the active provisioned source-grant epoch.');
    const base=await this.resolve({tenantId:input.tenantId,repositoryId:input.repositoryId,
      sourceAccessRef:input.sourceAccessRef,revision:input.baseRevision});
    if(this.#dynamic?.current(input)?.generation!==grant.generation||this.#dynamic?.current(input)?.status!=='active')
      throw Error('Source grant rotated before candidate projection.');
    const {repository,...receipt}=await importSourceCandidateDelta({tenantId:input.tenantId,
      repositoryId:input.repositoryId,sourceAuthority:{sourceAccessRef:input.sourceAccessRef,grantGeneration:input.grantGeneration},
      baseRevision:input.baseRevision,patchDigest:input.patchDigest,revision:input.revision,tree:input.tree,
      repository:base.root,directory,bundleFile:input.bundleFile,bundleBytes:input.bundleBytes,
      bundleDigest:input.bundleDigest,maxProjectedBytes:input.maxProjectedBytes,maxEntries:input.maxEntries});
    if(this.#dynamic?.current(input)?.generation!==grant.generation||this.#dynamic?.current(input)?.status!=='active')
      throw Error('Source grant rotated during candidate projection.');
    return receipt;
  }

  async resolve(input: { tenantId: string; repositoryId: string; revision: string; sourceAccessRef: string }) {
    const directory=this.candidateDirectory(input);
    if (directory) {
      const before=this.#dynamic?.current(input);
      const candidate = await findSourceCandidate({ tenantId: input.tenantId, repositoryId: input.repositoryId, revision: input.revision, directory }) as Awaited<ReturnType<typeof findSourceCandidate>> & {sourceAuthority?:{sourceAccessRef:string;grantGeneration:number}};
      if (candidate) {
        if(before&&(this.#dynamic?.current(input)?.generation!==before.generation||this.#dynamic?.current(input)?.status!=='active'))throw Error('Source grant rotated during candidate lookup.');
        if(before?JSON.stringify(candidate.sourceAuthority)!==JSON.stringify({sourceAccessRef:input.sourceAccessRef,grantGeneration:before.generation}):candidate.sourceAuthority!==undefined)throw Error('Candidate belongs to a different source-grant epoch.');
        const grant = this.matches({...input,revision:candidate.baseRevision}).find(item=>item.revision===candidate.baseRevision);
        if (!grant) throw new Error("Candidate base is outside the granted source capability.");
        return { root: candidate.repository, revision: candidate.revision, ...(grant.cacheDirectory ? { cache: { directory: grant.cacheDirectory, sourceKey: candidate.revision } } : {}), inheritance: { baseRevision: candidate.baseRevision } };
      }
    }
    const matches = this.matches(input);
    if (matches.length !== 1) throw new Error("Source capability does not grant this tenant, repository, and revision.");
    const capability = matches[0]!;
    const root = await realpath(capability.root), info = await stat(root);
    if (!info.isDirectory()) throw new Error("Source capability root is not a directory.");
    const { stdout } = await exec("git", ["-C", root, "rev-parse", "HEAD"]);
    const pinned = stdout.trim().toLowerCase();
    if (pinned !== capability.revision.toLowerCase()) throw new SourceCheckoutMismatch();
    const resolvedRoot = capability.revision === input.revision
      ? root
      : await this.historicalWorktree(capability, root, input.revision);
    // The cache is operator-configured mutable state, not source input. Create
    // a fresh configured directory before canonicalizing it so a new self-hosted
    // deployment does not fail source admission solely because its empty volume
    // has not been initialized yet. Canonicalization and the checkout fence
    // below still reject a cache that aliases admitted source.
    if (capability.cacheDirectory) await mkdir(capability.cacheDirectory, { recursive: true, mode: 0o700 });
    const cache = capability.cacheDirectory ? await realpath(capability.cacheDirectory) : null;
    if (cache && (cache === resolvedRoot || cache.startsWith(`${resolvedRoot}${sep}`))) throw new Error("Source cache must be operator-owned storage outside the admitted checkout.");
    return { root: resolvedRoot, revision: input.revision, ...(capability.packageManifestPaths ? { packageManifestPaths: [...capability.packageManifestPaths] } : {}), ...(cache ? { cache: { directory: cache, sourceKey: input.revision } } : {}), ...(capability.runtimeEvidence ? { runtimeEvidence: structuredClone(capability.runtimeEvidence) } : {}) };
  }

  private async historicalWorktree(capability: LocalSpineCapability, root: string, revision: string): Promise<string> {
    if (capability.revisionPolicy !== "reachable-history" || !this.#historyDirectory) throw new Error("Source capability does not grant this historical revision.");
    const { stdout } = await exec("git", ["-C", root, "rev-parse", "--verify", `${revision}^{commit}`]);
    if (stdout.trim().toLowerCase() !== revision.toLowerCase()) throw new Error("Historical source revision does not resolve exactly.");
    try { await exec("git", ["-C", root, "merge-base", "--is-ancestor", revision, capability.revision]); }
    catch { throw new Error("Historical source revision is outside the operator-granted checkout history."); }
    await mkdir(this.#historyDirectory, { recursive: true, mode: 0o700 });
    const path = resolve(this.#historyDirectory, `${capability.tenantId}-${capability.repositoryId}-${revision}`);
    try {
      const existing = await realpath(path);
      const { stdout: current } = await exec("git", ["-C", existing, "rev-parse", "HEAD"]);
      if (current.trim().toLowerCase() !== revision.toLowerCase()) throw new Error("Historical source worktree identity conflicts with requested revision.");
      return existing;
    } catch (error) {
      if (!(error as NodeJS.ErrnoException).code || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    // Byte-exact checkout: source digests below are compared with git blobs.
    await exec("git", [...GIT_EXACT_BYTES, "-C", root, "worktree", "add", "--detach", path, revision]);
    const materialized = await realpath(path);
    const { stdout: current } = await exec("git", ["-C", materialized, "rev-parse", "HEAD"]);
    if (current.trim().toLowerCase() !== revision.toLowerCase()) throw new Error("Historical source worktree did not materialize the requested revision.");
    return materialized;
  }
}

function verifiedAssuranceCapabilities(remote:Record<string,unknown>|undefined,frontier:boolean):Record<string,unknown>{
  // A Worlds-advertised adapter alone is not enough: an old Resolve would
  // relay it without independently verifying its retained device receipt.
  const {fundedDeviceJobVerified:_untrusted,fundedBrowserJobVerified:_untrustedBrowser,...assurance}=remote??{};
  if(assurance.processControlGuests!==undefined&&!validProcessControlGuests(assurance.processControlGuests))throw Error("Invalid live process-control guest profile.");
  const claim=assurance.fundedDeviceJob as {version?:unknown;platforms?:unknown;settlement?:unknown}|undefined;
  const devices=assurance.deviceSurface as {platforms?:unknown}|undefined;
  const adapters=assurance.adapters as Array<{id?:unknown}>|undefined;
  const allowed=['linux-desktop-atspi-v2','android-emulator-v1'];
  const platforms=claim?.platforms;
  const devicePlatforms=devices?.platforms;
  const verified=claim?.version===1&&claim.settlement==='assurance-proof-job-v1'
    &&Array.isArray(platforms)&&platforms.length>0&&platforms.length<=2
    &&new Set(platforms).size===platforms.length&&platforms.every(platform=>allowed.includes(platform))
    &&Array.isArray(devicePlatforms)&&platforms.every(platform=>devicePlatforms.includes(platform))
    &&Array.isArray(adapters)&&platforms.every(platform=>adapters.some(adapter=>adapter.id===(platform==='linux-desktop-atspi-v2'?'device-atspi':'device-android')));
  const browser=assurance.fundedBrowserJob as {version?:unknown;driver?:unknown;settlement?:unknown;scope?:unknown;controlIsolation?:unknown}|undefined;
  const browserVerified=browser?.version===1&&browser.driver==='playwright-browser'
    &&browser.settlement==='assurance-proof-job-v1'&&browser.scope==='owned-repository-same-origin'
    &&browser.controlIsolation==='capability-authenticated-loopback-cdp-v1'
    &&Array.isArray(adapters)&&adapters.some(adapter=>adapter.id==='playwright-browser');
  return {...assurance,...(frontier?{analysisFrontier:{version:1}}:{}),...(verified?{fundedDeviceJobVerified:{version:1,platforms,settlement:'assurance-proof-job-v1',verifier:'resolve-device-receipt-v1'}}:{}),
    ...(browserVerified?{fundedBrowserJobVerified:{version:1,driver:'playwright-browser',settlement:'assurance-proof-job-v1',scope:'owned-repository-same-origin',verifier:'resolve-browser-receipt-v1',controlIsolation:'capability-authenticated-loopback-cdp-v1'}}:{})};
}

export async function startAssuranceSpineServer(input: { appleVerifierOnly?: true; host?: string; port: number; token: string; provisioningToken?: string; receiptKey: Uint8Array; capabilities: LocalSpineCapability[]; stateDirectory?: string; executor?: AssuranceProofExecutor; worlds?: WorldsDaemonOptions; localOperatorFundedProofs?: true; frontierMaxConcurrentScopes?:number; physicalCost?: {tariffsFile:string;signingKey:Uint8Array;issuerToken:string;recorderToken:string;boundsProvider?:PhysicalCostBoundsProvider;candidate?:{privateKeyPem:string;boundsProvider:CandidateBoundsProvider;projection:CandidateProjectionReserve}} }): Promise<Server> {
  if (input.appleVerifierOnly && (input.capabilities.length || input.stateDirectory || input.provisioningToken || input.worlds || input.executor || input.physicalCost || input.localOperatorFundedProofs))
    throw Error('Apple verifier service cannot hold source grants, state, or execution authority.');
  if (!Number.isInteger(input.port) || input.port < 0 || input.port > 65535) throw new Error("Assurance spine port is invalid.");
  if (input.localOperatorFundedProofs && (process.env.NODE_ENV === 'production'
    || !['127.0.0.1', 'localhost', '::1'].includes(input.host ?? '127.0.0.1')
    || input.physicalCost || !input.worlds
    || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(input.worlds.origin).hostname)))
    throw Error('Operator-funded local proofs require a nonproduction loopback Resolve and Worlds without a physical cost issuer.');
  if (input.token.length < 16 || /[\r\n\0]/u.test(input.token)) throw new Error("Assurance spine token is invalid.");
  if(input.provisioningToken!==undefined&&(!input.stateDirectory||input.provisioningToken.length<32||/[\r\n\0]/u.test(input.provisioningToken)||equal(input.provisioningToken,input.token)))throw Error('Source grant provisioning requires separate operator token and durable state.');
  if(input.provisioningToken&&input.capabilities.length)throw Error('Provisioned source authority cannot fall back to static grants.');
  if(input.physicalCost&&(!input.worlds||!input.provisioningToken||!input.stateDirectory||input.physicalCost.issuerToken.length<32||input.physicalCost.recorderToken.length<32||[input.token,input.provisioningToken,input.physicalCost.issuerToken,input.physicalCost.recorderToken].some((token,index,all)=>/[\r\n\0]/u.test(token)||all.indexOf(token)!==index)))throw Error('Physical cost control requires distinct private issuer and recorder tokens, provisioned source authority, Worlds, and durable state.');
  if(input.physicalCost&&typeof input.physicalCost.boundsProvider!=='function')throw Error('Paid physical cost control has no operator-owned live all-axis bounds provider; refuse startup before accepting customer work.');
  if(input.physicalCost?.candidate&&!input.worlds?.sourceGrantToken)
    throw Error('Paid candidate projection requires separate Worlds source-grant control for reader drain.');
  if(input.physicalCost?.candidate)
    await input.physicalCost.candidate.projection.assertReceiverRoot(input.stateDirectory!);
  const analyses = input.stateDirectory ? new FileAssuranceAnalysisStore(resolve(input.stateDirectory, "analyses")) : undefined;
  if (input.worlds && !analyses) throw new Error("Worlds-backed assurance requires an operator-owned state directory.");
  const sourceGrants=input.provisioningToken&&input.stateDirectory?await SourceGrantRegistry.open(input.stateDirectory):undefined;
  const attemptLeases=sourceGrants&&input.stateDirectory?await AttemptLeaseLedger.open(resolve(input.stateDirectory,'attempt-leases')):undefined;
  const broker = new LocalAssuranceSpineSourceBroker(input.capabilities, input.stateDirectory ? resolve(input.stateDirectory, "source-candidates") : undefined,sourceGrants);
  const evidenceStore = input.stateDirectory ? new AssuranceEvidenceStore(resolve(input.stateDirectory, "job-evidence")) : undefined;
  const compilerEvidence = input.stateDirectory ? new CompilerEvidenceStore(resolve(input.stateDirectory, "compiler-evidence"),evidenceStore) : undefined;
  const rustTargets=input.stateDirectory&&evidenceStore?new RustWorkspaceTargetStore(resolve(input.stateDirectory,'rust-workspace-targets'),evidenceStore):undefined;
  const jvmMemberships=input.stateDirectory&&evidenceStore?new JvmBuildMembershipStore(resolve(input.stateDirectory,'jvm-build-memberships'),evidenceStore):undefined;
  const pythonAttributes=input.stateDirectory&&evidenceStore?new PythonAttributeObservationStore(resolve(input.stateDirectory,'python-attribute-observations'),evidenceStore):undefined;
  const pythonRegistries=input.stateDirectory&&evidenceStore?new PythonRegistryObservationStore(resolve(input.stateDirectory,'python-registry-observations'),evidenceStore):undefined;
  const compilerSupplements = input.stateDirectory && evidenceStore ? new CompilerSupplementStore(resolve(input.stateDirectory,"compiler-supplements"),evidenceStore) : undefined;

  const worldsClient = input.worlds ? new WorldsDaemonClient(input.worlds) : null;
  const sourceAuthorityFor=async(request:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string})=>{
    if(!worldsClient)throw Error('Worlds source authority is unavailable.');
    // Analysis callers carry additional scheduling fields. The capability
    // boundary accepts only the exact source scope, never the whole request.
    const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,sourceAccessRef:request.sourceAccessRef,revision:request.revision};
    const local=await broker.check(scope);
    if(local.status!=='active')throw Error('Resolve source grant is not active.');
    const remote=await worldsClient.checkSourceCapability(scope) as {status?:unknown;grantGeneration?:unknown;tenantId?:unknown;repositoryId?:unknown;revision?:unknown;sourceAccessRef?:unknown};
    if(remote?.status!=='active'||remote.tenantId!==scope.tenantId||remote.repositoryId!==scope.repositoryId||remote.revision!==scope.revision||remote.sourceAccessRef!==scope.sourceAccessRef)throw Error('Worlds source grant differs from Resolve.');
    if(local.generation===null){if(remote.grantGeneration!=null&&remote.grantGeneration!==0)throw Error('Static Resolve and dynamic Worlds source authority differ.');return undefined;}
    if(!Number.isSafeInteger(local.generation)||local.generation<1||remote.grantGeneration!==local.generation)throw Error('Source-grant epoch differs between Resolve and Worlds.');
    return {sourceAccessRef:request.sourceAccessRef,grantGeneration:local.generation};
  };
  const physicalCostLedger=input.physicalCost&&input.stateDirectory?await PhysicalCostLedger.open(resolve(input.stateDirectory,'physical-cost'),input.physicalCost.signingKey):undefined;
  const physicalCost=physicalCostLedger&&input.physicalCost?new PhysicalCostBridge(physicalCostLedger,input.physicalCost.tariffsFile,input.physicalCost.signingKey,sourceAuthorityFor,input.physicalCost.boundsProvider):undefined;
  const candidateIssuer=physicalCostLedger&&input.physicalCost?.candidate?new PhysicalCandidateLeaseIssuer({ledger:physicalCostLedger,
    tariffsFile:input.physicalCost.tariffsFile,quoteKey:input.physicalCost.signingKey,
    candidatePrivateKey:input.physicalCost.candidate.privateKeyPem,sourceAuthority:sourceAuthorityFor,
    boundsProvider:async scope=>{
      if(!worldsClient||!input.stateDirectory)throw Error('Candidate issuer requires Worlds front and receiver storage');
      await input.physicalCost!.candidate!.projection.assertReceiverRoot(input.stateDirectory);
      await verifySharedCandidateProjection(resolve(input.stateDirectory,'source-candidates'),
        probe=>worldsClient.probeCandidateProjection(probe));
      return input.physicalCost!.candidate!.boundsProvider(scope);
    },
    projection:input.physicalCost.candidate.projection}):undefined;
  const candidatePublicKey=input.physicalCost?.candidate
    ?createPublicKey(input.physicalCost.candidate.privateKeyPem).export({type:'spki',format:'pem'}).toString():undefined;
  const readIsolation=async():Promise<WorldsIsolation|undefined>=>worldsClient
    ?parseWorldsIsolation((await worldsClient.capabilities() as {isolation?:unknown}|null)?.isolation):undefined;
  // A fixed-cost host pinned to one tenant bounds compute by its shape and
  // lifetime, so unleased work needs no quote. Returns the absolute abort time.
  const admitDedicatedHost=(isolation:WorldsIsolation|undefined,request:{tenantId:string;purpose?:'impact'|'proof';executionDeadline?:string}):number=>{
    const hostExpiresAt=requireDedicatedTenantHost(isolation,request.tenantId,Date.now());
    if(request.purpose!=='proof')return hostExpiresAt;
    const expiresAt=request.executionDeadline===undefined?Number.NaN:Date.parse(request.executionDeadline);
    if(!Number.isFinite(expiresAt)||expiresAt<=Date.now()||expiresAt-Date.now()>30*60_000)throw Error('Dedicated-host work requires an unexpired deadline within 30 minutes.');
    requireDedicatedTenantHost(isolation,request.tenantId,Date.now(),expiresAt);
    return expiresAt;
  };
  const reserveAttempt=async(request:{tenantId:string;repositoryId:string;revision:string;sourceAccessRef:string;attemptLease?:AttemptLease|undefined;purpose?:'impact'|'proof';executionDeadline?:string;fundingMode?:AssuranceProofJobRequest['fundingMode']},operationId:string,known?:{isolation:WorldsIsolation|undefined}):Promise<number|undefined>=>{
    if(!sourceGrants){
      if(request.attemptLease!==undefined)throw Error('Static source work cannot claim a provisioned attempt lease.');
      if(request.fundingMode==='dedicated-host')throw Error('Dedicated-host funding requires provisioned source authority.');
      return;
    }
    if(!attemptLeases)throw Error('Attempt lease ledger is unavailable.');
    const authority=await sourceAuthorityFor(request);
    if(!authority)throw Error('Provisioned attempt has no source-grant epoch.');
    if(request.attemptLease===undefined&&(request.fundingMode==='dedicated-host'||request.fundingMode===undefined&&!input.localOperatorFundedProofs)){
      const isolation=known?known.isolation:await readIsolation();
      if(request.fundingMode==='dedicated-host'||isolation?.class==='dedicated-tenant-vm')return admitDedicatedHost(isolation,request);
    }
    if(input.localOperatorFundedProofs && request.attemptLease===undefined){
      if(request.purpose!=='proof')return;
      const deadline=request.executionDeadline;
      if(!deadline)throw Error('Operator-funded analysis has no absolute execution deadline.');
      const expiresAt=Date.parse(deadline);
      if(!Number.isFinite(expiresAt)||expiresAt<=Date.now()||expiresAt-Date.now()>30*60_000)throw Error('Operator-funded work requires a deadline within 30 minutes.');
      return expiresAt;
    }
    if(!physicalCostLedger)throw Error('Provisioned attempt has no authenticated monetary ledger.');
    const lease=validateAttemptLease(request.attemptLease,{tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision,sourceAccessRef:authority.sourceAccessRef,grantGeneration:authority.grantGeneration});
    requireReservedPhysicalCostLease(lease,physicalCostLedger);
    attemptLeases.reserve(lease,operationId,{tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision,sourceAccessRef:authority.sourceAccessRef,grantGeneration:authority.grantGeneration});
    return Date.parse(lease.expiresAt);
  };
  const frontierLedger=input.stateDirectory?new AnalysisFrontierLedger(resolve(input.stateDirectory,"analysis-frontier-ledger"),input.receiptKey):undefined;
  let frontier:AnalysisFrontierJobs|undefined;
  const executionPort = worldsClient ? new WorldsDaemonExecutionPort(worldsClient, compilerEvidence ? async (request, evidence, digest, traceIds, baseline, signal) => {
    const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision};
    const retain=async()=>{await compilerEvidence.put(scope,evidence,digest,traceIds,baseline,request.sourceAuthority?.grantGeneration,signal);};
    if(frontierLedger)await frontierLedger.retain(scope,[digest],retain);else await retain();await frontier?.scopeEvidenceChanged(scope);
  } : undefined, evidenceStore, compilerSupplements ? async(request,retained,signal)=>{
    const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision};
    const retain=()=>compilerSupplements.put(scope,retained,signal);
    if(frontierLedger)await frontierLedger.retain(scope,retained.references.map(reference=>reference.adapterEvidenceDigest),retain);else await retain();await frontier?.scopeEvidenceChanged(scope);
  }:undefined, pythonAttributes ? async (request,evidence,digest,baseline)=>{
    const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision};
    const retain=()=>pythonAttributes.put(scope,evidence,digest,baseline);
    if(frontierLedger)await frontierLedger.retain(scope,[digest],retain);else await retain();
    await frontier?.scopeEvidenceChanged(scope);
  }:undefined, pythonRegistries ? async (request,evidence,digest,baseline)=>{
    const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision};
    const retain=()=>pythonRegistries.put(scope,evidence,digest,baseline);
    if(frontierLedger)await frontierLedger.retain(scope,[digest],retain);else await retain();
    await frontier?.scopeEvidenceChanged(scope);
  }:undefined, jvmMemberships||rustTargets ? async(request,evidence,digest,baseline)=>{
    const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision};
    const retain=async()=>{await jvmMemberships?.put(scope,evidence,digest,baseline);await rustTargets?.put(scope,evidence,digest,baseline);};
    if(frontierLedger)await frontierLedger.retain(scope,[digest],retain);else await retain();
    await frontier?.scopeEvidenceChanged(scope);
  }:undefined) : null;

  const proofJobAuthority:{jobs?:AssuranceProofJobs}={};
  // A post-execution proof hands the static acquisitions it nominated to one
  // detached revision-scoped job and settles on what has already settled.
  // Observed proof work keeps scheduling priority over this job, and the
  // frontier still runs one quantum per revision at a time.
  const enrichmentWork=new Map<string,string>();
  const scheduleStaticEnrichment=async(request:AssuranceSpineAnalysisRequest)=>{
    if(!frontier)return;
    const {requestId:_id,responseView:_view,...query}=request;
    const key=assuranceDigest({tenantId:query.tenantId,repositoryId:query.repositoryId,revision:query.revision,sourceAccessRef:query.sourceAccessRef,rootPaths:[...new Set(query.rootPaths??[])].sort()});
    const prior=enrichmentWork.get(key);
    if(prior&&['pending','running'].includes(await frontier.status(prior)??''))return;
    const joined=await frontier.join({...query,staticEnrichment:true});
    await frontier.detach(joined.work.id,joined.observerToken);
    enrichmentWork.set(key,joined.work.id);
  };
  // A proof's plan admits, per kind of execution of its own entry (driver,
  // source path, service entrypoint and the compiled inventory it observed),
  // only the newest completed execution that retained compiler evidence.
  // Graph identities are scoped by compiled inventory, so one execution of
  // each inventory keeps every plannable target while older sessions of the
  // same inventory add only their own session nodes. Narrowing a plan can
  // only cause the rerun an executed obligation outside it already causes;
  // it never certifies more.
  const planningRuntimeEvidence=async(request:AssuranceSpineAnalysisRequest,signal?:AbortSignal):Promise<ReadonlySet<string>|undefined>=>{
    const jobs=proofJobAuthority.jobs;if(!jobs||!compilerEvidence)return undefined;
    const authority=await sourceAuthorityFor(request),roots=new Set(request.rootPaths??[]);
    // Selection only narrows a plan; anything it cannot read admits everything.
    let retained:Map<string,string|undefined>;
    try{retained=await compilerEvidence.retainedRuntimeTransports({tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision},request.sourceAccessRef,signal);}catch{signal?.throwIfAborted();return undefined;}
    const latest=new Map<string,string>();
    let executions:Awaited<ReturnType<typeof jobs.completedExecutions>>;
    try{executions=await jobs.completedExecutions(request);}catch{signal?.throwIfAborted();return undefined;}
    for(const job of executions){
      if(assuranceDigest(job.request.sourceAuthority??null)!==assuranceDigest(authority??null)||!authority&&broker.staticProofSourceRef(job.request)!==request.sourceAccessRef)continue;
      const intent=(job.request.proofIntent as {nodes?:Array<{id?:unknown;driverId?:unknown;input?:{sourcePath?:unknown;scriptPath?:unknown;entrypointPath?:unknown}|null}>}|null)?.nodes??[];
      for(const node of job.nodes){
        const declared=intent.find(item=>item.id===node.nodeId),sourcePath=declared?.input?.sourcePath??declared?.input?.scriptPath,entrypoint=declared?.input?.entrypointPath;
        if(typeof declared?.driverId!=='string'||typeof sourcePath!=='string'||!roots.has(sourcePath)||!retained.has(node.adapterEvidenceDigest))continue;
        // An execution that reported no inventory is a kind of its own.
        const kind=JSON.stringify([declared.driverId,sourcePath,typeof entrypoint==='string'?entrypoint:null,retained.get(node.adapterEvidenceDigest)??node.adapterEvidenceDigest]);
        if(!latest.has(kind))latest.set(kind,node.adapterEvidenceDigest);
      }
    }
    return latest.size?new Set(latest.values()):undefined;
  };
  const spine = new AssuranceSpine({ scheduleStaticEnrichment, planningRuntimeEvidence, ...(rustTargets?{rustTargets}:{}), ...(jvmMemberships?{jvmMemberships}:{}), proofJobEvidence:async request=>{
    const jobs=proofJobAuthority.jobs;
    if(!jobs||!request.proofJobId||!request.proofAnalysisDigest)throw Error('Completed proof job authority is unavailable.');
    const job=await jobs.get(request.proofJobId),authority=await sourceAuthorityFor(request);
    // An independent assertion may diverge after the real product executed.
    // Its retained runtime evidence still needs analysis to deliver the failure.
    if(job.status!=='completed'||!job.result||!['passed','diverged'].includes(job.result.status)||job.request.tenantId!==request.tenantId||job.request.repositoryId!==request.repositoryId||job.request.revision!==request.revision||job.request.analysisDigest!==request.proofAnalysisDigest||assuranceDigest(job.request.sourceAuthority??null)!==assuranceDigest(authority??null)||assuranceDigest(job.request.attemptLease??null)!==assuranceDigest(request.attemptLease??null)||job.request.executionDeadline!==request.executionDeadline)throw Error('Post-execution analysis differs from the completed proof job.');
    if(!authority&&broker.staticProofSourceRef(job.request)!==request.sourceAccessRef)throw Error('Post-execution proof source differs from the static grant.');
    const evidence=new Set((job.result.nodes??[]).flatMap(node=>typeof node.adapterEvidenceDigest==='string'&&/^sha256:[a-f0-9]{64}$/u.test(node.adapterEvidenceDigest)?[node.adapterEvidenceDigest]:[]));
    if(!evidence.size)throw Error('Completed proof job has no retained adapter evidence.');
    return evidence;
  }, ...(executionPort && worldsClient && compilerEvidence && compilerSupplements && input.stateDirectory ? {recoverNativeSources:createGoSourcePrerequisiteRecovery({directory:resolve(input.stateDirectory,'source-prerequisite-acquisitions'),port:executionPort,sourceAuthority:sourceAuthorityFor,availableSources:async(request,files,signal)=>{const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision},supplements=await compilerSupplements.get(scope,signal),sources=[];
      const selected=selectGoSourceEvidence(supplements.inputs,files);
      for await(const baseline of compilerEvidence.nativeEvidence(scope,request.sourceAccessRef,signal,undefined,{evidenceDigests:selected}))sources.push(baseline);
      const read=createSourceGrantedGoSourceUnion(sources,supplements.inputs,request.revision);
      const runtime=supplements.inputs.flatMap((input,index)=>input.sourceSupplements?.length?[createGoDependencySourceResolver(input.baselineEvidence,supplements.facts[index]!,input.sourceSupplements)]:[]);
      return files.filter(file=>read(file)!==undefined||runtime.some(source=>source.dependencySource(file)!==undefined)).length;},reconcile:(identity,signal)=>worldsClient.assuranceEvidenceAcquisitionReconcile(identity,signal),capabilities:async signal=>readGoSourcePrerequisiteCapabilities(await worldsClient.capabilities(signal))})}:{}), ...(executionPort && compilerEvidence && analyses && input.stateDirectory && worldsClient ? {prepareWriterAcquisition: async (request,inputs,signal,facts,nativeHistory=[],runtimeBaselineDigests) => {
    const sourceAuthority=await sourceAuthorityFor(request),boundRequest={...request,...(sourceAuthority?{sourceAuthority}:{}),fundingMode:request.attemptLease?'paid' as const:'operator' as const};
    let planningPhase='coordinate-catalog';
    // Source authority is a hard prerequisite. Only the optional enrichment
    // planner below may degrade a bounded proof to an explicit incomplete cone.
    try {
    let scanPending=false;let retryAt:number|undefined;const defer=(at?:number)=>{scanPending=true;if(at!==undefined)retryAt=retryAt===undefined?at:Math.min(retryAt,at);};
    const action=(plan:Parameters<typeof acquireCompilerWriters>[0],recovery:CompilerWriterAcquisitionRecovery)=>{
      const boundRecovery={...recovery,sourceAuthority:sourceAuthorityFor};
      return Object.assign(
        (analysis:AssuranceSpineAnalysisResult)=>acquireCompilerWriters(plan,boundRequest,analysis,executionPort,input.receiptKey,boundRecovery,signal),
        {prepare:(analysis:AssuranceSpineAnalysisResult)=>prepareCompilerWriterAcquisition(plan,boundRequest,analysis,boundRecovery,signal)});
    };
    const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision};
    const scopeWithAccess={...scope,sourceAccessRef:request.sourceAccessRef},catalogDirectory=resolve(input.stateDirectory!,"compiler-acquisitions",assuranceDigest({...scopeWithAccess,...(sourceAuthority?{sourceAuthority}:{})}).slice(7));
    const available=new Set<string>(),catalogInput={facts:facts??[],rootPaths:request.rootPaths??[],baselines:async function*(){for await(const baseline of compilerEvidence.baselines(scope,request.sourceAccessRef,signal,facts)){if(runtimeBaselineDigests&&!runtimeBaselineDigests.has(baseline.evidenceDigest))continue;available.add(baseline.evidenceDigest);yield baseline;}},blocked:(baseline:RetainedCompilerBaseline)=>readCompilerWriterBlockedOwners(catalogDirectory,baseline,{...scopeWithAccess,...(sourceAuthority?{sourceAuthority}:{})},signal),...(signal?{signal}:{})};
    let catalog=await planMissingCoordinateCatalog(catalogInput);
    const missing=(facts??[]).filter(fact=>fact.coordinateGaps?.length&&!hasGoCoordinateCatalog(fact)).map(goCoordinateEvidenceDigest).filter((digest):digest is string=>typeof digest==='string'&&!available.has(digest));
    if(!catalog&&missing.length&&jobs){
      planningPhase='baseline-recovery';
      const recovered=await jobs.recoverCompilerBaselines({...scopeWithAccess,evidenceDigests:missing,signal:signal??AbortSignal.timeout(120000),reindex:(saved,result,active)=>executionPort.reindexRetainedResult(saved,result,request.sourceAccessRef,missing,active)});
      if(recovered.reindexed)catalog=await planMissingCoordinateCatalog(catalogInput);
    }
    if(catalog)return action(catalog,{directory:catalogDirectory,analyses,...(evidenceStore?{evidenceStore}:{}),reconcile:(identity,active)=>worldsClient.assuranceEvidenceAcquisitionReconcile(identity,active)});
    const nativeDirectory=resolve(input.stateDirectory!,"native-evaluation-acquisitions",assuranceDigest({...scope,sourceAccessRef:request.sourceAccessRef,...(sourceAuthority?{sourceAuthority}:{})}).slice(7));
    const nativeRecovery={directory:nativeDirectory,analyses,...(evidenceStore?{evidenceStore}:{}),reconcile:(identity:{requestId:string;tenantId:string;repositoryId:string},active?:AbortSignal)=>worldsClient.assuranceEvidenceAcquisitionReconcile(identity,active)};
    planningPhase='adapter-capabilities';
    const capabilities=await worldsClient.capabilities(signal) as {assurance?:{adapters?:Array<{id?:string;staticAcquisitionGeneration?:unknown}>}};
    const nativeAdapter=capabilities.assurance?.adapters?.find(adapter=>adapter.id==='go-native-evaluation');
    const generation=nativeAdapter?.staticAcquisitionGeneration===undefined?undefined:validateStaticAcquisitionGeneration(nativeAdapter.staticAcquisitionGeneration);
    const writerAdapter=capabilities.assurance?.adapters?.find(adapter=>adapter.id==='go-compiler-evidence');
    const writerGeneration=writerAdapter?.staticAcquisitionGeneration===undefined?undefined:validateStaticAcquisitionGeneration(writerAdapter.staticAcquisitionGeneration);
    planningPhase='native-schedule';
    const nativeSchedule=await readNativeAcquisitionSchedule(nativeDirectory,{...scope,sourceAccessRef:request.sourceAccessRef},signal,(descriptor,digest,active,onDeferred)=>eligibleNativeResourceRetry(descriptor,digest,executionPort,nativeRecovery,active,true,generation,onDeferred),generation?{current:generation,eligible:(descriptor,digest,active)=>eligibleNativeImplementationRepair(descriptor,digest,generation,executionPort,nativeRecovery,active,true)}:undefined);
    if(nativeSchedule.scanPending)defer();if(nativeSchedule.retryAt!==undefined)defer(nativeSchedule.retryAt);
    const nativeProgress=indexNativeEvaluationHistory(nativeHistory);
    let invalidNominationReported=false;
    const acquireNative=(baseline:NativeEvaluationBaseline)=>{
      const sourcePath=(baseline.evidence as {sourcePath?:unknown})?.sourcePath;
      if(typeof sourcePath!=="string"||!request.rootPaths?.includes(sourcePath))return undefined;
      // Evidence inherited from a base revision is not a nomination here:
      // Worlds acquires only for the revision a node actually observed.
      if((baseline.evidence as {source?:unknown})?.source!==request.revision)return undefined;
      const observation=baseline.evidence as {compilerAuthority?:{dependencyInventory?:{buildIdentityScope?:unknown}};compilerCalls?:{dependencyInventory?:{buildIdentityScope?:unknown}}};
      // A service trace can retain useful Go call evidence while its original
      // build is incomplete. Native evaluation requires the complete original
      // build identity; leave that work unproved instead of scheduling it.
      if((observation.compilerAuthority??observation.compilerCalls)?.dependencyInventory?.buildIdentityScope!=="complete-original-source-build-v2")return undefined;
      const fresh=()=>{
        let plan;
        try{plan=planNativeEvaluationAcquisition(baseline,inputs,nativeProgress,nativeSchedule.failuresFor(nativeNominationKey(baseline)));}
        catch(error){
          if((error as {code?:unknown})?.code!=='GO_EVALUATION_PROVENANCE_INVALID')throw error;
          // This immutable observation cannot nominate new native authority.
          // Continue to other retained baselines and the independent writer
          // queue; graph certification still requires their own causal proof.
          if(!invalidNominationReported){console.error(JSON.stringify({kind:'ResolveInvalidNativeNomination',code:'GO_EVALUATION_PROVENANCE_INVALID'}));invalidNominationReported=true;}
          return null;
        }
        return plan&&generation?{...plan,staticAcquisitionGeneration:generation}:plan;
      };
      const plan=nativeSchedule.repairs.get(nativeNominationKey(baseline))??nativeSchedule.retries.get(nativeNominationKey(baseline))??fresh();
      return plan?action(plan,nativeRecovery):undefined;
    };
    planningPhase='native-nomination';
    for(const baseline of nativeHistory){const next=acquireNative(baseline);if(next)return next;}
    planningPhase='compiler-baselines';
    for await(const baseline of compilerEvidence.baselines(scope,request.sourceAccessRef,signal,facts)){
      if(runtimeBaselineDigests&&!runtimeBaselineDigests.has(baseline.evidenceDigest))continue;
      planningPhase='compiler-baseline-native';
      const native=acquireNative(baseline);if(native)return native;
      const scopeWithAccess={...scope,sourceAccessRef:request.sourceAccessRef},directory=resolve(input.stateDirectory!,"compiler-acquisitions",assuranceDigest({...scopeWithAccess,...(sourceAuthority?{sourceAuthority}:{})}).slice(7));
      const writerRecovery={directory,analyses,...(evidenceStore?{evidenceStore}:{}),reconcile:(identity:{requestId:string;tenantId:string;repositoryId:string},active?:AbortSignal)=>worldsClient.assuranceEvidenceAcquisitionReconcile(identity,active)};
      planningPhase='writer-repair';
      if(writerGeneration){const repair=await readCompilerWriterEffectRepair(directory,baseline,inputs,{...scopeWithAccess,...(sourceAuthority?{sourceAuthority}:{})},boundRequest,writerGeneration,executionPort,writerRecovery,signal??AbortSignal.timeout(120000));if(repair)return action(repair,writerRecovery);}
      planningPhase='writer-schedule';
      const blocked=await readCompilerWriterBlockedOwners(directory,baseline,{...scopeWithAccess,...(sourceAuthority?{sourceAuthority}:{})},signal);
      const directorySchedule=await readCompilerWriterDirectorySchedule(directory,baseline,{...scopeWithAccess,...(sourceAuthority?{sourceAuthority}:{})},signal);
      const boundedProof=request.scope==='bounded-cone'&&request.purpose==='proof';
      // A sealed native receipt can name an already admitted carrier whose
      // bounded baseline projection omitted its body. Deliver that exact unit
      // before broad writer discovery, which may span unrelated packages.
      if(boundedProof){planningPhase='carrier-schedule';const carrier=planCarrierAcquisition(baseline,inputs,blocked);if(carrier)return action({...carrier,...(writerGeneration?{staticAcquisitionGeneration:writerGeneration}:{})},writerRecovery);}
      const index=hasGoBindingShards(baseline.facts)?baseline.facts.callBindingShards.index:undefined;
      const completeIndex=boundedProof&&index!==undefined&&!index.truncated&&!index.writerIndexTruncated&&!index.omittedOwners&&!index.omittedSites;
      if(!completeIndex&&directorySchedule.retryAt!==undefined)defer(directorySchedule.retryAt);
      const plan=planCompilerWriterAcquisition(baseline,inputs,blocked,directorySchedule.deferred,directorySchedule.retry,directorySchedule.offset,Boolean(facts?.some(item=>item.coordinateGaps?.length&&item.coordinateSourceInventoryDigest===baseline.facts.coordinateSourceInventoryDigest)),boundedProof);
      if(plan)return action(plan,writerRecovery);
      if(!boundedProof){planningPhase='carrier-schedule';const carrier=planCarrierAcquisition(baseline,inputs,blocked);if(carrier)return action({...carrier,...(writerGeneration?{staticAcquisitionGeneration:writerGeneration}:{})},writerRecovery);}
    }
    return {idle:{outcome:scanPending?"retry" as const:"fixedpoint" as const,...(retryAt===undefined?{}:{retryAt})}};
    } catch(error) {
      if(signal?.aborted||request.purpose!=="proof"||request.scope!=="bounded-cone")throw error;
      console.error(JSON.stringify({kind:'ResolveOptionalAcquisitionPlanningFailure',phase:planningPhase}));
      return {idle:{outcome:"fixedpoint" as const},planningIncomplete:true};
    }
  }} : {}), broker, receiptKey: input.receiptKey, ...(analyses ? { analyses } : {}), ...(compilerEvidence ? { compilerEvidence } : {}), ...(compilerSupplements ? {compilerSupplements} : {}) });
  const executor = input.executor ?? (input.worlds && analyses
    ? new ResolveWorldsExecutor({ analyses, receiptKey: input.receiptKey, worlds: executionPort! })
    : undefined);
  const authorizeProofSource=async(request:AssuranceProofJobRequest):Promise<void>=>{
    const authority=request.sourceAuthority;
    if(requestHttpSourceSet(request)&&(!authority||!sourceGrants))throw Object.assign(Error('HTTP source sets require dynamic grants for both repositories'),{name:'SourceAuthorityChangedError'});
    if(!worldsClient)throw Object.assign(new Error('Worlds is unavailable.'),{name:'SourceAuthorityChangedError'});
    if(!authority){
      if(sourceGrants)throw Object.assign(new Error('Dynamic proof request lacks its source-grant generation.'),{name:'SourceAuthorityChangedError'});
      const scope={tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision,sourceAccessRef:broker.staticProofSourceRef(request)};
      const local=await broker.check(scope),remote=await worldsClient.checkSourceCapability(scope) as {status?:unknown;grantGeneration?:unknown};
      if(local.status!=='active'||local.generation!==null||remote?.status!=='active'||remote.grantGeneration!=null)throw Object.assign(new Error('Static proof source authority is unavailable.'),{name:'SourceAuthorityChangedError'});
      return;
    }
    for(const member of httpSourceSetScopes(request)){
      if(typeof member.sourceAccessRef!=='string'||typeof member.grantGeneration!=='number'||!Number.isSafeInteger(member.grantGeneration))throw Object.assign(Error('Source-set member authority is absent'),{name:'SourceAuthorityChangedError'});
      const scope={tenantId:member.tenantId,repositoryId:member.repositoryId,sourceAccessRef:member.sourceAccessRef,revision:member.revision,generation:member.grantGeneration};
      const local=await broker.check(scope);
      if(local.status!=='active'||local.generation!==member.grantGeneration)throw Object.assign(new Error('Resolve source-grant generation is no longer active.'),{name:'SourceAuthorityChangedError'});
      const {generation:_localEpoch,...remoteScope}=scope;
      const remote=await worldsClient.checkSourceCapability(remoteScope) as {status?:unknown;grantGeneration?:unknown;tenantId?:unknown;repositoryId?:unknown;sourceAccessRef?:unknown;revision?:unknown};
      if(remote?.status!=='active'||remote.grantGeneration!==member.grantGeneration||remote.tenantId!==scope.tenantId||remote.repositoryId!==scope.repositoryId||remote.sourceAccessRef!==scope.sourceAccessRef||remote.revision!==scope.revision)throw Object.assign(new Error('Worlds source-grant generation differs from Resolve.'),{name:'SourceAuthorityChangedError'});
    }
  };
  const admitProof=async(request:AssuranceProofJobRequest):Promise<AssuranceProofAdmission>=>{
    const isolation=await readIsolation();
    // A dedicated VM serves one tenant: refuse any other tenant's proof, in
    // every funding mode, before it can be dispatched.
    const hostExpiresAt=isolation?.class==='dedicated-tenant-vm'?requireDedicatedTenantHost(isolation,request.tenantId,Date.now(),request.executionDeadline===undefined?undefined:Date.parse(request.executionDeadline)):undefined;
    const expiresAt=await reserveAttempt({tenantId:request.tenantId,repositoryId:request.repositoryId,revision:request.revision,sourceAccessRef:request.sourceAuthority?.sourceAccessRef??broker.staticProofSourceRef(request),attemptLease:request.attemptLease,purpose:'proof',...(request.executionDeadline?{executionDeadline:request.executionDeadline}:{}),...(request.fundingMode?{fundingMode:request.fundingMode}:{})},`proof:${request.requestId}`,{isolation});
    const bound=hostExpiresAt===undefined?expiresAt:Math.min(expiresAt??hostExpiresAt,hostExpiresAt);
    return {...(bound===undefined?{}:{expiresAt:bound}),...(isolation?{isolation}:{})};
  };
  const jobs = executor && input.stateDirectory ? new AssuranceProofJobs({ authorizeSource:authorizeProofSource, admitLease:admitProof, ...(executionPort?{retainDerived:(request,result,signal)=>executionPort.retainDerivedEvidence(request,result,signal)}:{}), directory: resolve(input.stateDirectory, "jobs"), executor, ...(evidenceStore ? {evidence: evidenceStore} : {}), ...(worldsClient ? { cleanup: async identity => await worldsClient.request("POST", `/v1/assurance/proofs/${encodeURIComponent(identity.requestId)}/cancel`, {tenantId:identity.tenantId,repositoryId:identity.repositoryId}) as {executionSettled?:boolean;recoveryObligation?:unknown}, recover: async (request, signal) => {
      let remote: {status?:unknown;executionSettled?:unknown;result?:unknown};
      try { remote = await worldsClient.assuranceProofReconcile(request, signal) as typeof remote; }
      catch (error) {
        if (!signal.aborted && error instanceof Error && ["ControlPlaneTransportError", "TimeoutError"].includes(error.name)) return { status: "pending" as const };
        throw error;
      }
      if (remote.status === "completed" && remote.executionSettled === true && remote.result && typeof remote.result === "object") return await executionPort!.verifyResult(remote.result, request, signal);
      if ((remote.status === "running" || remote.status === "cancelled") && remote.executionSettled === false) return { status: "pending" as const };
      if (remote.status === "absent" || (remote.status === "cancelled" || remote.status === "running") && remote.executionSettled === true) return null;
      throw new Error("Worlds returned an invalid recovery state.");
    } } : {}) }) : undefined;
  if(jobs)proofJobAuthority.jobs=jobs;
  await jobs?.initialize();
  const normalizeQuery=(query:FrontierQuery):FrontierQuery=>{
    // Older durable work has no proof-job binding. Decode its exact query so
    // restart and cancellation can settle it; the execution path still refuses
    // to certify it, and the public join route rejects new unbound requests.
    const legacy=query.acquisitionPhase==='post-execution'&&query.proofJobId===undefined&&query.proofAnalysisDigest===undefined;
    const {requestId:_id,responseView:_view,...normalized}=normalizeAssuranceSpineAnalysisRequest({...query,...(legacy?{acquisitionPhase:'pre-execution' as const}:{}),requestId:"frontier"});
    return legacy?{...normalized,acquisitionPhase:'post-execution'}:normalized;
  };
  const resolveGeneration=await resolveAnalysisImplementationDigest(resolve(dirname(fileURLToPath(import.meta.url)),".."));
  let cachedWorkerGeneration:{until:number;value:string}|undefined;let generationRead:Promise<string>|undefined;
  const workerGeneration=(signal:AbortSignal):Promise<string>=>{
    if(cachedWorkerGeneration&&cachedWorkerGeneration.until>Date.now())return Promise.resolve(cachedWorkerGeneration.value);
    if(!generationRead)generationRead=(async()=>{const capabilities=await worldsClient!.capabilities(AbortSignal.timeout(15000)) as {assurance?:{adapters?:Array<{id?:string;staticAcquisitionGeneration?:unknown}>}};const generation=capabilities.assurance?.adapters?.find(adapter=>adapter.id==='go-native-evaluation')?.staticAcquisitionGeneration;const value=assuranceDigest({version:1,resolveGeneration,worker:generation===undefined?capabilities:validateStaticAcquisitionGeneration(generation)});cachedWorkerGeneration={until:Date.now()+5000,value};return value;})().finally(()=>{generationRead=undefined;});
    signal.throwIfAborted();return generationRead;
  };
  const readFrontier=async(query:FrontierQuery,signal:AbortSignal)=>{
    if(sourceGrants?.current(query)?.status==='revoked')throw Object.assign(new Error('Analysis source grant has been revoked.'),{name:'SourceAuthorityChangedError'});
    await broker.authorizeRetainedEvidence(query);signal.throwIfAborted();
    return {frontierDigest:frontierLedger!.read(query).frontierDigest,implementationGeneration:await workerGeneration(signal)};
  };
  const recoveryFor=(reference:PreparedCompilerWriterAcquisition):CompilerWriterAcquisitionRecovery=>({
    directory:resolve(input.stateDirectory!,reference.requestId.startsWith('native-evaluation-')?'native-evaluation-acquisitions':'compiler-acquisitions',assuranceDigest({...reference.scope,...(reference.sourceAuthority?{sourceAuthority:reference.sourceAuthority}:{})}).slice(7)),analyses:analyses!,...(evidenceStore?{evidenceStore}:{}),sourceAuthority:sourceAuthorityFor,reconcile:(identity,signal)=>worldsClient!.assuranceEvidenceAcquisitionReconcile(identity,signal),
  });
  frontier=input.stateDirectory&&analyses&&executionPort&&worldsClient&&frontierLedger?await AnalysisFrontierJobs.open({
    directory:resolve(input.stateDirectory,'analysis-frontier-jobs'),normalizeQuery,readFrontier,maxConcurrentScopes:input.frontierMaxConcurrentScopes??hostFrontierScopes(),beforeQuantum:(work,nextAttempt)=>reserveAttempt(work.query,`frontier:${work.id}:${nextAttempt}`),
    ...createAnalysisFrontierExecutor({directory:resolve(input.stateDirectory,'analysis-frontier-quanta'),analyses,port:executionPort,key:input.receiptKey,recoveryFor,readFrontier,
      prepareAnalysis:async(work,signal)=>{
        await broker.authorizeRetainedEvidence(work.query);const before=frontierLedger.read(work.query);
        // A reconcile succeeds only when no retention started or finished since
        // `before`, so the frontier it leaves names exactly the evidence this
        // analysis read. Read it in the same synchronous step.
        let admittedFrontierDigest:string|undefined;
        const prepared=await spine.prepareAnalysis({...work.query,requestId:`frontier-${work.id}-${work.epoch}`},signal,async(knowledge,complete)=>{admittedFrontierDigest=complete&&frontierLedger.reconcile(work.query,knowledge,before.sequence)?frontierLedger.read(work.query).frontierDigest:undefined;});
        if(!prepared.acquisition&&!frontierLedger.read(work.query).clean)throw Error('Authenticated evidence frontier still needs reconciliation.');
        return {...prepared,...(admittedFrontierDigest!==undefined?{admittedFrontierDigest}:{})};
      },
    }),
  }):undefined;
  const frontierRoute=frontier?async(action:string,id:string|undefined,body:unknown)=>{
    if(!body||typeof body!=='object'||Array.isArray(body))throw Error('Invalid durable analysis request.');const data=body as Record<string,unknown>;
    let work;let tokens:{observerToken?:string;ownerToken?:string}={};let observerRequestId:string|undefined;
    if(action==='join'){
      const request=normalizeAssuranceSpineAnalysisRequest(data as unknown as Parameters<typeof normalizeAssuranceSpineAnalysisRequest>[0]);
      if(request.responseView!==undefined&&request.responseView!=='topology')throw Error('Durable analysis supports topology references only.');
      if(request.staticEnrichment!==undefined)throw Error('Static enrichment is scheduled by Resolve only.');
      const {requestId,responseView:_view,...query}=request;observerRequestId=requestId;await broker.authorizeRetainedEvidence(query);
      const unleased=!!sourceGrants&&query.attemptLease===undefined;
      const isolation=unleased&&!input.localOperatorFundedProofs?await readIsolation():undefined;
      const dedicatedHost=isolation?.class==='dedicated-tenant-vm';
      if(dedicatedHost)requireDedicatedTenantHost(isolation,query.tenantId,Date.now());
      const expiredOperatorProof=unleased&&(!!input.localOperatorFundedProofs||dedicatedHost)&&query.purpose==='proof'&&!!query.executionDeadline&&Date.parse(query.executionDeadline)<=Date.now();
      if(sourceGrants&&!expiredOperatorProof){const authority=await sourceAuthorityFor(query);if(!authority)throw Error('Provisioned analysis has no source-grant epoch.');if(!unleased||!input.localOperatorFundedProofs&&!dedicatedHost)validateAttemptLease(query.attemptLease,{tenantId:query.tenantId,repositoryId:query.repositoryId,revision:query.revision,sourceAccessRef:authority.sourceAccessRef,grantGeneration:authority.grantGeneration});else if(dedicatedHost)admitDedicatedHost(isolation,query);else if(query.purpose==='proof'&&(!query.executionDeadline||Date.parse(query.executionDeadline)-Date.now()>30*60_000))throw Error('Operator-funded analysis requires an unexpired deadline within 30 minutes.');}
      const joined=expiredOperatorProof?await frontier.rejoinTerminal(query,requestId):await frontier.join(query,requestId);work=joined.work;tokens={observerToken:joined.observerToken,...('ownerToken'in joined&&typeof joined.ownerToken==='string'?{ownerToken:joined.ownerToken}:{})};
    }else{
      if(!id)throw Error('Missing analysis work identity.');const owner=action==='cancel'||action==='resume',credential=data[owner?'ownerToken':'observerToken'];
      if(typeof credential!=='string'||Object.keys(data).some(key=>![owner?'ownerToken':'observerToken','requestId'].includes(key)))throw Error('Invalid analysis work credential.');
      const query=await frontier.authorizedQuery(id,credential,owner);await broker.authorizeRetainedEvidence(query);
      if(action==='detach'){await frontier.detach(id,credential);return {kind:'ResolveAnalysisWorkDetached',version:1,id};}
      if(action==='cancel'){await frontier.cancelWork(id,credential);return {kind:'ResolveAnalysisWorkCancelled',version:1,id};}
      if(action==='resume')work=await frontier.resumeWork(id,credential);else work=await frontier.observe(id,credential);
      if(data.requestId!==undefined){if(typeof data.requestId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(data.requestId))throw Error('Invalid observer correlation.');observerRequestId=data.requestId;}
    }
    let analysis;
    if(work.status==='fixedpoint'&&work.reference){const retained=await analyses!.get(work.reference.analysisDigest);if(!retained||retained.graphDigest!==work.reference.graphDigest||retained.repositoryId!==work.query.repositoryId||retained.revision!==work.query.revision)throw Error('Retained frontier analysis differs.');verifyNerveGraphReceipt(retained.receipt,retained.graph,input.receiptKey);analysis=topologyResponse(retained);}
    const publicWork={id:work.id,epoch:work.epoch,status:work.status,nextAt:work.nextAt,attempts:work.attempts,...(work.lastFailure?{lastFailure:work.lastFailure}:{}),...(work.reference?{reference:work.reference}:{})};
    return {kind:'ResolveAnalysisWork',version:1,work:publicWork,...tokens,...(observerRequestId?{observerRequestId}:{}),...(analysis?{analysis}:{})};
  }:undefined;
  const instanceId=randomUUID();let activeRequests=0,activeUpgrades=0;
  const candidateTransfers=new Map<string,number>();
  const candidateScopeLocks=new Map<string,Promise<void>>();
  const withCandidateScope=async<T>(value:unknown,action:()=>Promise<T>):Promise<T>=>{
    const scope=value as {tenantId?:unknown;repositoryId?:unknown}|null;
    if(!scope||typeof scope.tenantId!=='string'||typeof scope.repositoryId!=='string'
      ||!sourceId.test(scope.tenantId)||!sourceId.test(scope.repositoryId))
      throw Error('Candidate source-scope lock identity is invalid');
    const key=JSON.stringify([scope.tenantId,scope.repositoryId]),prior=candidateScopeLocks.get(key);
    let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve});
    candidateScopeLocks.set(key,held);
    if(prior)await prior;
    try{return await action()}finally{release();if(candidateScopeLocks.get(key)===held)candidateScopeLocks.delete(key)}
  };
  const candidateScopeKey=(scope:{tenantId:string;repositoryId:string;sourceAccessRef:string;grantGeneration:number})=>
    JSON.stringify([scope.tenantId,scope.repositoryId,scope.sourceAccessRef,scope.grantGeneration]);
  const activity=()=>{
    const counts={...(frontier?.activity()??{activeFrontierQuanta:0,pendingFrontierJobs:0,unsettledFrontierOwnership:0}),activeRequests:Math.max(0,activeRequests-1),activeAnalyses:spine.activity().activeAnalyses,activeUpgrades,...(jobs?.activity()??{activeJobs:0,pendingSubmissions:0,activeLocks:0})};
    return {kind:"ResolveServiceActivity",version:1,instanceId,observedAt:new Date().toISOString(),snapshotOnly:true,acceptingRequests:true,...counts,settled:Object.values(counts).every(value=>value===0)};
  };
  const baseReadiness=sourceGrants&&worldsClient?async(scope:{tenantId:string;repositoryId:string;sourceAccessRef:string;grantGeneration:number},signal:AbortSignal)=>{
    const current=sourceGrants.current(scope),capability=sourceGrants.get(scope);
    if(!current||current.status!=='active'||current.generation!==scope.grantGeneration||!capability)throw Error('Resolve physical base source-grant epoch is not active.');
    const authority=await sourceAuthorityFor({...scope,revision:capability.revision});
    if(authority?.grantGeneration!==scope.grantGeneration)throw Error('Resolve and Worlds physical base source epochs differ.');
    const value=await worldsClient.baseArtifactReadiness(scope,signal) as {kind?:unknown;version?:unknown;ready?:unknown;hostileCodeCertified?:unknown;isolation?:unknown;placement?:Record<string,unknown>;artifact?:Record<string,unknown>;scope?:unknown};
    const placement=value?.placement,artifact=value?.artifact,isolation=parseWorldsIsolation(value?.isolation);
    // An uncertified host is admissible only as a live VM pinned to this tenant.
    if(value?.hostileCodeCertified===false&&isolation?.class==='dedicated-tenant-vm')requireDedicatedTenantHost(isolation,scope.tenantId,Date.now());
    else if(value?.hostileCodeCertified!==true)throw Error('Worlds physical base readiness differs from the active source grant or pinned cache.');
    if(value?.kind!=='WorldsReusableBaseReadiness'||value.version!==1||value.ready!==true
      ||value.scope!=='operator-prepared-reusable-base-no-attempt-network-acquisition'
      ||!placement||placement.tenantId!==scope.tenantId||placement.repositoryId!==scope.repositoryId
      ||placement.sourceAccessRef!==scope.sourceAccessRef||placement.grantGeneration!==scope.grantGeneration
      ||typeof placement.placementId!=='string'||!placement.placementId||typeof placement.incarnation!=='string'||!placement.incarnation
      ||!artifact||typeof artifact.manifestSha256!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(artifact.manifestSha256)
      ||typeof artifact.rootfsSparseDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(artifact.rootfsSparseDigest)
      ||!Number.isSafeInteger(artifact.logicalBytes)||Number(artifact.logicalBytes)<1)throw Error('Worlds physical base readiness differs from the active source grant or pinned cache.');
    return value;
  }:undefined;
  // Source-only intake for QA. Resolve checks its own and Worlds's exact
  // grant epoch before and after the read; the result never certifies support.
  const repositoryAssessment=sourceGrants&&worldsClient?async(scope:{tenantId:string;repositoryId:string;sourceAccessRef:string;revision:string;grantGeneration:number},signal:AbortSignal)=>{
    const requireEpoch=async()=>{if((await sourceAuthorityFor(scope))?.grantGeneration!==scope.grantGeneration)throw Error('Repository assessment source-grant epoch is not active in Resolve and Worlds.');};
    await requireEpoch();
    const value=await worldsClient.repositoryAssessment(scope,signal);
    await requireEpoch();
    return requireRepositorySupportAssessment(value,scope.revision);
  }:undefined;
  const appleAwsCredentials = awsAppleVerificationCredentials(process.env);
  const handler = createAssuranceSpineHttpHandler({ spine, ...(appleAwsCredentials ? { awsApplePreflight: (authorities: unknown, iosVmQualification?: unknown) => inspectAwsAppleVerifier({ authorities, credentials: appleAwsCredentials, ...(iosVmQualification !== undefined ? {iosVmQualification} : {}), ...(process.env.RESOLVE_APPLE_IOS_VM_VERIFIER_PUBLIC_KEY ? {iosVmVerifierPublicKey:process.env.RESOLVE_APPLE_IOS_VM_VERIFIER_PUBLIC_KEY} : {}) }), awsAppleProof: (dispatch: unknown) => verifyAwsAppleHostedProvenance({ dispatch, credentials: appleAwsCredentials, ...(process.env.RESOLVE_APPLE_IOS_VM_VERIFIER_PUBLIC_KEY ? { iosVmVerifierPublicKey: process.env.RESOLVE_APPLE_IOS_VM_VERIFIER_PUBLIC_KEY } : {}) }) } : {}), appleProof: (dispatch, githubToken) => verifyAppleHostedProvenance({ dispatch, githubToken }), activity,admitAnalysis:request=>reserveAttempt(request,`direct:${assuranceDigest(request)}`),...(baseReadiness?{baseReadiness}:{}),...(repositoryAssessment?{repositoryAssessment}:{}),...(worldsClient?{checkSourceCapability:async(request:{tenantId:string;repositoryId:string;sourceAccessRef:string;revision:string;generation?:number})=>{const local=await broker.check(request);const {generation:_localEpoch,...remoteScope}=request;const remote=await worldsClient.checkSourceCapability(remoteScope) as {status?:unknown;grantGeneration?:unknown;tenantId?:unknown;repositoryId?:unknown;sourceAccessRef?:unknown;revision?:unknown};if(!remote||remote.tenantId!==request.tenantId||remote.repositoryId!==request.repositoryId||remote.sourceAccessRef!==request.sourceAccessRef||remote.revision!==request.revision||request.generation!==undefined&&remote.status==='active'&&remote.grantGeneration!==request.generation||!['active','awaiting-provisioning'].includes(String(remote.status)))throw Error('Worlds source capability response differs from requested authority.');return {...local,worlds:remote.status,status:local.status==='active'&&remote.status==='active'?'active':'awaiting-provisioning'};}}:{}),...(sourceGrants?{grant:async(action:'issue'|'observe'|'revoke',body:unknown)=>{
    const apply=async()=>{
    if(action==='issue'){
      if(input.physicalCost?.candidate){
        const scope=body as {tenantId?:unknown;repositoryId?:unknown}|null;
        if(!scope||typeof scope.tenantId!=='string'||typeof scope.repositoryId!=='string'
          ||await input.physicalCost.candidate.projection.hasRetainedScope({tenantId:scope.tenantId,
            repositoryId:scope.repositoryId}))
          throw Error('Prior candidate receiver hold must be retired before source-grant reissue.');
      }
      return sourceGrants.issue(body);
    }
    if(action==='observe')return sourceGrants.observe(body as Parameters<typeof sourceGrants.observe>[0]);
    if(input.physicalCost?.candidate){
      if(!worldsClient||!body||typeof body!=='object')throw Error('Shared candidate projection requires Worlds source control.');
      const scope=body as {tenantId:string;repositoryId:string;sourceAccessRef:string;generation:number};
      const remote=await worldsClient.observeSourceGrant({generation:0,tenantId:scope.tenantId,
        repositoryId:scope.repositoryId,sourceAccessRef:scope.sourceAccessRef}) as {status?:unknown;generation?:unknown;
          grantGeneration?:unknown;tenantId?:unknown;repositoryId?:unknown;sourceAccessRef?:unknown};
      if(!remote||remote.tenantId!==scope.tenantId||remote.repositoryId!==scope.repositoryId
        ||remote.sourceAccessRef!==scope.sourceAccessRef
        ||!Number.isSafeInteger(remote.generation)||!['active','revoked'].includes(String(remote.status)))
        throw Error('Worlds front grant differs; receiver projection cannot be retired.');
      const laterEpoch=remote.status==='active'&&Number.isSafeInteger(remote.grantGeneration)
        &&Number(remote.grantGeneration)>scope.generation;
      if(!laterEpoch&&remote.grantGeneration!==scope.generation)
        throw Error('Worlds front grant epoch differs from the retiring receiver projection.');
      // Worlds's journal requires revocation (and its reader drain) before
      // reissue. A newer same-ref epoch no longer reads this old namespace.
      if(remote.status==='active'&&!laterEpoch){
        const drained=await worldsClient.revokeSourceGrant({generation:Number(remote.generation),
          tenantId:scope.tenantId,repositoryId:scope.repositoryId,sourceAccessRef:scope.sourceAccessRef}) as {
          status?:unknown;grantGeneration?:unknown;tenantId?:unknown;repositoryId?:unknown;sourceAccessRef?:unknown};
        if(drained?.status!=='revoked'||drained.grantGeneration!==scope.generation
          ||drained.tenantId!==scope.tenantId||drained.repositoryId!==scope.repositoryId
          ||drained.sourceAccessRef!==scope.sourceAccessRef)
          throw Error('Worlds front readers were not drained for the exact source epoch.');
      }
    }
    const revoked=await sourceGrants.revoke(body);
    if(!jobs)throw Error('Proof job drain is unavailable after source revocation.');
    const proofJobDrain=await jobs.drainGrant({tenantId:revoked.tenantId,repositoryId:revoked.repositoryId,sourceAccessRef:revoked.sourceAccessRef,generation:revoked.generation});
    const active=candidateTransfers.get(candidateScopeKey({...revoked,grantGeneration:revoked.generation}))??0;
    // Source readers outside proof jobs are not yet scoped by grant. Defer
    // physical deletion unless the whole spine is quiet, including the
    // revocation request itself as the one permitted active HTTP request.
    const frontierActivity=frontier?.activity(),readers=Math.max(0,activeRequests-1)+activeUpgrades
      +spine.activity().activeAnalyses+(frontierActivity?.activeFrontierQuanta??0)
      +(frontierActivity?.pendingFrontierJobs??0)+(frontierActivity?.unsettledFrontierOwnership??0);
    if(active||readers)return {...revoked,proofJobDrain:{...proofJobDrain,status:'unsettled',uncertain:proofJobDrain.uncertain+active+readers},projectionRetirement:'pending-source-readers'};
    const projectionRetirement=proofJobDrain.status==='settled'&&input.physicalCost?.candidate
      ?await input.physicalCost.candidate.projection.retireGrant({tenantId:revoked.tenantId,
        repositoryId:revoked.repositoryId,sourceAccessRef:revoked.sourceAccessRef,generation:revoked.generation},proofJobDrain)
      :undefined;
    return {...revoked,proofJobDrain,...(projectionRetirement?{projectionRetirement}:{})};
    };
    return input.physicalCost?.candidate&&action!=='observe'
      ?withCandidateScope(body,apply):apply();
  },authenticateGrant:async(authorization:string|null)=>equal(authorization??'',`Bearer ${input.provisioningToken}`)}:{}),...(frontierRoute?{frontier:frontierRoute}:{}), authorizeEvidence: request => broker.authorizeRetainedEvidence(request), ...(worldsClient ? { capabilities: async()=>{const value=await worldsClient.capabilities() as {assurance?:Record<string,unknown>;isolation?:unknown};const isolation=parseWorldsIsolation(value.isolation);return {...value,...(isolation?{isolation}:{}),assurance:verifiedAssuranceCapabilities(value.assurance,Boolean(frontier))};}, jvmSource: async(request,signal)=>{const grant=await broker.resolve(request);const facts=validateJvmSourceFacts(await worldsClient.jvmSource(request,signal),request);const files=new Map<string,string>();for(const path of request.sourcePaths){const read=await exec("git",["-C",grant.root,"show",request.revision+":"+path],{encoding:"utf8",maxBuffer:1024*1024,signal});files.set(path,read.stdout);}await broker.resolve(request);return verifyJvmSourceBytes(facts,files);}, moduleResources: async (request, signal) => { await broker.resolve(request); return worldsClient.moduleResources(request, signal); }, processBoundaries: async (request, signal) => { const { observed: _observed, ...grant } = request as typeof request & { observed?: unknown }; await broker.resolve(grant); return verifyProcessWorldDiscovery(await worldsClient.processBoundaries(request, signal), grant); }, moduleBoundaries: async (request, signal) => { await broker.resolve(request); return verifyModuleWorldDiscovery(await worldsClient.moduleBoundaries(request, signal), request); }, rebindModuleWorld: async (request, signal) => { await broker.resolve(request); return verifyModuleWorldRebinding(await worldsClient.rebindModuleWorld(request, signal), request); }, surface: async (action, request, signal) => { await broker.resolve(request); const value=await worldsClient.surface(action, request, signal); return action === "deviceClose" ? verifyDeviceReceipt(value,request.revision) : value; }, rebindCandidate: async (request: { tenantId: string; repositoryId: string; sourceAccessRef: string; revision: string; boundaryBindings: unknown; controls: unknown }) => { await broker.resolve(request); return worldsClient.rebindCandidate(request); }, admitCandidate: async (body: { tenantId: string; repositoryId: string; sourceAccessRef: string; baseRevision: string; patch: string; patchDigest: string; expectedTree?: string; fundingMode?: string; executionDeadline?: string }) => {
    const {fundingMode,executionDeadline,expectedTree,...request}=body;
    if(fundingMode!==undefined||expectedTree!==undefined||executionDeadline!==undefined){
      // A dedicated tenant VM is billed by its measured run from the worker's
      // hold, so its selected change needs no candidate lease: only the pinned
      // tenant, a bounded deadline the host outlives, and the exact granted base.
      if(!sourceGrants||typeof expectedTree!=='string'||!/^[a-f0-9]{40,64}$/u.test(expectedTree)||typeof executionDeadline!=='string')
        throw Error('Invalid bounded candidate admission.');
      if(fundingMode==='dedicated-host') admitDedicatedHost(await readIsolation(),{tenantId:request.tenantId,purpose:'proof',executionDeadline});
      else if(fundingMode==='operator'&&input.localOperatorFundedProofs){
        const deadline=Date.parse(executionDeadline);
        if(!Number.isFinite(deadline)||new Date(deadline).toISOString()!==executionDeadline||deadline<=Date.now()||deadline-Date.now()>30*60_000)
          throw Error('Operator candidate deadline must be within 30 minutes.');
        const controls=(await worldsClient.capabilities() as {assurance?:{operatorProofControls?:{version?:unknown;egress?:unknown;funding?:unknown;maxWallMs?:unknown}}}).assurance?.operatorProofControls;
        if(controls?.version!==1||controls.egress!=='denied'||controls.funding!==undefined||controls.maxWallMs!==30*60_000)
          throw Error('Operator candidate requires bounded local Worlds controls.');
      }else throw Error('Invalid bounded candidate funding mode.');
      if(!await sourceAuthorityFor({...request,revision:request.baseRevision}))throw Error('Bounded candidate base has no source-grant epoch.');
      const local=fundingMode==='operator'?await broker.admitOperatorCandidate({...request,expectedTree}):await broker.admitDedicatedHostCandidate({...request,expectedTree});
      const remote=await worldsClient.admitCandidate({...request,expectedTree,fundingMode,executionDeadline}) as Record<string,unknown>;
      if(!remote||["tenantId","repositoryId","baseRevision","patchDigest","revision","tree"].some(key=>remote[key]!==local[key as keyof typeof local])||JSON.stringify(remote.sourceAuthority??null)!==JSON.stringify((local as typeof local&{sourceAuthority?:unknown}).sourceAuthority??null))
        throw new Error("Worlds and Resolve candidate identities differ.");
      return local;
    }
    // Patch materialization needs a distinct CandidateLease. A proof attempt
    // lease cannot pay for it; deny provisioned work before touching source.
    if(sourceGrants)throw Error('CANDIDATE_LEASE_REQUIRED: provisioned candidate materialization has no reserved monetary lease.');
    const local = await broker.admitCandidate(request);
    const remote = await worldsClient.admitCandidate(request) as Record<string, unknown>;
    if (!remote || ["tenantId", "repositoryId", "baseRevision", "patchDigest", "revision", "tree"].some(key => remote[key] !== local[key as keyof typeof local]) || JSON.stringify(remote.sourceAuthority??null)!==JSON.stringify((local as typeof local & {sourceAuthority?:unknown}).sourceAuthority??null)) throw new Error("Worlds and Resolve candidate identities differ.");
    return local;
  } } : {}), ...(jobs ? { jobs } : {}), authenticate: async authorization => equal(authorization ?? "", `Bearer ${input.token}`) });
  const server = createServer(async (request, response) => {
    activeRequests++;
    try {
    if (input.appleVerifierOnly && (request.method !== 'POST' || ![
      '/v1/assurance/apple/verify', '/v1/assurance/apple/aws/preflight', '/v1/assurance/apple/aws/verify',
    ].includes(new URL(request.url ?? '/', 'http://localhost').pathname))) {
      response.writeHead(404).end(); return;
    }
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of request) { bytes += chunk.length; if (bytes > 1024 * 1024) { response.writeHead(413).end(); return; } chunks.push(chunk); }
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : Buffer.concat(chunks);
    const pathname=new URL(request.url??'/', 'http://localhost').pathname;
    if(pathname.startsWith('/v1/assurance/physical-cost/')){
      const send=(status:number,value:unknown)=>{response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify(value));};
      const route=pathname.slice('/v1/assurance/physical-cost/'.length);
      const credential=request.headers.authorization;
      const issuer=physicalCost&&typeof credential==='string'&&equal(credential,`Bearer ${input.physicalCost!.issuerToken}`);
      const recorder=physicalCost&&typeof credential==='string'&&equal(credential,`Bearer ${input.physicalCost!.recorderToken}`);
      if(request.headers.origin||!physicalCost||!(route==='observations'?recorder:issuer)){send(401,{error:'Unauthorized'});return;}
      try{
        const value=body?JSON.parse(body.toString('utf8')):undefined;
        if(route==='quotes'&&request.method==='POST'){send(200,await physicalCost.issue(value));return;}
        if(route==='candidate-quotes'&&request.method==='POST'){
          if(!candidateIssuer)throw Error('Candidate monetary issuer has no trusted bounds provider.');
          const operation=(value as {operation?:unknown}|undefined)?.operation;
          send(200,await withCandidateScope(operation,()=>candidateIssuer.issue(value)));return;
        }
        if(route==='observations'&&request.method==='POST'){send(200,physicalCost.record(value));return;}
        if(route==='status'&&request.method==='POST'){send(200,physicalCost.status((value as {leaseId?:unknown}|undefined)?.leaseId));return;}
        send(404,{error:'Unknown physical cost operation'});
      }catch(error){send(409,{error:error instanceof Error?error.message:'Physical cost operation failed',
        ...(error&&typeof error==='object'&&'code' in error&&error.code==='PHYSICAL_BOUNDS_UNAVAILABLE_NO_HOST_HOLD'
          ?{code:error.code}: {})});}
      return;
    }
    if((pathname==='/v1/assurance/candidates/prepare'||pathname==='/v1/assurance/candidates/status'||pathname==='/v1/assurance/candidates/export')&&request.method==='POST'){
      const send=(status:number,value:unknown)=>{response.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});response.end(JSON.stringify(value));};
      if(request.headers.origin||!equal(request.headers.authorization??'',`Bearer ${input.token}`)
        ||!candidateIssuer||!candidatePublicKey||!physicalCostLedger||!worldsClient){send(401,{error:'Candidate authority unavailable'});return;}
      let activeCandidateKey:string|undefined;
      try{
        const value=body?JSON.parse(body.toString('utf8')):undefined;
        if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Candidate request is invalid');
        const candidateRequest=pathname.endsWith('/export')?(value as {candidateRequest?:unknown}).candidateRequest:value;
        if(!candidateRequest||typeof candidateRequest!=='object'||Array.isArray(candidateRequest)
          ||pathname.endsWith('/export')&&(Object.keys(value).sort().join(',')!=='candidateRequest,offset'
            ||!Number.isSafeInteger((value as {offset?:unknown}).offset)||(value as {offset:number}).offset<0))
          throw Error('Candidate source export request is invalid');
        const historic=!pathname.endsWith('/prepare');
        const lease=requireReservedCandidateLease((candidateRequest as {candidateLease?:unknown}).candidateLease,candidatePublicKey,
          physicalCostLedger,historic?0:Date.now());
        requireCandidateLeaseRequest(lease,candidateRequest,candidatePublicKey,historic?0:Date.now());
        await input.physicalCost!.candidate!.projection.assertReceiverRoot(input.stateDirectory!);
        const projection=requireCandidateProjectionReservation(
          await input.physicalCost!.candidate!.projection.assert(lease.operation),lease.operation);
        if(![2,3].includes(lease.version)||lease.projectionDigest!==projection.digest)
          throw Error('Signed candidate lacks the exact durable receiver storage reservation');
        activeCandidateKey=candidateScopeKey(lease.operation);
        candidateTransfers.set(activeCandidateKey,(candidateTransfers.get(activeCandidateKey)??0)+1);
        const project=async(remote:{candidate?:Record<string,any>;physical?:Record<string,any>})=>{
          if(remote.candidate?.kind!=='WorldsGuestCandidateWorkspaceResult'||remote.candidate.operationId!==lease.operation.operationId
            ||remote.candidate.tree!==lease.operation.expectedTree
            ||remote.candidate.sourceAuthority?.sourceAccessRef!==lease.operation.sourceAccessRef
            ||remote.candidate.sourceAuthority?.grantGeneration!==lease.operation.grantGeneration
            ||remote.candidate.candidateFunding?.monetaryLeaseId!==lease.monetaryLeaseId
            ||remote.candidate.candidateFunding?.quoteDigest!==lease.quoteDigest
            ||remote.candidate.quota?.kernelVerified!==true||remote.candidate.workspaceCleanup?.mountReleased!==true
            ||remote.physical?.settled!==true||remote.physical.provenance?.purpose!=='candidate-prepare'
            ||remote.physical.provenance?.jobId!==lease.operation.operationId
            ||remote.physical.provenance?.resultDigest!==assuranceDigest(remote.candidate))
            throw Error('Settled guest candidate is unavailable for projection');
          const receipt=await receiveGuestCandidateProjection({candidateRequest,
            candidate:{tenantId:lease.operation.tenantId,repositoryId:lease.operation.repositoryId,
              sourceAccessRef:lease.operation.sourceAccessRef,grantGeneration:lease.operation.grantGeneration,
              baseRevision:lease.operation.baseRevision,patchDigest:lease.operation.patchDigest,
              operationId:lease.operation.operationId,revision:remote.candidate.revision,
              tree:remote.candidate.tree,sourceDelta:remote.candidate.sourceDelta},
            stagingDirectory:resolve(input.stateDirectory!,'candidate-delta-staging'),
            reservation:projection,exportChunk:(request,signal)=>worldsClient.exportCandidateDelta(request,signal),
            importCandidate:request=>broker.importGuestCandidate(request)});
          const projected=await input.physicalCost!.candidate!.projection.markProjected(lease.operation,
            remote.candidate.revision,remote.candidate.tree);
          const front=await worldsClient.checkSourceCapability({tenantId:lease.operation.tenantId,
            repositoryId:lease.operation.repositoryId,sourceAccessRef:lease.operation.sourceAccessRef,
            revision:remote.candidate.revision}) as {status?:unknown;grantGeneration?:unknown;
              tenantId?:unknown;repositoryId?:unknown;sourceAccessRef?:unknown;revision?:unknown};
          if(front?.status!=='active'||front.grantGeneration!==lease.operation.grantGeneration
            ||front.tenantId!==lease.operation.tenantId||front.repositoryId!==lease.operation.repositoryId
            ||front.sourceAccessRef!==lease.operation.sourceAccessRef||front.revision!==remote.candidate.revision)
            throw Error('Worlds front cannot read the exact projected candidate under this grant');
          const authority=await sourceAuthorityFor({tenantId:lease.operation.tenantId,repositoryId:lease.operation.repositoryId,
            revision:lease.operation.baseRevision,sourceAccessRef:lease.operation.sourceAccessRef});
          if(!authority||authority.grantGeneration!==lease.operation.grantGeneration)
            throw Error('Candidate source-grant epoch rotated after projection');
          return {...remote,projection:{source:receipt,storage:projected}};
        };
        if(pathname.endsWith('/prepare')){
          const authority=await sourceAuthorityFor({tenantId:lease.operation.tenantId,repositoryId:lease.operation.repositoryId,
            revision:lease.operation.baseRevision,sourceAccessRef:lease.operation.sourceAccessRef});
          if(!authority||authority.grantGeneration!==lease.operation.grantGeneration)throw Error('Candidate source-grant epoch is inactive');
          const remote=await worldsClient.prepareCandidate(value) as {candidate?:Record<string,any>;physical?:Record<string,any>};
          if(remote?.candidate?.kind!=='WorldsGuestCandidateWorkspaceResult'||remote.candidate.version!==1
            ||remote.candidate.operationId!==lease.operation.operationId||remote.candidate.tree!==lease.operation.expectedTree
            ||remote.candidate.sourceAuthority?.sourceAccessRef!==lease.operation.sourceAccessRef
            ||remote.candidate.sourceAuthority?.grantGeneration!==lease.operation.grantGeneration
            ||remote.candidate.candidateFunding?.monetaryLeaseId!==lease.monetaryLeaseId
            ||remote.candidate.candidateFunding?.quoteDigest!==lease.quoteDigest
            ||remote.candidate.quota?.kernelVerified!==true||remote.candidate.workspaceCleanup?.mountReleased!==true
            ||remote.candidate.sourceDelta?.kind!=='WorldsCandidateGitBundleDelta'
            ||remote.candidate.sourceDelta?.baseRevision!==lease.operation.baseRevision
            ||remote.candidate.sourceDelta?.revision!==remote.candidate.revision
            ||remote.candidate.sourceDelta?.tree!==lease.operation.expectedTree
            ||!Number.isSafeInteger(remote.candidate.sourceDelta?.bytes)
            ||!/^sha256:[a-f0-9]{64}$/u.test(remote.candidate.sourceDelta?.digest??'')
            ||remote.physical?.settled!==true||remote.physical.provenance?.purpose!=='candidate-prepare'
            ||remote.physical.provenance?.jobId!==lease.operation.operationId
            ||remote.physical.provenance?.resultDigest!==assuranceDigest(remote.candidate))
            throw Error('Worlds candidate or settled host receipt differs from the funded operation');
          send(200,await project(remote));
        }else if(pathname.endsWith('/export')){
          const authority=await sourceAuthorityFor({tenantId:lease.operation.tenantId,repositoryId:lease.operation.repositoryId,
            revision:lease.operation.baseRevision,sourceAccessRef:lease.operation.sourceAccessRef});
          if(!authority||authority.grantGeneration!==lease.operation.grantGeneration)throw Error('Candidate export source-grant epoch is inactive');
          send(200,await worldsClient.exportCandidateDelta(value));
        }else{
          const status=await worldsClient.candidateStatus(value) as {status?:string;candidate?:Record<string,any>;physical?:Record<string,any>};
          send(200,status.status==='settled'?await project(status):status);
        }
      }catch(error){send(409,{error:error instanceof Error?error.message:'Candidate operation failed'});}
      finally{if(activeCandidateKey){const left=(candidateTransfers.get(activeCandidateKey)??1)-1;
        if(left>0)candidateTransfers.set(activeCandidateKey,left);else candidateTransfers.delete(activeCandidateKey);}}
      return;
    }
    const controller = new AbortController();
    const disconnect = (): void => { if (!response.writableEnded) controller.abort(new Error("Assurance caller disconnected.")); };
    response.once("close", disconnect);
    const responseBody = await handler(new Request(`http://${request.headers.host ?? "localhost"}${request.url ?? "/"}`, { method: request.method ?? "GET", headers: request.headers as HeadersInit, signal: controller.signal, ...(body ? { body } : {}) }));
    response.off("close", disconnect);
    if (response.destroyed) return;
    response.writeHead(responseBody.status, Object.fromEntries(responseBody.headers)); response.end(Buffer.from(await responseBody.arrayBuffer()));
    } catch { if(!response.destroyed&&!response.headersSent)response.writeHead(500).end();else if(!response.destroyed)response.destroy(); }
    finally { activeRequests--; }
  });
  server.on('upgrade',(request,socket,head)=>{
    if(!input.worlds||!equal(request.headers.authorization??'',`Bearer ${input.token}`)){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return;}
    const url=new URL(request.url??'/', 'http://localhost');
    if(!/^\/v1\/assurance\/browser\/[a-f0-9-]{36}\/cdp$/u.test(url.pathname)||!/^([a-f0-9]{64})$/u.test(url.searchParams.get('cap')??'')){socket.destroy();return;}
    activeUpgrades++;socket.once("close",()=>{activeUpgrades--;});
    proxyHttpUpgrade(request,socket,head,{url:new URL(url.pathname+url.search,input.worlds.origin).href,authorization:`Bearer ${input.worlds.token}`,expiresAt:Date.now()+3600000,onClose:event=>{process.stderr.write(`RESOLVE_CDP_RELAY_CLOSE=${JSON.stringify({hop:'resolve-upgrade',browserId:url.pathname.split('/')[4],...event})}\n`);}});
  });
  await new Promise<void>((resolvePromise, reject) => { server.once("error", reject); server.listen(input.port, input.host ?? "127.0.0.1", () => { server.off("error", reject); resolvePromise(); }); });
  // Stop owned job execution before releasing its leases and ledgers. Otherwise
  // a closed HTTP listener leaves active proof timers and containers running.
  server.once("close",()=>{void (async()=>{try{await jobs?.close();}finally{try{await frontier?.close();}finally{frontierLedger?.close();attemptLeases?.close();physicalCostLedger?.close();}}})().catch(()=>{});});
  return server;
}

/** Exact projection of Worlds's source-only RepositorySupportAssessment. */
function requireRepositorySupportAssessment(input:unknown,revision:string){
  const value=input as {kind?:unknown;version?:unknown;revision?:unknown;status?:unknown;applicationSupport?:unknown;verified?:unknown;readiness?:unknown;reasonCode?:unknown;route?:unknown;nextAction?:unknown;targets?:unknown;uncertaintyCodes?:unknown;sourceEvidence?:unknown}|null;
  const code=(entry:unknown):entry is string=>typeof entry==='string'&&/^[A-Z][A-Z0-9_]{0,127}$/u.test(entry);
  const targets=value?.targets as Array<{targetId?:unknown;runtime?:unknown;preflight?:unknown;reasonCodes?:unknown}>|undefined;
  const evidence=value?.sourceEvidence as {status?:unknown;entries?:unknown}|undefined;
  const entries=evidence?.entries as Array<{path?:unknown;digest?:unknown}>|undefined;
  const evidencePath=(path:unknown):path is string=>typeof path==='string'&&path.length>0&&path.length<=1024
    &&!path.startsWith('/')&&!path.includes('\\')&&!path.includes('\0')
    &&path.split('/').every(part=>part.length>0&&part!=='.'&&part!=='..');
  const readiness=Array.isArray(value?.readiness)?value.readiness:[];
  const consistent=value?.status==='preflight-admitted'
    ?readiness[0]==='source-inspected'&&value.route!==null&&value.nextAction==='materialize-and-verify'
      &&targets?.length===1&&targets[0]?.preflight==='admitted'
    :value?.status==='measurement-required'
      ?readiness[0]==='source-inspected'&&value.route===null&&value.nextAction==='measured-discovery'
        &&targets?.every(target=>target.preflight==='measurement-required')
      :value?.status==='discovery-refused'
        ?value.route===null&&value.nextAction===null&&targets?.length===0
        :false;
  if(!value||typeof value!=='object'||Array.isArray(value)||value.kind!=='RepositorySupportAssessment'||value.version!==1||value.revision!==revision
    ||!['preflight-admitted','measurement-required','discovery-refused'].includes(String(value.status))
    ||value.applicationSupport!=='unverified'||value.verified!==false
    ||readiness.length!==4||!['source-inspected','source-uninspected'].includes(readiness[0])
    ||readiness[1]!=='build-unverified'||readiness[2]!=='runtime-unverified'||readiness[3]!=='behavior-unverified'
    ||!consistent
    ||value.reasonCode!==null&&!code(value.reasonCode)
    ||value.route!==null&&(typeof value.route!=='string'||!/^[a-z][a-z0-9-]{0,63}$/u.test(value.route))
    ||!['materialize-and-verify','measured-discovery',null].includes(value.nextAction as string|null)
    ||!Array.isArray(targets)||targets.length>128
    ||targets.some(target=>!target||typeof target!=='object'||typeof target.targetId!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(target.targetId)
      ||typeof target.runtime!=='string'||!/^[A-Za-z0-9._+-]{1,80}$/u.test(target.runtime)
      ||!['admitted','measurement-required'].includes(String(target.preflight))
      ||!Array.isArray(target.reasonCodes)||target.reasonCodes.length>64||target.reasonCodes.some(reason=>!code(reason)))
    ||!Array.isArray(value.uncertaintyCodes)||value.uncertaintyCodes.length>256||value.uncertaintyCodes.some(reason=>!code(reason))
    ||!evidence||typeof evidence!=='object'||Array.isArray(evidence)||Object.keys(evidence).sort().join()!=='entries,status'
    ||!['complete','bounded','unavailable'].includes(String(evidence.status))||!Array.isArray(entries)||entries.length>128
    ||entries.some(entry=>!entry||typeof entry!=='object'||Array.isArray(entry)||Object.keys(entry).sort().join()!=='digest,path'
      ||!evidencePath(entry.path)||typeof entry.digest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(entry.digest))
    ||entries.some((entry,index)=>index>0&&(entries[index-1]!.path as string).localeCompare(entry.path as string)>=0)
    ||(evidence.status==='unavailable')===(entries.length>0)
    ||readiness[0]==='source-uninspected'&&(value.status!=='discovery-refused'||evidence.status!=='unavailable'))
    throw Error('Worlds repository assessment is invalid or not bound to the requested revision.');
  return {kind:'RepositorySupportAssessment' as const,version:1 as const,revision,status:value.status,applicationSupport:'unverified' as const,verified:false as const,
    readiness:[...readiness],reasonCode:value.reasonCode,route:value.route,nextAction:value.nextAction,
    targets:targets.map(target=>({targetId:target.targetId,runtime:target.runtime,preflight:target.preflight,reasonCodes:[...target.reasonCodes as string[]]})),
    uncertaintyCodes:[...value.uncertaintyCodes],sourceEvidence:{status:evidence.status,entries:entries.map(entry=>({path:entry.path,digest:entry.digest}))}};
}
function equal(left: string, right: string): boolean { const a = Buffer.from(left), b = Buffer.from(right); return a.length === b.length && timingSafeEqual(a, b); }

/** Distinct revisions analysed at once when the operator sets no bound: a
 * proof's base and head revisions are separate scopes, so one slot would make
 * them wait for each other. Each slot may hold a large graph, so the host keeps
 * 4 GiB of memory and 2 CPUs per slot, from 1 to 4 slots. */
function hostFrontierScopes():number{
  return Math.max(1,Math.min(4,Math.floor(totalmem()/(4*1024**3)),Math.floor(availableParallelism()/2)));
}
