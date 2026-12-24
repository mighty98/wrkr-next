import {markAnalysisPreparationFailure} from '../service/analysis-work-failure.js';
import {rustCrateSourceFacts,resolveRustCrateRootImports,type RustCrateSourceFacts} from './rust-crate-source.js';
import {rustWorkspaceTopologyFor,rustObservedCrateRoots,rustObservedPackageContext,type RustWorkspaceTopology} from '../evidence/rust-workspace-topology.js';
import {goCallableRequiresInstantiation} from "@thewrkr/worlds/go-call-instantiation";
import {createGoDependencySourceResolver,type GoDependencySourceBatch} from "../evidence/go-dependency-source.js";
import {goBindingActualInputs, goBindingFormalInputs, goVariadicInputSteps} from "@thewrkr/worlds/go-variadic-pack";
import {getGoNativeCompilerAuthority,copyGoNativeCompilerDependencySources,verifyGoCompilerEvidence,compilerEvidenceAuthorityPayload,type AdmittedGoNativeCompilerAuthority} from "../evidence/go-native-compiler-authority.js";
import {goSourceWorld,inheritedGoSourceWorld} from "../evidence/go-source-world.js";
import {verifyGoCompilerPhysicalSources} from "../evidence/go-compiler-physical-source.js";
import { createGoEvaluationObservationJoin } from "../evidence/go-evaluation-observation-join.js";
import {deriveAdmittedGoCoordinateResolutions,goCoordinateAuthorityIdentity} from '../evidence/go-historical-coordinates.js';
import type {GoHistoricalCoordinateResolutions} from '@thewrkr/worlds/go-source-coordinate-remapping';
import {admitGoArgumentCopySupplements,getAdmittedGoArgumentCopies,type AdmittedGoArgumentCopies} from '../evidence/go-argument-copy-supplement.js';
import { iterateGoObservedCalls } from "@thewrkr/worlds/go-observed-calls";
import {admitGoCarrierSupplements,getAdmittedGoCarrierView,type AdmittedGoCarrierSupplement} from '../evidence/go-carrier-supplement.js';
import { assuranceDigest } from "@thewrkr/worlds";
import {admitGoWriterAuthoritySupplements,getAdmittedGoWriterAuthority,type AdmittedGoWriterAuthority,type WriterAuthorityBatch} from "../evidence/go-writer-authority-supplement.js";
import {admitGoWriterDirectory} from "../evidence/go-writer-directory.js";
import {admitGoStartupFlow,getGoStartupFlowView,GoStartupFlowAdmissionError,RejectedGoStartupProjection} from "../evidence/go-startup-flow.js";
import { admitGoEvaluationSupplements, materializeAdmittedGoEvaluation, createAdmittedGoEvaluationSummaryResolver, type AdmittedGoEvaluationSupplement, type EvaluationSupplementBatch } from "../evidence/go-evaluation-supplement.js";
import {verifyGoCarrierFlowSources,materializeGoCarrierFlow,goCarrierFlowInputKey} from "../evidence/go-carrier-flow.js";
import { createGoInitializationObservationJoin } from "../evidence/go-initialization-observation-join.js";
import { verifyGoEvaluationSources, materializeGoEvaluationProvenance, goEvaluationCallKey, goEvaluationNodeReferences, type GoEvaluationNode, type GoFunctionEvaluationSummary } from "../evidence/go-evaluation-provenance.js";
import { goInitializationCalleeRegistry, goInitializationEffectKey, goInitializationRefinements, effectiveGoInitializerEvaluation, effectiveGoInitializationLocalStatus } from "../evidence/go-initialization-callees.js";
import type { GoInitializationEffectReference } from "../evidence/go-dependency-initialization.js";
import { verifyGoCompilerCallEvidence, hasGoCarrierFlow, hasGoPhysicalCoordinates, hasGoEvaluationProvenance, hasGoInitialization, getGoArgumentCopies, goArgumentCopyKey, hasGoBindingShards, hasGoResultBindings, hasGoRepositoryEffects, hasGoExecutionModeCoverage, resolvedGoCall, sameGoSourceBuild, verifyGoCallBindings, getGoCallBindings, getGoUnreadWriterCandidates, getGoResultWriterCandidates, getGoLocalResultStoreAliases, goDeclarationDependencyPackages, goDependencyVerificationFrontier, goCompilerEffectRegistry, goCompilerEffectLookup, type GoCompilerCallProjection, type GoCompilerSemanticFacts } from "../evidence/go-compiler-calls.js";
import { goEffectReferenceKey, type GoEffectReference } from "../evidence/go-repository-effects.js";
import { goSourceFormalVerifier } from "../evidence/go-source-formals.js";
import { verifiedGoValueEffect, verifiedGoInputReadEffect, verifyGoDependencyProjection } from "../evidence/go-dependency-inventory.js";
import { createSourceStringResolver } from "./source-string-constants.js";
import { createRpcSourceContractDiscovery } from "./rpc-source-contracts.js";
import { execFile } from "node:child_process";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, readdir, readlink, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { replaceFile } from "../host-platform.js";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { nominateStateIdentityCandidates, type StateIdentityCandidate } from "./state-identity-candidates.js";
import { createEcmaProjectResolver } from "./ecma-project-resolution.js";
import { BUILTIN_TOPOLOGY_PACKS, rustLibraryTarget, extractEcmaSymbolFacts, extractSourceTopology, extractTopologyComponent, isTopologyManifestPath, resolveEcmaImportCandidates, topologyAdapterForManifest, type TopologyCapabilityPack, type TopologyResourceIdentity, type TopologySourceObservation } from "./topology-packs.js";
import { verifyRuntimeTopologyReceipt, type RuntimeTopologyClosureClaim, type RuntimeTopologyDomainAuthorityTrust, type RuntimeTopologyReceipt } from "./runtime-topology.js";
import { gitWorktreeDigest } from "../evidence/tree.js";
import { NerveShardCache } from "./nerve-shard-cache.js";
import { walkNerveGraph, reconstructNervePath, type NerveWalkStep } from "./nerve-traversal.js";
import { verifySourceContractCandidate, verifySourceContractInputs, type SourceContractCandidate } from "./source-contract.js";
import { verifyProtocolResourcePolicy, type ProtocolResourcePolicy } from "./protocol-resource-policy.js";
import { adaptWorldsSymbolicCommandLanguageObservation, type NerveOpenDomainDescriptor, type WorldsSymbolicCommandLanguageObservation } from "./worlds-symbolic-command-domain.js";
import { checkRuntimeOperationCancellation, reportRuntimeOperationProgress } from "./operation-ledger.js";
import { extractPythonSymbolFacts } from "./python-symbol-facts.js";

const exec = promisify(execFile);
const MAX_TEXT_SOURCE_BYTES = 16_000_000;
const MAX_GENERATED_OR_STRUCTURED_BYTES = 64_000_000;
// Raw source buffers and parser ASTs coexist while a file is analyzed. Four
// concurrent 64 MB structured sources cap this phase near 256 MB before
// analyzer overhead instead of allowing the former 64-file fan-out to retain
// multiple gigabytes on a large repository.
const topologyPackDigest = moduleDigest("topology-packs", new URL("./topology-packs.js", import.meta.url));
const sqlLineageDigest = moduleDigest("sql-lineage", new URL("./sql-lineage.js", import.meta.url));
const topologyAnalyzerDigest = Promise.all([topologyPackDigest, sqlLineageDigest]).then((digests) => sha256(digests.join("\0")));
const nerveEngineDigest = Promise.all([
  moduleDigest("nerve-graph", new URL(import.meta.url)),
  moduleDigest("nerve-traversal", new URL("./nerve-traversal.js", import.meta.url)),
  moduleDigest("python-symbol-facts", new URL("./python-symbol-facts.js", import.meta.url)),
  topologyAnalyzerDigest,
  moduleDigest("ecma-project-resolution", new URL("./ecma-project-resolution.js", import.meta.url)),
  moduleDigest("source-contract", new URL("./source-contract.js", import.meta.url)),
  moduleDigest("rpc-source-contracts", new URL("./rpc-source-contracts.js", import.meta.url)),
  moduleDigest("source-string-constants", new URL("./source-string-constants.js", import.meta.url)),
  moduleDigest("workspace-source-exports", new URL("./workspace-source-exports.js", import.meta.url)),
  moduleDigest("go-compiler-calls", new URL("../evidence/go-compiler-calls.js", import.meta.url)),
  moduleDigest("go-storage-assignment-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-storage-assignment"))),
  moduleDigest("go-closure-source", new URL("../evidence/go-closure-source.js", import.meta.url)),
  moduleDigest("go-closure-captures-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-closure-captures"))),
  moduleDigest("go-call-instantiation", new URL("../evidence/go-call-instantiation.js", import.meta.url)),
  moduleDigest("go-instantiated-effects", new URL("../evidence/go-instantiated-effects.js", import.meta.url)),
  moduleDigest("go-dependency-inventory", new URL("../evidence/go-dependency-inventory.js", import.meta.url)),
  moduleDigest("go-initialization-callees", new URL("../evidence/go-initialization-callees.js", import.meta.url)),
  moduleDigest("go-initialization-observation-join", new URL("../evidence/go-initialization-observation-join.js", import.meta.url)),
  moduleDigest("go-dependency-initialization", new URL("../evidence/go-dependency-initialization.js", import.meta.url)),
  moduleDigest("go-repository-effects", new URL("../evidence/go-repository-effects.js", import.meta.url)),
  moduleDigest("go-coordinate-remapping", new URL(import.meta.resolve("@thewrkr/worlds/go-source-coordinate-remapping"))),
  moduleDigest("go-coordinate-mapper", new URL("./go-source-coordinates.mjs", import.meta.resolve("@thewrkr/worlds/go-source-coordinate-remapping"))),
  moduleDigest("go-historical-coordinates", new URL("../evidence/go-historical-coordinates.js", import.meta.url)),
  moduleDigest("go-source-coordinates", new URL("../evidence/go-source-coordinates.js", import.meta.url)),
  moduleDigest("go-carrier-supplement", new URL("../evidence/go-carrier-supplement.js", import.meta.url)),
  moduleDigest("go-carrier-flow", new URL("../evidence/go-carrier-flow.js", import.meta.url)),
  moduleDigest("go-carrier-flow-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-carrier-flow"))),
  moduleDigest("go-evaluation-provenance", new URL("../evidence/go-evaluation-provenance.js", import.meta.url)),
  moduleDigest("go-dependency-source", new URL("../evidence/go-dependency-source.js", import.meta.url)),
  moduleDigest("retained-build-observation",new URL("../evidence/retained-build-observation.js",import.meta.url)),
  moduleDigest("rust-workspace-targets",new URL("../evidence/rust-workspace-targets.js",import.meta.url)),
  moduleDigest("rust-crate-source",new URL("./rust-crate-source.js",import.meta.url)),
  moduleDigest("rust-workspace-topology",new URL("../evidence/rust-workspace-topology.js",import.meta.url)),
  moduleDigest("rust-workspace-targets-contract",new URL(import.meta.resolve("@thewrkr/worlds/rust-workspace-targets"))),
  moduleDigest("jvm-build-membership", new URL("../evidence/jvm-build-membership.js", import.meta.url)),
  moduleDigest("jvm-build-membership-contract", new URL(import.meta.resolve("@thewrkr/worlds/jvm-build-membership"))),
  moduleDigest("go-native-compiler-authority", new URL("../evidence/go-native-compiler-authority.js", import.meta.url)),
  moduleDigest("go-compiler-source-file-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-compiler-source-file"))),
  moduleDigest("go-receiver-adjustment-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-receiver-adjustment"))),
  moduleDigest("go-variadic-pack-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-variadic-pack"))),
  moduleDigest("go-slice-values-source",new URL("../evidence/go-slice-values-source.js",import.meta.url)),
  moduleDigest("go-slice-values-contract",new URL(import.meta.resolve("@thewrkr/worlds/go-slice-values"))),
  moduleDigest("go-callable-return-source",new URL("../evidence/go-callable-return-source.js",import.meta.url)),
  moduleDigest("go-callable-return-contract",new URL(import.meta.resolve("@thewrkr/worlds/go-callable-return"))),
  moduleDigest("go-declaration-identities-contract",new URL(import.meta.resolve("@thewrkr/worlds/go-declaration-identities"))),
  moduleDigest("go-declaration-identities",new URL("../evidence/go-declaration-identities.js",import.meta.url)),
  moduleDigest("go-literal-callables",new URL("../evidence/go-literal-callables.js",import.meta.url)),
  moduleDigest("go-literal-callables-contract",new URL(import.meta.resolve("@thewrkr/worlds/go-literal-callables"))),
  moduleDigest("go-evaluation-control-source", new URL("../evidence/go-evaluation-control-source.js", import.meta.url)),
  moduleDigest("go-evaluation-control-flow-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-evaluation-control-flow"))),
  moduleDigest("go-nominated-instance-roots-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-nominated-instance-roots"))),
  moduleDigest("go-call-instantiation-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-call-instantiation"))),
  moduleDigest("go-instantiated-effects-contract", new URL("./go-instantiated-effects.mjs", import.meta.resolve("@thewrkr/worlds/go-call-instantiation"))),
  moduleDigest("go-evaluation-observation-join", new URL("../evidence/go-evaluation-observation-join.js", import.meta.url)),
  moduleDigest("go-evaluation-supplement", new URL("../evidence/go-evaluation-supplement.js", import.meta.url)),
  moduleDigest("go-writer-authority-supplement", new URL("../evidence/go-writer-authority-supplement.js", import.meta.url)),
  moduleDigest("go-writer-directory", new URL("../evidence/go-writer-directory.js", import.meta.url)),
  moduleDigest("go-startup-flow", new URL("../evidence/go-startup-flow.js", import.meta.url)),
  moduleDigest("go-startup-flow-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-startup-flow"))),
  moduleDigest("go-startup-premise", new URL("../evidence/go-startup-premise.js", import.meta.url)),
  moduleDigest("go-startup-premise-contract", new URL(import.meta.resolve("@thewrkr/worlds/startup-premise"))),
  moduleDigest("go-application-build-premise-contract", new URL(import.meta.resolve("@thewrkr/worlds/go-application-build-premise"))),
  moduleDigest("go-carrier-writer-frontier", new URL(import.meta.resolve("@thewrkr/worlds/go-carrier-writer-frontier"))),
  moduleDigest("compiler-supplement-contract", new URL(import.meta.resolve("@thewrkr/worlds/compiler-evidence-supplement"))),
  moduleDigest("compiler-closure-contract", new URL(import.meta.resolve("@thewrkr/worlds/compiler-evidence-closure"))),
  moduleDigest("compiler-writer-authority", new URL("./compiler-writer-authority.mjs", import.meta.resolve("@thewrkr/worlds/compiler-evidence-supplement"))),
  moduleDigest("go-source-formals", new URL("../evidence/go-source-formals.js", import.meta.url)),
]).then((digests) => sha256(digests.join("\0")));

export type NerveNodeKind = "file" | "symbol" | "package" | "process" | "service" | "filesystem" | "dns" | "ipc" | "database" | "cache" | "queue" | "endpoint" | "schema" | "external-system" | "alias-set" | "clock" | "entropy" | "synchronization";
export type NerveEdgeKind = "owns" | "declares" | "contained-by" | "references" | "imports" | "depends-on" | "executes" | "forks" | "opens" | "connects" | "resolves" | "signals" | "synchronizes" | "writes" | "reads" | "publishes" | "subscribes" | "serves" | "receives" | "calls" | "returns" | "generates" | "may-alias" | "overlaps" | "declared" | "may-dispatch" | "may-return" | "may-invoke-effect";

interface InvocationCoordinate { path: string; symbol: string }
interface InvocationEffect {
  operationKind: NerveEdgeKind;
  sourceOwner: InvocationCoordinate;
  calls: Array<{ caller: InvocationCoordinate; callee: InvocationCoordinate; sites: NonNullable<NerveEdge["referenceSites"]> }>;
}
const OUTWARD_INVOCATION_OPERATIONS = new Set<NerveEdgeKind>(["writes", "publishes", "calls", "executes", "forks", "opens", "connects", "signals", "synchronizes", "generates"]);

export interface NerveNode {
  id: string;
  kind: NerveNodeKind;
  name: string;
  owner: string | null;
  authority: string | null;
  /** Same compiled application target for a fresh bounded observation. This
   * is never a physical evidence identity or authority to reuse a result. */
  observationTargetDigest?: string;
  /** Source-local identity family for ports whose physical authority is still
   * unknown. It is proof metadata, never a causal edge. */
  authorityScope?: string;
  evidencePaths: string[];
  location?: { path: string; symbol: string; exportedName: string | null; startLine: number; endLine: number };
}

/** Edges point in the direction in which a change or datum can propagate. */
export interface NerveEdge {
  id: string;
  kind: NerveEdgeKind;
  from: string;
  to: string;
  evidencePath: string;
  evidence: "static" | "manifest" | "declared" | "runtime-trace";
  importedNames?: string[];
  /** Exact syntactic witnesses; never substitute these for runtime traces. */
  referenceSites?: NonNullable<TopologySourceObservation["localSymbolReferences"][number]["sites"]>;
  /** Possible outward effects of an exact owned invocation, not a reverse
   * return edge or evidence that another caller received the same value. */
  invocationEffect?: InvocationEffect;
  resourceAccesses?: NonNullable<TopologySourceObservation["resources"][number]["access"]>[];
}

/** A summarized effect is supported by the entire owned invocation chain,
 * not just its first call site. Keep those premises in every proof cut. */
export function nerveEdgeEvidencePaths(edge: NerveEdge): string[] {
  return [...new Set([edge.evidencePath, ...(edge.resourceAccesses?.map(access => access.sourcePath) ?? []), ...(edge.invocationEffect?.calls.flatMap(call => [call.caller.path, call.callee.path]) ?? [])])].sort();
}

export interface NerveUncertainty {
  id: string;
  kind: "dynamic-resource" | "external-visibility" | "unresolved-import" | "analysis-incomplete" | "symbol-fallback" | "resource-authority" | "registry-invalid" | "owner-container-causality-unproven";
  blocking: boolean;
  nodeId: string | null;
  evidencePath: string;
  reason: string;
  sourceSymbol?: string;
  propagation?: "input" | "output" | "bidirectional";
  /** A single transport has distinct request/response/error ports. This binds
   * one unresolved deployment identity to those ports without merging data
   * flow between them. */
  authorityScope?: string;
  closure: "runtime-trace" | "topology-registry" | "source-inspection";
}

export interface NerveFileReceipt {
  path: string;
  sha256: string | null;
  bytes: number | null;
  disposition: "analyzed" | "unsupported" | "oversize" | "read-failed" | "symlink";
  packIds: string[];
  reason: string | null;
}

/** Compiler-owned contract resolution, deliberately separate from runtime
 * module loading and causal execution edges. Missing candidates remain visible. */
export interface NerveTypeDependency {
  fromPath: string;
  specifier: string;
  resolutionMode?: "import" | "require";
  importedNames: string[];
  candidates: string[];
  evidencePaths: string[];
  diagnostics: string[];
  compilerOptionsSha256: string;
}

/** Operator/host-owned authority. Repository topology may add facts, but cannot close a world. */
export interface NerveAuthorityBinding {
  /** V2 source-range closure binding. V1 bindings remain diagnostic-only. */
  schemaVersion?: 1 | 2;
  kind: "database" | "cache" | "queue" | "endpoint" | "schema" | "external-system";
  name: string;
  sourcePath: string;
  authority: string;
  /** Explicit host-attested translation from a source-local name to the
   * protocol/resource name at this authority. Never inferred from filenames. */
  canonicalName?: string;
  /** One content-bound call site, not a file-wide declaration. */
  access?: { sourceSha256: string; startOffset: number; endOffset: number; operation: string };
  sealedTrace?: { receiptSha256: string; collectorId: string };
  exhaustiveScopeSha256?: string;
}
/** The host-owned finite inventory behind a v2 authority closure. A digest
 * alone cannot distinguish exhaustive coverage from an opaque assertion. */
export interface NerveAuthorityLedgerScope {
  sealedTrace: { receiptSha256: string; collectorId: string };
  exhaustiveScopeSha256: string;
  accesses: Array<{
    kind: NerveAuthorityBinding["kind"];
    name: string;
    sourcePath: string;
    access: NonNullable<NerveAuthorityBinding["access"]>;
  }>;
}
export interface NerveExternalDependencyCapability {
  /** V1 capabilities are retained for diagnostics/backwards compatibility.
   * V2 is the platform evidence form: every closed dependency is bound to
   * exact source bytes and an exhaustive signed observation scope. */
  schemaVersion?: 1 | 2;
  kind?: "node-package" | "github-action";
  specifier: string;
  packageSha256: string;
  effects: "no-external-effects";
  sourceCoverage?: Array<{ sourcePath: string; sourceSha256: string; reference: string; startOffset: number; endOffset: number; operation: string }>;
  sealedEvidence?: { receiptSha256: string; collectorId: string };
  exhaustiveScopeSha256?: string;
}

export interface NerveTopologyAttestation {
  schemaVersion: 1;
  sourceKey: string;
  registrySha256: string;
  closedWorldResources: string[];
  authorityBindings?: NerveAuthorityBinding[];
  authorityLedgerScopes?: NerveAuthorityLedgerScope[];
  externalDependencyCapabilities?: NerveExternalDependencyCapability[];
  issuedBy: string;
  topologySha256: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  transition?: { fromSourceKey: string; fromHmacSha256: string; premiseSha256: string };
  hmacSha256: string;
}

export interface NerveTopologyAttestationTrust {
  key: Uint8Array;
  trustedIssuers: ReadonlySet<string>;
  now?: Date;
}

export function issueNerveTopologyAttestation(input: Omit<NerveTopologyAttestation, "schemaVersion" | "topologySha256" | "nonce" | "issuedAt" | "hmacSha256"> & { issuedAt?: string }, key: Uint8Array): NerveTopologyAttestation {
  requireReceiptKey(key);
  const issuedAt = input.issuedAt ?? new Date().toISOString(), closedWorldResources = [...new Set(input.closedWorldResources)].sort(), authorityBindings = input.authorityBindings ? normalizeAuthorityBindings(input.authorityBindings) : undefined, authorityLedgerScopes = input.authorityLedgerScopes ? normalizeAuthorityLedgerScopes(input.authorityLedgerScopes) : undefined, externalDependencyCapabilities = input.externalDependencyCapabilities ? normalizeExternalCapabilities(input.externalDependencyCapabilities) : undefined;
  const topologySha256 = topologyAttestationContentDigest(input.registrySha256, closedWorldResources, authorityBindings, authorityLedgerScopes, externalDependencyCapabilities);
  const unsigned = { schemaVersion: 1 as const, sourceKey: input.sourceKey, registrySha256: input.registrySha256, closedWorldResources, ...(authorityBindings ? { authorityBindings } : {}), ...(authorityLedgerScopes ? { authorityLedgerScopes } : {}), ...(externalDependencyCapabilities ? { externalDependencyCapabilities } : {}), issuedBy: input.issuedBy, topologySha256, nonce: randomUUID(), issuedAt, expiresAt: input.expiresAt, ...(input.transition ? { transition: input.transition } : {}) };
  validateTopologyAttestationShape(unsigned);
  return { ...unsigned, hmacSha256: signTopologyAttestation(unsigned, key) };
}

/** Host-only carry-forward for a patch that cannot affect any premise behind
 * the operator's closure claim. Registry bytes, authority-binding sources, and
 * every closed resource evidence path must be byte-identical. Otherwise the
 * original operator must issue a fresh attestation. */
export async function carryForwardNerveTopologyAttestation(input: { root: string; baseGraph: NerveGraph; attestation: NerveTopologyAttestation; trust: NerveTopologyAttestationTrust }): Promise<NerveTopologyAttestation> {
  const registryBody = await readFile(join(input.root, ".resolve/nerve-topology.json"), "utf8").catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? "" : Promise.reject(error));
  const registrySha256 = sha256(registryBody);
  verifyNerveTopologyAttestation(input.attestation, { sourceKey: input.baseGraph.sourceCoordinate.inventorySha256, registrySha256 }, input.trust);
  const currentSourceKey = await nerveSourceInventoryDigest(input.root);
  if (currentSourceKey === input.attestation.sourceKey) return input.attestation;
  const sensitivePaths = new Set((input.attestation.authorityBindings ?? []).map(({ sourcePath }) => sourcePath));
  for (const claim of input.attestation.closedWorldResources) {
    const node = input.baseGraph.nodes.find(({ id, kind, name }) => id === claim || `${kind}:${name}` === claim);
    if (!node) throw new Error(`Topology attestation transition cannot resolve closed resource '${claim}' in the authenticated base graph.`);
    for (const path of node.evidencePaths) if (path !== ".resolve/nerve-topology.json" && path !== "host topology attestation") sensitivePaths.add(path);
  }
  const premises: Array<{ path: string; sha256: string }> = [];
  for (const path of [...sensitivePaths].sort()) {
    const base = input.baseGraph.fileReceipts.find((receipt) => receipt.path === path && receipt.disposition === "analyzed" && receipt.sha256);
    if (!base?.sha256) throw new Error(`Topology premise '${path}' lacks exact authenticated base bytes; fresh operator approval is required.`);
    const current = await readFile(join(input.root, path)).catch(() => null);
    if (!current || sha256(current) !== base.sha256) throw new Error(`Topology premise '${path}' changed; fresh operator approval is required.`);
    premises.push({ path, sha256: base.sha256 });
  }
  const now = input.trust.now ?? new Date();
  if (Date.parse(input.attestation.expiresAt) <= now.getTime()) throw new Error("Topology attestation expired before carry-forward.");
  return issueNerveTopologyAttestation({
    sourceKey: currentSourceKey, registrySha256, closedWorldResources: input.attestation.closedWorldResources,
    ...(input.attestation.authorityBindings ? { authorityBindings: input.attestation.authorityBindings } : {}),
    ...(input.attestation.authorityLedgerScopes ? { authorityLedgerScopes: input.attestation.authorityLedgerScopes } : {}),
    ...(input.attestation.externalDependencyCapabilities ? { externalDependencyCapabilities: input.attestation.externalDependencyCapabilities } : {}),
    issuedBy: input.attestation.issuedBy, issuedAt: now.toISOString(), expiresAt: input.attestation.expiresAt,
    transition: { fromSourceKey: input.attestation.sourceKey, fromHmacSha256: input.attestation.hmacSha256, premiseSha256: sha256(canonical({ registrySha256, premises })) },
  }, input.trust.key);
}

export function verifyNerveTopologyAttestation(attestation: NerveTopologyAttestation | undefined, expected: { sourceKey: string; registrySha256: string }, trust: NerveTopologyAttestationTrust | undefined): void {
  if (!attestation || !trust) throw new Error("Nerve topology attestation or its host trust binding is missing.");
  requireReceiptKey(trust.key); validateTopologyAttestationShape(attestation);
  if (!trust.trustedIssuers.has(attestation.issuedBy)) throw new Error("Nerve topology attestation issuer is not host-trusted.");
  if (attestation.sourceKey !== expected.sourceKey || attestation.registrySha256 !== expected.registrySha256) throw new Error("Nerve topology attestation belongs to another source or registry.");
  const now = (trust.now ?? new Date()).getTime(), issued = Date.parse(attestation.issuedAt), expires = Date.parse(attestation.expiresAt);
  if (issued > now || expires <= now || expires <= issued || expires - issued > 30 * 24 * 60 * 60_000) throw new Error("Nerve topology attestation is stale, future-issued, or exceeds its bounded lifetime.");
  if (attestation.topologySha256 !== topologyAttestationContentDigest(attestation.registrySha256, attestation.closedWorldResources, attestation.authorityBindings, attestation.authorityLedgerScopes, attestation.externalDependencyCapabilities)) throw new Error("Nerve topology attestation does not bind its exact topology and closure scopes.");
  const { hmacSha256, ...unsigned } = attestation;
  if (!safeDigestEqual(hmacSha256, signTopologyAttestation(unsigned, trust.key))) throw new Error("Nerve topology attestation failed host authentication.");
}

/** Independently commit every target path the graph can observe. This is not a
 * caller label or capsule id: path, filesystem kind, permission bits, and exact
 * bytes/symlink target are all bound so a reused attestation cannot survive a
 * source mutation. */
/** In-memory immutable-tree inventory cache for sealed executions. It has no
 * disk artifact to tamper with and only admits a clean Git checkout; callers
 * that need dirty-worktree analysis must use the broader inventory function. */
const immutableGitInventoryCache = new Map<string, string>();
export async function immutableGitSourceInventoryDigest(root: string): Promise<string> {
  const cleanStatus = async (): Promise<string> => (await exec("git", ["-C", root, "status", "--porcelain=v1", "-z"], { encoding: "utf8" })).stdout;
  let tree: string, status: string;
  try {
    [tree, status] = await Promise.all([
      exec("git", ["-C", root, "rev-parse", "--verify", "HEAD^{tree}"], { encoding: "utf8" }).then(({ stdout }) => stdout.trim()),
      cleanStatus(),
    ]);
  } catch { throw new Error("Immutable source inventory requires a Git checkout with a resolved committed tree."); }
  if (!/^[a-f0-9]{40,64}$/iu.test(tree) || status !== "") throw new Error("Immutable source inventory refuses a dirty checkout.");
  const key = `${resolve(root)}\0${tree}`, cached = immutableGitInventoryCache.get(key);
  if (cached) return cached;
  const worktree = createHash("sha256").update("resolve-git-worktree-v3\0").update(tree).update("\0\0\0").digest("hex");
  const sourceKey = sha256(canonical({ schemaVersion: 2, kind: "git-merkle-worktree", tree, worktree }));
  const [treeAfter, statusAfter] = await Promise.all([
    exec("git", ["-C", root, "rev-parse", "--verify", "HEAD^{tree}"], { encoding: "utf8" }).then(({ stdout }) => stdout.trim()),
    cleanStatus(),
  ]);
  if (treeAfter !== tree || statusAfter !== "") throw new Error("Immutable source inventory changed while being captured.");
  immutableGitInventoryCache.set(key, sourceKey);
  return sourceKey;
}

export async function nerveSourceInventoryDigest(root: string, excludedPrefixes: readonly string[] = []): Promise<string> {
  const callerExcluded = excludedPrefixes.map(cleanPath).filter((path) => path !== "." && !path.startsWith("../"));
  const excluded = [...MACHINE_ARTIFACT_PREFIXES, ...callerExcluded]
    .map(cleanPath).filter((path) => path !== "." && !path.startsWith("../"));
  // Built-in machine-artifact exclusions are already honored by Git's normal
  // tracked/worktree coordinate. Only a caller-supplied prefix changes the
  // source universe and therefore needs the portable filtered fallback.
  if (!callerExcluded.length) {
    try {
      const [{ stdout: tree }, worktree] = await Promise.all([
        exec("git", ["-C", root, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }),
        gitWorktreeDigest(root),
      ]);
      return sha256(canonical({ schemaVersion: 2, kind: "git-merkle-worktree", tree: tree.trim(), worktree }));
    } catch { /* non-Git tree: use the complete portable inventory */ }
  }
  const paths = (await listInventoryPaths(root)).filter((path) => !excluded.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))), entries: Array<Record<string, unknown>> = [];
  for (const path of paths) {
    try {
      const info = await lstat(join(root, path)), mode = info.mode & 0o7777;
      if (info.isSymbolicLink()) entries.push({ path, kind: "symlink", mode, target: await readlink(join(root, path)) });
      else if (info.isFile()) entries.push({ path, kind: "file", mode, bytes: info.size, sha256: sha256(await readFile(join(root, path))) });
      else entries.push({ path, kind: "other", mode });
    } catch (error) { entries.push({ path, kind: "unreadable", error: error instanceof Error ? error.name : "unknown" }); }
  }
  return sha256(canonical({ schemaVersion: 1, entries }));
}

export interface NerveGraph {
  observedJvmMembership?: import("../evidence/jvm-build-membership.js").ObservedJvmMembershipSummary;
  controlledExecution?: { kind: "reviewed-import-substitution"; sourceGraphDigest: string; bindings: Array<{nodeId:string;importerPath:string;moduleSpecifier:string;exportName:string;controlId:string;sourceDigest:string}>; removedEdgeIds:string[] };
  schemaVersion: 1;
  graphId: string;
  sourceCoordinate: { revision: string; inventorySha256: string; analysisContextSha256: string };
  rootNodeIds: string[];
  priorityRootNodeIds: string[];
  upstreamNodeIds: string[];
  downstreamNodeIds: string[];
  impactedNodeIds: string[];
  nodes: NerveNode[];
  edges: NerveEdge[];
  uncertainties: NerveUncertainty[];
  fileReceipts: NerveFileReceipt[];
  fallbackOwners: string[];
  precision: "file-envelope" | "file-envelope+symbol-overlay";
  cuts: Array<{ targetNodeId: string; direction: "root" | "upstream" | "downstream"; nodeIds: string[]; edgeIds: string[]; evidencePaths: string[] }>;
  certifiable: boolean;
  /** A domain query asks who can produce/consume state. It is not the claim
   * that an independent writer is downstream of a particular code change. */
  query?: { kind: "state-domain"; resourceRootIds: string[] };
  /** Separate invariant view over the same inventoried facts. Its writers
   * are never inserted into this graph's causal node/edge sets. */
  invariantDomain?: NerveGraph;
  typeDependencies?: NerveTypeDependency[];
  sourceContracts?: SourceContractCandidate[];
  /** Source-bound symbolic input domains. These records explicitly preserve an open frontier and never close a topology gap. */
  openDomains?: NerveOpenDomainDescriptor[];
  /** Source-bound peers to investigate, not causal edges or merged storage. */
  stateIdentityCandidates?: StateIdentityCandidate[];
  /** Gaps outside the observed causal cone are never mislabeled as impacted
   * files. They remain an explicit open-world qualification with a stable
   * digest so a registry/runtime adapter can close them independently. */
  universe?: { status: "closed" | "open"; gapCount: number; gapSha256: string; gapKinds: Array<{ kind: NerveUncertainty["kind"]; count: number }>; exampleEvidencePaths: string[] };
  /** Exhaustive, source-bound closure work for gaps outside the current cone.
   * This is an action artifact, never evidence that any group is closed. */
  globalGapActionPlan?: NerveGlobalGapActionPlan;
  coordinateResolutions?:{receipts:GoHistoricalCoordinateResolutions[];authorities:unknown[];deferredPairs:number};
  /** Blocking uncertainties a proof control downgraded, by id (sorted). They
   * are closed by simulation or execution, never counted as causal gaps. */
  dischargedUncertainties?: Array<{ id: string; by: "controlled-boundary" | "executed-root" | "module-cut" }>;
  runtimeEvidence?: Array<{ receiptSha256: string; collectorId: string; artifactSha256: string; fixtureSha256: string; gaps: number; closedUncertaintyIds: string[]; observedAuthorityUncertaintyIds?: string[]; predecessorGraphId?: string; predecessorGraphSha256?: string }>;
}

export type NerveGapClosureMechanism = "static-adapter" | "sealed-runtime-domain" | "sealed-runtime-trace" | "v2-authority-scope" | "external-semantic-effects" | "import-resolver" | "topology-registry";
/**
 * This is a request for evidence, never evidence itself.  In particular, an
 * authority gap may only be closed by an operator-held, source-range-bound
 * attestation with an exhaustive signed observation scope.  Keeping that
 * contract in the persisted action plan prevents a scheduler from treating a
 * path list or a deployment name as an authority answer.
 */
export type NerveGapClosureRequirement =
  | { kind: "source-adapter"; requiredEvidence: "capability-pack-with-source-semantics" }
  | { kind: "import-resolution"; requiredEvidence: "deterministic-resolver-and-source-config" }
  | { kind: "sealed-runtime-domain"; requiredEvidence: "source-bound-finite-domain-receipt" }
  | { kind: "sealed-runtime-trace"; requiredEvidence: "source-bound-exhaustive-trace-receipt" }
  | { kind: "operator-authority-ledger-v2"; attestationSchemaVersion: 2; requiredEvidence: "source-range-binding+sealed-trace+exhaustive-ledger-scope" }
  /** A third-party import may be closed only by a host-authenticated summary
   * of immutable artifact effects. A source scanner cannot call it inert. */
  | { kind: "external-semantic-effects"; attestationSchemaVersion: 2; requiredEvidence: "immutable-artifact+source-range-coverage+authenticated-semantic-effects-summary" }
  | { kind: "topology-registry"; requiredEvidence: "source-bound-registry-entry" };
export interface NerveGlobalGapActionPlan {
  schemaVersion: 1;
  sourceCoordinate: NerveGraph["sourceCoordinate"];
  gapCount: number;
  gapSha256: string;
  actions: Array<{
    mechanism: NerveGapClosureMechanism;
    closure: NerveUncertainty["closure"];
    /** Exact kind of receipt or source evidence a closure worker must supply. */
    requirement: NerveGapClosureRequirement;
    gapCount: number;
    gapSha256: string;
    evidence: Array<{ path: string; gapIds: string[]; gapKinds: Array<{ kind: NerveUncertainty["kind"]; count: number }> }>;
  }>;
}

/** Convert the actual off-cone universe into deterministic closure work.
 * Evidence paths and gap IDs stay complete so an operator can schedule every
 * item; the plan does not collapse facts by display-name or authority. */
export function planNerveGlobalGapActions(sourceCoordinate: NerveGraph["sourceCoordinate"], gaps: readonly NerveUncertainty[]): NerveGlobalGapActionPlan {
  const grouped = new Map<string, NerveUncertainty[]>();
  for (const gap of gaps) {
    const mechanism = closureMechanismForGap(gap);
    const key = `${mechanism}\0${gap.closure}`;
    grouped.set(key, [...(grouped.get(key) ?? []), gap]);
  }
  const actions = [...grouped.entries()].map(([key, values]) => {
    const [mechanism, closure] = key.split("\0") as [NerveGapClosureMechanism, NerveUncertainty["closure"]];
    const byPath = new Map<string, NerveUncertainty[]>();
    for (const gap of values) byPath.set(gap.evidencePath, [...(byPath.get(gap.evidencePath) ?? []), gap]);
    const evidence = [...byPath.entries()].map(([path, pathGaps]) => ({
      path,
      gapIds: pathGaps.map(({ id }) => id).sort(),
      gapKinds: [...new Set(pathGaps.map(({ kind }) => kind))].sort().map(kind => ({ kind, count: pathGaps.filter(gap => gap.kind === kind).length })),
    })).sort((left, right) => left.path.localeCompare(right.path));
    return { mechanism, closure, requirement: closureRequirementForMechanism(mechanism), gapCount: values.length, gapSha256: sha256(canonical(values.sort(byId))), evidence };
  }).sort((left, right) => `${left.mechanism}:${left.closure}`.localeCompare(`${right.mechanism}:${right.closure}`));
  return { schemaVersion: 1, sourceCoordinate: { ...sourceCoordinate }, gapCount: gaps.length, gapSha256: sha256(canonical([...gaps].sort(byId))), actions };
}

/** Rebuild rather than merely count the plan. This catches dropped IDs, a
 * weakened receipt requirement, or a path moved to the wrong closure lane. */
export function verifyNerveGlobalGapActionPlan(plan: NerveGlobalGapActionPlan | undefined, sourceCoordinate: NerveGraph["sourceCoordinate"], gaps: readonly NerveUncertainty[]): void {
  if (!plan || canonical(plan) !== canonical(planNerveGlobalGapActions(sourceCoordinate, gaps))) throw new Error("Global gap action plan is not an exact, typed projection of the open topology universe.");
}

/**
 * The authority ledger is the largest closure lane in a real repository, so
 * it needs an executable intake contract instead of a path list.  This turns
 * every source range which an adapter has actually identified into the exact
 * inventory that Worlds must observe.  Gaps with no range witness remain
 * separately refused: fabricating a file-wide access would let a collector
 * claim authority for a different call in the same file.
 *
 * This is deliberately generic.  It works from Nerve nodes and resource-edge
 * witnesses, not from a repository name, framework, or deployment layout.
 */
export interface NerveAuthorityClosureScopePlan {
  schemaVersion: 1;
  sourceCoordinate: NerveGraph["sourceCoordinate"];
  authorityGapSha256: string;
  authorityGapCount: number;
  /** Ready-to-observe source ranges. Supply this verbatim as the required
   * scope to collectWorldsAuthorityLedgerCandidate. */
  requiredScope: Array<{
    kind: NerveAuthorityBinding["kind"];
    name: string;
    sourcePath: string;
    access: NonNullable<NerveAuthorityBinding["access"]>;
    gapIds: string[];
  }>;
  /** Source-bound gaps that a runtime collector must not attempt to close
   * until a capability pack provides a precise source access witness. */
  unplannable: Array<{ gapId: string; path: string; nodeId: string | null; reason: string }>;
}

export function planNerveAuthorityClosureScope(graph: NerveGraph): NerveAuthorityClosureScopePlan {
  const authorityGaps = globalTopologyGaps(graph.uncertainties).filter((gap) => gap.kind === "resource-authority");
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const receipts = new Map(graph.fileReceipts.map((receipt) => [receipt.path, receipt]));
  const planned = new Map<string, NerveAuthorityClosureScopePlan["requiredScope"][number]>();
  const unplannable: NerveAuthorityClosureScopePlan["unplannable"] = [];
  for (const gap of authorityGaps) {
    const node = gap.nodeId ? nodes.get(gap.nodeId) : undefined;
    if (!node || node.authority !== null || !isAuthorityLedgerKind(node.kind)) {
      unplannable.push({ gapId: gap.id, path: gap.evidencePath, nodeId: gap.nodeId, reason: "The unresolved authority gap has no eligible static resource node." });
      continue;
    }
    const prefix = "unknown:", suffix = `@${gap.evidencePath}`;
    if (!node.name.startsWith(prefix) || !node.name.endsWith(suffix)) {
      unplannable.push({ gapId: gap.id, path: gap.evidencePath, nodeId: gap.nodeId, reason: "The unresolved resource name is not bound to its evidence path." });
      continue;
    }
    const name = node.name.slice(prefix.length, -suffix.length);
    const accesses = graph.edges
      .filter((edge) => edge.from === node.id || edge.to === node.id)
      .flatMap((edge) => edge.resourceAccesses ?? [])
      .filter((access) => access.sourcePath === gap.evidencePath && access.offsetUnit === "utf16"
        && receipts.get(access.sourcePath)?.sha256 === access.sourceSha256)
      .map((access) => ({
        sourceSha256: access.sourceSha256,
        startOffset: access.startOffset,
        endOffset: access.endOffset,
        operation: access.operation,
      }));
    if (!accesses.length) {
      unplannable.push({ gapId: gap.id, path: gap.evidencePath, nodeId: gap.nodeId, reason: "No precise source-range witness exists for this unresolved authority; install or improve a capability pack before collection." });
      continue;
    }
    for (const access of accesses) {
      if (!validNerveAuthorityAccess(access)) throw new Error(`Authority closure scope found an invalid access for '${gap.id}'.`);
      const item = { kind: node.kind, name, sourcePath: gap.evidencePath, access, gapIds: [gap.id] };
      const identity = authorityLedgerAccessIdentity(item);
      const prior = planned.get(identity);
      if (prior) prior.gapIds = [...new Set([...prior.gapIds, gap.id])].sort();
      else planned.set(identity, item);
    }
  }
  const requiredScope = [...planned.values()].map((item) => ({ ...item, gapIds: [...item.gapIds].sort() }))
    .sort((left, right) => authorityLedgerAccessIdentity(left).localeCompare(authorityLedgerAccessIdentity(right)));
  return {
    schemaVersion: 1,
    sourceCoordinate: { ...graph.sourceCoordinate },
    authorityGapSha256: sha256(canonical(authorityGaps)),
    authorityGapCount: authorityGaps.length,
    requiredScope,
    unplannable: unplannable.sort((left, right) => left.gapId.localeCompare(right.gapId)),
  };
}

function isAuthorityLedgerKind(kind: NerveNodeKind): kind is NerveAuthorityBinding["kind"] {
  return ["database", "cache", "queue", "endpoint", "schema", "external-system"].includes(kind);
}

export interface NerveGraphReceipt {
  schemaVersion: 1;
  graphId: string;
  graphSha256: string;
  issuer: "resolve-nerve-host@1";
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

/** Authenticate the exact host-built graph before another proof authority may use it. */
export function issueNerveGraphReceipt(graph: NerveGraph, key: Uint8Array, issuedAt = new Date().toISOString()): NerveGraphReceipt {
  requireReceiptKey(key);
  if (!graph.graphId.trim() || !Number.isFinite(Date.parse(issuedAt))) throw new Error("Nerve graph receipt input is malformed.");
  const unsigned = { schemaVersion: 1 as const, graphId: graph.graphId, graphSha256: nerveGraphDigest(graph), issuer: "resolve-nerve-host@1" as const, nonce: randomUUID(), issuedAt };
  return { ...unsigned, hmacSha256: signNerveGraph(unsigned, key) };
}

export function verifyNerveGraphReceipt(receipt: NerveGraphReceipt | undefined, graph: NerveGraph, key: Uint8Array): void {
  requireReceiptKey(key);
  if (!receipt || receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-nerve-host@1" || receipt.graphId !== graph.graphId || receipt.graphSha256 !== nerveGraphDigest(graph) || !digest(receipt.graphSha256) || !digest(receipt.hmacSha256) || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt))) throw new Error("Nerve graph receipt is missing, malformed, or does not bind the exact graph.");
  const { hmacSha256, ...unsigned } = receipt;
  if (!safeDigestEqual(hmacSha256, signNerveGraph(unsigned, key))) throw new Error("Nerve graph receipt failed host authentication.");
}

/** Verify the receipt's host signature when the corresponding graph body is not
 * retained locally (for example a predecessor coordinate on a cumulative
 * runtime receipt). Callers may treat this only as an authenticated coordinate;
 * the full graph body is independently validated when its durable session is
 * created and loaded. */
export function verifyNerveGraphReceiptAuthentication(receipt: NerveGraphReceipt | undefined, key: Uint8Array): void {
  requireReceiptKey(key);
  if (!receipt || receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-nerve-host@1" || !receipt.graphId.trim() || !digest(receipt.graphSha256) || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt)) || !digest(receipt.hmacSha256)) throw new Error("Nerve graph receipt is missing or malformed.");
  const { hmacSha256, ...unsigned } = receipt;
  if (!safeDigestEqual(hmacSha256, signNerveGraph(unsigned, key))) throw new Error("Nerve graph receipt failed host authentication.");
}

/** Recompute every derived graph field. A caller cannot preserve graphId while
 * changing certifiability, cuts, nodes, uncertainties, or runtime evidence. */
export function verifyNerveGraphIntegrity(graph: NerveGraph): void {
  const sourcePaths = new Set(graph.fileReceipts.map(file => file.path));
  const sourceHashes = new Map(graph.fileReceipts.map(file => [file.path, file.sha256]));
  const nodesById = new Map(graph.nodes.map(node => [node.id, node]));
  const actionPlan = graph.globalGapActionPlan;
  if (actionPlan) {
    const actionGaps = actionPlan.actions.flatMap((action) => action.evidence.flatMap(({ gapIds }) => gapIds));
    if (actionPlan.schemaVersion !== 1 || canonical(actionPlan.sourceCoordinate) !== canonical(graph.sourceCoordinate)
      || !graph.universe || actionPlan.gapCount !== graph.universe.gapCount || actionPlan.gapSha256 !== graph.universe.gapSha256
      || actionPlan.actions.reduce((count, action) => count + action.gapCount, 0) !== actionPlan.gapCount
      || new Set(actionGaps).size !== actionGaps.length || actionGaps.length !== actionPlan.gapCount
      || actionPlan.actions.some((action) => canonical(action.requirement) !== canonical(closureRequirementForMechanism(action.mechanism))
        || action.evidence.reduce((count, item) => count + item.gapIds.length, 0) !== action.gapCount
        || !action.evidence.every((item) => item.path && item.gapIds.length && item.gapKinds.reduce((count, kind) => count + kind.count, 0) === item.gapIds.length))) {
      throw new Error("Global gap action plan does not exactly bind the graph universe to typed closure requirements.");
    }
  }
  const verifyAccess=(access:NonNullable<NerveEdge["resourceAccesses"]>[number],path:string,sha256:string|null|undefined)=>{
      if (access.offsetUnit !== "utf16" || sha256 !== access.sourceSha256 || !digest(access.sourceSha256)
        || access.sourcePath !== path
        || !access.receiver.text || !access.operation || !Number.isSafeInteger(access.startOffset) || access.startOffset < 0
        || !Number.isSafeInteger(access.endOffset) || access.endOffset <= access.startOffset
        || !Number.isSafeInteger(access.receiver.startOffset) || access.receiver.startOffset < access.startOffset
        || !Number.isSafeInteger(access.receiver.endOffset) || access.receiver.endOffset <= access.receiver.startOffset || access.receiver.endOffset > access.endOffset
        || !Number.isSafeInteger(access.startLine) || access.startLine < 1 || !Number.isSafeInteger(access.endLine) || access.endLine < access.startLine) throw new Error("Resource access witness has missing or inconsistent source evidence.");
  };
  for (const edge of graph.edges) {
    for (const access of edge.resourceAccesses ?? []) {
      verifyAccess(access,edge.invocationEffect?.sourceOwner.path??edge.evidencePath,sourceHashes.get(access.sourcePath));
    }
    if (edge.kind !== "may-invoke-effect") {
      if (edge.invocationEffect) throw new Error("Invocation-effect witness is attached to a different edge kind.");
      continue;
    }
    const witness = edge.invocationEffect, from = nodesById.get(edge.from), to = nodesById.get(edge.to);
    if (!witness?.calls.length || !OUTWARD_INVOCATION_OPERATIONS.has(witness.operationKind) || edge.evidence !== "static" || !from || !to || ["file", "symbol", "package"].includes(to.kind)) throw new Error("Possible invocation effect lacks an owned operation witness.");
    const first = witness.calls[0]!.caller;
    if (edge.evidencePath !== first.path || (from.kind === "file" ? from.name !== first.path : from.location?.path !== first.path || from.location.symbol !== first.symbol)) throw new Error("Invocation effect belongs to another caller.");
    for (let index = 0; index < witness.calls.length; index++) {
      const call = witness.calls[index]!, next = witness.calls[index + 1]?.caller ?? witness.sourceOwner;
      if (!sourcePaths.has(call.caller.path) || !sourcePaths.has(call.callee.path) || !call.caller.symbol || !call.callee.symbol
        || call.callee.path !== next.path || call.callee.symbol !== next.symbol || !call.sites.length
        || call.sites.some(site => !["direct-call", "construction", "callback-argument"].includes(site.use) || !Number.isSafeInteger(site.line) || site.line < 1 || !Number.isSafeInteger(site.column) || site.column < 1)) throw new Error("Invocation effect has a missing source or discontinuous invocation/registration witness.");
    }
  }
  const contracts = graph.sourceContracts ?? [];
  for (const candidate of graph.stateIdentityCandidates ?? []) {
    if (candidate.status !== "identity-unresolved" || !nodesById.has(candidate.rootResourceId) || !candidate.participants.length
      || candidate.participants.some(participant => !participant.path || !digest(participant.sha256))
      || !graph.uncertainties.some(gap => gap.kind === "resource-authority" && gap.nodeId === candidate.rootResourceId && gap.blocking)) throw new Error("State identity candidates lost their source binding or unresolved identity obligation.");
    // Peers outside this projection bind locations through their own source
    // hashes. Access evidence does not resolve physical storage identity.
    for(const participant of candidate.participants)for(const access of participant.resourceAccesses??[])
      verifyAccess(access,participant.path,participant.sha256);
  }
  if (new Set(contracts.map(item => item.id)).size !== contracts.length) throw new Error("Source contract candidates must have distinct identities.");
  for (const candidate of contracts) {
    verifySourceContractCandidate(candidate);
    // File queries can retain exact root symbols while candidate dispatch
    // targets their conservative file envelope. State-domain construction uses
    // resource roots and attachSymbolOverlay(fileEnvelope=false): a retained
    // evidence file is not the identity of every callable it contains. Only
    // that symbol-overlay domain can omit the file fallback; ordinary file
    // queries (and hypothetical file-only domains) retain the stronger check.
    const exactStateDomain = graph.query?.kind === "state-domain" && graph.precision === "file-envelope+symbol-overlay";
    const select = (coordinate: SourceContractCandidate["caller"]) => graph.nodes.filter(node =>
      node.location?.path === coordinate.path && node.location.symbol === coordinate.symbol
      || !graph.priorityRootNodeIds.length && !exactStateDomain && node.kind === "file" && node.name === coordinate.path);
    const callers = select(candidate.caller), targets = select(candidate.target);
    if (!callers.length && !targets.length) continue;
    if (!callers.some(caller => targets.some(target =>
      graph.edges.some(edge => edge.kind === "may-dispatch" && edge.from === caller.id && edge.to === target.id)
      && graph.edges.some(edge => edge.kind === "may-return" && edge.from === target.id && edge.to === caller.id)
      && [caller, target].every(node => graph.uncertainties.some(gap => gap.nodeId === node.id && gap.blocking && gap.reason.includes(candidate.id)))))) throw new Error("Source contract impact lost its possible edges or unresolved premises.");
  }
  for (const edge of graph.edges.filter(item => item.kind === "may-dispatch" || item.kind === "may-return")) {
    const from = graph.nodes.find(node => node.id === edge.from), to = graph.nodes.find(node => node.id === edge.to);
    const matches = (node: NerveNode | undefined, coordinate: SourceContractCandidate["caller"]) => node?.kind === "file" ? node.name === coordinate.path : node?.location?.path === coordinate.path && node.location.symbol === coordinate.symbol;
    if (!contracts.some(candidate => {
      const [producer, consumer] = edge.kind === "may-dispatch" ? [candidate.caller, candidate.target] : [candidate.target, candidate.caller];
      return matches(from, producer) && matches(to, consumer);
    })) throw new Error("Possible contract edge lacks its source-bound candidate.");
  }
  if (graph.invariantDomain) {
    if (graph.query || graph.invariantDomain.invariantDomain || graph.invariantDomain.query?.kind !== "state-domain"
      || canonical(graph.invariantDomain.sourceCoordinate) !== canonical(graph.sourceCoordinate)
      || canonical(graph.invariantDomain.query.resourceRootIds) !== canonical(invariantResourceRoots(graph))) throw new Error("Nerve invariant view does not bind the exact source and state-resource scope.");
    verifyNerveGraphIntegrity(graph.invariantDomain);
  }
  if (graph.dischargedUncertainties) {
    const discharged = graph.dischargedUncertainties, gaps = new Map(graph.uncertainties.map(gap => [gap.id, gap])), priority = new Set(graph.priorityRootNodeIds), nodes = new Map(graph.nodes.map(node => [node.id, node]));
    if (!discharged.length || discharged.some((item, index) => index > 0 && discharged[index - 1]!.id.localeCompare(item.id) >= 0) || discharged.some(({ id, by }) => {
      const gap = gaps.get(id);
      // A module cut closes only an external package's unknown-effects frontier, and only when the analysis node is an external system.
      if (by === "module-cut") return !gap || gap.blocking || !gap.nodeId || (gap.kind !== "analysis-incomplete" && gap.kind !== "external-visibility") || nodes.get(gap.nodeId)?.kind !== "external-system";
      return !gap || gap.blocking || !gap.nodeId || (by === "controlled-boundary" ? gap.kind !== "external-visibility" && gap.kind !== "resource-authority" : by !== "executed-root" || gap.kind !== "analysis-incomplete" || !priority.has(gap.nodeId));
    })) throw new Error("Discharged uncertainty record does not name distinct non-blocking gaps its control can close.");
  }
  const expected = deriveNerveGraphId(graph);
  const certifiable = !graph.uncertainties.some(({ blocking }) => blocking);
  if (graph.schemaVersion !== 1 || graph.graphId !== expected || graph.certifiable !== certifiable) throw new Error("Nerve graph identity does not match its exact content and derived certifiability.");
}

export function deriveNerveGraphId(graph: NerveGraph): string { return `NERVE-${sha256(JSON.stringify(nerveGraphIdentityBody(graph))).toUpperCase()}`; }

export function nerveGraphDigest(graph: NerveGraph): string {
  // Hash the same stable JSON bytes without duplicating every nested witness
  // into a second object graph and then a single large canonical string.
  const hash = createHash("sha256");
  const emit = (value: unknown): void => {
    if (Array.isArray(value)) {
      hash.update("[");
      for (let index = 0; index < value.length; index += 1) {
        if (index) hash.update(",");
        const item = value[index];
        if (item === undefined || typeof item === "function" || typeof item === "symbol") hash.update("null");
        else emit(item);
      }
      hash.update("]");
    } else if (value && typeof value === "object") {
      // Object.fromEntries in stable() sorts names, while JSON enumerates
      // integer-index keys first. Retain both rules, including omitted values.
      const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right));
      const ordered = Object.fromEntries(entries);
      hash.update("{");
      let first = true;
      for (const key of Object.keys(ordered)) {
        const item = ordered[key];
        if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
        if (!first) hash.update(",");
        first = false;
        hash.update(JSON.stringify(key)); hash.update(":"); emit(item);
      }
      hash.update("}");
    } else hash.update(JSON.stringify(value));
  };
  emit(graph);
  return hash.digest("hex");
}

function nerveGraphIdentityBody(graph: NerveGraph) {
  return {
    sourceCoordinate: graph.sourceCoordinate,
    roots: graph.rootNodeIds,
    priorityRoots: graph.priorityRootNodeIds,
    upstream: graph.upstreamNodeIds,
    downstream: graph.downstreamNodeIds,
    impacted: graph.impactedNodeIds,
    nodes: graph.nodes,
    edges: graph.edges,
    uncertainties: graph.uncertainties,
    fileReceipts: graph.fileReceipts,
    fallbackOwners: graph.fallbackOwners,
    precision: graph.precision,
    cuts: graph.cuts,
    runtimeEvidence: graph.runtimeEvidence ?? [],
    ...(graph.coordinateResolutions?{coordinateResolutions:graph.coordinateResolutions}:{}),
    universe: graph.universe,
    globalGapActionPlan: graph.globalGapActionPlan ?? null,
    ...(graph.controlledExecution ? { controlledExecution: graph.controlledExecution } : {}),
    ...(graph.dischargedUncertainties ? { dischargedUncertainties: graph.dischargedUncertainties } : {}),
    ...(graph.query ? { query: graph.query } : {}),
    ...(graph.invariantDomain ? { invariantDomainGraphId: graph.invariantDomain.graphId } : {}),
    ...(graph.typeDependencies?.length ? { typeDependencies: graph.typeDependencies } : {}),
    ...(graph.sourceContracts?.length ? { sourceContracts: graph.sourceContracts } : {}),
    ...(graph.openDomains?.length ? { openDomains: graph.openDomains } : {}),
    ...(graph.stateIdentityCandidates?.length ? { stateIdentityCandidates: graph.stateIdentityCandidates } : {}),
  };
}
export interface NerveRootAnchor { path: string; symbol: string; }

export interface NerveImpactSurface {
  adapter: string;
  owner: string;
  manifestPath: string;
  relation: "owner" | "direct-consumer" | "transitive-consumer" | "transitive-producer" | "shared-resource";
  dependsOn?: string;
  nodeId: string;
}

export interface NerveBoundaryDescriptor {
  nodeId: string;
  kind: NerveNodeKind;
  name: string;
  evidencePaths: string[];
}

/** One receipt and the host trust material required to authenticate it. A
 * multi-receipt build may use different issuers or rotated keys; trust is
 * therefore bound per receipt instead of being widened into one shared set. */
export interface RuntimeTopologyEvidence {
  receipt: RuntimeTopologyReceipt;
  key: Uint8Array;
  trustedIssuers: ReadonlySet<string>;
  /** Required before an exhaustive-domain claim can even be considered. */
  domainAuthorityTrust?: readonly RuntimeTopologyDomainAuthorityTrust[];
  /** Exact pre-runtime graph whose static uncertainty the authority enumerated. */
  expectedBaseGraphId?: string;
  /** Host-authenticated full digest of that predecessor graph. */
  expectedBaseGraphSha256?: string;
  now?: Date;
}

interface PackageRecord {
  id: string;
  adapter: string;
  name: string;
  owner: string;
  manifestPath: string;
  dependencies: string[];
  dependencyPaths: string[];
}

interface TopologyRegistry {
  schemaVersion: 1;
  closedWorldResources?: string[];
  nodes?: Array<{ id: string; kind: NerveNodeKind; name: string; owner?: string | null; authority?: string | null; evidencePaths?: string[] }>;
  edges?: Array<{ kind: NerveEdgeKind; from: string; to: string; evidencePath: string; evidence?: "declared" | "runtime-trace" }>;
}

interface NerveIndex {
  schemaVersion: 5;
  sourceKey: string;
  contextKey: string;
  packages: PackageRecord[];
  nodes: NerveNode[];
  edges: NerveEdge[];
  uncertainties: NerveUncertainty[];
  fileReceipts: NerveFileReceipt[];
  closedWorldNodeIds: string[];
  typeDependencies: NerveTypeDependency[];
}

export interface NerveEvaluationSupplementInput {
  baselineEvidence: unknown;
  traceIds: readonly string[];
  supplements: readonly EvaluationSupplementBatch[];
  sourceSupplements?:readonly GoDependencySourceBatch[];
  writerSupplements?: readonly WriterAuthorityBatch[];
  carrierSupplements?: readonly WriterAuthorityBatch[];
  argumentCopySupplements?: readonly WriterAuthorityBatch[];
  /** Scheduling metadata only; it never grants graph effects or absence claims. */
  directorySupplements?: readonly WriterAuthorityBatch[];
}

function materializeEvaluationView(base: Parameters<typeof materializeGoEvaluationProvenance>[0] | undefined, supplement: AdmittedGoEvaluationSupplement | undefined, context: Parameters<typeof materializeGoEvaluationProvenance>[1], baselineProjectionDigest: string | undefined) {
  if (supplement) return materializeAdmittedGoEvaluation(supplement, context, baselineProjectionDigest!);
  if (!base) throw new Error("Evaluation materialization requires inline evidence or an admitted supplement.");
  return materializeGoEvaluationProvenance(base, context);
}

async function verifyCompilerFactSources(root: string, revision: string, facts: readonly GoCompilerSemanticFacts[], supplements: readonly NerveEvaluationSupplementInput[] = [], staticFacts:ReadonlySet<GoCompilerSemanticFacts>=new Set(),staticDependencySources:ReadonlyMap<GoCompilerSemanticFacts,()=>ReturnType<typeof copyGoNativeCompilerDependencySources>>=new Map()): Promise<Map<GoCompilerSemanticFacts, {sidecar?: AdmittedGoEvaluationSupplement; writer?: AdmittedGoWriterAuthority; carrier?:AdmittedGoCarrierSupplement; argumentCopies?:AdmittedGoArgumentCopies; rejectedSupplement?: true; projectionDigest: string}>> {
  let diagnosticPhase='source-supplement-baseline';
  try {
  const requested = new Map<string, {input: NerveEvaluationSupplementInput; projectionDigest: string}>();
  for (const input of supplements) {
    const evidence = input.baselineEvidence;
    if (!evidence || typeof evidence !== "object" || !compilerEvidenceAuthorityPayload(evidence)) throw new Error("Supplement baseline is missing compiler evidence.");
    diagnosticPhase="source-supplement-verification";
    const verifiedFacts = verifyGoCompilerEvidence(evidence, revision, input.traceIds);
    if (!verifiedFacts) throw new Error("Supplement baseline has no verified compiler facts.");
    const key = assuranceDigest(verifiedFacts), projectionDigest = assuranceDigest(compilerEvidenceAuthorityPayload(evidence));
    diagnosticPhase="source-supplement-uniqueness";
    if (requested.has(key)) throw new Error("Duplicate supplement baseline; combine its batches before admission.");
    requested.set(key, {input, projectionDigest});
  }
  const sidecars = new Map<GoCompilerSemanticFacts, {sidecar?: AdmittedGoEvaluationSupplement; writer?: AdmittedGoWriterAuthority; carrier?:AdmittedGoCarrierSupplement; argumentCopies?:AdmittedGoArgumentCopies; rejectedSupplement?: true; projectionDigest: string}>(), consumed = new Set<string>();
  const verified = new Map<string, string>();
  const sourceLines = new Map<string, { bytes: number; starts: number[]; content: Buffer }>();
  const formalVerifiers = new Map<string, ReturnType<typeof goSourceFormalVerifier>>();
  for (const observation of facts) {
    diagnosticPhase="source-observation-scope";
    // Facts of another revision's build enter only under a proven build-input
    // grant. The spine decides which retained executions may plan this proof.
    if (observation.revision !== revision && !inheritedGoSourceWorld(observation.revision, revision, observation.dependencyInventory?.buildDigest) || observation.causalCompleteness !== false || !staticFacts.has(observation) && observation.scope !== "typed-call-sites-only") throw new Error("Compiler evidence belongs to another source world.");
    diagnosticPhase="source-dependency-projection";
    if (observation.dependencyInventory) verifyGoDependencyProjection(observation.dependencyInventory, observation.compiler, goDependencyVerificationFrontier(observation), observation.inventoryDigest, goDeclarationDependencyPackages(observation));
    diagnosticPhase="source-call-bindings";
    verifyGoCallBindings(observation);
    diagnosticPhase="source-byte-validation";
    for (const [path, digest] of Object.entries(observation.sourceDigests)) {
      if (path !== cleanPath(path) || path.startsWith("/") || path.split("/").includes("..")) throw new Error("Invalid compiler source path.");
      const prior = verified.get(path);
      if (prior && prior !== digest) throw new Error("Compiler observations disagree on source bytes.");
      if (prior) continue;
      const bytes = await readFile(join(root, path));
      if (`sha256:${sha256(bytes)}` !== digest) throw new Error("Compiler evidence source bytes are stale.");
      verified.set(path, digest);
      const starts = [0]; for (let index = 0; index < bytes.length; index++) if (bytes[index] === 10) starts.push(index + 1);
      sourceLines.set(path, { bytes: bytes.length, starts, content: bytes });
    }
    diagnosticPhase="source-dependency-bytes";
    const sourceRequest=requested.get(assuranceDigest(observation)),dependencySources=sourceRequest?.input.sourceSupplements?.length?createGoDependencySourceResolver(sourceRequest.input.baselineEvidence,observation,sourceRequest.input.sourceSupplements):undefined;
    if(dependencySources)consumed.add(assuranceDigest(observation));
    let retainedDependencySources:ReturnType<typeof copyGoNativeCompilerDependencySources>|undefined;
    const sourceForDependency=(packageName:string,path:string,digest:string)=>{const supplied=dependencySources?.sourceForDependency(packageName,path,digest);if(supplied)return supplied;retainedDependencySources??=staticDependencySources.get(observation)?.();return retainedDependencySources?.get(JSON.stringify([packageName,path,digest]));};
    diagnosticPhase="source-physical-verification";
    verifyGoCompilerPhysicalSources(observation,sourceLines,formalVerifiers,sourceForDependency);
    diagnosticPhase="source-evaluation-verification";
    if(hasGoEvaluationProvenance(observation) || requested.get(assuranceDigest(observation))?.input.supplements.length){
      const verifier=(path:string)=>{let result=formalVerifiers.get(path);if(!result){const source=sourceLines.get(path);if(!source)throw Error("Evaluation source file missing");result=goSourceFormalVerifier(source.content,path);formalVerifiers.set(path,result);}return result;};
      const owner=(id:string)=>observation.symbols.find(s=>s.id===id)??goCompilerEffectRegistry(observation)?.target(id)?.symbol;
      const evaluationSourceContext: Parameters<typeof verifyGoEvaluationSources>[1] = {sourceForDependency,source:path=>sourceLines.get(path),sourceDigest:path=>observation.sourceDigests[path],
        typeSpan:(path,start,end)=>verifier(path).typeSpan(start,end),
        ownerExtent:(id,path)=>{const symbol=owner(id);return symbol&&symbol.path===path?verifier(path).ownerExtent(id,symbol.startLine,symbol.endLine,("entryId" in symbol&&typeof symbol.entryId==="string"?symbol.entryId:undefined)):undefined;},
        formal:(id,path,kind,index,offset)=>{const symbol=owner(id);return symbol?verifier(path)(id,symbol.startLine,symbol.endLine,kind,index,offset):false;},sites:getGoCallBindings(observation,true).sites};
      if (hasGoEvaluationProvenance(observation)) verifyGoEvaluationSources(observation.evaluationProvenance,evaluationSourceContext);
      const key = assuranceDigest(observation), request = requested.get(key);
      if (request?.input.supplements.length) {
        try {
          const sidecar = admitGoEvaluationSupplements({...request.input,revision,sourceContext:evaluationSourceContext});
          if (sidecar.baselineCompilerProjectionDigest !== request.projectionDigest) throw new Error("Supplement admission changed baseline identity.");
          sidecars.set(observation,{sidecar,projectionDigest:request.projectionDigest});
        } catch {
          // Any failed optional supplement stays untrusted. Older projections
          // can lack identities and structural types for acquired owners; no
          // additive effect is admitted and a global uncertainty blocks closure.
          sidecars.set(observation,{projectionDigest:request.projectionDigest,rejectedSupplement:true});
        }
        consumed.add(key);
      }
    }
    diagnosticPhase="source-writer-directory";
    const writerKey=assuranceDigest(observation), writerRequest=requested.get(writerKey);
    if(writerRequest?.input.directorySupplements?.length&&!sidecars.get(observation)?.rejectedSupplement){
      // Authenticate scheduling metadata against this admitted observation;
      // directory membership contributes no semantic edges or effect closure.
      admitGoWriterDirectory({baselineEvidence:writerRequest.input.baselineEvidence,revision,traceIds:writerRequest.input.traceIds,batches:writerRequest.input.directorySupplements});
      consumed.add(writerKey);
    }
    diagnosticPhase="source-writer-authority";
    if(writerRequest?.input.writerSupplements?.length&&!sidecars.get(observation)?.rejectedSupplement){
      const writer=admitGoWriterAuthoritySupplements({baselineEvidence:writerRequest.input.baselineEvidence,revision,traceIds:writerRequest.input.traceIds,supplements:writerRequest.input.writerSupplements,source:path=>sourceLines.get(path)?.content});
      if(writer.baselineCompilerProjectionDigest!==writerRequest.projectionDigest)throw new Error("Writer supplement admission changed baseline identity.");
      sidecars.set(observation,{...sidecars.get(observation),writer,projectionDigest:writerRequest.projectionDigest});consumed.add(writerKey);
    }
    diagnosticPhase="source-carrier-supplement";
    if(writerRequest?.input.carrierSupplements?.length&&!sidecars.get(observation)?.rejectedSupplement){
      const verifier=(path:string)=>{let result=formalVerifiers.get(path);if(!result){const source=sourceLines.get(path);if(!source)throw Error("Carrier source missing");result=goSourceFormalVerifier(source.content,path);formalVerifiers.set(path,result);}return result;};
      const carrier=admitGoCarrierSupplements({baselineEvidence:writerRequest.input.baselineEvidence,revision,traceIds:writerRequest.input.traceIds,supplements:writerRequest.input.carrierSupplements,...(writerRequest.input.writerSupplements?{writerSupplements:writerRequest.input.writerSupplements}:{}),sourceContext:{source:path=>sourceLines.get(path),sourceDigest:path=>observation.sourceDigests[path],ownerExtent:unit=>verifier(unit.path).ownerExtent(unit.owner,unit.body.startLine,unit.body.endLine,unit.entryId??undefined),formal:(unit,kind,index,offset)=>kind==='result'?verifier(unit.path).result(unit.owner,unit.body.startLine,unit.body.endLine,index!,offset):verifier(unit.path)(unit.owner,unit.body.startLine,unit.body.endLine,kind,index,offset)}});
      sidecars.set(observation,{...sidecars.get(observation),carrier,...(carrier.writer?{writer:carrier.writer}:{}),projectionDigest:writerRequest.projectionDigest});consumed.add(writerKey);
    }
    diagnosticPhase="source-copy-supplement";
    if(writerRequest?.input.argumentCopySupplements?.length&&!sidecars.get(observation)?.rejectedSupplement){
      const argumentCopies=admitGoArgumentCopySupplements({baselineEvidence:writerRequest.input.baselineEvidence,revision,traceIds:writerRequest.input.traceIds,supplements:writerRequest.input.argumentCopySupplements,writerSupplements:[...(writerRequest.input.writerSupplements??[]),...(writerRequest.input.carrierSupplements??[]).filter(batch=>batch.units.some(unit=>unit.family==="writer-authority"))],source:path=>sourceLines.get(path)?.content});
      sidecars.set(observation,{...sidecars.get(observation),argumentCopies,...(argumentCopies.writer?{writer:argumentCopies.writer}:{}),projectionDigest:writerRequest.projectionDigest});consumed.add(writerKey);
    }
    diagnosticPhase="source-combined-writer";
    if(writerRequest&&!sidecars.get(observation)?.rejectedSupplement){
      // Each companion family above has passed its own source/semantic admission.
      // Re-admit their original manifests together so a later family cannot
      // replace writer authority retained by an earlier family.
      const writerBatches=[...new Map([
        ...(writerRequest.input.writerSupplements??[]),
        ...writerRequest.input.supplements,
        ...(writerRequest.input.carrierSupplements??[]),
        ...(writerRequest.input.argumentCopySupplements??[]),
      ].filter(batch=>batch.units.some(unit=>unit.family==="writer-authority")).map(batch=>[assuranceDigest(batch.manifest),batch])).values()];
      if(writerBatches.length){
        const writer=admitGoWriterAuthoritySupplements({baselineEvidence:writerRequest.input.baselineEvidence,revision,traceIds:writerRequest.input.traceIds,supplements:writerBatches,carrierPrerequisites:true,argumentCopyPrerequisites:true,evaluationPrerequisites:true,source:path=>sourceLines.get(path)?.content});
        if(writer.baselineCompilerProjectionDigest!==writerRequest.projectionDigest)throw new Error("Combined writer supplement admission changed baseline identity.");
        sidecars.set(observation,{...sidecars.get(observation),writer,projectionDigest:writerRequest.projectionDigest});consumed.add(writerKey);
      }
    }
    diagnosticPhase="source-carrier-physical";
    if(hasGoCarrierFlow(observation)){
      const verifier=(path:string)=>{let result=formalVerifiers.get(path);if(!result){const source=sourceLines.get(path);if(!source)throw Error("Carrier source file missing");result=goSourceFormalVerifier(source.content,path);formalVerifiers.set(path,result);}return result;};
      verifyGoCarrierFlowSources(observation.carrierFlow,{
        source:path=>sourceLines.get(path),sourceDigest:path=>observation.sourceDigests[path],
        ownerExtent:unit=>verifier(unit.path).ownerExtent(unit.owner,unit.body.startLine,unit.body.endLine,unit.entryId??undefined),
        formal:(unit,kind,index,offset)=>kind==='result'
          ? verifier(unit.path).result(unit.owner,unit.body.startLine,unit.body.endLine,index!,offset)
          : verifier(unit.path)(unit.owner,unit.body.startLine,unit.body.endLine,kind,index,offset),
      });
    }

  }
    diagnosticPhase="source-supplement-consumption";
  if (consumed.size !== requested.size) throw new Error("Supplement lacks a matching admitted compiler observation.");
  return sidecars;
  }catch(error){markAnalysisPreparationFailure(error,diagnosticPhase);throw error;}
}
/**
 * Builds a conservative, bidirectional system reachability graph. It does not
 * claim that static source can see an undeclared service: shared resources stay
 * blocking until a topology registry or runtime trace closes their world.
 */
/** Reuse an already admitted initialization observation only for the same physical
 * source build. Original I/D/R policy authority remains on its emitter. This chooses its graph emitter, not a new
 * verified/complete status; that emitter preserves all initializer obligations. */
function matchingGoInitializationProviders(facts: GoCompilerSemanticFacts, observations: readonly GoCompilerSemanticFacts[]): Map<string, GoCompilerSemanticFacts[]> {
  const result = new Map<string, GoCompilerSemanticFacts[]>(), deps = facts.dependencyInventory;
  if (!("sourceCoordinates" in facts) || facts.sourceCoordinates?.scope !== "physical-file-utf8-v1" || !deps || deps.buildIdentityScope !== "complete-original-source-build-v2" || !deps.effects) return result;
  const packages = new Map([...deps.packages, ...deps.effects.packages].map(pkg => [pkg.importPath, pkg]));
  const basis = canonical([goSourceWorld(facts.revision, deps.buildDigest), facts.compiler, facts.sourceCoordinates, facts.sourceDigests, deps.target, deps.buildIdentityScope, deps.buildDigest]);
  for (const provider of observations) {
    if (!hasGoInitialization(provider) || !("sourceCoordinates" in provider) || provider.sourceCoordinates?.scope !== "physical-file-utf8-v1" || !provider.dependencyInventory.effects) continue;
    const other = provider.dependencyInventory;
    if (basis !== canonical([goSourceWorld(provider.revision, other.buildDigest), provider.compiler, provider.sourceCoordinates, provider.sourceDigests, other.target, other.buildIdentityScope, other.buildDigest])) continue;
    for (const manifest of provider.initializationInventory.inventory.packages) {
      const receipt = packages.get(manifest.package);
      if (manifest.inventoryStatus !== "complete" || !receipt || canonical(receipt) !== canonical(manifest.receipt)) continue;
      result.set(manifest.package, [...result.get(manifest.package) ?? [], provider]);
    }
  }
  return result;
}

export async function buildNerveGraph(root: string, rootCausePaths: string[], packageManifestPaths: string[], cache?: { directory: string; sourceKey: string }, packs: readonly TopologyCapabilityPack[] = BUILTIN_TOPOLOGY_PACKS, attestation?: NerveTopologyAttestation, rootAnchors: NerveRootAnchor[] = [], runtime?: RuntimeTopologyEvidence | readonly RuntimeTopologyEvidence[], attestationTrust?: NerveTopologyAttestationTrust, sourceRevision?: string, resourceRootIds: readonly string[] = [], includeInvariantDomain = false, sourceContracts: readonly SourceContractCandidate[] = [], protocolPolicies: readonly ProtocolResourcePolicy[] = [], protocolPolicyTrust?: { key: Uint8Array; trustedIssuers: ReadonlySet<string>; now?: Date }, symbolicCommandLanguages: readonly WorldsSymbolicCommandLanguageObservation[] = [], projection: "impact" | "execution" = "impact", compilerFacts: readonly GoCompilerCallProjection[] = [], evaluationSupplements: readonly NerveEvaluationSupplementInput[] = [], nativeCompilerAuthorities:readonly AdmittedGoNativeCompilerAuthority[]=[],rustTargets?:RustWorkspaceTopology): Promise<NerveGraph> {
  let diagnosticPhase='graph-source-inventory';
  try {
  checkRuntimeOperationCancellation();
  await reportRuntimeOperationProgress("graph:source-inventory");
  if (!rootCausePaths.length) throw new Error("Nerve Graph requires at least one source-backed root cause path.");
  if (resourceRootIds.length && rootAnchors.length) throw new Error("State-domain roots cannot be combined with source-symbol impact roots; these are distinct queries.");
  await verifySourceContractInputs(root, sourceContracts);
  const verifiedProtocolPolicies = protocolPolicies.map((policy) => { if (!protocolPolicyTrust) throw new Error("Protocol resource policies require host trust."); return verifyProtocolResourcePolicy(policy, { sourceKey: policy.sourceKey, ...protocolPolicyTrust }); });
  const cacheRelative = cache ? cleanPath(relative(root, cache.directory)) : null;
  // Resolve-owned cache directories already belong to the invariant machine
  // artifact exclusion set. Do not change the source universe merely because
  // an index cache is stored there; custom cache paths still get excluded.
  const inventoryExclusions = cacheRelative && cacheRelative !== "." && !cacheRelative.startsWith("../") && !machineArtifactPath(cacheRelative) ? [cacheRelative] : [];
  const sourceKey = await nerveSourceInventoryDigest(root, inventoryExclusions), revision = sourceRevision ?? cache?.sourceKey ?? sourceKey, effectiveCache = cache ? { ...cache, sourceKey } : undefined;
  const rustTopology=rustWorkspaceTopologyFor(rustTargets,revision);
  const nativeViews=nativeCompilerAuthorities.map(handle=>getGoNativeCompilerAuthority(handle));
  const staticFacts=new Set<GoCompilerSemanticFacts>(nativeViews.map(view=>view.facts));
  const allCompilerFacts:readonly GoCompilerSemanticFacts[]=[...compilerFacts,...staticFacts];
  diagnosticPhase="graph-compiler-source-admission";
  const evaluationSidecars = await verifyCompilerFactSources(root, revision, allCompilerFacts, evaluationSupplements,staticFacts,new Map(nativeCompilerAuthorities.map((handle,index)=>[nativeViews[index]!.facts,()=>copyGoNativeCompilerDependencySources(handle)])));
  diagnosticPhase="graph-coordinate-join";
  const coordinateJoin=deriveAdmittedGoCoordinateResolutions(compilerFacts);
  const coordinateAuthorities=compilerFacts.map(goCoordinateAuthorityIdentity).filter(value=>value!==null);
  diagnosticPhase="graph-context";
  const compilerContext = sha256(canonical([allCompilerFacts,nativeCompilerAuthorities,coordinateAuthorities,coordinateJoin.receipts,coordinateJoin.deferredPairs, [...evaluationSidecars.values()].flatMap(entry => [entry.sidecar?.cacheIdentity,entry.writer?.cacheIdentity,entry.carrier?.cacheIdentity,entry.argumentCopies?.cacheIdentity,...(entry.rejectedSupplement?[`rejected:${entry.projectionDigest}`]:[])].filter((id):id is string=>id!==undefined)).sort()]));
  const verifiedOpenDomains = await Promise.all(symbolicCommandLanguages.map(observation => adaptWorldsSymbolicCommandLanguageObservation(root, sourceKey, observation)));
  if (!revision.trim()) throw new Error("Nerve Graph source revision must be a non-empty host coordinate.");
  // A caller-provided manifest list is only a hint. Generic command capture is
  // intentionally bounded and therefore cannot be the completeness boundary
  // for a large repository: a truncated `git ls-files` can cause a nested
  // package owner and all of its consumers to disappear from the graph.
  // Derive topology manifests from the graph's own unbounded, committed source
  // inventory so package ownership and source analysis share one authority.
  const topologyManifests = await completeTopologyManifestInventory(root, packageManifestPaths);
  const currentIndexContext = async () => sha256(`${await nerveContextKey(root, topologyManifests, sourceKey, packs, attestation, attestationTrust)}\0${protocolPolicyContext(verifiedProtocolPolicies, sourceKey)}\0${sha256(JSON.stringify(verifiedOpenDomains))}\0${rustTopology?.digest??""}`);
  const indexContextKey = await currentIndexContext();
  const contextKey = sha256(`${indexContextKey}\0${compilerContext}`);
  const projectionCacheKey = effectiveCache && packs === BUILTIN_TOPOLOGY_PACKS && !attestation && !attestationTrust && !runtime && !sourceContracts.length && !protocolPolicies.length && !protocolPolicyTrust && !symbolicCommandLanguages.length
    ? sha256(canonical({ version: 18, revision, sourceKey, contextKey, rootCausePaths, rootAnchors, resourceRootIds, includeInvariantDomain, projection })) : null;
  diagnosticPhase="graph-cache-read";
  if (projectionCacheKey) {
    const cached = await readNerveProjection(cache!.directory, projectionCacheKey, { revision, inventorySha256: sourceKey, analysisContextSha256: contextKey });
    checkRuntimeOperationCancellation();
    if (cached && await nerveSourceInventoryDigest(root, inventoryExclusions) === sourceKey
      && sha256(`${await currentIndexContext()}\0${compilerContext}`) === contextKey) {
      await reportRuntimeOperationProgress("graph:projection-cache-hit");
      return cached;
    }
  }
  diagnosticPhase="graph-index";
  const index = effectiveCache ? await loadOrBuildIndex(root, topologyManifests, effectiveCache, packs, indexContextKey, attestation, attestationTrust, verifiedProtocolPolicies,rustTopology) : await buildIndex(root, topologyManifests, sourceKey, indexContextKey, packs, attestation, attestationTrust, undefined, verifiedProtocolPolicies,rustTopology);
  diagnosticPhase="graph-authority-bindings";
  const sourceAuthorityBindings = await approvedAuthorityBindings(root, sourceKey, attestation, attestationTrust);
  // Both views reuse this one immutable index. Do not re-inventory or parse
  // the repository once per state resource.
  diagnosticPhase="graph-causal-projection";
  const project = async (rootCausePaths: string[], rootAnchors: NerveRootAnchor[], resourceRootIds: readonly string[]): Promise<NerveGraph> => {
    checkRuntimeOperationCancellation();
    await reportRuntimeOperationProgress("graph:causal-projection");
    let projectionSliceStarted = performance.now();
    const projectionCheckpoint = async () => {
      checkRuntimeOperationCancellation();
      if (performance.now() - projectionSliceStarted >= 25) {
        await yieldToEventLoop();
        checkRuntimeOperationCancellation();
        projectionSliceStarted = performance.now();
      }
    };
    const fallbackEvidencePath = cleanPath(rootCausePaths[0]!);
    const nodes = new Map(index.nodes.map((node) => [node.id, structuredClone(node)]));
    const edges = new Map(index.edges.map((edge) => [edge.id, edge]));
    const uncertainties = new Map(index.uncertainties.map((gap) => [gap.id, gap]));
    const authorityScopeNodes = new Map<string, Set<string>>();
    for (const node of nodes.values()) if (node.authorityScope) {
      const scoped = authorityScopeNodes.get(node.authorityScope) ?? new Set<string>();
      scoped.add(node.id); authorityScopeNodes.set(node.authorityScope, scoped);
    }
    const closedWorld = new Set(index.closedWorldNodeIds), packages = index.packages;
    const runtimeInputs = runtime ? uniqueRuntimeEvidence(Array.isArray(runtime) ? runtime : [runtime]) : [];
    const appliedClosureClaims = new Map<string, string>();
    const runtimeEvidence = [] as NonNullable<NerveGraph["runtimeEvidence"]>;
    for (const item of runtimeInputs) runtimeEvidence.push(await applyRuntimeTopology(root, revision, fallbackEvidencePath, nodes, edges, uncertainties, closedWorld, item, appliedClosureClaims));
    // Compiler-backed Go symbols refine execution queries and add exact
    // witnesses to impact file envelopes. Their scope is typed calls, not a
    // proof of global/alias/initialization effects.
    // Keep each inventory/build context separate even when source names match.
    const goExecutionSymbols = new Set<string>(), goExecutionRoots = new Set<string>(), goImpactWitnessSymbols = new Set<string>();
    const anchoredPaths = new Set(rootAnchors.filter(anchor => anchor.symbol !== "*").map(anchor => cleanPath(anchor.path)));
    const fileRootPaths = new Set([...rootCausePaths.map(cleanPath).filter(path => !anchoredPaths.has(path)), ...rootAnchors.filter(anchor => anchor.symbol === "*").map(anchor => cleanPath(anchor.path))]);
    const anchoredGoObservations = new Set(compilerFacts.filter(facts => rootAnchors.length > 0 && facts.roots.some(id => {
      const symbol = facts.symbols.find(item => item.id === id);
      return symbol && (fileRootPaths.has(symbol.path) || rootAnchors.some(anchor => anchor.symbol !== "*" && cleanPath(anchor.path) === symbol.path && (anchor.symbol === symbol.name || symbol.name.endsWith(`.${anchor.symbol}`))));
    })));
    const goExecutionOverlay = projection === "execution" && !resourceRootIds.length && rootAnchors.some(anchor => anchor.symbol !== "*") && anchoredGoObservations.size > 0;
    const initializationJoin = createGoInitializationObservationJoin(compilerFacts.filter(facts => facts.directState));
    const pendingInitializationGaps: Array<() => void> = [];
    const initializationEmitters = new Map<GoCompilerSemanticFacts, (name: string, evidencePath: string) => string>();
    const evaluationJoin = createGoEvaluationObservationJoin();
    for (const facts of allCompilerFacts) {
      await projectionCheckpoint();
      const sharedInitialization = staticFacts.has(facts) ? matchingGoInitializationProviders(facts, compilerFacts) : new Map<string, GoCompilerSemanticFacts[]>();
      const selectedGoObservation = !staticFacts.has(facts) && (!goExecutionOverlay || anchoredGoObservations.has(facts as GoCompilerCallProjection));
      const supplement=evaluationSidecars.get(facts);
      if(supplement?.rejectedSupplement)addUncertainty(uncertainties,"analysis-incomplete",true,null,facts.sourcePath,"Retained Go compiler supplement failed independent verification; its effects were rejected pending fresh evidence.","source-inspection");
      const carrierView=supplement?.carrier?getAdmittedGoCarrierView(supplement.carrier,supplement.projectionDigest):hasGoCarrierFlow(facts)?facts.carrierFlow:undefined;
      const writer=supplement?.writer?getAdmittedGoWriterAuthority(supplement.writer,supplement.projectionDigest):undefined;
      const mergeRecords=<T>(base:readonly T[],extra:readonly T[]):T[]=>[...new Map([...base,...extra].map(row=>[canonical(row),row])).values()];
      const extraOwners=writer?.owners??[];
      const symbols = new Map([...facts.symbols,...extraOwners.map(owner=>owner.symbol)].map(item => [item.id, item]));
      const baselineBindings=getGoCallBindings(facts);
      const bindings={...baselineBindings,sites:writer?.sites??baselineBindings.sites};
      const genericOrigins=new Set(facts.callInstantiationIndex?.instances.filter(entry=>goCallableRequiresInstantiation(entry.instance)).map(entry=>entry.instance.origin)??[]);
      const bindingLocationKey=(site:{owner:string;path:string;target?:string|null|undefined;line:number;column:number})=>JSON.stringify([site.owner,site.path,site.target,site.line,site.column]);
      const bindingsByLocation=new Map<string,(typeof bindings.sites)[number]|null>();
      for(const binding of bindings.sites){const key=bindingLocationKey(binding),prior=bindingsByLocation.get(key);if(prior===undefined)bindingsByLocation.set(key,binding);else if(prior!==null&&canonical(prior)!==canonical(binding))bindingsByLocation.set(key,null);}

      const baselineSiteKeys=new Set(baselineBindings.sites.map(site=>canonical([site.owner,site.path,site.target,site.startOffset,site.endOffset])));
      const supplementalSite=(site:{owner:string;path:string;target:string;startOffset:number;endOffset:number})=>!baselineSiteKeys.has(canonical([site.owner,site.path,site.target,site.startOffset,site.endOffset]));
      const baselineEffectRegistry=goCompilerEffectRegistry(facts);
      // Select the same physical owner representation before any graph walk.
      // Effect symbols may lack entryId; their arrival order must not replace
      // the identity of an already admitted compiler symbol.
      const baselineOwnerSymbols = new Map([
        ...[...baselineEffectRegistry?.records.values() ?? []].flatMap(view => view.symbol ? [[view.symbol.id, view.symbol] as const] : []),
        ...facts.symbols.map(symbol => [symbol.id, symbol] as const),
      ]);
      const compilerNodes = new Map<string, string>();
      const observationTarget = (sourceFacts: GoCompilerSemanticFacts, target: unknown): string | undefined => {
        const build = sourceFacts.applicationBuildPremise;
        if (!hasGoPhysicalCoordinates(sourceFacts) || !build || build.originalBuild.buildIdentityScope !== "complete-original-source-build-v2") return undefined;
        // Compiler evidence acquisition changes these two inventory receipts
        // without changing the original source build or executed application.
        // Session/configuration authority stays on the exact graph nodes; this
        // coordinate only matches work for another partial observation.
        const { compilerFactsDigest: _facts, dependencyInventoryDigest: _dependencies, ...originalBuild } = build.originalBuild;
        // A proven identical build under another revision observes the same work.
        return `sha256:${sha256(canonical({ revision: goSourceWorld(sourceFacts.revision, sourceFacts.dependencyInventory?.buildDigest), originalBuild, application: build.application, instrumentation: build.instrumentation, baseImages: build.sourceBuild.baseImages, target }))}`;
      };
      const compilerSymbolNode = (symbol: GoCompilerCallProjection["symbols"][number], sourceFacts = facts): string => {
        if (sourceFacts === facts) symbol = baselineOwnerSymbols.get(symbol.id) ?? symbols.get(symbol.id) ?? symbol;
        const prior = sourceFacts === facts ? compilerNodes.get(symbol.id) : undefined;
        if (prior) return prior;
        const coordinate = [sourceFacts.inventoryDigest, sourceFacts.compiler, sourceFacts.image, sourceFacts.dependencyInventory?.buildDigest ?? null, symbol.id, sourceFacts.sourceDigests[symbol.path], symbol.startLine, symbol.endLine, ...(hasGoPhysicalCoordinates(sourceFacts) ? [sourceFacts.sourceCoordinates, "entryId" in symbol ? symbol.entryId : null] : [])];
        const id = addNode(nodes, "symbol", `${symbol.path}#${symbol.name}`, ownerFor(symbol.path, packages), [symbol.path],
          `symbol:go:${sha256(canonical(coordinate)).slice(0, 24)}`, { path: symbol.path, symbol: symbol.name, exportedName: null, startLine: symbol.startLine, endLine: symbol.endLine });
        const observationDigest = observationTarget(sourceFacts, { kind: "callable", symbol, sourceDigest: sourceFacts.sourceDigests[symbol.path] });
        if (observationDigest) nodes.get(id)!.observationTargetDigest = observationDigest;
        if (sourceFacts === facts) compilerNodes.set(symbol.id, id);
        if (goExecutionOverlay) goExecutionSymbols.add(id);
        else goImpactWitnessSymbols.add(id);
        const file = addNode(nodes, "file", symbol.path, ownerFor(symbol.path, packages), [symbol.path]);
        addEdge(edges, "declares", file, id, symbol.path, "static");
        // Impact retains its original conservative file envelope. These exact
        // compiler witnesses add source provenance without replacing its roots
        // or claiming that unrelated declarations in the file are executed.
        if (!goExecutionOverlay) addEdge(edges, "references", id, file, symbol.path, "static");
        return id;
      };
      const compilerNode = (symbol: GoCompilerCallProjection["symbols"][number], sourceFacts = facts): string =>
        goExecutionOverlay ? compilerSymbolNode(symbol, sourceFacts) : addNode(nodes, "file", symbol.path, ownerFor(symbol.path, packages), [symbol.path]);
      const impactCaller = (owner: string): string | undefined => projection === "impact" ? compilerSymbolNode(symbols.get(owner)!) : undefined;
      for (const [gapIndex,gap] of (facts.coordinateGaps ?? []).entries()) {
        if(coordinateJoin.resolved.get(facts as GoCompilerCallProjection)?.has(gapIndex))continue;
        addUncertainty(uncertainties, "analysis-incomplete", true, null, gap.source?.path ?? facts.sourcePath,
          `Runtime coordinate mapping remains ${gap.reason} for request ${gap.request}, raw frame ${gap.frame.function} at ${gap.frame.path}:${gap.frame.line}; no physical call target or external bridge is inferred.`, "runtime-trace");
      }
      const effectLookup = goCompilerEffectLookup(facts);
      const effectRegistry=baselineEffectRegistry?{...baselineEffectRegistry,get:(ref:GoEffectReference)=>writer?.effect(ref)??baselineEffectRegistry.get(ref)}:undefined;
      const carrierDeclarations = new Map(carrierView ? carrierView.sources.flatMap(source => source.units.flatMap(unit => unit.ref ? [[goEffectReferenceKey(unit.ref), unit] as const] : [])) : []);
      const carrierDeclarationNode = (unit: NonNullable<ReturnType<typeof carrierDeclarations.get>>): string => {
        const view = effectRegistry!.get(unit.ref!)!;
        return view.symbol ? compilerNode(view.symbol) : addNode(nodes, "symbol", `Go carrier declaration ${unit.owner}`, null, [unit.path],
          `symbol:go-carrier-declaration:${sha256(canonical([facts.inventoryDigest, unit.ref, unit.declarationDigest])).slice(0, 24)}`);
      };
      const effectProvenance = (ref: GoEffectReference, target: string, evidencePath: string, closure = false, exactTarget?: string): void => {
        const pending = [ref], seen = new Set<string>();
        while (pending.length) {
          const current = pending.pop()!, key = goEffectReferenceKey(current); if (seen.has(key)) continue; seen.add(key);
          const view = effectRegistry?.get(current); if (!view) continue;
          const carrierDeclaration = carrierDeclarations.get(key);
          if (carrierDeclaration) {
            const source = carrierDeclarationNode(carrierDeclaration);
            if (source !== target) addEdge(edges, "references", source, target, carrierDeclaration.path, "static");
            if (exactTarget) {
              const exactSource = view.symbol ? compilerSymbolNode(view.symbol) : source;
              if (exactSource !== exactTarget) addEdge(edges, "references", exactSource, exactTarget, carrierDeclaration.path, "static");
            }
          }
          if (current.domain === "repository") {
            if (view.symbol) {
              const source = compilerNode(view.symbol);
              if (source !== target) addEdge(edges, "references", source, target, view.symbol.path, "static");
              if (exactTarget) {
                const exactSource = compilerSymbolNode(view.symbol);
                if (exactSource !== exactTarget) addEdge(edges, "references", exactSource, exactTarget, view.symbol.path, "static");
              }
            } else {
              const pkg = hasGoRepositoryEffects(facts) ? [...facts.repositoryEffects.repositoryPackages,...writer?.repositoryPackages??[]].find(pkg => pkg.importPath === view.effect.package) : undefined;
              if (!pkg) throw new Error("Unavailable repository declaration lacks its selected source package.");
              const source = addNode(nodes, "package", `Go repository declaration unavailable ${view.effect.id}`, ownerFor(evidencePath, packages), pkg.files.map(file => file.path),
                `package:go-unavailable:${sha256(canonical([facts.inventoryDigest, key, pkg.sourceDigest])).slice(0, 24)}`);
              addEdge(edges, "references", source, target, evidencePath, "static");
              addUncertainty(uncertainties, "analysis-incomplete", true, target, evidencePath,
                `Repository declaration ${view.effect.id} is unavailable to the effect analyzer; selected package bytes do not establish function effects or returned aliases.`, "source-inspection");
            }
          } else {
            const pkg = [...facts.dependencyInventory?.packages ?? [], ...facts.dependencyInventory?.effects?.packages ?? [],...writer?.dependencyPackages??[]].find(pkg => pkg.importPath === view.effect.package);
            if (!pkg) throw new Error("Effect provenance lacks its dependency package receipt.");
            const source = addNode(nodes, "package", `go:${pkg.importPath}@${pkg.sourceDigest}`, null, [evidencePath]);
            addEdge(edges, "references", source, target, evidencePath, "static");
          }
          if (closure) pending.push(...view.effect.calls);
        }
      };
      if (hasGoRepositoryEffects(facts) && (facts.repositoryEffects.omittedRootCount || facts.repositoryEffects.projectionOmittedRootCount || facts.repositoryEffects.unknowns.length)) addUncertainty(uncertainties, "analysis-incomplete", true, null, facts.sourcePath,
        "Repository effect authority retains omitted or unresolved roots; missing source summaries do not prove purity or absence of returned aliases.", "source-inspection");
      if (!hasGoExecutionModeCoverage(facts, allCompilerFacts)) {
        const owners = goExecutionOverlay && !selectedGoObservation ? facts.symbols.map(symbol => compilerNode(symbol)) : [null];
        for (const owner of owners) addUncertainty(uncertainties, "analysis-incomplete", true, owner, facts.sourcePath,
          "Retained compiler evidence does not distinguish goroutine and deferred calls; refresh execution evidence before certifying work lifetimes.", "runtime-trace");
      }
      if (facts.startupPremise && selectedGoObservation) {
          const premise = facts.startupPremise;
          const context = addNode(nodes,"symbol","Observed Go startup configuration",ownerFor(facts.sourcePath,packages),[facts.sourcePath],
            `symbol:go-startup-context:${sha256(canonical([facts.inventoryDigest,premise.digest])).slice(0,24)}`);
          const startupTarget = observationTarget(facts, { kind: "startup-observation", sourcePath: facts.sourcePath });
          if (startupTarget) nodes.get(context)!.observationTargetDigest = startupTarget;
          for (const id of [...(facts.roots??[]),...(facts.spawnedRoots ?? []).map(entry=>entry.root)]) {
            const symbol = symbols.get(id);
            if (!symbol) throw new Error("Startup observation root lacks its compiler symbol.");
            const root = compilerNode(symbol);
            addEdge(edges,"references",context,root,facts.sourcePath,"runtime-trace");
            addEdge(edges,"references",root,context,facts.sourcePath,"runtime-trace");
          }
          addUncertainty(uncertainties,"analysis-incomplete",true,context,facts.sourcePath,
            `Runtime startup configuration is observed for this session; remaining limits: ${premise.limitations.join(", ")}. This does not establish native startup effects or authorize cross-session reuse.`,"runtime-trace");
          if(facts.applicationBuildPremise){
            const build=facts.applicationBuildPremise;
            const application=addNode(nodes,"symbol","Observed Go application build",ownerFor(facts.sourcePath,packages),[facts.sourcePath],
              `symbol:go-application-build:${sha256(canonical([facts.inventoryDigest,build.digest])).slice(0,24)}`);
            const buildTarget = observationTarget(facts, { kind: "build-observation", sourcePath: facts.sourcePath });
            if (buildTarget) nodes.get(application)!.observationTargetDigest = buildTarget;
            addEdge(edges,"references",application,context,facts.sourcePath,"runtime-trace");
            addEdge(edges,"references",context,application,facts.sourcePath,"runtime-trace");
            addUncertainty(uncertainties,"analysis-incomplete",true,application,facts.sourcePath,
              `The protected executable and emitted build recipe are bound to this runtime observation; remaining limits: ${build.limitations.join(", ")}.`,"runtime-trace");
          }
        }
      if (goExecutionOverlay) {
        for (const symbol of symbols.values()) compilerNode(symbol);
        if (selectedGoObservation) for (const id of [...(facts.roots??[]), ...(facts.spawnedRoots ?? []).map(entry => entry.root)]) goExecutionRoots.add(compilerNode(symbols.get(id)!));
        if (selectedGoObservation) addUncertainty(uncertainties, "analysis-incomplete", true, null, facts.sourcePath,
          facts.directState ? "Go typed direct package-state and initialization dependencies are inventoried; reference/aggregate aliases, native effects, dependency initialization and pre-request background lifetimes remain incomplete. This is not a causal-completeness certificate." : "Go compiler evidence inventories typed call sites only; global state, argument/aggregate alias mutations and package initialization effects remain incomplete. Symbol selection does not establish causal completeness.", "source-inspection");
      }
      let packageStateNode: ((id: string) => string) | undefined;
      if (facts.directState) {
        const state = {...facts.directState,accesses:mergeRecords(facts.directState.accesses,extraOwners.flatMap(owner=>owner.directAccesses)),aliases:mergeRecords(facts.directState.aliases??[],extraOwners.flatMap(owner=>owner.directAliases)),gaps:mergeRecords(facts.directState.gaps,extraOwners.flatMap(owner=>owner.directGaps))};
        const variables = new Map(state.variables.map(variable => [variable.id, variable]));
        const stateNodes = new Map<string, string>();
        const stateNode = (id: string): string => {
          const prior = stateNodes.get(id); if (prior) return prior;
          const variable = variables.get(id)!;
          const evidencePath = variable.path ?? facts.sourcePath;
          const node = addNode(nodes, "alias-set", `Go package state ${id}`, ownerFor(evidencePath, packages), [evidencePath],
            `alias-set:go-state:${sha256(canonical([facts.inventoryDigest, facts.image, facts.dependencyInventory?.buildDigest ?? null, id])).slice(0, 24)}`);
          stateNodes.set(id, node);
          if (!variable.path) addUncertainty(uncertainties, "analysis-incomplete", true, node, evidencePath, `Imported package variable ${id} lacks a repository-owned declaration/effect model.`, "source-inspection");
          return node;
        };
        packageStateNode = stateNode;
        const writerFrontier = hasGoResultBindings(facts) ? facts.callBindingShards.carrierWriterFrontier : undefined;
        if (writerFrontier) {
          // The native directory commits missing owners; it does not establish
          // their effects. Keep this uncertainty reachable even when optional
          // carrier units could not fit in the inline observation.
          const frontierNode = addNode(nodes, "alias-set", "Unresolved Go carrier writers", null, [facts.sourcePath],
            `alias-set:go-carrier-writers:${sha256(canonical([facts.inventoryDigest,writerFrontier])).slice(0,24)}`);
          for (const variable of writerFrontier.activeVariables) {
            const storage = stateNode(variable);
            addEdge(edges,"references",storage,frontierNode,facts.sourcePath,"static");
            addEdge(edges,"references",frontierNode,storage,facts.sourcePath,"static");
          }
          for (const root of new Set([...(facts.roots??[]),...writerFrontier.candidateOwners])) {
            const symbol = symbols.get(root); if (!symbol) continue;
            const caller = compilerNode(symbol);
            addEdge(edges,"references",caller,frontierNode,symbol.path,"static");
            addEdge(edges,"references",frontierNode,caller,symbol.path,"static");
          }
          addUncertainty(uncertainties,"analysis-incomplete",true,frontierNode,facts.sourcePath,
            `${writerFrontier.missingOwnerCount} native owners lack computed carrier effects and ${writerFrontier.candidateOwners.length} analyzed owners remain possible writers for selected package storage; directory enumeration and static delivery do not prove absence of writers.`,"source-inspection");
        }
        for (const access of state.accesses) {
          const owner = compilerNode(symbols.get(access.owner)!); const variable = stateNode(access.variable);
          if (access.mode !== "write") { addEdge(edges, "reads", variable, owner, access.path, "static"); addEdge(edges, "references", variable, owner, access.path, "static"); }
          if (access.mode === "write" || access.mode === "read-write" || access.mode === "reachable-write") { addEdge(edges, "writes", owner, variable, access.path, "static"); addEdge(edges, "references", owner, variable, access.path, "static"); }
          // An escaped address may enable a writer. Retain that owner's
          // dependencies in the upstream cone without asserting a write.
          if (access.mode === "address") addEdge(edges, "references", owner, variable, access.path, "static");
          // A rooted projection identifies possible affected storage, not an
          // exclusive alias identity or replacement of the variable itself.
          if (access.mode === "address" || access.mode === "reachable-write") addEdge(edges, "may-alias", owner, variable, access.path, "static");
        }
        if (facts.version !== 1) for (const write of facts.inputCallWrites) {
          const caller = compilerNode(symbols.get(write.owner)!), variable = stateNode(write.variable);
          addEdge(edges, "writes", caller, variable, write.path, "static");
          addEdge(edges, "may-alias", caller, variable, write.path, "static");
          addEdge(edges, "references", caller, variable, write.path, "static");
          addEdge(edges, "references", variable, caller, write.path, "static");
          addUncertainty(uncertainties, "analysis-incomplete", true, caller, write.path,
            `Typed call at ${write.line}:${write.column} may write package storage ${write.variable} through a reference-bearing input; this derived possible write is not a native write observation or complete alias model.`, "source-inspection");
        }
        if (hasGoResultBindings(facts)) for (const write of mergeRecords(facts.resultCallWrites,writer?.resultCallWrites??[])) {
          const caller = compilerNode(symbols.get(write.owner)!), variable = stateNode(write.variable);
          const location = addNode(nodes, "alias-set", `Go possible result write at ${write.path}:${write.line}:${write.column}`, ownerFor(write.path, packages), [write.path],
            `alias-set:go-result-write:${sha256(canonical([facts.inventoryDigest, write])).slice(0, 24)}`);
          addEdge(edges, "writes", caller, location, write.path, "static");
          addEdge(edges, "may-alias", location, variable, write.path, "static");
          addEdge(edges, "references", location, caller, write.path, "static");
          addEdge(edges, "references", variable, location, write.path, "static");
          addEdge(edges, "references", variable, caller, write.path, "static");
          for (const certificate of write.certificates) {
            const ref: GoEffectReference = "authority" in certificate ? certificate : { domain: "dependency", authority: "dependency-effects", function: certificate.function };
            effectProvenance(ref, location, write.path);
          }
          addUncertainty(uncertainties, "analysis-incomplete", true, caller, write.path,
            `Caller ${write.sink.kind === "store" ? "store" : "possible call effect"} at ${write.line}:${write.column} may write ${write.variable} through a source-backed returned carrier; the producing invocation retains its own effect and alias/lifetime completeness remains open.`, "source-inspection");
        }
        if (hasGoResultBindings(facts)) for (const candidate of mergeRecords(getGoResultWriterCandidates(facts),writer?.resultWriterCandidates??[])) {
          const symbol = symbols.get(candidate.owner); if (!symbol) continue;
          const caller = compilerNode(symbol), variable = stateNode(candidate.variable);
          addEdge(edges, "may-alias", caller, variable, symbol.path, "static");
          addEdge(edges, "references", caller, variable, symbol.path, "static");
          addEdge(edges, "references", variable, caller, symbol.path, "static");
          addUncertainty(uncertainties, "analysis-incomplete", true, caller, symbol.path,
            `Returned-reference use preserves possible writer ${candidate.owner} for ${candidate.variable}; partial alias summaries and local use provenance do not establish exhaustive storage effects.`, "source-inspection");
        }
        for (const candidate of getGoUnreadWriterCandidates(facts)) {
          const symbol = symbols.get(candidate.owner)!, caller = compilerNode(symbol), variable = stateNode(candidate.variable);
          addEdge(edges, "may-alias", caller, variable, symbol.path, "static");
          addEdge(edges, "references", caller, variable, symbol.path, "static");
          addEdge(edges, "references", variable, caller, symbol.path, "static");
          addUncertainty(uncertainties, "analysis-incomplete", true, caller, symbol.path,
            `Unread typed-binding shard preserves possible writer ${candidate.owner} for package storage ${candidate.variable}; no concrete call coordinate or write is asserted.`, "source-inspection");
        }
        for (const alias of state.aliases ?? []) {
          const from = stateNode(alias.from), to = stateNode(alias.to), owner = compilerNode(symbols.get(alias.owner)!);
          // Source-bound reference copies preserve possible sharing in either
          // direction. They do not identify exclusive runtime heap objects.
          addEdge(edges, "may-alias", from, to, alias.path, "static");
          addEdge(edges, "may-alias", to, from, alias.path, "static");
          addEdge(edges, "references", from, to, alias.path, "static");
          addEdge(edges, "references", to, from, alias.path, "static");
          addEdge(edges, "references", owner, from, alias.path, "static");
        }
        const packageInitializers = new Map(state.packages.map(pkg => [pkg.package, [...pkg.zeroInitializers, ...pkg.variableInitializers.map(entry => entry.owner), ...pkg.functionInitializers]]));
        const initializationManifests = new Map(hasGoInitialization(facts) ? facts.initializationInventory.inventory.packages.map(pkg => [pkg.package, pkg] as const) : []);
        const startupDelivery = hasGoInitialization(facts) ? facts.initializationInventory : undefined;
        const startupView = startupDelivery?.startupFlow !== undefined ? (()=>{try{return getGoStartupFlowView(admitGoStartupFlow({
          capability:startupDelivery.startupFlow,packages:startupDelivery.inventory.packages,
          repositoryContext:{sourceDigests:facts.sourceDigests,repositoryPackages:hasGoRepositoryEffects(facts)?facts.repositoryEffects.repositoryPackages:[],compilerPackages:state.packages,...(facts.dependencyInventory?{dependencyPackages:facts.dependencyInventory.packages,...(startupDelivery.startupFlowBinding?.version===2?{orderInventory:startupDelivery.startupFlowBinding.orderInventory,dependencyInventoryDigest:facts.dependencyInventory.inventoryDigest,buildDigest:facts.dependencyInventory.buildDigest!}:{})}:{})},
          expectedPolicyDigest:startupDelivery.startupFlowBinding!.policyDigest,
          expectedCapabilityDigest:startupDelivery.startupFlowBinding!.selectedCapabilityDigest,
        }));}catch(error){if(error instanceof GoStartupFlowAdmissionError)throw new RejectedGoStartupProjection(assuranceDigest(facts),error);throw error;}})() : undefined;
        const startupPackages = new Map(startupView?.packages.map(pkg=>[pkg.package,pkg] as const) ?? []);
        const repositoryStartupManifests = new Map(startupView?.repositoryManifests.map(pkg=>[pkg.package,pkg] as const) ?? []);
        const initializationRefinements = hasGoInitialization(facts) ? goInitializationRefinements(facts.initializationInventory) : new Map();
        const initializationCallees = hasGoInitialization(facts) && facts.initializationInventory.inventory.version === 4 ? facts.initializationInventory.inventory.calleeEffects : undefined;
        const initializerOutcomes = new Map(initializationCallees && initializationCallees.version !== 1 ? initializationCallees.accounting.initializerOutcomes.map(item => [JSON.stringify([item.package, item.initializer]), item] as const) : []);
        const initializerDeliveryOmissions = new Map(initializationCallees && initializationCallees.version !== 1 ? initializationCallees.selection.omittedRefinementReasons.map(item => [JSON.stringify([item.package, item.initializer]), item.reason] as const) : []);
        const invocationRegistry = hasGoInitialization(facts) ? goInitializationCalleeRegistry(initializationCallees, facts.dependencyInventory, facts.repositoryEffects) : undefined;
        const initializerInvocationProvenance = (ref: GoInitializationEffectReference, target: string, evidencePath: string): void => {
          const pending = [{ ref, target }], seen = new Set<string>();
          while (pending.length) {
            const entry = pending.pop()!, key = goInitializationEffectKey(entry.ref);
            if (entry.ref.authority !== "initialization-effects") { effectProvenance(entry.ref, entry.target, evidencePath, true); continue; }
            const view = invocationRegistry?.records.get(key);
            if (!view) throw new Error("Initializer invocation lacks its admitted initialization-only authority.");
            const effect = view.effect;
            const invocation = addNode(nodes, "symbol", `Go initializer invocation ${effect.id}`, null, [evidencePath],
              `symbol:go-initialization-invocation:${sha256(canonical([hasGoInitialization(facts) ? facts.initializationInventory.inventoryDigest : null, key, effect])).slice(0, 24)}`);
            addEdge(edges, "references", invocation, entry.target, evidencePath, "static");
            if (seen.has(key)) continue; seen.add(key);
            if (effect.domain === "repository") {
              if (!effect.symbol) throw new Error("Initializer repository invocation lacks its compiler symbol.");
              addEdge(edges, "references", compilerNode(effect.symbol), invocation, effect.path, "static");
            } else {
              const receipt = initializationCallees?.dependencyPackages.find(pkg => pkg.importPath === effect.package);
              if (!receipt) throw new Error("Initializer dependency invocation lacks its source receipt.");
              const source = addNode(nodes, "package", `go:${receipt.importPath}@${receipt.sourceDigest}`, null, [evidencePath]);
              addEdge(edges, "references", source, invocation, evidencePath, "static");
            }
            // Invocation authority is neither returned-storage freshness nor
            // provider startup authority. Existing import/order prerequisites
            // remain upstream of the initializer independently of this proof.
            for (const child of effect.calls) pending.push({ ref: child, target: invocation });
          }
        };
        const materializeStartupReads = (startup: NonNullable<typeof startupView>["packages"][number], initializerNodes: Map<string,string>, zero: string, definitions: readonly {id:string}[], authority: string|null, evidencePath: string): void => {
          for (const point of startup.readPoints) {
            const initializer = initializerNodes.get(point.initializer);
            if (!initializer) throw new Error("Admitted startup read lacks its initializer node.");
            const occurrence = addNode(nodes,"symbol",`Go startup read ${point.slot} at ${point.source.path}:${point.source.startOffset}`,null,[evidencePath],
              `symbol:go-startup-read:${sha256(canonical([authority,startup.scheduleDigest,{...point,roots:point.roots.map(({package: sourcePackage,...root})=>root)}])).slice(0,24)}`);
            addEdge(edges,"references",occurrence,initializer,evidencePath,"static");
            if (point.coverage !== "complete") {
              addUncertainty(uncertainties,"analysis-incomplete",true,occurrence,evidencePath,
                `Ordered startup read remains partial: ${point.unknowns.join(", ") || "reaching storage is unresolved"}.`,"source-inspection");
              continue;
            }
            for (const root of point.roots) {
              const {package: sourcePackage,...wireRoot}=root;
              const foreign=sourcePackage!==startup.package;
              let sourceZero=zero, sourceInitializers=initializerNodes, sourceDefinitions=definitions;
              let sourceAuthority=authority, sourceSchedule=startup.scheduleDigest;
              if (foreign) {
                const provider=startupPackages.get(sourcePackage);
                const providerManifest=repositoryStartupManifests.get(sourcePackage)??initializationManifests.get(sourcePackage);
                if(!provider||!providerManifest)throw new Error("Admitted imported startup origin lacks its provider manifest.");
                initializationPrerequisite(sourcePackage,evidencePath);
                const providerState=dependencyInitializationState.get(sourcePackage);
                if(!providerState)throw new Error("Admitted imported startup origin lacks its provider state.");
                sourceZero=providerState.zero;sourceInitializers=providerState.initializers;sourceDefinitions=providerManifest.initializers;
                sourceSchedule=provider.scheduleDigest;
                sourceAuthority=repositoryStartupManifests.has(sourcePackage)?startupDelivery!.inventoryDigest:
                  initializationJoin.package(facts,initializationManifests.get(sourcePackage)!)?.authority??authority;
              }
              const definition=root.order<0?sourceZero:sourceInitializers.get(sourceDefinitions[root.order]?.id??"");
              if (!definition) throw new Error("Admitted startup origin lacks its ordered definition.");
              const originPath=foreign?root.source.path:evidencePath;
              const origin = addNode(nodes,"symbol",`Go startup ${root.kind} origin ${root.id}`,null,[originPath],
                `symbol:go-startup-origin:${sha256(canonical([sourceAuthority,sourceSchedule,wireRoot])).slice(0,24)}`);
              addEdge(edges,"references",definition,origin,originPath,"static");
              addEdge(edges,"reads",origin,occurrence,evidencePath,"static");
              addEdge(edges,"references",origin,occurrence,evidencePath,"static");
            }
          }
        };
        const dependencyInitializationNodes = new Map<string, string>();
        const dependencyInitializationState = new Map<string, { zero: string; variables: Map<string, string>; initializers: Map<string, string> }>();
        const initializationPrerequisite = (name: string, evidencePath: string): string => {
          const previous = dependencyInitializationNodes.get(name); if (previous) return previous;
          const manifest = initializationManifests.get(name);
          const joined = manifest ? initializationJoin.package(facts, manifest) : undefined;
          const dependency = addNode(nodes, "package", `Go initialization prerequisite ${name}`, null, [evidencePath],
            `package:go-initialization:${sha256(canonical([joined?.authority ?? facts.inventoryDigest, facts.dependencyInventory?.buildDigest, name, manifest?.receipt.sourceDigest ?? null])).slice(0, 24)}`);
          dependencyInitializationNodes.set(name, dependency);
          const repositoryManifest = repositoryStartupManifests.get(name);
          if (repositoryManifest) {
            const selectedPackage = state.packages.find(pkg=>pkg.package===name);
            if (!selectedPackage) throw new Error("Repository startup lacks compiler package ownership.");
            const authority = startupDelivery!.inventoryDigest;
            const zero = addNode(nodes,"symbol",`Go repository zero initialization ${name}`,ownerFor(evidencePath,packages),repositoryManifest.fileOrder,
              `symbol:go-repository-startup-zero:${sha256(canonical([authority,name,repositoryManifest.receipt.sourceDigest])).slice(0,24)}`);
            addEdge(edges,"references",zero,dependency,evidencePath,"static");
            for (const id of selectedPackage.zeroInitializers) addEdge(edges,"references",compilerNode(symbols.get(id)!),zero,evidencePath,"static");
            const initializedVariables = new Map(repositoryManifest.variables.map(variable=>{
              const node = variables.has(variable.id) ? stateNode(variable.id) : addNode(nodes,"symbol",`Go repository startup state ${variable.id}`,ownerFor(variable.path,packages),[variable.path],
                `symbol:go-repository-startup-state:${sha256(canonical([authority,variable])).slice(0,24)}`);
              addEdge(edges,"writes",zero,node,variable.path,"static");
              addEdge(edges,"references",node,dependency,variable.path,"static");
              return [variable.id,node] as const;
            }));
            const initializerNodes = new Map<string,string>();
            dependencyInitializationState.set(name,{zero,variables:initializedVariables,initializers:initializerNodes});
            let previous = zero;
            for (const initializer of repositoryManifest.initializers) {
              const node=addNode(nodes,"symbol",`Go repository ${initializer.kind} initialization ${initializer.id}`,ownerFor(initializer.path,packages),[initializer.path],
                `symbol:go-repository-startup:${sha256(canonical([authority,initializer])).slice(0,24)}`);
              initializerNodes.set(initializer.id,node);
              addEdge(edges,"references",previous,node,initializer.path,"static");
              addEdge(edges,"references",node,dependency,initializer.path,"static");
              for (const target of initializer.targets) addEdge(edges,"writes",node,initializedVariables.get(target)!,initializer.path,"static");
              previous=node;
            }
            const startup=startupPackages.get(name);
            if (startup) materializeStartupReads(startup,initializerNodes,zero,repositoryManifest.initializers,authority,evidencePath);
            for (const imported of repositoryManifest.imports) addEdge(edges,"references",initializationPrerequisite(imported,evidencePath),zero,evidencePath,"static");
            addUncertainty(uncertainties,"analysis-incomplete",true,dependency,evidencePath,
              "Repository startup read/store provenance does not establish complete initializer effects, native startup or escaped-state closure.","source-inspection");
            return dependency;
          }
          if (!manifest) {
            const repositoryInitializers = packageInitializers.get(name);
            if (repositoryInitializers) for (const id of repositoryInitializers) addEdge(edges, "references", compilerNode(symbols.get(id)!), dependency, symbols.get(id)!.path, "static");
            else addUncertainty(uncertainties, "analysis-incomplete", true, dependency, evidencePath,
              `Selected dependency initialization effects remain unmodeled for ${name}. Missing manifests leave further import prerequisites unknown.`, "source-inspection");
            return dependency;
          }
          const authority = joined?.authority ?? (hasGoInitialization(facts) ? facts.initializationInventory.inventoryDigest : null);
          const zero = addNode(nodes, "symbol", `Go dependency zero initialization ${name}`, null, [evidencePath],
            `symbol:go-initialization-zero:${sha256(canonical([authority, name, manifest.receipt.sourceDigest])).slice(0, 24)}`);
          addEdge(edges, "references", zero, dependency, evidencePath, "static");
          const initializedVariables = new Map(manifest.variables.map(variable => {
            const node = addNode(nodes, "symbol", `Go dependency state ${variable.id}`, null, [evidencePath],
              `symbol:go-initialization-state:${sha256(canonical([authority, variable.id, variable.fileDigest, variable.startOffset, variable.endOffset])).slice(0, 24)}`);
            addEdge(edges, "declares", dependency, node, evidencePath, "static");
            addEdge(edges, "writes", zero, node, evidencePath, "static");
            // The initialized storage is an output of package startup, even
            // when no later selected function directly names that variable.
            addEdge(edges, "references", node, dependency, evidencePath, "static");
            // The native package-variable ID binds startup storage to typed
            // callers that read it. This does not discharge later alias or
            // mutation obligations on that shared storage.
            if (variables.has(variable.id)) addEdge(edges, "references", node, stateNode(variable.id), evidencePath, "static");
            return [variable.id, node] as const;
          }));
          let previousInitializer = zero;
          const initializerNodes = new Map<string, string>();
          dependencyInitializationState.set(name, { zero, variables: initializedVariables, initializers: initializerNodes });
          for (const initializer of manifest.initializers) {
            const node = addNode(nodes, "symbol", `Go dependency ${initializer.kind} initialization ${initializer.id}`, null, [evidencePath],
              `symbol:go-initialization:${sha256(canonical([authority, initializer.id, initializer.fileDigest, initializer.bodyDigest, initializer.order])).slice(0, 24)}`);
            addEdge(edges, "declares", dependency, node, evidencePath, "static");
            addEdge(edges, "references", previousInitializer, node, evidencePath, "static");
            addEdge(edges, "references", node, dependency, evidencePath, "static");
            for (const target of initializer.targets) addEdge(edges, "writes", node, initializedVariables.get(target)!, evidencePath, "static");
            initializerNodes.set(initializer.id, node);
            if ("reads" in initializer.evaluation) for (const read of initializer.evaluation.reads) {
              const input = initializedVariables.get(read.variable)!;
              const occurrence = addNode(nodes, "symbol", `Go dependency initializer input read ${read.variable} at ${read.source.path}:${read.source.startOffset}`, null, [evidencePath],
                `symbol:go-initialization-read:${sha256(canonical([authority, initializer.id, read.variable, read.source, read.initializer, read.storage])).slice(0, 24)}`);
              addEdge(edges, "reads", input, occurrence, evidencePath, "static");
              addEdge(edges, "references", input, occurrence, evidencePath, "static");
              // This is the declared RHS/zero origin, not a reaching-value
              // assertion: every intervening initializer remains in order.
              addEdge(edges, "references", read.initializer === null ? zero : initializerNodes.get(read.initializer)!, occurrence, evidencePath, "static");
              addEdge(edges, "references", occurrence, node, evidencePath, "static");
              // Storage describes only this input. In Box.N, Box can carry
              // references while the resulting scalar is copied. Never infer
              // an alias from an initializer's output to the input variable.
              if (read.storage !== "value-only") addEdge(edges, "may-alias", occurrence, input, evidencePath, "static");
            }
            if ("importedReads" in initializer.evaluation) for (const read of initializer.evaluation.importedReads) {
              const provider = initializationPrerequisite(read.package, evidencePath);
              const providerState = dependencyInitializationState.get(read.package);
              if (!providerState) {
                addUncertainty(uncertainties, "analysis-incomplete", true, node, evidencePath,
                  `Dependency initializer ${initializer.id} imports ${read.variable} at ${read.source.path}:${read.source.startOffset}, but its provider initialization manifest is omitted; no source-state or declaration-origin authority is admitted.`, "source-inspection");
                continue;
              }
              const input = providerState.variables.get(read.variable)!;
              const origin = read.initializer === null ? providerState.zero : providerState.initializers.get(read.initializer)!;
              const occurrence = addNode(nodes, "symbol", `Go dependency initializer imported read ${read.variable} at ${read.source.path}:${read.source.startOffset}`, null, [evidencePath],
                `symbol:go-initialization-imported-read:${sha256(canonical([authority, initializer.id, read.package, read.sourceDigest, read.variable, read.source, read.initializer, read.storage])).slice(0, 24)}`);
              addEdge(edges, "reads", input, occurrence, evidencePath, "static");
              addEdge(edges, "references", input, occurrence, evidencePath, "static");
              // The origin identifies a declaration, not the last reaching
              // write. Full provider startup retains later init/blank effects.
              addEdge(edges, "references", origin, occurrence, evidencePath, "static");
              addEdge(edges, "references", provider, occurrence, evidencePath, "static");
              addEdge(edges, "references", occurrence, node, evidencePath, "static");
              if (read.storage !== "value-only") addEdge(edges, "may-alias", occurrence, input, evidencePath, "static");
            }
            const evaluation = effectiveGoInitializerEvaluation(initializationRefinements, name, initializer);
            for (const call of evaluation.calls) initializerInvocationProvenance(call, node, evidencePath);
            joined?.markEvaluationEmitted(initializer);
            if (evaluation.status === "unknown") {
              const key = JSON.stringify([name, initializer.id]), outcome = initializerOutcomes.get(key), delivery = initializerDeliveryOmissions.get(key);
              // Accounting explains the existing obligation; it is neither
              // invocation authority nor an additional blocking premise.
              const accounting = outcome ? ` Native optional analysis: ${outcome.outcome}${outcome.reasons.length ? ` (${outcome.reasons.join(", ")})` : ""}; ${outcome.prescanNodes} prescan and ${outcome.evaluationNodes} evaluation node visits.` : "";
              pendingInitializationGaps.push(() => {
                if (!joined?.verifiedEvaluation(initializer)) addUncertainty(uncertainties, "analysis-incomplete", true, node, evidencePath,
                  `Dependency initializer ${initializer.id} retains unknown evaluation effects: ${evaluation.reasons.join(", ")}.${accounting}${delivery ? ` Projection refinement unavailable: ${delivery}.` : ""}`, "source-inspection");
              });
            }
            previousInitializer = node;
          }
          const startup = startupPackages.get(name);
          if (startup) materializeStartupReads(startup,initializerNodes,zero,manifest.initializers,authority,evidencePath);
          pendingInitializationGaps.push(() => {
            if ((joined?.localStatus ?? effectiveGoInitializationLocalStatus(initializationRefinements, manifest)) === "unknown") addUncertainty(uncertainties, "analysis-incomplete", true, dependency, evidencePath,
              `Dependency ${name} retains unverified package-local initialization: ${manifest.unknowns.join(", ") || "initializer evaluation remains unknown"}.`, "source-inspection");
          });
          // Local initialization is conditional on every imported package. An
          // empty or verified local manifest never erases imported execution.
          for (const imported of manifest.imports) addEdge(edges, "references", initializationPrerequisite(imported, evidencePath), zero, evidencePath, "static");
          return dependency;
        };
        initializationEmitters.set(facts, initializationPrerequisite);
        for (const pkg of state.packages) {
          const ordered = [...pkg.variableInitializers.map(entry => entry.owner), ...pkg.functionInitializers];
          const all = packageInitializers.get(pkg.package)!;
          if (repositoryStartupManifests.has(pkg.package)) {
            const prerequisite=initializationPrerequisite(pkg.package,facts.sourcePath);
            for (const rootId of (facts.roots??[])) addEdge(edges,"references",prerequisite,compilerNode(symbols.get(rootId)!),facts.sourcePath,"static");
          }
          // Initialization prerequisites are source facts, never request-entry
          // observations. Keep even init-only registry/environment effects.
          for (const id of all) for (const rootId of (facts.roots??[])) if (id !== rootId) addEdge(edges, "references", compilerNode(symbols.get(id)!), compilerNode(symbols.get(rootId)!), symbols.get(id)!.path, "static");
          for (let index = 1; index < ordered.length; index++) addEdge(edges, "references", compilerNode(symbols.get(ordered[index - 1]!)!), compilerNode(symbols.get(ordered[index]!)!), symbols.get(ordered[index]!)!.path, "static");
          if (ordered.length) for (const id of pkg.zeroInitializers) addEdge(edges, "references", compilerNode(symbols.get(id)!), compilerNode(symbols.get(ordered[0]!)!), symbols.get(id)!.path, "static");
          for (const imported of pkg.imports) {
            const upstream = packageInitializers.get(imported);
            if (upstream) for (const id of upstream) for (const target of pkg.zeroInitializers) addEdge(edges, "references", compilerNode(symbols.get(id)!), compilerNode(symbols.get(target)!), symbols.get(target)!.path, "static");
            else if (all.length) {
              const target = compilerNode(symbols.get(all[0]!)!);
              if (hasGoInitialization(facts)) {
                addEdge(edges, "references", initializationPrerequisite(imported, symbols.get(all[0]!)!.path), target, symbols.get(all[0]!)!.path, "static");
                continue;
              }
              const emitters = (sharedInitialization.get(imported) ?? []).flatMap(provider => {
                const emit = initializationEmitters.get(provider); return emit ? [emit] : [];
              });
              if (emitters.length) {
                // Keep every included authority; never select a policy merely
                // because it reports fewer unknowns than another observation.
                for (const emit of emitters) addEdge(edges, "references", emit(imported, symbols.get(all[0]!)!.path), target, symbols.get(all[0]!)!.path, "static");
                continue;
              }
              const dependency = addNode(nodes, "package", `Go initialization prerequisite ${imported}`, null, [symbols.get(all[0]!)!.path]);
              addEdge(edges, "references", dependency, target, symbols.get(all[0]!)!.path, "static");
              addUncertainty(uncertainties, "analysis-incomplete", true, dependency, symbols.get(all[0]!)!.path, `Selected dependency initialization effects remain unmodeled for ${imported}.`, "source-inspection");
            }
          }
        }
        for (const gap of state.gaps) addUncertainty(uncertainties, "analysis-incomplete", true, compilerNode(symbols.get(gap.owner)!), gap.path, `Typed state operation at ${gap.line}:${gap.column}: ${gap.reason}.`, "source-inspection");
      }
      if ((hasGoBindingShards(facts)) && (facts.callBindingShards.index.truncated || facts.callBindingShards.index.writerIndexTruncated || facts.callBindingShards.index.owners.some(owner => owner.unresolvedSites > 0))) addUncertainty(uncertainties, "analysis-incomplete", true, null, facts.sourcePath,
        "Binding shard directory retains omitted or unresolved owners; unread local/formal/unknown roots do not prove absence of additional package writers.", "source-inspection");
      const summary = createAdmittedGoEvaluationSummaryResolver(facts, [...evaluationSidecars.values()].flatMap(value => value.sidecar ? [value.sidecar] : []));
      const evaluationSites=getGoCallBindings(facts).sites,evaluationSiteIndex=new Map(evaluationSites.map(site=>[goEvaluationCallKey(site),site]));
      const goStructuralTypes=new Map(facts.callInstantiationIndex?.types.map(entry=>[entry.id,entry.type])??[]);
      const goLiteralsById=new Map([...(effectRegistry?.literalCallables.values()??[])].map(row=>[row.literalId,row]));
      const pointerTypeKeys=new Map(facts.callInstantiationIndex?.types.flatMap(entry=>entry.type.kind==="pointer"&&typeof entry.type.element==="string"?[[entry.type.element,entry.id] as const]:[])??[]);
      await projectionCheckpoint();
      const evaluation = hasGoEvaluationProvenance(facts) || evaluationSidecars.get(facts)?.sidecar ? materializeEvaluationView(hasGoEvaluationProvenance(facts) ? facts.evaluationProvenance : undefined,evaluationSidecars.get(facts)?.sidecar,{
        summary:(target,version)=>effectRegistry?.instanceSummaries.find(row=>goEffectReferenceKey(row.ref)===goEffectReferenceKey(target.ref))??summary(target,version), target:(id,instanceDigest)=>effectRegistry?.target(id,instanceDigest),
        pointerTypeKey:key=>pointerTypeKeys.get(key),structuralType:key=>goStructuralTypes.get(key),literal:id=>goLiteralsById.get(id),
        instanceForCall:call=>{const site=evaluationSiteIndex.get(goEvaluationCallKey({owner:call.owner,path:call.path,target:call.target,startOffset:call.startOffset,endOffset:call.endOffset}));if(!site)return call.target&&genericOrigins.has(call.target)?null:undefined;return effectRegistry?.instanceFor(site);},
        sites:evaluationSites,caller:id=>compilerNode(symbols.get(id)!),
        inputWitness:(version,site,expression,node)=>evaluationJoin.observe(facts,version,site,expression,node),
        missingInput:(version,site,index,caller,emit)=>evaluationJoin.defer(facts,version,site,index,caller,emit),
        node:(key,label,path)=>addNode(nodes,"symbol",label,ownerFor(path,packages),[path],`symbol:go-evaluation:${sha256(canonical([facts.inventoryDigest,key])).slice(0,24)}`),
        edge:(kind,from,to,path)=>addEdge(edges,kind,from,to,path,"static"),
        unknown:(node,path,reason)=>addUncertainty(uncertainties,"analysis-incomplete",true,node,path,reason,"source-inspection"),
        packageRead:(id,declaration,path)=>{if(facts.directState?.variables.some(variable=>variable.id===id))return packageStateNode?.(id);
          if(!declaration)return undefined;
          const pkg=id.split("#",1)[0],receipt=[...facts.dependencyInventory?.packages??[],...facts.dependencyInventory?.effects?.packages??[]].find(item=>item.importPath===pkg);
          if(!receipt?.files.some(file=>file.path===declaration.path&&file.digest===declaration.fileDigest))return undefined;
          const origin=addNode(nodes,"alias-set",`Go external evaluation input ${id}`,null,[path],`alias-set:go-evaluation-input:${sha256(canonical([facts.inventoryDigest,id,declaration])).slice(0,24)}`);
          addUncertainty(uncertainties,"analysis-incomplete",true,origin,path,`External evaluation input ${id} has a source-bound declaration; its mutable storage, startup and outside writers remain unresolved.`,"source-inspection");return origin;},
        effect:(ref,target,path)=>effectProvenance(ref,target,path,true),
      },evaluationSidecars.get(facts)?.projectionDigest):undefined;
      if(carrierView){
        await projectionCheckpoint();
        const compilerFlow=carrierView.sources[0]!;
        if(!compilerFlow.native||compilerFlow.native.omittedUnitCount>0||compilerFlow.projectionOmittedUnits>0)
          addUncertainty(uncertainties,"analysis-incomplete",true,null,facts.sourcePath,
            "Compiler carrier inventory retains unavailable or omitted owners; selected point provenance cannot exclude additional package writers.","source-inspection");
      }
      const carrier = carrierView ? materializeGoCarrierFlow(carrierView,{
        node:(key,label,path)=>addNode(nodes,"symbol",label,ownerFor(path,packages),[path],`symbol:go-carrier:${sha256(canonical([facts.inventoryDigest,key])).slice(0,24)}`),
        edge:(kind,from,to,path)=>addEdge(edges,kind,from,to,path,"static"),
        unknown:(node,path,reason)=>addUncertainty(uncertainties,"analysis-incomplete",true,node,path,reason,"source-inspection"),
        owner:unit=>{
          if(unit.ref===null)return compilerNode(symbols.get(unit.owner)!);
          return carrierDeclarationNode(unit);
        },
        packageState:(id,declaration,path)=>{
          const variable=facts.directState?.variables.find(variable=>variable.id===id);
          if(variable&&facts.sourceDigests[declaration.path]===declaration.fileDigest)return packageStateNode?.(id);
          const pkg=id.split("#",1)[0],receipt=[...facts.dependencyInventory?.packages??[],...facts.dependencyInventory?.effects?.packages??[]].find(item=>item.importPath===pkg);
          if(!receipt?.files.some(file=>file.path===declaration.path&&file.digest===declaration.fileDigest))return undefined;
          const origin=addNode(nodes,"alias-set",`Go external carrier storage ${id}`,null,[path],`alias-set:go-carrier-input:${sha256(canonical([facts.inventoryDigest,id,declaration])).slice(0,24)}`);
          addUncertainty(uncertainties,"analysis-incomplete",true,origin,path,`External carrier storage ${id} has a source-bound declaration; startup, outside writers and lifetime remain unresolved.`,"source-inspection");return origin;
        },
        effect:(ref,target,path)=>effectProvenance(ref,target,path,true),getEffect:ref=>effectRegistry?.get(ref),sites:bindings.sites,
      }):undefined;
      // Dispatch membership belongs to an exact caller point. A callback
      // application never closes the callee's generic registration universe.
      for(const [coordinate,dispatch] of carrier?.dispatchSites??[]){
        const callerSymbol=symbols.get(dispatch.owner);
        if(!callerSymbol||callerSymbol.path!==dispatch.path)continue;
        const caller=compilerNode(callerSymbol);
        const invocation=addNode(nodes,"symbol",`Go ${dispatch.application?"callback context":"dispatch context"} ${dispatch.owner} at ${dispatch.source.startLine}:${dispatch.source.startColumn}`,ownerFor(dispatch.path,packages),[dispatch.path],
          `symbol:go-dispatch:${sha256(canonical([facts.inventoryDigest,coordinate,dispatch.application??null])).slice(0,24)}`);
        addEdge(edges,"references",invocation,caller,dispatch.path,"static");
        for(const alternative of dispatch.alternatives)for(const declaration of alternative.declarations){
          let target:string|undefined;
          if(declaration.ref===null){
            const symbol=symbols.get(declaration.owner);
            if(symbol&&symbol.path===declaration.path&&facts.sourceDigests[declaration.path]===declaration.fileDigest)target=compilerNode(symbol);
          }else{
            const unit=carrierDeclarations.get(goEffectReferenceKey(declaration.ref));
            if(unit&&unit.path===declaration.path&&unit.fileDigest===declaration.fileDigest&&unit.declarationDigest===declaration.declarationDigest&&unit.bodyDigest===declaration.bodyDigest&&unit.signature===declaration.signature&&effectRegistry?.get(declaration.ref))target=carrierDeclarationNode(unit);
          }
          if(target){addEdge(edges,"may-dispatch",invocation,target,dispatch.path,"static");addEdge(edges,"references",target,invocation,dispatch.path,"static");}
        }
        if(!dispatch.complete)addUncertainty(uncertainties,"analysis-incomplete",true,invocation,dispatch.path,"Caller-bound dispatch retains additional unknown alternatives; known targets do not exclude other callbacks.","source-inspection");
      }
      const materializeInputReadPremise=(site:{owner:string;path:string;line:number;column:number;target?:string|undefined},caller:string)=>{
        const input=addNode(nodes,"alias-set",`Go input state at ${site.path}:${site.line}:${site.column}`,ownerFor(site.path,packages),[site.path],`alias-set:go:${sha256(canonical([caller,site.line,site.column,site.target])).slice(0,24)}`);
        addEdge(edges,"reads",input,caller,site.path,"static");addEdge(edges,"references",input,caller,site.path,"static");
        const matches=bindings.sites.filter(binding=>binding.owner===site.owner&&binding.path===site.path&&binding.line===site.line&&binding.column===site.column&&binding.target===site.target);
        if(matches.length!==1||!evaluation?.completeCalls.has(goEvaluationCallKey(matches[0]!)))addUncertainty(uncertainties,"analysis-incomplete",true,caller,site.path,`Compiler call at ${site.line}:${site.column} reads through argument or receiver aliases; their state provenance requires a caller-owned effect model.`,"source-inspection");
      };
      if (facts.version !== 1) {
        const argumentCopies = new Map((supplement?.argumentCopies?getAdmittedGoArgumentCopies(supplement.argumentCopies,supplement.projectionDigest):getGoArgumentCopies(facts)).map(witness => [goArgumentCopyKey(witness, witness.actualIndex), witness]));
        if (bindings.truncated) addUncertainty(uncertainties, "analysis-incomplete", true, null, facts.sourcePath,
          `Typed call bindings omitted ${bindings.omittedSites} sites; possible input writes and alias provenance remain incomplete.`, "source-inspection");
        for (const site of bindings.sites) {
          const caller = compilerNode(symbols.get(site.owner)!);
          const effects = facts.dependencyInventory?.effects;
          const selectedWriterProvider=supplementalSite(site)?writer?.provider(site.owner,site.target):undefined;
          const instanceMember=effectRegistry?.instanceFor(site)!==undefined;
          const selectedProvider=instanceMember?effectRegistry?.targetFor(site):site.unknowns.includes("generic-instantiation-unmapped")?undefined:supplementalSite(site)?selectedWriterProvider:effectRegistry?.targetFor(site);
          const effect = selectedProvider?.effect??(!instanceMember&&!site.unknowns.includes("generic-instantiation-unmapped")&&!hasGoRepositoryEffects(facts)&&effects&&effects.version!==1?effects.functions.find(item=>item.id===site.target):undefined);
          const internal = symbols.has(site.target);
          const excluded = (hasGoRepositoryEffects(facts) || !internal) && effect?.status === "verified" && (effect.nonlocalState === "none" || effect.nonlocalState === "input-read-only");
          // Supplemental provider selection has no baseline unresolved-call
          // pass to supply its source dependencies. Preserve that provenance
          // even when the admitted effect excludes a possible input write.
          if(selectedWriterProvider&&!instanceMember&&!site.unknowns.includes("generic-instantiation-unmapped")){
            effectProvenance(selectedWriterProvider.ref,caller,site.path,true,impactCaller(site.owner));
            if(excluded&&selectedWriterProvider.effect.nonlocalState==='input-read-only')materializeInputReadPremise(site,caller);
          }
          if (excluded) continue;
          if (hasGoRepositoryEffects(facts)) {
            const chosen = selectedProvider; if (chosen) effectProvenance(chosen.ref, caller, site.path, true,impactCaller(site.owner));
          } else if (effect && effects) {
            const available = new Map(effects.functions.map(item => [item.id, item])), pending = [effect.id], visited = new Set<string>();
            while (pending.length) {
              const id = pending.pop()!; if (visited.has(id)) continue; visited.add(id);
              const summary = available.get(id); if (!summary) continue;
              const pkg = effects.packages.find(item => item.importPath === summary.package)!;
              const upstream = addNode(nodes, "package", `go:${pkg.importPath}@${pkg.sourceDigest}`, null, [site.path]);
              addEdge(edges, goExecutionOverlay ? "references" : "depends-on", upstream, caller, site.path, "static");
              pending.push(...summary.calls);
            }
          }
          const copiedInputs = new Set<number>();
          let runtimeCopyNeedsProvenance = false;
          for (const input of goBindingActualInputs(site)) {
            const witness = argumentCopies.get(goArgumentCopyKey(site, input.actualIndex));
            if (!witness) continue;
            copiedInputs.add(input.actualIndex);
            const actual = site.actuals[input.actualIndex]!;
            const copied = addNode(nodes, "symbol", `Go ${witness.evaluation} copied argument ${input.actualIndex} at ${site.path}:${actual.startOffset}:${actual.endOffset}`, ownerFor(site.path, packages), [site.path],
              `symbol:go-argument-copy:${sha256(canonical([facts.inventoryDigest, witness, input.formal, actual])).slice(0, 24)}`);
            addEdge(edges, "references", copied, caller, site.path, "static");
            if (witness.evaluation === "runtime") {
              // This read is not a writable caller alias or a complete input
              // lineage. Existing state reads and nested calls remain intact.
              addEdge(edges, "reads", copied, caller, site.path, "static");
              runtimeCopyNeedsProvenance ||= !evaluation?.accountedExpressions.has(JSON.stringify([goEvaluationCallKey(site),input.actualIndex]));
            }
          }
          if (runtimeCopyNeedsProvenance) addUncertainty(uncertainties, "analysis-incomplete", true, caller, site.path,
            `Typed call at ${site.line}:${site.column} copies basic argument values, but their runtime evaluation/read provenance remains unresolved; copied parameter storage does not prove input values or callee effects.`, "source-inspection");
          if (site.unknowns.length || goBindingActualInputs(site).some(input => {
            if(copiedInputs.has(input.actualIndex))return false;
            const resolved=carrier?.inputOrigins.get(goCarrierFlowInputKey(site,input.actualIndex));
            const exactCarrier=resolved?.complete===true&&resolved.packages.length>0;
            return input.unknowns.some(reason=>!exactCarrier||!["expression-root-unresolved","local-reference-root-unresolved","formal-reference-root-unresolved"].includes(reason))
              || input.storage!=="value-only"&&!exactCarrier&&(input.root.kind!=="package"||!input.packageRoots.length);
          })) addUncertainty(uncertainties, "analysis-incomplete", true, caller, site.path,
            `Typed call at ${site.line}:${site.column} has unresolved receiver/argument write roots or formal binding; local/formal identities do not prove disjoint storage.`, "source-inspection");
          for (const write of effect && "inputWrites" in effect ? effect.inputWrites.writes : []) {
            const inputs = goBindingFormalInputs(site,write.root).filter(input=>goVariadicInputSteps(site,input,write.steps)!==null);
            const location = addNode(nodes, "alias-set", `Go possible input write ${site.target} ${canonical(write.root)} at ${site.path}:${site.line}:${site.column}`, ownerFor(site.path, packages), [site.path],
              `alias-set:go-input-write:${sha256(canonical([facts.inventoryDigest, site.owner, site.path, site.startOffset, site.endOffset, write])).slice(0, 24)}`);
            addEdge(edges, "writes", caller, location, site.path, "static");
            addEdge(edges, "may-alias", caller, location, site.path, "static");
            addEdge(edges, "references", location, caller, site.path, "static");
            const carrierPackages=inputs.flatMap(input=>carrier?.inputOrigins.get(goCarrierFlowInputKey(site,input.actualIndex))?.packages??[]);
            for (const id of new Set([...inputs.flatMap(input=>input.packageRoots),...carrierPackages])) if (packageStateNode&&facts.directState?.variables.some(variable=>variable.id===id)) {
              const variable = packageStateNode(id);
              addEdge(edges, "may-alias", location, variable, site.path, "static");
              addEdge(edges, "may-alias", variable, location, site.path, "static");
              addEdge(edges, "references", variable, location, site.path, "static");
            }
            addUncertainty(uncertainties, "analysis-incomplete", true, caller, site.path,
              `Source-bound partial ${write.mode} write in ${site.target} at bytes ${write.witness.startOffset}:${write.witness.endOffset} retains incomplete input alias/effect obligations${inputs.length ? "" : "; its formal has no resolved caller binding"}.`, "source-inspection");
          }
        }
      }
      for (const relation of mergeRecords(getGoLocalResultStoreAliases(facts),writer?.localResultStoreAliases??[])) {
        const { site, effect, useIndex, aliasIndex } = relation, use = site.resultUse.writes[useIndex]!, alias = effect.resultAliases.aliases[aliasIndex]!;
        const caller = compilerNode(symbols.get(site.owner)!);
        const input = addNode(nodes, "alias-set", `Go input state at ${site.path}:${site.line}:${site.column}`, ownerFor(site.path, packages), [site.path],
          `alias-set:go:${sha256(canonical([caller, site.line, site.column, site.target])).slice(0, 24)}`);
        const location = addNode(nodes, "alias-set", `Go returned carrier store at ${site.path}:${use.witness.startLine}:${use.witness.startColumn}`, ownerFor(site.path, packages), [site.path],
          `alias-set:go-returned-store:${sha256(canonical([facts.inventoryDigest, site.owner, site.startOffset, useIndex, aliasIndex])).slice(0, 24)}`);
        addEdge(edges, "writes", caller, location, site.path, "static");
        addEdge(edges, "writes", location, input, site.path, "static");
        addEdge(edges, "may-alias", location, input, site.path, "static");
        addEdge(edges, "references", input, location, site.path, "static");
        addEdge(edges, "references", location, caller, site.path, "static");
        effectProvenance(relation.ref, location, site.path, hasGoRepositoryEffects(facts));
        addUncertainty(uncertainties, "analysis-incomplete", true, caller, site.path,
          `Caller store at ${use.witness.startLine}:${use.witness.startColumn} crosses a ${alias.carrier.kind} returned from ${site.target} (source return bytes ${alias.witness.startOffset}:${alias.witness.endOffset}); local/formal/unknown input identity, alias completeness and lifetime remain open.`, "source-inspection");
      }
      for (const entry of facts.spawnedRoots ?? []) {
        const child = symbols.get(entry.root)!;
        const childFile = compilerNode(child);
        if (entry.parentSource) {
          // Native birth stacks bind a line, not a unique AST column. Nested
          // or same-line closures can overlap; preserve every possible owner
          // rather than arbitrarily attributing the fork to the smallest span.
          const parentSymbols = facts.symbols.filter(symbol => symbol.sourceKind !== "package-initializer" && symbol.path === entry.parentSource!.path && symbol.startLine <= entry.parentSource!.line && symbol.endLine >= entry.parentSource!.line);
          const parents = parentSymbols.length ? parentSymbols.map(symbol => compilerNode(symbol))
            : [addNode(nodes, "file", entry.parentSource.path, ownerFor(entry.parentSource.path, packages), [entry.parentSource.path])];
          if (goExecutionOverlay && selectedGoObservation && !parentSymbols.length) {
            goExecutionRoots.add(parents[0]!);
            addUncertainty(uncertainties, "analysis-incomplete", true, parents[0]!, entry.parentSource.path,
              "Observed goroutine parent source has no inventoried callable owner; its file-level ancestry remains a possible execution premise.", "runtime-trace");
          }
          // An observed birth adds possible causal edges, never an exhaustive
          // target set or a claim that request completion joined every task.
          for (const parent of parents) if (parent !== childFile) addEdge(edges, "forks", parent, childFile, entry.parentSource.path, "runtime-trace");
        }
      }
      for (const task of facts.spawnedWork?.tasks ?? []) if (task.status === "pending-at-snapshot") {
        const parent = task.created.stack.find(frame => frame.scope === "repository"), path = parent?.path ?? facts.sourcePath;
        const parentSymbols = goExecutionOverlay && parent ? facts.symbols.filter(symbol => symbol.sourceKind !== "package-initializer" && symbol.path === path && symbol.startLine <= parent.line && symbol.endLine >= parent.line) : [];
        const owners = parentSymbols.length ? parentSymbols.map(symbol => compilerNode(symbol)) : [addNode(nodes, "file", path, ownerFor(path, packages), [path])];
        for (const owner of owners) {
          if (goExecutionOverlay && selectedGoObservation) goExecutionRoots.add(owner);
          addUncertainty(uncertainties, "analysis-incomplete", true, owner, path,
            `Request ${task.request} spawned goroutine ${task.goroutine}, which had not terminated when the native trace ended. Later effects remain unobserved.`, "runtime-trace");
        }
      }
      for(const missing of writer?.unresolvedProviders??[])addUncertainty(uncertainties,"analysis-incomplete",true,compilerNode(symbols.get(missing.owner)!),missing.path,`Supplemental writer candidate at ${missing.line}:${missing.column} lacks an admitted provider effect closure; its direct facts do not prove complete effects.`,"source-inspection");
      if(writer)for(const id of writer.candidateOnlyOwners){const symbol=symbols.get(id)!;addUncertainty(uncertainties,"analysis-incomplete",true,compilerNode(symbol),symbol.path,"Supplemental writer candidate preserves positive source facts; returned aliases, execution coverage and exhaustive writer search remain incomplete.","source-inspection");}
      for (const site of mergeRecords(facts.calls,extraOwners.flatMap(owner=>owner.calls))) {
        const caller = compilerNode(symbols.get(site.owner)!);
        if (site.execution === "goroutine") addUncertainty(uncertainties, "analysis-incomplete", true, caller, site.path,
          `Compiler call at ${site.line}:${site.column} starts a goroutine; handler completion does not establish completion of this work.`, "runtime-trace");
        const target = site.target ? symbols.get(site.target) : undefined;
        if (projection === "impact" && site.kind === "direct" && target) {
          const exactCaller = compilerSymbolNode(symbols.get(site.owner)!);
          const exactCallee = compilerSymbolNode(target);
          if (exactCaller !== exactCallee) addEdge(edges, "references", exactCallee, exactCaller, site.path, "static");
        }
        if (site.kind === "direct" && target && (goExecutionOverlay || target.path !== site.path)) {
          const callee = compilerNode(target);
          addEdge(edges, "references", callee, caller, site.path, "static");
        }
      }
      for (const originalSite of facts.unresolvedCalls) {
        const site = resolvedGoCall(facts, originalSite, allCompilerFacts);
        const caller = compilerNode(symbols.get(site.owner)!);
        const sameBuildFacts = [facts, ...allCompilerFacts.filter(candidate => candidate !== facts && sameGoSourceBuild(facts, candidate))];
        const importPath = site.target?.split("#", 1)[0];
        const dependency = sameBuildFacts.flatMap(candidate => candidate.dependencyInventory?.packages ?? []).find(item => item.importPath === importPath);
        if (dependency) {
          // Immutable dependency bytes identify an upstream premise. They do
          // not establish purity, dispatch completeness, or callback effects.
          const external = addNode(nodes, "package", `go:${dependency.importPath}@${dependency.sourceDigest}`, null, [site.path]);
          addEdge(edges, goExecutionOverlay ? "references" : "depends-on", external, caller, site.path, "static");
        }
        const resolvedFacts = site.kind === "direct" && site.target ? sameBuildFacts.find(candidate => candidate.symbols.some(symbol => symbol.id === site.target)) : undefined;
        const resolvedSymbol = resolvedFacts?.symbols.find(symbol => symbol.id === site.target);
        if (resolvedSymbol) {
          if (projection === "impact") {
            const exactCaller = compilerSymbolNode(symbols.get(site.owner)!);
            const exactCallee = compilerSymbolNode(resolvedSymbol, resolvedFacts!);
            if (exactCaller !== exactCallee) addEdge(edges, "references", exactCallee, exactCaller, site.path, "static");
          }
          const callee = compilerNode(resolvedSymbol, resolvedFacts!);
          if (callee !== caller) addEdge(edges, "references", callee, caller, site.path, "static");
          continue;
        }
        // Same source build is not analyzer-policy authority. New binding/write
        // obligations cannot be discharged by retained legacy purity summaries.
        const genericTarget=typeof site.target==="string"&&genericOrigins.has(site.target);
        if (hasGoRepositoryEffects(facts) && site.kind === "direct" && site.target) {
          const binding=bindingsByLocation.get(bindingLocationKey(site));
          const chosen = binding?effectRegistry?.targetFor(binding):binding===null||genericTarget?undefined:effectRegistry?.target(site.target);
          if (chosen?.effect.status === "verified" && (chosen.effect.nonlocalState === "none" || chosen.effect.nonlocalState === "input-read-only")) {
            effectProvenance(chosen.ref, caller, site.path, true,impactCaller(site.owner));
            if (chosen.effect.nonlocalState === "input-read-only") materializeInputReadPremise(site,caller);
            continue;
          }
        }
        const effectCandidates = facts.version !== 1 ? [facts] : sameBuildFacts.filter(candidate => candidate.version === 1);
        const effectFacts = site.kind === "direct"&&!genericTarget ? effectCandidates.find(candidate => verifiedGoValueEffect(candidate.dependencyInventory, site.target) || verifiedGoInputReadEffect(candidate.dependencyInventory, site.target)) : undefined;
        // The package's return/control influence remains upstream. Only its
        // source-proven effect summary discharges unknown call effects; input
        // reads additionally retain their explicit caller-state premise.
        if (effectFacts) {
          if (verifiedGoInputReadEffect(effectFacts.dependencyInventory, site.target)) {
            // Read-only input access still observes caller-owned mutable state.
            // Keep an explicit premise instead of relabeling it value purity.
            const input = addNode(nodes, "alias-set", `Go input state at ${site.path}:${site.line}:${site.column}`, ownerFor(site.path, packages), [site.path],
              `alias-set:go:${sha256(canonical([caller, site.line, site.column, site.target])).slice(0, 24)}`);
            addEdge(edges, "reads", input, caller, site.path, "static");
            addEdge(edges, "references", input, caller, site.path, "static");
            if (!goExecutionOverlay || facts.version !== 1) addUncertainty(uncertainties, "analysis-incomplete", true, caller, site.path,
              `Compiler call at ${site.line}:${site.column} reads through argument or receiver aliases; their state provenance requires a caller-owned effect model.`, "source-inspection");
          }
          const effects = effectFacts.dependencyInventory!.effects!;
          const byId = new Map(effects.functions.map(item => [item.id, item]));
          const pending = [site.target!], reached = new Set<string>();
          while (pending.length) {
            const id = pending.pop()!;
            if (reached.has(id)) continue;
            reached.add(id);
            const item = byId.get(id)!;
            const pkg = effects.packages.find(pkg => pkg.importPath === item.package)!;
            const upstream = addNode(nodes, "package", `go:${pkg.importPath}@${pkg.sourceDigest}`, null, [site.path]);
            addEdge(edges, goExecutionOverlay ? "references" : "depends-on", upstream, caller, site.path, "static");
            pending.push(...item.calls);
          }
          continue;
        }
        addUncertainty(uncertainties, "analysis-incomplete", true, caller, site.path,
          `Compiler call at ${site.line}:${site.column} has unresolved ${site.kind} effects${site.target ? ` (${site.target})` : ""}.`, "source-inspection");
      }
      for (const site of iterateGoObservedCalls(facts)) {
        const target = symbols.get(site.target)!;
        const caller = compilerNode(symbols.get(site.owner)!);
        const callee = compilerNode(target);
        if (projection === "impact") {
          const exactCaller = compilerSymbolNode(symbols.get(site.owner)!);
          const exactCallee = compilerSymbolNode(target);
          if (exactCaller !== exactCallee) addEdge(edges, "references", exactCallee, exactCaller, site.path, "static");
        }
        // A witnessed stack path establishes a possible dependency for reuse,
        // including callbacks through libraries, not an exhaustive direct call.
        if (callee !== caller) addEdge(edges, "references", callee, caller, site.path, "static");
      }
      for (const gap of facts.gaps) {
        const owners = goExecutionOverlay && !selectedGoObservation ? facts.symbols.map(symbol => compilerNode(symbol)) : [null];
        for (const owner of owners) addUncertainty(uncertainties, "analysis-incomplete", true, owner, facts.sourcePath,
          `Compiler package ${gap.Package}: ${gap.Reason}`, "source-inspection");
      }
    }
    // A proof can replace an old initializer gap only after its invocation,
    // reads and startup prerequisites were actually emitted in this graph.
    await projectionCheckpoint();
    evaluationJoin.settle({hasNode:id=>nodes.has(id),link:(from,to,path)=>{addEdge(edges,"references",from,to,path,"static");}});
    for (const emit of pendingInitializationGaps) emit();
    const sourceRoots = rootCausePaths.map(cleanPath).map((path) => addNode(nodes, "file", path, ownerFor(path, packages), [path]));
    const roots = resourceRootIds.length ? [...new Set(resourceRootIds)].sort().map(id => {
      const resource = nodes.get(id);
      if (!resource || !["database", "cache", "queue", "filesystem", "ipc", "synchronization"].includes(resource.kind)) throw new Error(`State-domain root '${id}' is not an independently inventoried state resource.`);
      if (!resource.evidencePaths.some(path => rootCausePaths.map(cleanPath).includes(path))) throw new Error(`State-domain root '${id}' has no evidence in the supplied source anchors.`);
      return id;
    }) : sourceRoots;
    for (const path of rootCausePaths.map(cleanPath)) {
      const receipt = index.fileReceipts.find((candidate) => candidate.path === path);
      const nodeId = [...nodes.values()].find((node) => node.kind === "file" && node.name === path)?.id ?? null;
      if (!receipt) addUncertainty(uncertainties, "analysis-incomplete", true, nodeId, path, "Requested root path is absent from the independently inventoried source universe; Resolve will not synthesize a closed root.", "source-inspection");
      else if (receipt.disposition !== "analyzed") addUncertainty(uncertainties, "analysis-incomplete", true, nodeId, path, receipt.reason ?? `Requested root source disposition is ${receipt.disposition}.`, "source-inspection");
    }
    // Containment describes ownership, not execution.  Letting a causal walk go
    // file -> owning package -> every other owned file turns one source seed into
    // the whole monorepo.  Package nodes remain available to impact-surface
    // selection below, but never serve as a bridge between sibling files.
    const causalEdges = [...edges.values()].filter(({ kind }) => !["owns", "declares", "contained-by"].includes(kind));
    const rootPackageIds = resourceRootIds.length ? [] : [...new Set(rootCausePaths.map(cleanPath).flatMap((path) => {
      if (path.endsWith(".go") && packages.some((candidate) => candidate.adapter === "go" && (candidate.owner === "." || path.startsWith(`${candidate.owner}/`)))) return [];
      const owner = ownerFor(path, packages);
      const pkg = packages.find((candidate) => candidate.owner === owner);
      // A Go module is a namespace for many distinct compiler packages. It is
      // not one export boundary: seeding go.mod for one changed .go file would
      // otherwise reach every importer of every directory in the module.
      return pkg && !(pkg.adapter === "go" && path.endsWith(".go")) ? [pkg.id] : [];
    }))];
    const packageEdges = [...edges.values()].filter(({ kind, from, to }) => kind === "depends-on" && nodes.get(from)?.kind === "package" && nodes.get(to)?.kind === "package");
    // Import edges are oriented dependency -> consumer.  An execution proof
    // must traverse them only in reverse, to load the invoked code's premises;
    // following them forward executes neither callers nor their test suites.
    // Impact analysis deliberately retains that forward traversal.
    const executionCausalEdges = projection === "execution" ? causalEdges.filter(({ kind }) => kind !== "imports") : causalEdges;
    const packageDownstream = projection === "execution" ? new Set<string>() : closure(rootPackageIds, packageEdges, false);
    const packageUpstream = closure(rootPackageIds, packageEdges, true);
    // Workspace packages are semantic export boundaries. Continue from a root
    // package through package-to-package dependencies and the exact source files
    // that import those exports; never expand a package to every owned file.
    // Package-to-package edges choose owners whose regression suites may be
    // affected. They must not recursively seed source refinement: doing so walks
    // from a shared package into every dependent package export and then into
    // thousands of unrelated importers. Start source refinement only from exact
    // package-export -> importing-file edges, then follow file/resource flow.
    const packageSourceEdges = causalEdges.filter(({ from, to }) => !(nodes.get(from)?.kind === "package" && nodes.get(to)?.kind === "package"));
    const packageCausalDownstream = projection === "execution" ? new Set<string>() : closure(rootPackageIds, packageSourceEdges, false);
    let downstream = new Set([...causalEnvelopeClosure(roots, executionCausalEdges, nodes, false), ...packageDownstream, ...packageCausalDownstream]);
    let upstream = new Set([...causalEnvelopeClosure(roots, causalEdges, nodes, true), ...packageUpstream]);
    let impacted = new Set([...roots, ...rootPackageIds, ...downstream, ...upstream]);
    // File-envelope claims still need callable-use analysis for their selected
    // files; omitting an exact symbol must not omit unknown outbound effects.
    const envelopePaths = [...impacted].flatMap(id => { const node = nodes.get(id); return node?.kind === "file" ? [node.name] : []; });
    const discoveredContracts = await attachSymbolOverlay(root, nodes, edges, uncertainties, index.fileReceipts, packages, packs, rootAnchors, cache?.directory, resourceRootIds, index.typeDependencies, sourceContracts, closedWorld, envelopePaths, rootCausePaths, sourceAuthorityBindings, verifiedProtocolPolicies);
    sourceContracts = [...new Map([...sourceContracts, ...discoveredContracts].map(candidate => [candidate.id, candidate])).values()];
    await projectionCheckpoint();
    // The overlay can add source-owned invocation effects even without a
    // cross-service contract. File queries must project those newly grounded
    // edges too; keeping the pre-overlay cone would silently drop helper writes.
    if (!rootAnchors.length && !resourceRootIds.length) {
      // Whole-file selection includes declarations, not just initialization.
      // Seed only requested source files, never every imported declaration.
      const requestedPaths = new Set(rootCausePaths.map(cleanPath));
      // A repository baseline can legitimately select hundreds of thousands
      // of symbols. Do not turn that data set into a single function-call
      // argument list; append iteratively so whole-revision analysis scales.
      for (const node of nodes.values()) if (node.kind === "symbol"
        && node.location && requestedPaths.has(node.location.path)) roots.push(node.id);
      const expandedEdges = [...edges.values()].filter(({ kind }) => !["owns", "declares", "contained-by"].includes(kind));
      const executionExpandedEdges = projection === "execution" ? expandedEdges.filter(({ kind }) => kind !== "imports") : expandedEdges;
      downstream = new Set([...causalEnvelopeClosure(roots, executionExpandedEdges, nodes, false), ...packageDownstream, ...packageCausalDownstream]);
      upstream = new Set([...causalEnvelopeClosure(roots, expandedEdges, nodes, true), ...packageUpstream]);
      impacted = new Set([...roots, ...rootPackageIds, ...downstream, ...upstream]);
    }
    if (resourceRootIds.length) {
      // Refine the state query independently of the source-impact query. In
      // particular, two writers in one file must not collapse to one participant
      // and a read/modify/write callable must retain both roles.
      const stateEdges = [...edges.values()].filter(({ kind }) => !["owns", "depends-on", "imports", "declares", "contained-by"].includes(kind));
      downstream = causalEnvelopeClosure(roots, stateEdges, nodes, false);
      upstream = causalEnvelopeClosure(roots, stateEdges, nodes, true);
      const files = new Map([...nodes.values()].filter(({ kind }) => kind === "file").map(node => [node.name, node.id]));
      for (const ids of [downstream, upstream]) for (const id of [...ids]) {
        const path = nodes.get(id)?.location?.path, fileId = path ? files.get(path) : undefined;
        if (fileId) ids.add(fileId);
      }
      impacted = new Set([...roots, ...downstream, ...upstream]);
    }
    const resolvedPriorityRoots = rootAnchors.flatMap((anchor) => {
      if (anchor.symbol === "*") return [];
      const path = cleanPath(anchor.path), candidates = [...nodes.values()].filter((node) => node.kind === "symbol" && node.location?.path === path && !goImpactWitnessSymbols.has(node.id));
      const exact = candidates.filter((node) => node.location?.symbol === anchor.symbol);
      const exported = exact.length ? [] : candidates.filter((node) => node.location?.exportedName === anchor.symbol);
      const matches = exact.length ? exact : exported.length ? exported : candidates.filter((node) => node.location?.symbol.endsWith(`.${anchor.symbol}`));
      if (matches.length === 1) return [matches[0]!.id];
      // Identical source symbols in distinct compiler builds remain distinct
      // roots. Union their possible effects, never merge away an older gap.
      if (matches.length > 1 && matches.every(node => goExecutionSymbols.has(node.id))
        && new Set(matches.map(node => canonical(node.location))).size === 1) return matches.map(node => node.id);
      const file = [...nodes.values()].find((node) => node.kind === "file" && node.name === path);
      fileRootPaths.add(path);
      addUncertainty(uncertainties, "symbol-fallback", false, file?.id ?? null, path, `Requested root symbol '${anchor.symbol}' did not resolve uniquely; Resolve retained the conservative file envelope.`, "source-inspection");
      return [];
    });
    // A workflow can mix uniquely named handlers with computed or closure
    // handlers. The latter require every declaration in their committed file;
    // the presence of one exact symbol must never silently drop those roots.
    const fileFallbackRoots = rootAnchors.length ? [...fileRootPaths].flatMap(path => {
      const symbols = [...nodes.values()].filter(node => node.kind === "symbol" && node.location?.path === path);
      if (symbols.length) return symbols.map(node => node.id);
      const file = [...nodes.values()].find(node => node.kind === "file" && node.name === path);
      addUncertainty(uncertainties, "analysis-incomplete", true, file?.id ?? null, path,
        "Whole-file proof root has no admitted symbol inventory; its effects cannot be certified from another action's exact handler.", "source-inspection");
      return file ? [file.id] : [];
    }) : [];
    // The narrowest source span wins when both a containing function and one of
    // its local data-flow symbols were supplied. Retaining the ancestor would
    // erase statement precision and expand the graph back to the whole handler.
    const executionPriorityRoots = resolvedPriorityRoots.some(id => goExecutionSymbols.has(id))
      ? [...resolvedPriorityRoots, ...fileFallbackRoots, ...goExecutionRoots] : [...resolvedPriorityRoots, ...fileFallbackRoots];
    const priorityRoots = [...new Set(executionPriorityRoots)].filter((id, _index, all) => {
      const candidate = nodes.get(id)?.location;
      if (!candidate || goExecutionSymbols.has(id)) return true;
      if (fileRootPaths.has(candidate.path)) return true;
      return !all.some((otherId) => {
        if (otherId === id) return false;
        const other = nodes.get(otherId)?.location;
        return other?.path === candidate.path && other.symbol.startsWith(`${candidate.symbol}.`);
      });
    });
    if (priorityRoots.length) {
      // A symbol anchor is a stronger causal claim than a file anchor. Do not
      // retain the transitive file-import envelope: importing a file proves a
      // build dependency, not that every export and every side effect in that
      // file participates in this behaviour. That mistake turns one changed
      // method into most of a monorepo. Keep package reachability as a test-
      // selection surface and follow grounded symbol/resource edges to a fixed
      // point. A numeric hop cutoff silently drops downstream consumers; it is
      // not a substitute for identifying which boundary edges are grounded.
      const causalEdges = [...edges.values()].filter(({ kind }) => !["owns", "depends-on", "imports", "declares", "contained-by"].includes(kind));
      const executionDependencies = projection === "execution"
        // References point from dependency to consumer. Reverse traversal
        // follows the invoked export's dependencies across module boundaries;
        // restricting it to the root file silently drops imported callees.
        ? causalEdges.filter(edge => edge.kind === "references")
        : causalEdges;
      const exactUpstream = closure(priorityRoots, executionDependencies, true);
      // A proof invocation has a different closure from a code-change impact
      // query. It executes dependencies and direct effects, never every caller
      // that happens to consume the selected export. Keep impact analysis
      // bidirectional; only the explicit execution projection excludes caller
      // reference edges and handler dispatch fan-out.
      const executionEffects = projection === "execution"
        ? closure([...priorityRoots, ...exactUpstream], causalEdges.filter(({ kind }) => !["references", "returns", "may-return", "may-dispatch", "overlaps"].includes(kind)), false)
        : null;
      const exactDownstream = executionEffects ?? closure(priorityRoots, causalEdges, false);
      const fileNodesByName = new Map([...nodes.values()].filter(({ kind }) => kind === "file").map((node) => [node.name, node.id]));
      const exactDownstreamFiles = new Set<string>(roots), exactUpstreamFiles = new Set<string>(roots);
      for (const [ids, files] of [[new Set([...priorityRoots, ...exactDownstream]), exactDownstreamFiles], [new Set([...priorityRoots, ...exactUpstream]), exactUpstreamFiles]] as const) for (const id of ids) {
        const symbol = nodes.get(id);
        const fileId = symbol?.location ? fileNodesByName.get(symbol.location.path) : undefined;
        if (!fileId) continue;
        files.add(fileId);
      }
      // Boundary operations with an AST owner are connected directly to that
      // symbol. Seed the boundary walk from exact symbols, never their whole
      // files; otherwise one anchored handler property inherits every sibling
      // RPC/cache/database edge in the file and the "symbol" graph is a lie.
      const boundaryPeerFiles = [...new Set([...exactDownstream, ...exactUpstream])].filter((id) => nodes.get(id)?.kind === "file");
      const directBoundaryPremises = boundedClosure(boundaryPeerFiles, [...edges.values()].filter(({ kind }) => kind === "imports"), true, 1);
      // Package reachability belongs to candidate/test selection, not the
      // proof cone. A package owns many unrelated modules; retaining it here
      // reintroduces every endpoint that the symbol overlay deliberately
      // removed. The exact symbol/resource walk above is the only causal
      // basis for a symbol-anchored certification claim.
      downstream = new Set([...exactDownstream, ...exactDownstreamFiles]);
      upstream = new Set([...exactUpstream, ...exactUpstreamFiles, ...directBoundaryPremises]);
      impacted = new Set([...roots, ...priorityRoots, ...downstream, ...upstream]);
    }
    const cutRoots = priorityRoots.length ? priorityRoots : roots;
    const completenessGapKinds = new Set<NerveUncertainty["kind"]>(["dynamic-resource", "unresolved-import", "analysis-incomplete"]);
    const universeGapKinds = new Set<NerveUncertainty["kind"]>([...completenessGapKinds, "resource-authority", "registry-invalid"]);
    const fallbackOwners = new Set<string>();
    let fallbackEnvelope: string[] = [];
    const impactedFileOwners = new Set([...impacted].flatMap((id) => { const node = nodes.get(id); return node?.kind === "file" && node.owner ? [node.owner] : []; }));
    for (const [direction, nodeIds] of [["upstream", upstream], ["downstream", downstream]] as const) for (const nodeId of nodeIds) {
      const node = nodes.get(nodeId);
      if (!priorityRoots.length && node?.kind === "package" && node.owner && !impactedFileOwners.has(node.owner)) addUncertainty(uncertainties, "analysis-incomplete", true, nodeId, node.evidencePaths[0] ?? fallbackEvidencePath, `${direction === "upstream" ? "Upstream" : "Downstream"} component '${node.name}' is connected only by a manifest dependency; no exact source ${direction === "upstream" ? "premise" : "consumer"} was resolved.`, "source-inspection");
    }
    // A missing analyzer cannot self-certify absence, but an unrelated gap is
    // not evidence that every file in its owner is impacted. Keep the observed
    // causal cone exact, attach gaps from owners already reached by that cone,
    // and report every remaining repository gap in the separate universe
    // attestation below. This avoids both false completeness and cone explosion.
    const relevantOwners = ownersForNodeIds(impacted, nodes, packages);
    // Python packaging metadata commonly lives at repository root, while a
    // command lives in one import package below it.  Root ownership is useful
    // for dependency resolution but is too broad to be a proof envelope: it
    // would make an unread test fixture block an otherwise isolated command.
    // Derive a narrower envelope only where the committed inventory proves a
    // Python package boundary (`__init__.py`).  Any reached first-party package
    // contributes its own envelope; un-packaged files retain the conservative
    // repository-root envelope.
    const fallbackComponentScopes = priorityRoots.length ? new Set<string>() : fallbackComponentScopesForNodeIds(impacted, nodes, index.fileReceipts);
    const universeGaps: NerveUncertainty[] = [];
    const offConeOwnerGaps = new Map<string, NerveUncertainty[]>();
    for (const gap of uncertainties.values()) {
      if (!universeGapKinds.has(gap.kind)) continue;
      // Repository-wide failures such as an unreadable/invalid manifest or
      // topology registry have no trustworthy node to attach to. They are still
      // part of the unobserved universe and must prevent a closed-world label.
      if (!gap.nodeId) { universeGaps.push(gap); continue; }
      const owner = ownerOfNode(gap.nodeId, nodes, packages);
      if (impacted.has(gap.nodeId)) continue;
      universeGaps.push(gap);
      if (owner && relevantOwners.has(owner) && (priorityRoots.length || pathWithinFallbackComponentScope(gap.evidencePath, fallbackComponentScopes))) offConeOwnerGaps.set(owner, [...(offConeOwnerGaps.get(owner) ?? []), gap]);
    }
    // Without a symbol anchor the file/component envelope is the asserted
    // completeness boundary, so an unread sibling in that owner must block. A
    // symbol-anchored run has an exact causal boundary; its unrelated owner gaps
    // remain committed to the open-universe digest instead of poisoning the
    // observed cone.
    for (const [owner, gaps] of priorityRoots.length ? [] : offConeOwnerGaps) {
      fallbackOwners.add(owner);
      const anchor = [...impacted].map((id) => nodes.get(id)).find((node) => node?.owner === owner && node.kind === "file");
      if (!anchor) continue;
      addUncertainty(uncertainties, "analysis-incomplete", true, anchor.id, gaps[0]!.evidencePath, `Observed owner '${owner}' has ${gaps.length} off-cone analyzer gap(s). They are preserved in the open-world attestation but are not mislabeled as impacted files.`, "source-inspection");
    }
    for (const nodeId of impacted) {
      const node = nodes.get(nodeId);
      if (!node || !["database", "cache", "queue", "endpoint", "external-system"].includes(node.kind) || closedWorld.has(nodeId)) continue;
      const canCarryPatchImpact = downstream.has(nodeId) || roots.includes(nodeId);
      addUncertainty(uncertainties, "external-visibility", canCarryPatchImpact, nodeId, node.evidencePaths[0] ?? fallbackEvidencePath, canCarryPatchImpact
        ? `${node.kind} '${node.name}' can carry this change to producers or consumers outside the scanned source closure.`
        : `${node.kind} '${node.name}' is an upstream premise; undeclared producers may widen its input domain but are not downstream regression consumers.`, "topology-registry");
    }
    const scopeImpacted = (scope: string): boolean => [...(authorityScopeNodes.get(scope) ?? [])].some((nodeId) => impacted.has(nodeId));
    const scopeCarriesPatchImpact = (scope: string): boolean => [...(authorityScopeNodes.get(scope) ?? [])].some((nodeId) => downstream.has(nodeId) || roots.includes(nodeId));
    const relevantUncertainties = [...uncertainties.values()]
      .filter((item) => !(item.kind === "resource-authority" && item.nodeId && closedWorld.has(item.nodeId)))
      .filter((item) => item.nodeId === null || impacted.has(item.nodeId) || (item.kind === "resource-authority" && item.authorityScope !== undefined && scopeImpacted(item.authorityScope)))
      .map((item) => {
        if (!item.nodeId) return item;
        if (item.kind === "resource-authority") return { ...item, blocking: item.authorityScope ? scopeCarriesPatchImpact(item.authorityScope) : downstream.has(item.nodeId) || roots.includes(item.nodeId) };
        if (completenessGapKinds.has(item.kind)) {
          const node = nodes.get(item.nodeId);
          const upstreamOnlyExternalPremise = node?.kind === "external-system" && upstream.has(item.nodeId) && !downstream.has(item.nodeId) && !roots.includes(item.nodeId)
            && item.reason.includes("has no authenticated semantic effects summary");
          return { ...item, blocking: !upstreamOnlyExternalPremise };
        }
        return item;
      });
    const fileNodesByPath = new Map([...nodes.values()].filter(({ kind }) => kind === "file").map((node) => [node.name, node]));
    const graphNodes = [...nodes.values()].filter((node) => impacted.has(node.id)).sort(byId), graphEdges = [...edges.values()].filter((edge) => impacted.has(edge.from) && impacted.has(edge.to)).sort(byId);
    // A retained summary can cross helpers outside the selected impact cone.
    // Preserve the source premises of those edges without falsely promoting
    // their intermediate callables to downstream regression consumers.
    const witnessPaths = new Set(graphEdges.flatMap(nerveEdgeEvidencePaths));
    const relevantReceipts = index.fileReceipts.filter(({ path }) => {
      const node = fileNodesByPath.get(path);
      return witnessPaths.has(path) || Boolean(node && impacted.has(node.id));
    });
    await projectionCheckpoint();
    const cuts = resourceRootIds.length
      ? stateDomainEvidenceCuts(roots, graphNodes, graphEdges, upstream, downstream)
      : evidenceCuts([...new Set([...cutRoots, ...fallbackEnvelope])], graphNodes, graphEdges, upstream, downstream, priorityRoots.length > 0);
    const selectedFiles = new Set(graphNodes.filter(node => node.kind === "file").map(node => node.name));
    const typeDependencies = (index.typeDependencies ?? []).filter(item => selectedFiles.has(item.fromPath) || item.candidates.some(path => selectedFiles.has(path)));
    const graphBody = {
      sourceCoordinate: { revision, inventorySha256: sourceKey, analysisContextSha256: contextKey },
      roots: [...roots].sort(), priorityRoots: [...priorityRoots].sort(), upstream: [...upstream].sort(), downstream: [...downstream].sort(), impacted: [...impacted].sort(),
      nodes: graphNodes,
      edges: graphEdges,
      uncertainties: relevantUncertainties.sort(byId),
      fileReceipts: relevantReceipts,
      fallbackOwners: [...fallbackOwners].sort(),
      precision: graphNodes.some(({ kind }) => kind === "symbol") ? "file-envelope+symbol-overlay" as const : "file-envelope" as const,
      cuts,
      runtimeEvidence,
      ...(coordinateJoin.receipts.length||coordinateJoin.deferredPairs?{coordinateResolutions:{receipts:coordinateJoin.receipts,authorities:coordinateAuthorities,deferredPairs:coordinateJoin.deferredPairs}}:{}),
      globalGapActionPlan: planNerveGlobalGapActions({ revision, inventorySha256: sourceKey, analysisContextSha256: contextKey }, universeGaps),
      universe: {
        status: universeGaps.length ? "open" as const : "closed" as const,
        gapCount: universeGaps.length,
        gapSha256: sha256(canonical(universeGaps.sort(byId))),
        // A digest proves identity but cannot schedule closure work. Publish a
        // deterministic class count alongside it; individual gaps remain in
        // the indexed receipt and the count cannot hide a new gap kind.
        gapKinds: [...new Set(universeGaps.map(({ kind }) => kind))].sort().map(kind => ({ kind, count: universeGaps.filter(gap => gap.kind === kind).length })),
        exampleEvidencePaths: [...new Set(universeGaps.map(({ evidencePath }) => evidencePath))].sort().slice(0, 20),
      },
      ...(resourceRootIds.length ? { query: { kind: "state-domain" as const, resourceRootIds: [...roots].sort() } } : {}),
      ...(typeDependencies.length ? { typeDependencies } : {}),
      ...(sourceContracts.length ? { sourceContracts: [...sourceContracts].sort(byId) } : {}),
      ...(verifiedOpenDomains.length ? { openDomains: verifiedOpenDomains.filter(domain => selectedFiles.has(domain.source.path)).sort((left, right) => left.source.path.localeCompare(right.source.path)) } : {}),
    };
    const graph: NerveGraph = {
      schemaVersion: 1,
      graphId: `NERVE-${sha256(JSON.stringify(graphBody)).toUpperCase()}`,
      sourceCoordinate: graphBody.sourceCoordinate,
      rootNodeIds: graphBody.roots,
      priorityRootNodeIds: graphBody.priorityRoots,
      upstreamNodeIds: graphBody.upstream,
      downstreamNodeIds: graphBody.downstream,
      impactedNodeIds: graphBody.impacted,
      nodes: graphBody.nodes,
      edges: graphBody.edges,
      uncertainties: graphBody.uncertainties,
      fileReceipts: graphBody.fileReceipts,
      fallbackOwners: graphBody.fallbackOwners,
      precision: graphBody.precision,
      cuts: graphBody.cuts,
      certifiable: !graphBody.uncertainties.some(({ blocking }) => blocking),
      globalGapActionPlan: graphBody.globalGapActionPlan,
      universe: graphBody.universe,
      ...(graphBody.query ? { query: graphBody.query } : {}),
      ...(graphBody.typeDependencies ? { typeDependencies: graphBody.typeDependencies } : {}),
      ...(graphBody.sourceContracts ? { sourceContracts: graphBody.sourceContracts } : {}),
      ...(graphBody.openDomains?.length ? { openDomains: graphBody.openDomains } : {}),
      ...(graphBody.coordinateResolutions?{coordinateResolutions:graphBody.coordinateResolutions}:{}),
      ...(graphBody.runtimeEvidence.length ? { runtimeEvidence: graphBody.runtimeEvidence } : {}),
    };
    // Derive identity from the exported graph shape, not the temporary builder
    // body. Those shapes intentionally differ when optional fields are empty;
    // hashing their insertion order separately made a freshly built graph fail
    // its own integrity verification and prevented durable baseline reuse.
    await projectionCheckpoint();
    graph.graphId = deriveNerveGraphId(graph);
    return graph;
  };
  const graph = await project(rootCausePaths, rootAnchors, resourceRootIds);
  if (includeInvariantDomain && !resourceRootIds.length) {
    const resourceIds = invariantResourceRoots(graph);
    if (resourceIds.length) {
      const sourcePaths = new Set(index.fileReceipts.filter(receipt => receipt.disposition === "analyzed").map(receipt => receipt.path));
      const anchors = [...new Set(resourceIds.flatMap(id => graph.nodes.find(node => node.id === id)!.evidencePaths.filter(path => sourcePaths.has(path))))].sort();
      if (!anchors.length) throw new Error("Invariant state resources have no inventoried source anchors.");
      graph.invariantDomain = await project(anchors, [], resourceIds);
      graph.graphId = deriveNerveGraphId(graph);
    }
  }
  // Discovery must not discard independent participants merely because their
  // physical identity is unresolved. Keep them as separate source-bound
  // obligations; do not place a name-match edge into either impact view.
  const peerSources = new Set(index.fileReceipts.map(file => file.path));
  const peerObservations = new Map<string, { sha256: string; resources: TopologySourceObservation["resources"] }>();
  for (const view of [graph, ...(graph.invariantDomain ? [graph.invariantDomain] : [])]) {
    const roots = new Set(invariantResourceRoots(view));
    const candidates = nominateStateIdentityCandidates(view.nodes.filter(node => roots.has(node.id)), index);
    if (!candidates.length) continue;
    for (const candidate of candidates) {
      const refined: StateIdentityCandidate["participants"] = [];
      for (const participant of candidate.participants) {
        if (participant.symbol) { refined.push(participant); continue; }
        let observed = peerObservations.get(participant.path);
        if (!observed) {
          const body = await readFile(join(root, participant.path), "utf8");
          const observation = extractSourceTopology({ path: participant.path, body, sourcePaths: peerSources, owner: ownerFor(participant.path, index.packages) }, packs);
          observed = { sha256: sha256(body), resources: observation.resources }; peerObservations.set(participant.path, observed);
        }
        if (observed.sha256 !== participant.sha256) throw new Error("State identity candidate source changed during owner refinement.");
        const references = observed.resources.filter(reference => reference.kind === candidate.kind && reference.name === (candidate.peerLogicalName ?? candidate.logicalName)
          && reference.edge === participant.relation && reference.direction === (participant.direction === "into-state" ? "produce" : "consume"));
        const owners = [...new Set(references.flatMap(reference => reference.sourceSymbol ? [reference.sourceSymbol] : []))].sort();
        if (!owners.length || references.some(reference => !reference.sourceSymbol)) refined.push(participant);
        for (const symbol of owners) {
          // File-level candidates can cover several callables. Do not attach
          // another callable's access range merely because it shares a file.
          const {resourceAccesses:unused,...owner}=participant;
          const resourceAccesses=references.filter(reference=>reference.sourceSymbol===symbol)
            .flatMap(reference=>reference.access?[reference.access]:[]);
          refined.push({ ...owner, symbol, ...(resourceAccesses.length?{resourceAccesses}:{}) });
        }
      }
      candidate.participants = refined;
    }
    view.stateIdentityCandidates = candidates;
    const gaps = new Map(view.uncertainties.map(gap => [gap.id, gap]));
    for (const rootId of new Set(candidates.map(candidate => candidate.rootResourceId))) {
      const resource = view.nodes.find(node => node.id === rootId)!;
      addUncertainty(gaps, "resource-authority", true, rootId, resource.evidencePaths[0]!, "Independent source participants share this logical resource name, but storage identity is unresolved. Inspect the retained stateIdentityCandidates and establish or exclude their identity before claiming impact closure.", "topology-registry");
    }
    view.uncertainties = [...gaps.values()].sort(byId);
    view.certifiable = !view.uncertainties.some(gap => gap.blocking);
    view.graphId = deriveNerveGraphId(view);
  }
  if (graph.invariantDomain) graph.graphId = deriveNerveGraphId(graph);
  // The inventory commitment and graph reads are separate asynchronous passes.
  // Recheck before release so a concurrent mutation/addition cannot produce a
  // mixed-byte graph carrying an older authenticated coordinate.
  diagnosticPhase="graph-final-validation";
  if (await nerveSourceInventoryDigest(root, inventoryExclusions) !== sourceKey) throw new Error("Target source inventory changed while Nerve Graph was being built; retry from one stable source snapshot.");
  if (sha256(`${await currentIndexContext()}\0${compilerContext}`) !== contextKey) throw new Error("Target analysis context changed while Nerve Graph was being built; retry from stable manifests and execution-input discovery.");
  await verifySourceContractInputs(root, sourceContracts);
  if (projectionCacheKey) {
    diagnosticPhase="graph-cache-write";
    await reportRuntimeOperationProgress("graph:projection-cache-write");
    await writeNerveProjection(cache!.directory, projectionCacheKey, graph);
  }
  checkRuntimeOperationCancellation();
  return graph;
  }catch(error){markAnalysisPreparationFailure(error,diagnosticPhase);throw error;}
}
/** Proof discovery composes causal impact and state invariants, while the
 * diagnostic builder can still request either view independently. */
export async function buildNerveProofGraph(...args: Parameters<typeof buildNerveGraph>): Promise<NerveGraph> {
  args[11] = true;
  return await buildNerveGraph(...args);
}

/** Build the closure of one invoked export for proof certification. This is
 * intentionally narrower than change impact: callers are not executed by a
 * proof of the export and therefore cannot turn unrelated effects into proof
 * obligations. */
export async function buildNerveProofExecutionGraph(...args: Parameters<typeof buildNerveGraph>): Promise<NerveGraph> {
  args[11] = true;
  args[16] = "execution";
  return await buildNerveGraph(...args);
}

/** Build the reusable whole-repository baseline for a pinned revision. This
 * deliberately starts from every inventoried developer path, so a future
 * change is compared against a complete source universe rather than against a
 * previous ticket's narrow impact projection. Shard caches still avoid
 * reparsing unchanged source on later revisions. */
export async function buildNerveRepositoryBaseline(root: string, packageManifestPaths: string[] = [], cache?: { directory: string; sourceKey: string }, packs: readonly TopologyCapabilityPack[] = BUILTIN_TOPOLOGY_PACKS, attestation?: NerveTopologyAttestation, runtime?: RuntimeTopologyEvidence | readonly RuntimeTopologyEvidence[], attestationTrust?: NerveTopologyAttestationTrust, sourceRevision?: string,rustTargets?:RustWorkspaceTopology): Promise<NerveGraph> {
  checkRuntimeOperationCancellation();
  const cacheRelative = cache ? cleanPath(relative(root, cache.directory)) : null;
  // Resolve-owned cache directories already belong to the invariant machine
  // artifact exclusion set. Do not change the source universe merely because
  // an index cache is stored there; custom cache paths still get excluded.
  const inventoryExclusions = cacheRelative && cacheRelative !== "." && !cacheRelative.startsWith("../") && !machineArtifactPath(cacheRelative) ? [cacheRelative] : [];
  const sourceKey = await nerveSourceInventoryDigest(root, inventoryExclusions), revision = sourceRevision ?? cache?.sourceKey ?? sourceKey;
  if (!revision.trim()) throw new Error("Nerve repository baseline source revision must be non-empty.");
  const manifests = await completeTopologyManifestInventory(root, packageManifestPaths);
  const rustTopology=rustWorkspaceTopologyFor(rustTargets,revision);
  const contextKey = sha256(`${await nerveContextKey(root, manifests, sourceKey, packs, attestation, attestationTrust)}\0${rustTopology?.digest??""}`);
  // This deliberately stops at the complete reusable fact index. A full
  // symbol-overlay/cut projection for every file is a query-time operation,
  // not a baseline requirement, and turns one onboarding pass into an
  // O(repository²) traversal. Cached syntax/symbol facts remain available to
  // materialize only the changed causal closure on a later revision.
  const index = cache ? await loadOrBuildIndex(root, manifests, { ...cache, sourceKey }, packs, contextKey, attestation, attestationTrust,[],rustTopology) : await buildIndex(root, manifests, sourceKey, contextKey, packs, attestation, attestationTrust,undefined,[],rustTopology);
  const nodeIds = index.nodes.map(({ id }) => id).sort(), fileIds = index.nodes.filter(({ kind }) => kind === "file").map(({ id }) => id).sort();
  if (!fileIds.length) throw new Error("Nerve repository baseline has no inventoried developer files.");
  const universeGaps = globalTopologyGaps(index.uncertainties);
  const sourceCoordinate = { revision, inventorySha256: sourceKey, analysisContextSha256: contextKey };
  const graph: NerveGraph = { schemaVersion: 1, graphId: "", sourceCoordinate, rootNodeIds: fileIds, priorityRootNodeIds: [], upstreamNodeIds: [], downstreamNodeIds: [], impactedNodeIds: nodeIds, nodes: [...index.nodes].sort(byId), edges: [...index.edges].sort(byId), uncertainties: [...index.uncertainties].sort(byId), fileReceipts: [...index.fileReceipts].sort((left,right)=>left.path.localeCompare(right.path)), fallbackOwners: [], precision: "file-envelope", cuts: [], certifiable: !index.uncertainties.some(({ blocking }) => blocking), globalGapActionPlan: planNerveGlobalGapActions(sourceCoordinate, universeGaps), universe: { status: universeGaps.length ? "open" : "closed", gapCount: universeGaps.length, gapSha256: sha256(canonical(universeGaps)), gapKinds: [...new Set(universeGaps.map(({ kind })=>kind))].sort().map(kind=>({kind,count:universeGaps.filter(gap=>gap.kind===kind).length})), exampleEvidencePaths: [...new Set(universeGaps.map(({evidencePath})=>evidencePath))].sort().slice(0,20) } };
  graph.graphId = deriveNerveGraphId(graph);
  if (await nerveSourceInventoryDigest(root, inventoryExclusions) !== sourceKey) throw new Error("Target source inventory changed while Nerve repository baseline was being built; retry from one stable source snapshot.");
  return graph;
}

/** The complete fact baseline intentionally precedes query-specific symbol
 * overlays. Its integrity rules therefore validate every source/index fact and
 * graph identity without requiring an invocation witness that is only created
 * when Resolve narrows a particular changed causal closure. */
export function verifyNerveRepositoryBaseline(graph: NerveGraph): void {
  const nodeIds = new Set(graph.nodes.map(({ id }) => id)), fileNodes = graph.nodes.filter(({ kind }) => kind === "file");
  if (graph.schemaVersion !== 1 || graph.graphId !== deriveNerveGraphId(graph) || graph.precision !== "file-envelope" || graph.priorityRootNodeIds.length || graph.upstreamNodeIds.length || graph.downstreamNodeIds.length || graph.cuts.length || new Set(graph.nodes.map(({id})=>id)).size !== graph.nodes.length || new Set(graph.edges.map(({id})=>id)).size !== graph.edges.length || graph.edges.some(edge=>!nodeIds.has(edge.from)||!nodeIds.has(edge.to))) throw new Error("Nerve repository baseline graph is malformed.");
  const roots = [...graph.rootNodeIds].sort(), expectedRoots = fileNodes.map(({id})=>id).sort(), impacted = [...graph.impactedNodeIds].sort(), expectedImpact = [...nodeIds].sort();
  if (canonical(roots)!==canonical(expectedRoots) || canonical(impacted)!==canonical(expectedImpact) || new Set(graph.fileReceipts.map(({path})=>path)).size!==graph.fileReceipts.length || graph.fileReceipts.some(file=>!fileNodes.some(node=>node.name===file.path)) || graph.certifiable!==!graph.uncertainties.some(({blocking})=>blocking)) throw new Error("Nerve repository baseline does not cover its complete indexed source universe.");
  const universe = graph.universe, plan = graph.globalGapActionPlan;
  if (!universe || !plan || plan.gapCount!==universe.gapCount || plan.gapSha256!==universe.gapSha256) throw new Error("Nerve repository baseline has an invalid global closure plan.");
  verifyNerveGlobalGapActionPlan(plan, graph.sourceCoordinate, globalTopologyGaps(graph.uncertainties));
}

export function invariantResourceRoots(graph: NerveGraph): string[] {
  const kinds = new Set<NerveNodeKind>(["database", "cache", "queue", "filesystem", "ipc", "synchronization"]);
  return graph.nodes.filter(node => kinds.has(node.kind) && graph.impactedNodeIds.includes(node.id)).map(node => node.id).sort();
}

/** Exact identity of the analyzers, manifests, registry, trust binding, source
 * inventory, and platform semantics that determine a Nerve graph. Persisted
 * graphs are reusable only while this coordinate is unchanged. */
export async function nerveAnalysisContextDigest(root: string, packageManifestPaths: string[], sourceKey: string, packs: readonly TopologyCapabilityPack[] = BUILTIN_TOPOLOGY_PACKS, attestation?: NerveTopologyAttestation, trust?: NerveTopologyAttestationTrust): Promise<string> {
  return await nerveContextKey(root, await completeTopologyManifestInventory(root, packageManifestPaths), sourceKey, packs, attestation, trust);
}

export type NerveAssuranceScope = "global" | "bounded-cone";

/** `certifiable` is deliberately local to the observed cone. Unqualified
 * zero-regression claims additionally require proof that the repository
 * universe has no unobserved topology frontier. */
export function nerveCertificationFailure(graph: NerveGraph, scope: NerveAssuranceScope = "global"): string | null {
  const blocking = graph.uncertainties.filter(({ blocking }) => blocking);
  if (!graph.certifiable || blocking.length) return `observed causal cone has ${blocking.length} blocking visibility gap(s)`;
  const unresolvedTypes = graph.typeDependencies?.filter(item => item.candidates.length !== 1 || item.diagnostics.length) ?? [];
  if (scope === "global" && unresolvedTypes.length) return `type contract view has ${unresolvedTypes.length} unresolved or ambiguous compiler dependency/dependencies`;
  if (scope === "global" && graph.universe?.status !== "closed") return `repository topology universe is open with ${graph.universe?.gapCount ?? "unknown"} off-cone gap(s)`;
  if (graph.invariantDomain) {
    const failure = nerveCertificationFailure(graph.invariantDomain, scope);
    if (failure) return `state-invariant scope: ${failure}`;
  }
  return null;
}

export function nerveCertifies(graph: NerveGraph, scope: NerveAssuranceScope = "global"): boolean {
  return nerveCertificationFailure(graph, scope) === null;
}

/** Certification conditions the graph itself does not carry. */
export interface NerveCausalAssuranceConditions {
  /** Native compiler history is only partially admitted. */
  nativeCompilerHistoryPartial?: boolean;
  /** The analysis is a pre-execution proof snapshot; its deferral gap stays listed. */
  preExecutionProof?: boolean;
}

export interface NerveCausalGap {
  /** A blocking uncertainty keeps its graph id; synthetic gaps are `gap:<24 hex>` of their content. */
  id: string;
  kind: NerveUncertainty["kind"] | "native-compiler-history-partial" | "type-dependency-unresolved" | "universe-open" | "certifiability-unset";
  reason: string;
  closure: NerveUncertainty["closure"] | "compiler-acquisition" | "global-gap-action-plan";
  scope: "node" | "path" | "cone" | "analysis";
  nodeId: string | null;
  location: { path: string; symbol: string | null; startLine: number | null };
  affectedUnits: number;
}

export interface NerveCausalAssurance {
  version: 1;
  grade: "certified" | "partial" | "deferred";
  units: { total: number; proven: number };
  gaps: NerveCausalGap[];
  /** worlds `assuranceDigest` of `gaps` (already sorted by id). */
  gapsDigest: string;
}

export const NATIVE_COMPILER_HISTORY_PARTIAL = "Native compiler history is only partially admitted; retained progress remains available.";

/**
 * Graded refinement of `nerveCertificationFailure`. Units are the causal
 * nodes (symbols, mandatory boundaries, and files no symbol refines) of the
 * observed cone and its invariant view. Every condition that fails the gate
 * is a listed gap charged to the units it can reach; nothing is dropped, and
 * `certified` holds exactly when the gate passes.
 */
export function nerveCausalAssurance(graph: NerveGraph, scope: NerveAssuranceScope = "global", conditions: NerveCausalAssuranceConditions = {}): NerveCausalAssurance {
  const views = [graph, ...(graph.invariantDomain ? [graph.invariantDomain] : [])];
  const nodes = new Map<string, NerveNode>();
  for (const view of views) for (const node of [...view.nodes].sort(byId)) if (!nodes.has(node.id)) nodes.set(node.id, node);
  const candidates = [...new Set(views.flatMap(view => [...view.impactedNodeIds, ...view.rootNodeIds]))].sort()
    .map(id => nodes.get(id)).filter((node): node is NerveNode => !!node && node.kind !== "package" && node.kind !== "alias-set");
  const refined = new Set(candidates.filter(node => node.kind === "symbol").flatMap(node => node.location ? [node.location.path] : node.evidencePaths));
  const units = candidates.filter(node => node.kind === "symbol" || mandatoryBoundaryKinds.has(node.kind) || node.kind === "file" && !refined.has(node.name));
  if (!units.length) throw new Error("Nerve analysis has no causal units to grade.");
  const unitIds = new Set(units.map(({ id }) => id)), all = [...unitIds];
  const gaps = new Map<string, NerveCausalGap & { affected: string[] }>();
  const synthetic = (kind: NerveCausalGap["kind"], reason: string, closure: NerveCausalGap["closure"], path = "."): void => {
    const location = { path, symbol: null, startLine: null };
    const id = `gap:${sha256(canonical({ kind, reason, closure, location })).slice(0, 24)}`;
    gaps.set(id, { id, kind, reason, closure, scope: "analysis", nodeId: null, location, affectedUnits: all.length, affected: all });
  };
  for (const [index, view] of views.entries()) {
    const prefix = index ? "state-invariant scope: " : "";
    const blocking = view.uncertainties.filter(item => item.blocking);
    for (const item of [...blocking].sort(byId)) {
      if (gaps.has(item.id)) continue;
      const node = item.nodeId ? nodes.get(item.nodeId) : undefined;
      let gapScope: NerveCausalGap["scope"], affected: string[];
      if (item.nodeId && unitIds.has(item.nodeId)) { gapScope = "node"; affected = [item.nodeId]; }
      else {
        const paths = new Set([item.evidencePath, ...(node?.evidencePaths ?? [])]);
        affected = units.filter(unit => unit.evidencePaths.some(path => paths.has(path))).map(({ id }) => id);
        gapScope = affected.length ? "path" : "cone";
        if (!affected.length) affected = all;
      }
      const location = node?.location ? { path: node.location.path, symbol: node.location.symbol, startLine: node.location.startLine } : { path: item.evidencePath, symbol: item.sourceSymbol ?? null, startLine: null };
      gaps.set(item.id, { id: item.id, kind: item.kind, reason: item.reason, closure: item.closure, scope: gapScope, nodeId: item.nodeId, location, affectedUnits: affected.length, affected });
    }
    if (!view.certifiable && !blocking.length) synthetic("certifiability-unset", `${prefix}observed causal cone is marked uncertifiable without a listed blocking gap`, "source-inspection");
    if (scope !== "global") continue;
    for (const dependency of view.typeDependencies ?? []) if (dependency.candidates.length !== 1 || dependency.diagnostics.length)
      synthetic("type-dependency-unresolved", `${prefix}type contract dependency ${JSON.stringify(dependency.specifier)} (${dependency.resolutionMode ?? "import"}) has ${dependency.candidates.length} compiler candidate(s) and ${dependency.diagnostics.length} diagnostic(s)`, "source-inspection", dependency.fromPath);
    if (view.universe?.status !== "closed") synthetic("universe-open", `${prefix}repository topology universe is open with ${view.universe?.gapCount ?? "unknown"} off-cone gap(s)`, "global-gap-action-plan");
  }
  if (conditions.nativeCompilerHistoryPartial) synthetic("native-compiler-history-partial", NATIVE_COMPILER_HISTORY_PARTIAL, "compiler-acquisition");
  const listed = [...gaps.values()].sort(byId);
  const unproven = new Set(listed.flatMap(({ affected }) => affected));
  const output = listed.map(({ affected: _affected, ...item }) => item);
  const proven = all.length - unproven.size;
  const grade = !output.length ? "certified" : conditions.preExecutionProof ? "deferred" : "partial";
  const failure = nerveCertificationFailure(graph, scope) ?? (conditions.nativeCompilerHistoryPartial ? NATIVE_COMPILER_HISTORY_PARTIAL : null);
  if ((grade === "certified") !== (failure === null) || (proven === all.length) !== (grade === "certified")) throw new Error("Nerve causal assurance grade disagrees with the certification gate.");
  return { version: 1, grade, units: { total: all.length, proven }, gaps: output, gapsDigest: assuranceDigest(output) };
}

const mandatoryBoundaryKinds = new Set<NerveNodeKind>([
  "process", "service", "filesystem", "dns", "ipc", "database", "cache", "queue", "endpoint", "schema",
  "external-system", "clock", "entropy", "synchronization",
]);

/**
 * Return only execution boundaries for which the static cone has an
 * unambiguous witness from a requested source root.  Import/package reachability
 * is intentionally *not* such a witness: a consumer importing one export does
 * not prove that every endpoint mentioned elsewhere in that consumer executes.
 *
 * Static boundary edges directly owned by an asserted file root, or by an exact
 * symbol root, are exact at that envelope. A symbol anchor never upgrades its
 * containing file: doing so would make unrelated statements in a large router
 * look executed. Boundary-to-boundary edges can extend that witness. Runtime-trace
 * edges may also cross an intermediate source node because they observed the
 * execution; an ordinary static edge may not.  Everything else stays visible in
 * `nerveBoundaryFrontier` for blast-radius selection without becoming an
 * impossible Failure Atlas admission requirement.
 */
export function nerveMandatoryBoundaries(graph: NerveGraph): NerveBoundaryDescriptor[] {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  // Once the caller supplies exact symbol anchors, unanchored seed files are
  // discovery context rather than asserted execution roots.  Treating every
  // context file as executed promotes every endpoint mentioned anywhere in a
  // large consumer into a mandatory experiment and forces the agent to invent
  // coverage.  With no symbol evidence the conservative file-root behaviour
  // remains unchanged.
  const requestedRoots = new Set(graph.priorityRootNodeIds.length ? [] : graph.rootNodeIds);
  for (const id of graph.priorityRootNodeIds) requestedRoots.add(id);
  const operational = graph.edges.filter(({ kind }) => !["owns", "declares", "contained-by", "imports", "depends-on", "references"].includes(kind));
  const exact = new Set(requestedRoots), queue = [...requestedRoots];
  while (queue.length) {
    const current = queue.shift()!;
    const currentNode = nodes.get(current);
    for (const edge of operational) {
      const next = edge.from === current ? edge.to : edge.to === current ? edge.from : null;
      if (!next || exact.has(next)) continue;
      const nextNode = nodes.get(next);
      if (!nextNode) continue;
      const nextIsBoundary = mandatoryBoundaryKinds.has(nextNode.kind);
      const currentIsBoundary = Boolean(currentNode && mandatoryBoundaryKinds.has(currentNode.kind));
      const mayCrossSource = requestedRoots.has(next) || edge.evidence === "runtime-trace";
      if (!nextIsBoundary && !(currentIsBoundary && mayCrossSource)) continue;
      exact.add(next);
      queue.push(next);
    }
  }
  return boundaryDescriptors(graph, ({ id }) => exact.has(id));
}

/** Boundaries conservatively reached by code/manifest topology but lacking an
 * exact execution witness.  They are a durable, hashed open frontier: Resolve
 * must select tests or obtain finer symbol/runtime evidence for them, but
 * Nemesis is not forced to fabricate one executable model boundary per node. */
export function nerveBoundaryFrontier(graph: NerveGraph): { count: number; sha256: string; examples: Array<NerveBoundaryDescriptor & { evidencePathCount: number; causalWitnessPathCount: number; evidencePathsTruncated: boolean }> } {
  const mandatory = new Set(nerveMandatoryBoundaries(graph).map(({ nodeId }) => nodeId));
  const impacted = new Set(graph.impactedNodeIds);
  const frontier = boundaryDescriptors(graph, ({ id }) => impacted.has(id) && !mandatory.has(id));
  return {
    count: frontier.length,
    sha256: sha256(canonical(frontier)),
    examples: frontier.slice(0, 24).map((item) => {
      const witnesses = incidentEvidencePaths(graph, item.nodeId, impacted);
      return {
        ...item,
        evidencePathCount: item.evidencePaths.length,
        causalWitnessPathCount: witnesses.length,
        evidencePathsTruncated: witnesses.length > 2,
        // A package/resource node may aggregate thousands of repository-global
        // declaration paths. They remain committed by `sha256` and the complete
        // graph artifact, but only paths on an edge into this causal cone belong
        // in the model-facing discovery response.
        evidencePaths: witnesses.slice(0, 2),
      };
    }),
  };
}

function incidentEvidencePaths(graph: NerveGraph, nodeId: string, impacted: ReadonlySet<string>): string[] {
  return [...new Set(graph.edges
    .filter(({ from, to }) => from === nodeId && impacted.has(to) || to === nodeId && impacted.has(from))
    .flatMap(nerveEdgeEvidencePaths).map(cleanPath))]
    .sort();
}

function boundaryDescriptors(graph: NerveGraph, include: (node: NerveNode) => boolean): NerveBoundaryDescriptor[] {
  return graph.nodes
    .filter((node) => mandatoryBoundaryKinds.has(node.kind) && include(node))
    .map(({ id: nodeId, kind, name, evidencePaths }) => ({ nodeId, kind, name, evidencePaths: [...evidencePaths].sort() }))
    .sort((left, right) => left.nodeId.localeCompare(right.nodeId));
}

async function applyRuntimeTopology(root: string, sourceKey: string, fallbackEvidencePath: string, nodes: Map<string, NerveNode>, edges: Map<string, NerveEdge>, uncertainties: Map<string, NerveUncertainty>, closedWorld: Set<string>, runtime: RuntimeTopologyEvidence, appliedClosureClaims: Map<string, string>): Promise<NonNullable<NerveGraph["runtimeEvidence"]>[number]> {
  const receiptSha256 = verifyRuntimeTopologyReceipt(runtime.receipt, { sourceKey, key: runtime.key, trustedIssuers: runtime.trustedIssuers, ...(runtime.domainAuthorityTrust ? { domainAuthorityTrust: runtime.domainAuthorityTrust } : {}), ...(runtime.now ? { now: runtime.now } : {}) });
  const mapped = new Map<string, string>();
  for (const entity of runtime.receipt.entities) {
    for (const evidence of entity.sourceEvidence) {
      const body = await readFile(join(root, cleanPath(evidence.path))).catch(() => null);
      if (!body || sha256(body) !== evidence.sourceSha256) throw new Error(`Runtime topology source mapping for '${evidence.path}' is stale or missing.`);
    }
    // Identity includes authority; the adapter's semantic name stays intact.
    // Renaming a protocol endpoint would invalidate its exact correlations.
    const id = entity.authority ? `${entity.kind}:${sha256(canonical({ kind: entity.kind, name: entity.name, authority: entity.authority })).slice(0, 24)}` : undefined;
    mapped.set(entity.id, addNode(nodes, entity.kind, entity.name, entity.owner, entity.sourceEvidence.map(({ path }) => path), id, undefined, entity.authority));
  }
  for (const edge of runtime.receipt.edges) {
    const from = mapped.get(edge.from), to = mapped.get(edge.to), evidencePath = edge.sourceEvidence[0]?.path ?? runtime.receipt.entities.find(({ id }) => id === edge.from)?.sourceEvidence[0]?.path ?? runtime.receipt.entities.find(({ id }) => id === edge.to)?.sourceEvidence[0]?.path;
    if (!from || !to || !evidencePath) throw new Error(`Runtime topology edge '${edge.id}' cannot be mapped to source evidence.`);
    addEdge(edges, edge.kind, from, to, evidencePath, "runtime-trace");
  }
  const closedUncertaintyIds: string[] = [];
  const observedAuthorityUncertaintyIds = new Set<string>();
  for (const claim of runtime.receipt.closureClaims ?? []) {
    const claimIdentity = canonical(claim), priorClaimIdentity = appliedClosureClaims.get(claim.uncertaintyId);
    if (priorClaimIdentity) {
      if (priorClaimIdentity !== claimIdentity) throw new Error(`Runtime topology receipts contain conflicting closure claims for '${claim.uncertaintyId}'.`);
      // Cumulative host receipts may repeat an already authenticated claim.
      // It was applied exactly once; presence-only siblings gain no authority
      // from that earlier claim.
      continue;
    }
    const uncertainty = uncertainties.get(claim.uncertaintyId);
    if (!uncertainty || uncertainty.kind !== claim.uncertaintyKind || uncertainty.evidencePath !== cleanPath(claim.evidence.path)
      || sha256(uncertainty.reason) !== claim.reasonSha256) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' does not bind an exact current static uncertainty.`);
    const source = await readFile(join(root, cleanPath(claim.evidence.path))).catch(() => null);
    if (!source || sha256(source) !== claim.evidence.sourceSha256) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' has stale or missing source evidence.`);
    if (!runtimeClosureScopeComplete(runtime.receipt, claim)) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' was not observed by a complete sealed collector and exact semantic adapter.`);
    if (claim.uncertaintyKind !== "resource-authority") {
      const authority = runtime.receipt.domainAuthorities?.find((candidate) => sha256(canonical(candidate)) === claim.domainAuthoritySha256);
      if (!authority || !runtime.expectedBaseGraphId || authority.graphId !== runtime.expectedBaseGraphId) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' is not bound to an exact authenticated base graph domain authority.`);
      // RuntimeTopology verification has already authenticated one exact
      // same-command semantic-to-adapter correlation per enumerated value.
      // Close only the unique semantic adapter resource named by those
      // correlations. Incidental process/stdio/epoll/loader ports remain
      // presence-only and can never inherit this authority.
      const correlations = claim.semanticCorrelationSha256s.map((digest) => runtime.receipt.semanticCorrelations?.find((candidate) => sha256(canonical(candidate)) === digest));
      if (correlations.every((candidate) => candidate?.issuer === "resolve-python-attribute-domain-correlation@1")) {
        // Attribute capability correlation has no boundary-fabric resource to
        // promote. RuntimeTopology already verified every finite candidate,
        // source coordinate and branch map; close only this static frontier.
      } else {
        if (!correlations.every((candidate) => candidate?.issuer === "resolve-async-module-correlation@1")) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' mixes incompatible semantic correlations.`);
        const mockPaths = new Set(correlations.map((candidate) => candidate.mockPath));
        if (mockPaths.size !== 1) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' does not identify one exact semantic resource.`);
        const mockPath = [...mockPaths][0]!;
        const semanticEntities = runtime.receipt.entities.filter((entity) => entity.kind === "external-system" && entity.name === mockPath && entity.authority?.startsWith("boundary-fabric:"));
        const semanticEntity = semanticEntities[0], semanticNodeId = semanticEntity ? mapped.get(semanticEntity.id) : undefined;
        if (semanticEntities.length !== 1 || !semanticEntity || !semanticNodeId || !runtime.receipt.edges.some((edge) => (edge.from === semanticEntity.id || edge.to === semanticEntity.id) && correlations.every((candidate) => edge.eventIds.includes(`command:${candidate.commandId}`)))) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' has no unique correlated semantic resource edge.`);
        closedWorld.add(semanticNodeId);
      }
    }
    if (claim.uncertaintyKind === "resource-authority") {
      const staticNode = uncertainty.nodeId ? nodes.get(uncertainty.nodeId) : undefined;
      const entity = runtime.receipt.entities.find(({ id }) => id === claim.runtimeEntityId);
      if (!staticNode || !entity || !entity.authority?.trim() || entity.kind !== staticNode.kind
        || !entity.sourceEvidence.some(({ path, sourceSha256 }) => cleanPath(path) === uncertainty.evidencePath && sourceSha256 === claim.evidence.sourceSha256)) {
        throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' has no exact authoritative runtime entity.`);
      }
      const suffix = `@${uncertainty.evidencePath}`;
      const logicalName = staticNode.name.startsWith("unknown:") && staticNode.name.endsWith(suffix)
        ? staticNode.name.slice("unknown:".length, -suffix.length)
        : null;
      if (!logicalName || (entity.name !== logicalName && entity.name !== `${entity.authority}|${logicalName}`)) {
        throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' maps a different logical resource.`);
      }
      // An observed endpoint is evidence of one execution, not proof that
      // every access (or every input to that access) uses this authority.
      // Retain the observation and possible identity relation, but never
      // rewrite static reads/writes or erase their unresolved authority.
      const observedId = mapped.get(entity.id)!;
      addEdge(edges, "may-alias", staticNode.id, observedId, uncertainty.evidencePath, "runtime-trace");
      addEdge(edges, "may-alias", observedId, staticNode.id, uncertainty.evidencePath, "runtime-trace");
      observedAuthorityUncertaintyIds.add(claim.uncertaintyId);
      continue;
    }
    // Receipt validation already requires an exhaustive finite-domain criterion,
    // equal non-zero observed/expected counts, and authenticated digests for the
    // control domain and branch map.  Delete only this source-bound gap; a
    // sibling reason in the same file remains independently blocking.
    uncertainties.delete(claim.uncertaintyId);
    appliedClosureClaims.set(claim.uncertaintyId, claimIdentity);
    closedUncertaintyIds.push(claim.uncertaintyId);
  }
  // A trace proves presence, never absence. Collector loss and unmapped events
  // remain blockers; even a sealed execution cannot erase static dynamic-path
  // gaps because another input or branch may exercise a different peer.
  const receiptEvidencePath = runtime.receipt.entities.flatMap(({ sourceEvidence }) => sourceEvidence.map(({ path }) => path))[0] ?? fallbackEvidencePath;
  for (const gap of runtime.receipt.gaps) addUncertainty(uncertainties, "analysis-incomplete", true, null, receiptEvidencePath, `Runtime collector '${runtime.receipt.collector.id}' reported ${gap.kind}: ${gap.reason}`, "runtime-trace");
  return { receiptSha256, collectorId: runtime.receipt.collector.id, artifactSha256: runtime.receipt.artifactSha256, fixtureSha256: runtime.receipt.scope.fixtureSha256, gaps: runtime.receipt.gaps.length, closedUncertaintyIds: closedUncertaintyIds.sort(), ...(observedAuthorityUncertaintyIds.size ? { observedAuthorityUncertaintyIds: [...observedAuthorityUncertaintyIds].sort() } : {}), ...(runtime.expectedBaseGraphId ? { predecessorGraphId: runtime.expectedBaseGraphId } : {}), ...(runtime.expectedBaseGraphSha256 ? { predecessorGraphSha256: runtime.expectedBaseGraphSha256 } : {}) };
}

function uniqueRuntimeEvidence(values: readonly RuntimeTopologyEvidence[]): RuntimeTopologyEvidence[] {
  const unique = new Map<string, RuntimeTopologyEvidence>();
  for (const value of values) {
    const identity = `${value.receipt.issuer}\0${value.receipt.sourceKey}\0${value.receipt.runId}\0${value.receipt.hmacSha256}`;
    if (!unique.has(identity)) unique.set(identity, value);
  }
  return [...unique.values()].sort((left, right) => `${left.receipt.issuer}\0${left.receipt.runId}\0${left.receipt.hmacSha256}`.localeCompare(`${right.receipt.issuer}\0${right.receipt.runId}\0${right.receipt.hmacSha256}`));
}

/** Source-bound fields a host must copy into a runtime closure claim.  Resolve
 * supplies these instead of asking an agent to recreate identifiers or hashes. */
export function nerveRuntimeClosureTarget(graph: NerveGraph, uncertaintyId: string): { uncertaintyId: string; uncertaintyKind: "dynamic-resource" | "unresolved-import" | "analysis-incomplete" | "resource-authority"; evidence: { path: string; sourceSha256: string }; reasonSha256: string } {
  const uncertainty = graph.uncertainties.find(({ id }) => id === uncertaintyId);
  if (!uncertainty || !["dynamic-resource", "unresolved-import", "analysis-incomplete", "resource-authority"].includes(uncertainty.kind)) throw new Error(`Nerve uncertainty '${uncertaintyId}' is not runtime-closable.`);
  const sourceSha256 = graph.fileReceipts.find(({ path }) => path === uncertainty.evidencePath)?.sha256;
  if (!sourceSha256) throw new Error(`Nerve uncertainty '${uncertaintyId}' has no analyzed source receipt.`);
  return { uncertaintyId, uncertaintyKind: uncertainty.kind as "dynamic-resource" | "unresolved-import" | "analysis-incomplete" | "resource-authority", evidence: { path: uncertainty.evidencePath, sourceSha256 }, reasonSha256: sha256(uncertainty.reason) };
}

function runtimeClosureScopeComplete(receipt: RuntimeTopologyReceipt, claim: RuntimeTopologyClosureClaim): boolean {
  const scope = receipt.scope;
  const pythonCapability = claim.uncertaintyKind !== "resource-authority"
    && (receipt.semanticCorrelations ?? []).filter((item) => claim.semanticCorrelationSha256s.includes(sha256(canonical(item))))
      .every((item) => item.issuer === "resolve-python-attribute-domain-correlation@1");
  // A sealed interpreter capability probe cannot speak for process topology.
  // It can nevertheless close its own source-bound attribute selector when
  // no host surface was claimed and egress was sealed.
  if (pythonCapability) return scope.egressSealed && !scope.processTreeComplete && !scope.filesystemObserved && !scope.networkObserved && !scope.ipcObserved && !scope.schedulingObserved && receipt.entities.length === 0 && receipt.edges.length === 0 && receipt.gaps.length === 0;
  const exactSemanticDomain = claim.uncertaintyKind !== "resource-authority" && claim.semanticCorrelationSha256s.length === claim.expectedControlCount;
  return scope.processTreeComplete && scope.filesystemObserved && scope.networkObserved && scope.ipcObserved && (scope.schedulingObserved || exactSemanticDomain) && scope.egressSealed && receipt.gaps.length === 0;
}

// A daemon commonly serves several proof requests for one immutable revision.
// Rehydrating a large committed index for each request is pure repeated work.
// This cache is keyed by the same source/context identity as the on-disk index,
// bounded to two revisions, and never bypasses source-inventory verification.
const residentNerveIndexes = new Map<string, NerveIndex>();
function retainNerveIndex(key: string, index: NerveIndex): NerveIndex {
  residentNerveIndexes.delete(key); residentNerveIndexes.set(key, index);
  while (residentNerveIndexes.size > 2) residentNerveIndexes.delete(residentNerveIndexes.keys().next().value!);
  return index;
}

async function loadOrBuildIndex(root: string, manifests: string[], cache: { directory: string; sourceKey: string }, packs: readonly TopologyCapabilityPack[], contextKey: string, attestation?: NerveTopologyAttestation, attestationTrust?: NerveTopologyAttestationTrust, protocolPolicies: readonly ProtocolResourcePolicy[] = [],rustTopology?:RustWorkspaceTopology): Promise<NerveIndex> {
  const key = sha256(`nerve-index-v7\0${contextKey}`), path = join(cache.directory, `${key}.json`), residentKey = `${resolve(cache.directory)}\0${key}`;
  const resident = residentNerveIndexes.get(residentKey);
  if (resident && resident.schemaVersion === 5 && resident.sourceKey === cache.sourceKey && resident.contextKey === contextKey && Array.isArray(resident.fileReceipts)) return retainNerveIndex(residentKey, resident);
  try {
    const existing = JSON.parse(await readFile(path, "utf8")) as NerveIndex;
    if (existing.schemaVersion === 5 && existing.sourceKey === cache.sourceKey && existing.contextKey === contextKey && Array.isArray(existing.fileReceipts)) return retainNerveIndex(residentKey, existing);
  } catch { /* cold cache */ }
  let shards: NerveShardCache | undefined;
  try { shards = await NerveShardCache.open(cache.directory); } catch { /* cache is optional; rebuild source facts */ }
  let index: NerveIndex | undefined;
  try {
    index = await buildIndex(root, manifests, cache.sourceKey, contextKey, packs, attestation, attestationTrust, shards, protocolPolicies,rustTopology);
    shards?.prune();
  } finally { shards?.close(); }
  await mkdir(cache.directory, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let serialized: string | undefined = JSON.stringify(index);
  const serializedDigest = sha256(serialized);
  await writeFile(temporary, serialized, { mode: 0o600 });
  try { await replaceFile(temporary, path); } catch (error) { await unlink(temporary).catch(() => undefined); try { await readFile(path); } catch { throw error; } }
  await pruneNerveIndexCache(cache.directory, path);
  // Legacy loose shards are deleted only after their replacement database and
  // a complete full index have both committed successfully.
  await Promise.all(["syntax-shards", "symbol-shards"].map((name) => rm(join(cache.directory, name), { recursive: true, force: true })));
  // Cold and warm projections must consume the same plain committed facts.
  // Drop builder closures and their transient topology before decoding; do not
  // hold both builder objects and a parsed clone across the phase boundary.
  index = undefined;
  serialized = undefined;
  shards = undefined;
  await reportRuntimeOperationProgress("graph:index-rehydrate");
  const retained = await readFile(path, "utf8");
  if (sha256(retained) !== serializedDigest) throw new Error("Committed Nerve index changed before projection.");
  return retainNerveIndex(residentKey, JSON.parse(retained) as NerveIndex);
}

async function buildIndex(root: string, packageManifestPaths: string[], sourceKey: string, contextKey: string, packs: readonly TopologyCapabilityPack[], attestation?: NerveTopologyAttestation, attestationTrust?: NerveTopologyAttestationTrust, shardCache?: NerveShardCache, protocolPolicies: readonly ProtocolResourcePolicy[] = [],rustTopology?:RustWorkspaceTopology): Promise<NerveIndex> {
  checkRuntimeOperationCancellation();
  await reportRuntimeOperationProgress("graph:index-inventory");
  const nodes = new Map<string, NerveNode>(), edges = new Map<string, NerveEdge>();
  const uncertainties = new Map<string, NerveUncertainty>();
  const packages = await readPackages(root, packageManifestPaths, nodes, uncertainties);
  const sourcePaths = await listSourceFiles(root, packs);
  const sourceSet = new Set(sourcePaths);
  const rustDependencies=new Map<string,Record<string,{path:string;conditional:boolean;manifestPaths?:string[]}>>();
  const rustLibraries = new Map<string, NonNullable<ReturnType<typeof rustLibraryTarget>>>();
  let observedRustPackages=0;
  for (const pkg of packages.filter(item => item.adapter === "rust")) {
    const manifest = await readFile(join(root, pkg.manifestPath), "utf8");
    const observed=rustTopology?rustObservedPackageContext(rustTopology,pkg.manifestPath,sourceSet):undefined;
    if(observed){
      observedRustPackages++;
      addUncertainty(uncertainties,'analysis-incomplete',true,pkg.id,pkg.manifestPath,'Cargo target and dependency grouping is observed build metadata. Active feature/cfg selection, generated inputs and external dependency resolution remain unproven.','source-inspection');
    }
    const target = observed?.library??rustLibraryTarget(pkg.manifestPath, manifest, sourceSet);
    if(observed)rustDependencies.set(pkg.owner,observed.dependencies);
    if (target) rustLibraries.set(pkg.owner, target);
  }
  if(rustTopology?.modelCount&&!observedRustPackages)addUncertainty(uncertainties,'analysis-incomplete',true,null,packageManifestPaths.find(path=>path.endsWith('Cargo.toml'))??'.','Retained Cargo workspace targets have no matching parsed package in this source index.','source-inspection');
  const strings = createSourceStringResolver(root, [...sourcePaths, ...packageManifestPaths]);
  const sourceInventoryKey = sha256(sourcePaths.join("\0"));
  const authorityBindings = await approvedAuthorityBindings(root, sourceKey, attestation, attestationTrust);
  const externalCapabilities = await approvedExternalCapabilities(root, sourceKey, attestation, attestationTrust);
  const externalPackageDigests = new Map<string, Promise<string | null>>();
  // A package semantic-effects summary is one premise for the exact installed
  // package identity, never a distinct premise for every source file that
  // imports it. Import edges below retain every caller; this only prevents a
  // repeated package-level frontier from masquerading as thousands of separate
  // topology obligations.
  const externalSemanticFrontiers = new Set<string>();
  const ownerByPath = new Map(sourcePaths.map((path) => [path, ownerFor(path, packages)]));
  // Go's compilation unit is a directory, whereas go.mod identifies the
  // entire module. Keep those identities separate. A source change may affect
  // sibling files in its own package and exact importers of that package, but
  // must not jump through the module manifest into unrelated directories.
  const goPackageByDirectory = new Map<string, string>();
  const goProductionSourcesByDirectory = new Map<string, string[]>();
  for (const path of sourcePaths.filter((path) => path.endsWith(".go"))) {
    const module = packages.filter((candidate) => candidate.adapter === "go" && (candidate.owner === "." || path.startsWith(`${candidate.owner}/`)))
      .sort((left, right) => right.owner.length - left.owner.length)[0];
    if (!module) continue;
    const owner = module.owner;
    const directory = cleanPath(dirname(path));
    let packageId = goPackageByDirectory.get(directory);
    if (!packageId) {
      packageId = addNode(nodes, "package", `go-source-package:${module.name}:${directory}`, owner ?? null, [module.manifestPath, directory]);
      goPackageByDirectory.set(directory, packageId);
    }
    const fileId = addNode(nodes, "file", path, owner ?? null, [path]);
    if (!path.endsWith("_test.go")) {
      addEdge(edges, "depends-on", fileId, packageId, path, "static");
      addEdge(edges, "depends-on", packageId, fileId, path, "static");
      const members = goProductionSourcesByDirectory.get(directory) ?? [];
      members.push(path);
      goProductionSourcesByDirectory.set(directory, members);
    } else {
      // A production package affects its tests; test-only code is not a
      // premise for production importers.
      addEdge(edges, "depends-on", packageId, fileId, path, "static");
    }
  }
  const closedWorld = new Set<string>();
  const observations = new Map<string, TopologySourceObservation>();
  const rustSources = new Map<string,RustCrateSourceFacts>();
  const resourceIdentities = new Map<string, TopologyResourceIdentity>();
  const typeDependencies: NerveTypeDependency[] = [];
  // Keep bounded source batches, not every raw repository file alongside the
  // parsed index and compiler caches. Retain facts and byte receipts only.
  const receipts = await readSources(root, sourcePaths, packs, async (path, body) => {
    if(rustTopology && path.endsWith(".rs"))rustSources.set(path,rustCrateSourceFacts(body));
    const observed = await sourceObservation({ path, body, sourcePaths: sourceSet, sourceStrings: await strings.resolve(path, body), owner: ownerByPath.get(path) ?? null, ...(rustDependencies.has(ownerByPath.get(path)??" ")?{rustDependencies:rustDependencies.get(ownerByPath.get(path)??" ")!}:{}), ...(rustLibraries.has(ownerByPath.get(path) ?? "") ? { rustLibrary: rustLibraries.get(ownerByPath.get(path) ?? "")! } : {}) }, packs, sourceInventoryKey, shardCache);
    observations.set(path, { ...observed, resources: [...observed.resources, ...protocolPolicyResources(path, body, protocolPolicies)] });
  });
  if(rustTopology)resolveRustCrateRootImports(rustSources,rustObservedCrateRoots(rustTopology),new Map([...observations].map(([path,value])=>[path,value.imports])));
  rustSources.clear();
  const receiptByPath = new Map(receipts.map((receipt) => [receipt.path, receipt]));
  for (const binding of authorityBindings.filter(binding => binding.access)) {
    const receipt = receiptByPath.get(binding.sourcePath);
    const observation = observations.get(binding.sourcePath);
    if (observation?.resources.some(reference => authorityBindingMatches(binding, reference, binding.sourcePath))) continue;
    const reason = !receipt || receipt.disposition !== "analyzed"
      ? "source is absent or was not analyzed"
      : receipt.sha256 !== binding.access!.sourceSha256
        ? "source hash does not match"
        : "no compatible resource access matches the range and operation";
    const fileId = addNode(nodes, "file", binding.sourcePath, ownerByPath.get(binding.sourcePath) ?? null, [binding.sourcePath]);
    addUncertainty(uncertainties, "registry-invalid", true, fileId, binding.sourcePath,
      `Call-scoped authority binding for ${binding.kind} '${binding.name}' was not applied: ${reason}.`, "topology-registry");
  }
  const ecmaResolver = createEcmaProjectResolver(root, sourcePaths);

  for (const pkg of packages) {
    for (const dependency of pkg.dependencies) {
      const producer = packages.find((candidate) => candidate.name === dependency);
      if (producer) addEdge(edges, "depends-on", producer.id, pkg.id, pkg.manifestPath, "manifest");
    }
    for (const dependencyPath of pkg.dependencyPaths) {
      const producer = packages.find((candidate) => candidate.manifestPath === dependencyPath);
      if (producer) addEdge(edges, "depends-on", producer.id, pkg.id, pkg.manifestPath, "manifest");
    }
  }

  let linkedSources = 0;
  let linkingSliceStarted = performance.now();
  for (const path of sourcePaths) {
    checkRuntimeOperationCancellation();
    if (performance.now() - linkingSliceStarted >= 25) {
      await yieldToEventLoop();
      linkingSliceStarted = performance.now();
    }
    if (linkedSources++ % 256 === 0) await reportRuntimeOperationProgress(`graph:linking:${linkedSources}/${sourcePaths.length}`);
    const owner = ownerByPath.get(path) ?? null, fileId = addNode(nodes, "file", path, owner, [path]);
    const pkg = owner ? packages.find((candidate) => candidate.owner === owner) : undefined;
    if (pkg) addEdge(edges, "owns", fileId, pkg.id, pkg.manifestPath, "manifest");
    const receipt = receiptByPath.get(path)!;
    if (!observations.has(path) || receipt.disposition !== "analyzed") {
      const inertUnsupported = receipt.disposition === "unsupported" && receipt.reason?.startsWith("Tracked inert artifact") === true;
      if (!inertUnsupported) addUncertainty(uncertainties, "analysis-incomplete", true, fileId, path, receipt.reason ?? `Source disposition is ${receipt.disposition}.`, "source-inspection");
      continue;
    }
    const observation = observations.get(path)!;
    const symbolIds = new Map<string, string>();
    for (const reason of observation.analysisGaps) addUncertainty(uncertainties, "analysis-incomplete", true, fileId, path, reason, "source-inspection");
    for (const symbol of observation.symbols) {
      const symbolId = addNode(nodes, "symbol", `${path}#${symbol.name}`, owner, [path], undefined, { path, symbol: symbol.name, exportedName: symbol.exportedName, startLine: symbol.startLine, endLine: symbol.endLine });
      symbolIds.set(symbol.name, symbolId);
      addEdge(edges, "declares", fileId, symbolId, path, "static");
      addEdge(edges, "contained-by", symbolId, fileId, path, "static");
    }
    for (const imported of observation.imports) {
      if (imported.externalKind === "go-package") {
        const module = packages.filter((candidate) => candidate.adapter === "go" && (imported.specifier === candidate.name || imported.specifier.startsWith(`${candidate.name}/`)))
          .sort((left, right) => right.name.length - left.name.length)[0];
        if (module) {
          const suffix = imported.specifier.slice(module.name.length).replace(/^\//u, "");
          const directory = cleanPath(join(module.owner, suffix));
          const packageId = goPackageByDirectory.get(directory);
          if (packageId && goProductionSourcesByDirectory.get(directory)?.length) {
            addEdge(edges, "imports", packageId, fileId, path, "static");
          } else {
            addUncertainty(uncertainties, "unresolved-import", true, fileId, path,
              `Go module import '${imported.specifier}' has no inventoried production package at '${directory}'.`, "source-inspection");
          }
          continue;
        }
      }
      if (imported.phase === "type") {
        const compilerResolved = ecmaResolver.resolveType(path, imported.specifier, imported.resolutionMode);
        // TypeScript normally resolves a workspace package through its emitted
        // declaration entry, which may be absent from the committed source
        // inventory. Ask the owned workspace resolver for the package's real
        // source entry in that case. This remains a type dependency, never a
        // runtime import edge, but gives symbol refinement an auditable entry
        // point for re-exported interfaces and typed client contracts.
        const workspacePackage = !compilerResolved.candidates.length
          ? packages.filter(({ name }) => imported.specifier === name || imported.specifier.startsWith(`${name}/`)).sort((left, right) => right.name.length - left.name.length)[0]
          : undefined;
        const workspaceEntries = workspacePackage
          ? ["src/index.ts", "src/index.tsx", "index.ts", "index.tsx"].map(entry => `${workspacePackage.owner}/${entry}`.replace(/^\.\//u, "")).filter(entry => sourceSet.has(entry))
          : [];
        const resolved = workspaceEntries.length === 1
          ? { ...compilerResolved, internal: true, candidates: workspaceEntries, evidencePaths: [...new Set([...compilerResolved.evidencePaths, workspacePackage!.manifestPath])].sort() }
          : compilerResolved;
        typeDependencies.push({ fromPath: path, specifier: imported.specifier, importedNames: imported.importedNames ?? ["*"],
          ...(imported.resolutionMode ? { resolutionMode: imported.resolutionMode } : {}),
          candidates: resolved.candidates, evidencePaths: [...new Set([path, ...resolved.candidates, ...resolved.evidencePaths])].sort(),
          diagnostics: resolved.diagnostics, compilerOptionsSha256: resolved.compilerOptionsSha256 });
        continue;
      }
      // TypeScript `paths` aliases apply to bare specifiers, never relative
      // module requests. Let the source-inventory resolver own `./` and `../`
      // imports so a broad alias pattern cannot turn one exact sibling file
      // into multiple imagined candidates.
      const projectResolution = observation.packIds.some((id) => id.startsWith("ecmascript-modules@")) && !imported.specifier.startsWith(".") ? ecmaResolver.resolve(path, imported.specifier) : null;
      const importAdapters = imported.externalKind === "node-package" ? ["javascript"] : imported.externalKind === "go-package" ? ["go"]
        : imported.externalKind === "python-module" ? ["python"] : imported.externalKind === "rust-module" ? ["rust"]
        : imported.externalKind === "jvm-import" ? ["maven", "gradle"] : [];
      const importPackages = packages.filter(item => importAdapters.includes(item.adapter));
      for(const reason of imported.resolutionDiagnostics??[])addUncertainty(uncertainties,"analysis-incomplete",true,fileId,path,`Import '${imported.specifier}': ${reason}`,"source-inspection");
      const candidates = projectResolution?.candidates.length ? projectResolution.candidates : imported.candidates;
      const internal = imported.internal ?? (imported.specifier.startsWith(".") || imported.specifier.startsWith("crate::") || projectResolution?.internal === true);
      if (candidates.length === 1) {
        const target = candidates[0]!;
        const importedId = addNode(nodes, "file", target, ownerFor(target, packages), [target, ...(projectResolution?.evidencePaths ?? imported.resolutionEvidencePaths ?? [])]);
        addEdge(edges, "imports", importedId, fileId, path, "static", imported.importedNames);
      } else if (!candidates.length && imported.specifier.startsWith(".")) {
        // Package manifests are deliberately outside the executable-source
        // inventory, but a literal relative JSON import is still an exact
        // causal dependency on the tracked manifest bytes. Link it to the
        // existing package node instead of pretending it names a source file
        // or silently dropping the configuration input.
        const manifestPath = cleanPath(join(dirname(path), imported.specifier.replace(/[?#].*$/u, "")));
        const manifest = packages.find((candidate) => candidate.manifestPath === manifestPath);
        if (manifest) addEdge(edges, "imports", manifest.id, fileId, path, "static", imported.importedNames);
        else if (internal) {
          const configEvidence = projectResolution?.evidencePaths.length ? ` using ${projectResolution.evidencePaths.join(", ")}` : "";
          const diagnostics = projectResolution?.diagnostics.length ? ` ${projectResolution.diagnostics.join(" ")}` : "";
          addUncertainty(uncertainties, "unresolved-import", true, fileId, path, `Internal import '${imported.specifier}' could not be resolved uniquely by ${observation.packIds.join(", ")}${configEvidence}.${diagnostics}`, "source-inspection");
        }
      } else if (candidates.length > 1 || internal) {
        const configEvidence = projectResolution?.evidencePaths.length ? ` using ${projectResolution.evidencePaths.join(", ")}` : "";
        const diagnostics = projectResolution?.diagnostics.length ? ` ${projectResolution.diagnostics.join(" ")}` : "";
        addUncertainty(uncertainties, "unresolved-import", true, fileId, path, `Internal import '${imported.specifier}' could not be resolved uniquely by ${observation.packIds.join(", ")}${configEvidence}.${diagnostics}`, "source-inspection");
      } else if (imported.externalKind === "github-action" || !importPackages.some(({ name }) => imported.specifier === name || imported.specifier.startsWith(`${name}/`))) {
        // Node's standard library is part of the sealed runtime, not an
        // installed third-party authority. Its effects are modeled by the
        // source operation itself (filesystem, child-process, network, clock,
        // entropy, etc.), not by an imaginary package frontier. In particular,
        // an unused `node:fs` import must not block a world; a call that reads
        // or writes remains a resource edge through shared-boundaries.
        const externalKind = imported.externalKind ?? "generic-module";
        if (externalKind === "node-package" && isNodeBuiltinSpecifier(imported.specifier)) continue;
        const packageName = externalKind === "node-package" ? externalPackageName(imported.specifier) : imported.specifier;
        // Node/platform attestations cannot confer semantic authority on a
        // same-named import from another language or unknown module syntax.
        const capability = externalKind === "node-package" || externalKind === "github-action"
          ? externalCapabilities.find((item) => externalCapabilityMatches(item, externalKind, packageName, imported.specifier, path, receipt.sha256)) : undefined;
        const packageDigestKey = `${owner ?? "."}\0${packageName}`;
        if (externalKind === "node-package" && capability && !externalPackageDigests.has(packageDigestKey)) externalPackageDigests.set(packageDigestKey, installedExternalPackageDigest(root, packageName, owner));
        const packageSha256 = externalKind === "node-package" && capability ? await externalPackageDigests.get(packageDigestKey)! : null;
        const capabilityBytes = capability?.packageSha256 ?? null;
        const closed = capability?.effects === "no-external-effects"
          && (externalKind === "github-action" || packageSha256 === capabilityBytes);
        if (closed) {
          const evidencePath = externalKind === "node-package" ? `node_modules/${packageName}/package.json` : `platform-external-evidence:${capability!.sealedEvidence?.receiptSha256 ?? "legacy"}`;
          const coordinate = externalKind === "node-package" ? packageSha256! : capabilityBytes!;
          // V2 evidence is call-site coverage, never a package-name waiver.
          // Keep its node source-scoped so an attested import cannot silently
          // close another consumer of the same package.
          const scope = capability!.schemaVersion === 2 ? `#${path}:${imported.specifier}` : "";
          const externalId = addNode(nodes, "external-system", `${externalKind}:${packageName}@${coordinate}${scope}`, null, [path, evidencePath], undefined, undefined, `package:${externalKind}:${packageName}@${coordinate}${scope}`);
          addEdge(edges, "depends-on", externalId, fileId, path, "manifest");
          closedWorld.add(externalId);
        } else {
          // Imports flow from the external package into this source. Preserve
          // that node and direction instead of attaching an undirected gap to
          // the importing file. The final cone can then distinguish an
          // upstream premise from a package that actually consumes the patch.
          // An unclassified module has no shared package-identity authority.
          // Keep its exact spelling but do not merge unrelated source imports.
          const importScope = importPackages.filter(item => item.owner === "." || path.startsWith(`${item.owner}/`))
            .sort((left, right) => right.owner.length - left.owner.length || left.manifestPath.localeCompare(right.manifestPath))[0]?.manifestPath ?? path;
          const coordinate = packageSha256 ?? (externalKind === "node-package" || externalKind === "github-action" ? "unattested"
            : `unattested#${externalKind === "generic-module" ? path : importScope}`);
          const externalId = addNode(nodes, "external-system", `${externalKind}:${packageName}@${coordinate}`, null, [path], undefined, undefined, `package:${externalKind}:${packageName}@${coordinate}`);
          addEdge(edges, "depends-on", externalId, fileId, path, "manifest");
          // Preserve the exact semantic frontier even when it is only an
          // upstream premise. A same-command finite-domain runtime adapter can
          // close this coordinate later; directionality above decides whether
          // the still-open premise blocks the requested regression claim.
          const reason = capability
            ? `External dependency '${imported.specifier}' remains an unknown-effects frontier because ${externalKind === "node-package" ? packageSha256 ? "its installed package digest differs from the host-authenticated summary" : "its authenticated installed bytes are unavailable" : "the source-bound platform evidence does not cover this exact pinned action"}.`
            : `External dependency '${imported.specifier}' has no authenticated semantic effects summary.`;
          // The package node is the semantic-effects frontier. Every importer
          // still has its own exact dependency edge, but duplicating this gap
          // by caller would incorrectly turn one package attestation into one
          // closure task per file. `sourcePaths` is deterministic, so the
          // retained first importer supplies a stable source witness when the
          // installed package bytes are unavailable.
          if (!externalSemanticFrontiers.has(externalId)) {
            externalSemanticFrontiers.add(externalId);
            addUncertainty(uncertainties, "analysis-incomplete", true, externalId, path, reason, "source-inspection");
          }
        }
      } else {
        // A workspace-package import is causal even when tsconfig/package
        // exports do not resolve it to one source file. Preserve the package
        // export -> importing file edge so on-demand symbol refinement can
        // inspect that exact consumer instead of every file in the package.
        const producer = importPackages
          .filter(({ name }) => imported.specifier === name || imported.specifier.startsWith(`${name}/`))
          .sort((left, right) => right.name.length - left.name.length)[0];
        if (producer) addEdge(edges, "depends-on", producer.id, fileId, path, "static", imported.importedNames);
      }
    }
    for (const reference of observation.resources) {
      const binding = authorityBindings.find((binding) => authorityBindingMatches(binding, reference, path));
      const attestedAuthority = binding?.authority;
      // Source/contract ownership does not identify a deployed instance.
      // Even a directly imported client can target different environments.
      const authority = reference.authority ?? attestedAuthority ?? null;
      const logicalName = binding?.canonicalName ?? reference.name;
      const authorityScope = authority ? undefined : unresolvedEndpointAuthorityScope(reference, path);
      const resourceName = authority ? `${authority}|${logicalName}` : `unknown:${reference.name}@${path}`;
      const resourceId = addNode(nodes, reference.kind, resourceName, null, [path], undefined, undefined, authority, authorityScope);
      resourceIdentities.set(resourceId, { id: resourceId, kind: reference.kind, name: logicalName, authority });
      const sourceId = reference.sourceSymbol
        ? symbolIds.get(reference.sourceSymbol) ?? fileId
        : fileId;
      const accesses = reference.access ? [reference.access] : undefined;
      if (reference.direction === "produce") addEdge(edges, reference.edge, sourceId, resourceId, path, "static", undefined, undefined, accesses);
      else addEdge(edges, reference.edge, resourceId, sourceId, path, "static", undefined, undefined, accesses);
      if (!authority) {
        const reason = `${reference.kind} '${reference.name}' has no source-grounded authority, so Resolve refuses to merge it with same-named resources.`;
        // A protocol port family has one unknown transport/deployment identity,
        // not one per request, response, and error direction. All ports retain
        // their independent nodes and directional edges; only their shared
        // authority proof is deduplicated.
        const alreadyScoped = authorityScope && [...uncertainties.values()].some((gap) => gap.kind === "resource-authority" && gap.authorityScope === authorityScope);
        if (!alreadyScoped) addUncertainty(uncertainties, "resource-authority", true, resourceId, path, reason, "topology-registry", undefined, undefined, authorityScope);
      }
    }
    for (const boundary of observation.dynamicBoundaries) addUncertainty(uncertainties, "dynamic-resource", true, fileId, path, `${boundary.reason} Static reachability cannot enumerate every peer.`, "runtime-trace", boundary.sourceSymbol, boundary.propagation);
  }

  for (const pack of packs) for (const overlap of pack.resourceOverlaps?.([...resourceIdentities.values()]) ?? []) {
    const left = resourceIdentities.get(overlap.left), right = resourceIdentities.get(overlap.right);
    if (!left || !right || !left.authority || left.authority !== right.authority || left.kind !== right.kind) {
      throw new Error(`Topology pack '${pack.id}' returned an overlap outside one known resource authority.`);
    }
    if (left.id === right.id) continue;
    addEdge(edges, "overlaps", left.id, right.id, nodes.get(left.id)!.evidencePaths[0]!, "static");
    addEdge(edges, "overlaps", right.id, left.id, nodes.get(right.id)!.evidencePaths[0]!, "static");
  }

  // Unclassified bytes are inert only while no analyzed source names them.
  // Once an import resolves to such a file it is part of the executable/data
  // closure and needs a capability pack; otherwise a prompt, query, template,
  // or generated input could silently disappear from blast radius.
  const fileIdsByPath = new Map([...nodes.values()].filter(node => node.kind === "file").map(node => [node.name, node.id]));
  const importedFileIds = new Set([...edges.values()].filter(edge => edge.kind === "imports").map(edge => edge.from));
  for (const receipt of receipts.filter(({ disposition, reason }) => disposition === "unsupported" && reason?.startsWith("Tracked inert artifact"))) {
    const fileId = fileIdsByPath.get(receipt.path);
    if (fileId && importedFileIds.has(fileId)) addUncertainty(uncertainties, "analysis-incomplete", true, fileId, receipt.path, "An analyzed source imports this unclassified artifact, but no capability pack proves its runtime semantics or consumers.", "source-inspection");
  }

  await reportRuntimeOperationProgress("graph:symbol-links");
  await linkSymbolReferences(nodes, edges, uncertainties, observations, packages, closedWorld, true);

  for (const ignored of await ignoredRuntimePaths(root)) addUncertainty(uncertainties, "analysis-incomplete", false, null, ignored, "An ignored artifact exists in the execution-mounted workspace but is outside the source inventory; global topology remains open until execution closure accounts for it.", "source-inspection");

  await mergeRegistry(root, sourceKey, nodes, edges, uncertainties, closedWorld, attestation, attestationTrust);
  return {
    schemaVersion: 5, sourceKey, contextKey, packages,
    nodes: [...nodes.values()].sort(byId), edges: [...edges.values()].sort(byId), uncertainties: [...uncertainties.values()].sort(byId), fileReceipts: receipts, closedWorldNodeIds: [...closedWorld].sort(),
    typeDependencies: typeDependencies.sort((left, right) => `${left.fromPath}\0${left.specifier}\0${left.resolutionMode ?? "default"}`.localeCompare(`${right.fromPath}\0${right.specifier}\0${right.resolutionMode ?? "default"}`)),
  };
}

export function impactedOwners(graph: NerveGraph): string[] {
  return [...new Set(graph.nodes.filter(({ id, owner }) => owner && graph.impactedNodeIds.includes(id)).map(({ owner }) => owner!))].sort();
}

export function nerveImpactSurfaces(graph: NerveGraph): NerveImpactSurface[] {
  const roots = new Set(graph.rootNodeIds), upstream = new Set(graph.upstreamNodeIds), downstream = new Set(graph.downstreamNodeIds);
  const rootOwners = new Set(graph.nodes.filter(({ id }) => roots.has(id)).flatMap(({ owner }) => owner ? [owner] : []));
  const rootAdjacent = new Set(graph.edges.filter(({ from, to }) => roots.has(from) || roots.has(to)).flatMap(({ from, to }) => [from, to]));
  const surfaces: NerveImpactSurface[] = [];
  for (const node of graph.nodes) {
    if (node.kind === "package" && node.owner) {
      const relation = roots.has(node.id) || rootOwners.has(node.owner) ? "owner" : downstream.has(node.id) ? "transitive-consumer" : "transitive-producer";
      const manifestPath = node.evidencePaths.find(isTopologyManifestPath) ?? node.evidencePaths[0];
      if (manifestPath) surfaces.push({ adapter: topologyAdapterForManifest(manifestPath), owner: node.owner, manifestPath, relation, nodeId: node.id });
    } else if (["database", "cache", "queue", "endpoint", "external-system"].includes(node.kind) && (downstream.has(node.id) || rootAdjacent.has(node.id))) {
      const evidencePath = node.evidencePaths[0];
      if (evidencePath) surfaces.push({ adapter: node.kind, owner: node.owner ?? node.name, manifestPath: evidencePath, relation: "shared-resource", nodeId: node.id });
    }
  }
  return surfaces.sort((left, right) => `${left.relation}:${left.owner}`.localeCompare(`${right.relation}:${right.owner}`));
}

/** The reach plan the Nerve graph emits per changed site: the entry routes that execute it, the resources its reaching
 * path reads or writes, and the reaching-path witnesses. Impact analysis names what a change touches; a reach site adds
 * the preconditions to reach it — which entry point(s) run the changed code, and what state (which resources) the path
 * to it reads or writes and so must exist first. It is the structural base a downstream input generator drives
 * multi-step setup from (create the resource, then exercise the changed line); the value-level guards on the path
 * (role, existence, field bounds) are read from source by that consumer, not present in the graph. */
export interface NerveReachSite {
  targetNodeId: string;
  location: NerveNode["location"] | null;
  /** Entry points (routes/services) a change at this site executes through: where a request reaches it. */
  entryRoutes: Array<{ nodeId: string; name: string; evidencePath: string | null }>;
  /** Resources the reaching path reads or writes: the state that must be seeded or created to reach the site. */
  dataDependencies: Array<{ nodeId: string; kind: NerveNodeKind; name: string; access: "reads" | "writes" | "reads-writes" }>;
  /** Reaching-path witnesses from an entry point to the site, as upstream cuts already compute them. */
  reachingPaths: Array<{ nodeIds: string[]; edgeIds: string[]; evidencePaths: string[] }>;
}

/** Projects the graph's upstream cuts, endpoint nodes and resource edges into a reach site per changed root. Pure; no
 * new traversal — it reads the cuts `project` already built and the read/write edges already in the graph. */
export function deriveNerveReachPlan(graph: NerveGraph): NerveReachSite[] {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const endpointKinds = new Set<NerveNodeKind>(["endpoint", "service"]);
  const resourceKinds = new Set<NerveNodeKind>(["database", "cache", "queue", "filesystem"]);
  const upstream = new Set(graph.upstreamNodeIds);
  const roots = graph.priorityRootNodeIds.length ? graph.priorityRootNodeIds : graph.rootNodeIds;
  const sites: NerveReachSite[] = [];
  for (const rootId of roots) {
    const root = nodes.get(rootId);
    if (!root) continue;
    const upstreamCuts = graph.cuts.filter((cut) => cut.targetNodeId === rootId && cut.direction !== "downstream");
    const pathNodeIds = new Set(upstreamCuts.flatMap((cut) => cut.nodeIds));
    const entries = new Map<string, { nodeId: string; name: string; evidencePath: string | null }>();
    for (const node of graph.nodes) {
      if (!endpointKinds.has(node.kind) || !(pathNodeIds.has(node.id) || upstream.has(node.id))) continue;
      entries.set(node.id, { nodeId: node.id, name: node.name, evidencePath: node.evidencePaths[0] ?? null });
    }
    // Resources a node on the reaching path (or the site itself) reads or writes: what must exist to reach the site.
    const onPath = new Set<string>([rootId, ...pathNodeIds]);
    const deps = new Map<string, { nodeId: string; kind: NerveNodeKind; name: string; reads: boolean; writes: boolean }>();
    for (const edge of graph.edges) {
      if (edge.kind !== "reads" && edge.kind !== "writes") continue;
      const toResource = resourceKinds.has(nodes.get(edge.to)?.kind as NerveNodeKind);
      const fromResource = resourceKinds.has(nodes.get(edge.from)?.kind as NerveNodeKind);
      const resourceId = toResource ? edge.to : fromResource ? edge.from : null;
      if (!resourceId) continue;
      const codeId = resourceId === edge.to ? edge.from : edge.to;
      if (!onPath.has(codeId)) continue;
      const resource = nodes.get(resourceId)!;
      const prior = deps.get(resourceId) ?? { nodeId: resourceId, kind: resource.kind, name: resource.name, reads: false, writes: false };
      prior.reads ||= edge.kind === "reads"; prior.writes ||= edge.kind === "writes"; deps.set(resourceId, prior);
    }
    sites.push({ targetNodeId: rootId, location: root.location ?? null,
      entryRoutes: [...entries.values()].sort((left, right) => left.name.localeCompare(right.name)),
      dataDependencies: [...deps.values()].map((dep) => ({ nodeId: dep.nodeId, kind: dep.kind, name: dep.name, access: (dep.reads && dep.writes ? "reads-writes" : dep.writes ? "writes" : "reads") as "reads" | "writes" | "reads-writes" }))
        .sort((left, right) => left.name.localeCompare(right.name)),
      reachingPaths: upstreamCuts.map((cut) => ({ nodeIds: cut.nodeIds, edgeIds: cut.edgeIds, evidencePaths: cut.evidencePaths })) });
  }
  return sites;
}

function protocolPolicyContext(policies: readonly ProtocolResourcePolicy[], sourceKey: string): string {
  if (policies.some((policy) => policy.sourceKey !== sourceKey)) throw new Error("Protocol resource policy belongs to another source universe.");
  return sha256(JSON.stringify(policies.map((policy) => policy.hmacSha256).sort()));
}
function protocolPolicyResources(path: string, body: string, policies: readonly ProtocolResourcePolicy[]): TopologySourceObservation["resources"] {
  const sourceSha256 = sha256(body), resources: TopologySourceObservation["resources"] = [];
  for (const policy of policies) {
    const source = policy.source;
    if (source.path !== path || source.sourceSha256 !== sourceSha256 || source.endOffset > body.length) continue;
    const segment = body.slice(source.startOffset, source.endOffset);
    // A signed policy supplies resource semantics, while this extractor proves
    // only the claimed Node socket operation occurs in that exact byte range.
    if (!/\bnew\s+Socket\s*\(/u.test(segment) || !/\b[A-Za-z_$][\w$]*\.connect\s*\(/u.test(segment)) continue;
    const startLine = body.slice(0, source.startOffset).split("\n").length, endLine = body.slice(0, source.endOffset).split("\n").length;
    resources.push({ kind: policy.resource.kind, name: policy.resource.name, authority: policy.resource.authority, direction: policy.resource.direction, edge: policy.resource.edge,
      access: { sourcePath: path, sourceSha256, offsetUnit: "utf16", startOffset: source.startOffset, endOffset: source.endOffset, startLine, endLine, receiver: { text: "Socket", startOffset: source.startOffset, endOffset: source.endOffset }, operation: source.operation } });
  }
  return resources;
}

async function attachSymbolOverlay(root: string, nodes: Map<string, NerveNode>, edges: Map<string, NerveEdge>, uncertainties: Map<string, NerveUncertainty>, receipts: NerveFileReceipt[], packages: PackageRecord[], packs: readonly TopologyCapabilityPack[], rootAnchors: readonly NerveRootAnchor[], cacheDirectory?: string, resourceRoots: readonly string[] = [], typeDependencies: readonly NerveTypeDependency[] = [], sourceContracts: readonly SourceContractCandidate[] = [], closedWorld: ReadonlySet<string> = new Set(), envelopePaths: readonly string[] = [], requestedPaths: readonly string[] = [], authorityBindings: readonly NerveAuthorityBinding[] = [], protocolPolicies: readonly ProtocolResourcePolicy[] = []): Promise<SourceContractCandidate[]> {
  const fileEnvelope = !rootAnchors.length && !resourceRoots.length;
  const anchoredPaths = new Set(rootAnchors.filter(anchor => anchor.symbol !== "*").map(anchor => cleanPath(anchor.path)));
  const wholeFileRoots = new Set(resourceRoots.length ? [] : [...requestedPaths.map(cleanPath).filter(path => !anchoredPaths.has(path)), ...rootAnchors.filter(anchor => anchor.symbol === "*").map(anchor => cleanPath(anchor.path))]);
  // A symbol adapter is admitted explicitly per language. Adding a parser must
  // also add it here; otherwise a valid root anchor quietly falls back to the
  // whole file/repository cone before extraction ever runs.
  const symbolOverlayExtensions = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".py"]), sourcePaths = new Set(receipts.map(({ path }) => path));
  // Eligibility is the complete inventory. A file-envelope walk cannot decide
  // whether a later symbol wave may discover a new workspace-package consumer.
  const eligible = new Map(receipts.filter(({ path, disposition }) => disposition === "analyzed" && symbolOverlayExtensions.has(extname(path).toLowerCase())).map((receipt) => [receipt.path, receipt]));
  const strings = createSourceStringResolver(root, [...sourcePaths, ...packages.map(pkg => pkg.manifestPath)]);
  const contractDiscovery = createRpcSourceContractDiscovery(root, [...sourcePaths, ...packages.map(pkg => pkg.manifestPath)]);
  const discoveredContracts: SourceContractCandidate[] = [];
  const observations = new Map<string, TopologySourceObservation>();
  const fileNodes = new Map([...nodes.values()].filter(({ kind }) => kind === "file").map((node) => [node.name, node]));
  const importers = new Map<string, Array<Pick<NerveEdge, "from" | "to" | "importedNames">>>();
  for (const edge of edges.values()) if (["imports", "depends-on"].includes(edge.kind) && nodes.get(edge.to)?.kind === "file") {
    const outgoing = importers.get(edge.from) ?? [];
    outgoing.push(edge); importers.set(edge.from, outgoing);
  }
  // A type import does not execute its module, but a typed injected receiver
  // may invoke a method on that contract. Use it only to select source for
  // inspection; linkSymbolReferences must still find an actual value/call use.
  // Never add these candidates as runtime loading or causal graph edges.
  for (const dependency of typeDependencies) for (const path of dependency.candidates) {
    const from = fileNodes.get(path)?.id, to = fileNodes.get(dependency.fromPath)?.id;
    if (!from || !to) continue;
    const items = importers.get(from) ?? [];
    items.push({ from, to, importedNames: dependency.importedNames }); importers.set(from, items);
  }
  let shardCache: NerveShardCache | undefined;
  if (cacheDirectory) try { shardCache = await NerveShardCache.open(cacheDirectory); } catch { /* cache is optional; rebuild source facts */ }
  const parsed = new Set<string>();
  const typeBarrels = new Set(typeDependencies.flatMap(dependency => dependency.candidates));
  const parseWave = async (paths: readonly string[]): Promise<void> => {
    checkRuntimeOperationCancellation();
    await reportRuntimeOperationProgress(`graph:symbol-wave:${parsed.size}`);
    const selected = [...new Set(paths)].sort().flatMap((path) => { const receipt = eligible.get(path); return receipt && !parsed.has(path) ? [receipt] : []; });
    // Interpreter AST parsers have a much larger resident set than in-process
    // ECMAScript parsing. Bound concurrent Python work on mixed repositories.
    const batchSize = selected.some(({ path }) => extname(path).toLowerCase() === ".py") ? 4 : 32;
    for (let index = 0; index < selected.length; index += batchSize) await Promise.all(selected.slice(index, index + batchSize).map(async ({ path, sha256: bodyDigest }) => {
      parsed.add(path);
      let body: string;
      try { body = await readFile(join(root, path), "utf8"); }
      catch (error) { const file = fileNodes.get(path); addUncertainty(uncertainties, "symbol-fallback", false, file?.id ?? null, path, `Symbol overlay could not read source: ${String(error)}. The file envelope remains authoritative.`, "source-inspection"); return; }
      const owner = ownerFor(path, packages), base = extractSourceTopology({ path, body, sourcePaths, owner, sourceStrings: await strings.resolve(path, body) }, packs);
      const python = extname(path).toLowerCase() === ".py";
      let pythonFacts: Awaited<ReturnType<typeof extractPythonSymbolFacts>> | null = null;
      if (python) {
        try {
          const source = Buffer.from(body);
          if (sha256(source) !== bodyDigest) throw new Error("Python source bytes differ from the pinned inventory");
          pythonFacts = await extractPythonSymbolFacts(source);
        }
        catch (error) {
          addUncertainty(uncertainties, "analysis-incomplete", true, fileNodes.get(path)?.id ?? null, path, `Python source symbol parsing failed: ${String(error)}. The file envelope remains authoritative.`, "source-inspection");
        }
      }
      const facts = python ? pythonFacts ?? { analysisGaps: [], symbols: [], localSymbolReferences: [], importedSymbolReferences: [] } : await cachedSymbolFacts(path, body, bodyDigest ?? sha256(body), shardCache);
      const observation: TopologySourceObservation = { ...base, ...facts, resources: [...base.resources, ...protocolPolicyResources(path, body, protocolPolicies)].map(reference => {
        const binding = authorityBindings.find(item => authorityBindingMatches(item, reference, path));
        return binding ? { ...reference, name: binding.canonicalName ?? reference.name, authority: reference.authority ?? binding.authority } : reference;
      }) };
      observations.set(path, observation);
      const fileId = fileNodes.get(path)?.id ?? addNode(nodes, "file", path, owner, [path]);
      for (const reason of facts.analysisGaps) addUncertainty(uncertainties, "symbol-fallback", false, fileId, path, `${reason} The conservative file/component envelope remains authoritative.`, "source-inspection");
      for (const symbol of facts.symbols) {
        const symbolId = addNode(nodes, "symbol", `${path}#${symbol.name}`, owner, [path], undefined, { path, symbol: symbol.name, exportedName: facts.analysisGaps.length ? null : symbol.exportedName, startLine: symbol.startLine, endLine: symbol.endLine });
        addEdge(edges, "declares", fileId, symbolId, path, "static"); addEdge(edges, "contained-by", symbolId, fileId, path, "static");
      }
      if (pythonFacts) {
        // Only a complete AST inventory can replace the coarse Python scanner
        // reason. Unknown calls, dynamic dispatch and parser failure stay open.
        const coarseReasons = new Set(base.dynamicBoundaries.map(({ reason }) => reason));
        const preciseReasons = new Set(pythonFacts.dynamicBoundaries.map(({ reason }) => reason));
        const covered = [...coarseReasons].every((reason) => preciseReasons.has(reason));
        // The lexical scanner sees a variable argument but cannot prove the
        // finite loop domain. A complete AST pass may replace that one coarse
        // reflection alarm only when it has no unresolved reflection site.
        // The pinned file receipt and AST site coordinates remain the witness;
        // descriptor effects still appear as separate blocking boundaries.
        const reflectionReason = "Python reflection selects a callable or boundary dynamically.";
        if (coarseReasons.has(reflectionReason) && pythonFacts.finiteReflectionSites.length && !preciseReasons.has(reflectionReason)) for (const [id, gap] of uncertainties) if (gap.kind === "dynamic-resource" && gap.nodeId === fileId && gap.evidencePath === path && gap.reason === `${reflectionReason} Static reachability cannot enumerate every peer.`) uncertainties.delete(id);
        // File-envelope queries keep their original whole-file uncertainty.
        // An exact symbol anchor may replace it only when every coarse reason
        // has an AST witness. Additional AST uncertainties are never dropped.
        if (covered && rootAnchors.length && !wholeFileRoots.has(path)) for (const [id, gap] of uncertainties) if (gap.kind === "dynamic-resource" && gap.nodeId === fileId && gap.evidencePath === path && coarseReasons.has(gap.reason.replace(/ Static reachability cannot enumerate every peer\.$/u, ""))) uncertainties.delete(id);
        const symbols = new Map([...nodes.values()].filter((node) => node.kind === "symbol" && node.location?.path === path).map((node) => [node.location!.symbol, node]));
        for (const boundary of pythonFacts.dynamicBoundaries) addUncertainty(uncertainties, "dynamic-resource", true, boundary.sourceSymbol ? symbols.get(boundary.sourceSymbol)?.id ?? fileId : fileId, path, `${boundary.reason} Static reachability cannot enumerate every peer.`, "runtime-trace", boundary.sourceSymbol);
      }
      if (!fileEnvelope || wholeFileRoots.has(path)) {
        rewireSymbolOwnedResources(path, fileId, observation.resources, nodes, edges);
        rewireSymbolOwnedDynamicGaps(path, fileId, observation.dynamicBoundaries, nodes, uncertainties);
      }
    }));
  };
  try {
    const statePeers = new Set([...edges.values()].filter(edge => resourceRoots.includes(edge.from) || resourceRoots.includes(edge.to)).flatMap(edge => [edge.from, edge.to]));
    await parseWave([...(fileEnvelope ? envelopePaths : []), ...wholeFileRoots, ...rootAnchors.map(({ path }) => cleanPath(path)), ...sourceContracts.flatMap(candidate => [candidate.caller.path, candidate.target.path]), ...[...statePeers].flatMap(id => {
      const node = nodes.get(id); return node?.kind === "file" ? [node.name] : [];
    })]);
    attachSourceContractCandidates(nodes, edges, uncertainties, sourceContracts, fileEnvelope);
    // Each nonterminal wave consumes previously unparsed inventory entries.
    // Stop at a fixed point; a depth cap would silently omit deeper consumers.
    while (true) {
      await linkSymbolReferences(nodes, edges, uncertainties, observations, packages, closedWorld, fileEnvelope);
      const rootSymbols = [...resourceRoots, ...[...nodes.values()].filter(node => node.kind === "symbol" && node.location && wholeFileRoots.has(node.location.path)).map(node => node.id), ...rootAnchors.filter(anchor => anchor.symbol !== "*").flatMap(({ path, symbol }) => {
        const candidates = [...nodes.values()].filter((node) => node.kind === "symbol" && node.location?.path === cleanPath(path));
        const exact = candidates.filter((node) => node.location?.symbol === symbol);
        const exported = exact.length ? [] : candidates.filter((node) => node.location?.exportedName === symbol);
        // Export aliases are exact source-AST identities, never inferred names.
        // An ambiguous alias remains a file-envelope fallback at root admission.
        if (exported.length > 1) return [];
        return exact.length ? exact.map(({ id }) => id) : exported.length ? exported.map(({ id }) => id) : candidates.filter((node) => node.location?.symbol.endsWith(`.${symbol}`)).map(({ id }) => id);
      })];
      const causalEdges = [...edges.values()].filter(({ kind }) => !["owns", "depends-on", "imports", "declares", "contained-by"].includes(kind));
      // Resource peers are another source-refinement frontier, not terminal
      // files. Stop at their unrefined file envelope, parse its callable owners,
      // and continue through those exact owners on the next wave. Otherwise a
      // response consumer's named importers silently disappear from the cone.
      const downstreamNodes = new Set([...rootSymbols, ...causalEnvelopeClosure(rootSymbols, causalEdges, nodes, false)]);
      const reachable = new Set([...downstreamNodes, ...causalEnvelopeClosure(rootSymbols, causalEdges, nodes, true)]);
      // Inspect retained callback bodies before their imported callees can
      // contribute possible effects. This is a refinement frontier only: it
      // must not turn registration into an executed-call edge in the graph.
      let callbackAdded = true;
      while (callbackAdded) {
        callbackAdded = false;
        for (const edge of causalEdges) if (edge.kind === "references" && reachable.has(edge.to)
          && edge.referenceSites?.some(site => site.use === "callback-argument") && !reachable.has(edge.from)) {
          reachable.add(edge.from); callbackAdded = true;
        }
      }
      // Upstream premises must not fan out to all of their unrelated callers.
      const producerCoordinates = [...downstreamNodes].flatMap((id) => {
        const symbol = nodes.get(id);
        if (symbol?.kind !== "symbol" || !symbol.location?.exportedName) return [];
        const fileId = fileNodes.get(symbol.location.path)?.id;
        const packageId = packages.find(({ owner }) => owner === symbol.owner)?.id;
        return [{ name: symbol.location.exportedName, sources: new Set([fileId, packageId].filter((value): value is string => Boolean(value))) }];
      });
      const next = new Set<string>();
      for (const id of reachable) {
        const peer = nodes.get(id);
        if (peer?.kind === "file" && !parsed.has(peer.name) && eligible.has(peer.name)) next.add(peer.name);
      }
      // A named static boundary can establish that another source file is a
      // peer without establishing which of that file's callables executed.
      // Parse that file in the next refinement wave so its resource ownership
      // and exact imports can be recovered, but do not traverse its imports
      // merely from this boundary edge. This keeps an RPC/queue/endpoint peer
      // visible without turning a shared client or router file into a
      // package-wide sibling expansion.
      for (const edge of causalEdges) {
        if (edge.evidence !== "static") continue;
        const from = nodes.get(edge.from), to = nodes.get(edge.to);
        const boundary = from && ["database", "cache", "queue", "endpoint", "external-system"].includes(from.kind) ? from
          : to && ["database", "cache", "queue", "endpoint", "external-system"].includes(to.kind) ? to : null;
        const peer = from?.kind === "file" ? from
          : to?.kind === "file" ? to
          : from?.location ? fileNodes.get(from.location.path) ?? null
          : to?.location ? fileNodes.get(to.location.path) ?? null : null;
        if (boundary && peer && reachable.has(boundary.id) && !parsed.has(peer.name) && eligible.has(peer.name)) next.add(peer.name);
      }
      for (const coordinate of producerCoordinates) for (const source of coordinate.sources) for (const edge of importers.get(source) ?? []) {
        const target = nodes.get(edge.to);
        if (!coordinate.sources.has(edge.from) || target?.kind !== "file" || parsed.has(target.name) || !eligible.has(target.name)) continue;
        if (!edge.importedNames?.length || edge.importedNames.includes("*") || edge.importedNames.some((name) => name === coordinate.name || coordinate.name.startsWith(`${name}.`))) next.add(target.name);
      }
      // Parse an upstream file only when a symbol already in the live cone
      // actually references one of its imported bindings. Walking every import
      // of every parsed consumer turns refinement back into a whole-program
      // traversal (and makes an unrelated helper look causal). Package-level
      // imports remain conservative package envelopes until an export adapter
      // can identify their source file.
      for (const id of reachable) {
        const consumer = nodes.get(id);
        if (consumer?.kind !== "symbol" || !consumer.location) continue;
        const observation = observations.get(consumer.location.path);
        if (!observation) continue;
        for (const reference of observation.importedSymbolReferences.filter(({ from }) => from === consumer.location!.symbol)) {
          const imported = observation.imports.find(({ specifier }) => specifier === reference.specifier);
          const typeDependency = imported?.phase === "type"
            ? typeDependencies.find(dependency => dependency.fromPath === consumer.location!.path && dependency.specifier === reference.specifier)
            : undefined;
          const candidates = typeDependency?.candidates.length ? typeDependency.candidates : imported?.candidates ?? [];
          if (candidates.length !== 1) continue;
          const producerPath = candidates[0]!;
          if (!parsed.has(producerPath) && eligible.has(producerPath)) next.add(producerPath);
        }
      }
      for (const [barrelPath, observation] of observations) {
        if (!typeBarrels.has(barrelPath)) continue;
        for (const exported of observation.imports) {
          if (!exported.importedNames?.includes("*") || exported.candidates.length !== 1) continue;
          const target = exported.candidates[0]!;
          if (!eligible.has(target)) continue;
          typeBarrels.add(target);
          if (!parsed.has(target)) next.add(target);
        }
      }
      if (!next.size) break;
      await parseWave([...next]);
    }
    const candidates = await contractDiscovery.discover([...observations.keys()]);
    await parseWave(candidates.flatMap(candidate => [candidate.caller.path, candidate.target.path]));
    attachSourceContractCandidates(nodes, edges, uncertainties, candidates, fileEnvelope);
    discoveredContracts.push(...candidates);
    await linkSymbolReferences(nodes, edges, uncertainties, observations, packages, closedWorld, fileEnvelope);
    await resolveOwnedGeneratedCallGaps(nodes, edges, uncertainties, observations, contractDiscovery);
    return discoveredContracts;
  } finally { await contractDiscovery.dispose(); shardCache?.prune(); shardCache?.close(); }
}

/** Filename hints cannot turn an inspected local function into a remote service.
 * Discharge only the hint after every call contributing to that same gap has
 * one concrete source body and a retained direct-call edge. The callee's real
 * transport effects and unresolved dependencies remain in the graph. */
async function resolveOwnedGeneratedCallGaps(nodes: Map<string, NerveNode>, edges: Map<string, NerveEdge>, uncertainties: Map<string, NerveUncertainty>, observations: ReadonlyMap<string, TopologySourceObservation>, discovery: ReturnType<typeof createRpcSourceContractDiscovery>): Promise<void> {
  const symbols = new Map([...nodes.values()].filter(node => node.location).map(node => [`${node.location!.path}\0${node.location!.symbol}`, node]));
  const directCalls = new Set([...edges.values()].filter(edge => edge.kind === "references" && edge.referenceSites?.some(site => site.use === "direct-call")).map(edge => `${edge.from}\0${edge.to}`));
  for (const [id, gap] of uncertainties) {
    if (gap.kind !== "dynamic-resource" || !gap.sourceSymbol || !gap.reason.startsWith("A generated client call requires an explicit contract/topology adapter")) continue;
    const observation = observations.get(gap.evidencePath);
    const hints = observation?.dynamicBoundaries.filter(item => item.sourceSymbol === gap.sourceSymbol && gap.reason.startsWith(item.reason)) ?? [];
    if (!hints.length) continue;
    let resolved = true;
    const evidence = new Set<string>();
    for (const hint of hints) {
      const call = hint.importedCall;
      if (!call || call.imported === "*") { resolved = false; break; }
      const target = await discovery.resolveImportedCallable(gap.evidencePath, call.specifier, call.imported);
      if (!target || !observations.has(target.path) || observations.get(target.path)!.analysisGaps.length) { resolved = false; break; }
      const callee = symbols.get(`${target.path}\0${target.symbol}`);
      const caller = symbols.get(`${gap.evidencePath}\0${gap.sourceSymbol}`);
      if (!callee || !caller || !directCalls.has(`${callee.id}\0${caller.id}`)) { resolved = false; break; }
      for (const path of target.evidence) evidence.add(path);
    }
    if (!resolved) continue;
    // Retain package/export/compiler mapping witnesses with the exact caller.
    // Only the filename-derived hint is removed; transport gaps remain.
    const caller = symbols.get(`${gap.evidencePath}\0${gap.sourceSymbol}`)!;
    caller.evidencePaths = [...new Set([...caller.evidencePaths, ...evidence])].sort();
    uncertainties.delete(id);
  }
}

function attachSourceContractCandidates(nodes: Map<string, NerveNode>, edges: Map<string, NerveEdge>, uncertainties: Map<string, NerveUncertainty>, candidates: readonly SourceContractCandidate[], fileEnvelope: boolean): void {
  const symbols = new Map([...nodes.values()].filter(node => node.kind === "symbol" && node.location).map(node => [`${node.location!.path}\0${node.location!.symbol}`, node]));
  for (const candidate of candidates) {
    const resolveCoordinate = (coordinate: SourceContractCandidate["caller"]) => {
      const node = symbols.get(`${coordinate.path}\0${coordinate.symbol}`);
      if (!node?.location || coordinate.startLine < node.location.startLine || coordinate.endLine > node.location.endLine) throw new Error(`Source contract ${candidate.id} has no exact inventoried callable for ${coordinate.path}#${coordinate.symbol}.`);
      if (!fileEnvelope) return node;
      const file = [...nodes.values()].find(item => item.kind === "file" && item.name === coordinate.path);
      if (!file) throw new Error(`Source contract ${candidate.id} has no inventoried file envelope.`);
      return file;
    };
    const caller = resolveCoordinate(candidate.caller), target = resolveCoordinate(candidate.target);
    // Both directions matter: changed requests may affect the handler's writes;
    // changed responses/errors may affect its caller. These are deliberately
    // possible dispatches, not verified transport or runtime observations.
    addEdge(edges, "may-dispatch", caller.id, target.id, candidate.caller.path, "static");
    addEdge(edges, "may-return", target.id, caller.id, candidate.target.path, "static");
    for (const node of [caller, target]) addUncertainty(uncertainties, "analysis-incomplete", true, node.id, node.location?.path ?? node.name,
      `Source contract ${candidate.id} expands possible impact only: ${candidate.unresolved.join(" and ")} remain unverified, including the service initialization path.`, "runtime-trace");
  }
}

/** The full index is deliberately file-envelope sized. Once the bounded symbol
 * overlay exists, move AST-owned resource edges from the file to their exact
 * callable without changing the resource identity or losing conservative
 * unowned edges. */
function rewireSymbolOwnedResources(path: string, fileId: string, resources: Readonly<TopologySourceObservation["resources"]>, nodes: Map<string, NerveNode>, edges: Map<string, NerveEdge>, index?: { symbols: Map<string, NerveNode>; candidates: NerveEdge[] }): void {
  if (!resources.length) return;
  const symbols = index?.symbols ?? new Map([...nodes.values()].filter((node) => node.kind === "symbol" && node.location?.path === path).map((node) => [node.location!.symbol, node]));
  const candidates = index?.candidates ?? [...edges.values()].filter((edge) => edge.evidencePath === path && (edge.from === fileId || edge.to === fileId));
  for (const edge of candidates) {
    const producing = edge.from === fileId, resourceId = producing ? edge.to : edge.from, resource = nodes.get(resourceId);
    if (!resource) continue;
    const references = resources.filter((reference) => reference.edge === edge.kind && reference.kind === resource.kind
      && reference.direction === (producing ? "produce" : "consume") && resourceNameMatches(resource.name, reference.name, path)
      && (!reference.authority || reference.authority === resource.authority)
      // A range-less reference (for example SQL) still needs its conservative
      // file owner. Located ORM calls cannot discharge that separate evidence.
      && (!edge.resourceAccesses?.length || (!reference.access
        ? (reference.authority ?? null) === (resource.authority ?? null)
        : Boolean(edge.resourceAccesses.some(access =>
        access.sourceSha256 === reference.access!.sourceSha256 && access.startOffset === reference.access!.startOffset
        && access.endOffset === reference.access!.endOffset && access.operation === reference.access!.operation)))));
    if (!references.length) continue;
    // Expand every owner before removing the shared file edge. Deleting it
    // while visiting the first reference silently dropped later callables.
    if (references.every(({ sourceSymbol }) => sourceSymbol && symbols.has(sourceSymbol))) edges.delete(edge.id);
    for (const { sourceSymbol, access } of references) {
      const symbol = sourceSymbol ? symbols.get(sourceSymbol) : undefined;
      if (!symbol) continue;
      if (producing) addEdge(edges, edge.kind, symbol.id, resourceId, path, edge.evidence, undefined, undefined, access ? [access] : undefined);
      else addEdge(edges, edge.kind, resourceId, symbol.id, path, edge.evidence, undefined, undefined, access ? [access] : undefined);
    }
  }
}

function rewireSymbolOwnedDynamicGaps(path: string, fileId: string, boundaries: Readonly<TopologySourceObservation["dynamicBoundaries"]>, nodes: Map<string, NerveNode>, uncertainties: Map<string, NerveUncertainty>): void {
  const owners = new Set([...boundaries.map(item => item.sourceSymbol), ...[...uncertainties.values()].filter(gap => gap.kind === "dynamic-resource" && gap.nodeId === fileId && gap.evidencePath === path).map(gap => gap.sourceSymbol)].filter((owner): owner is string => Boolean(owner)));
  for (const owner of owners) {
    const symbol = [...nodes.values()].find((node) => node.kind === "symbol" && node.location?.path === path && node.location.symbol === owner);
    if (!symbol) continue;
    const matches = [...uncertainties.values()].filter((gap) => gap.kind === "dynamic-resource" && gap.nodeId === fileId && gap.evidencePath === path && gap.sourceSymbol === owner);
    for (const gap of matches) {
      uncertainties.delete(gap.id);
      addUncertainty(uncertainties, gap.kind, gap.blocking, symbol.id, gap.evidencePath, gap.reason, gap.closure, gap.sourceSymbol, gap.propagation);
    }
  }
}

function resourceNameMatches(actual: string, logical: string, path: string): boolean {
  return actual === logical || actual.endsWith(`|${logical}`) || actual === `unknown:${logical}@${path}`;
}

async function cachedSymbolFacts(path: string, body: string, bodyDigest: string, cache?: NerveShardCache): Promise<Pick<TopologySourceObservation, "analysisGaps" | "symbols" | "localSymbolReferences" | "importedSymbolReferences">> {
  const extract = extractEcmaSymbolFacts;
  if (!cache) return extract(path, body);
  const analyzerDigest = sha256(`source-symbol-v4\0${await topologyAnalyzerDigest}\0${extractEcmaSymbolFacts.toString()}`), key = sha256(`${path}\0${bodyDigest}\0${analyzerDigest}`);
  const value = cache.read<{ schemaVersion?: unknown; key?: unknown; facts?: unknown }>("symbol", key);
  if (value?.schemaVersion === 2 && value.key === key && validSymbolFacts(value.facts)) return value.facts;
  const facts = extract(path, body);
  cache.write("symbol", key, { schemaVersion: 2, key, facts });
  return facts;
}
function validSymbolFacts(value: unknown): value is Pick<TopologySourceObservation, "analysisGaps" | "symbols" | "localSymbolReferences" | "importedSymbolReferences"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<TopologySourceObservation>;
  return Array.isArray(item.analysisGaps) && Array.isArray(item.symbols) && Array.isArray(item.localSymbolReferences) && Array.isArray(item.importedSymbolReferences);
}

async function linkSymbolReferences(nodes: Map<string, NerveNode>, edges: Map<string, NerveEdge>, uncertainties: Map<string, NerveUncertainty>, observations: ReadonlyMap<string, TopologySourceObservation>, packages: PackageRecord[], closedWorld: ReadonlySet<string>, fileEnvelope: boolean): Promise<void> {
  const symbols = [...nodes.values()].filter((node) => node.kind === "symbol" && node.location);
  const files = new Map([...nodes.values()].filter(node => node.kind === "file").map(node => [node.name, node]));
  const byLocal = new Map(symbols.map((node) => [`${node.location!.path}\0${node.location!.symbol}`, node]));
  const byPath = new Map<string, NerveNode[]>();
  const byOwner = new Map<string | null, NerveNode[]>();
  for (const symbol of symbols) {
    const entries = byPath.get(symbol.location!.path) ?? []; entries.push(symbol); byPath.set(symbol.location!.path, entries);
    const owned = byOwner.get(symbol.owner) ?? []; owned.push(symbol); byOwner.set(symbol.owner, owned);
  }
  const premisesByPackagePath = new Map<string, NerveNode[]>();
  for (const node of nodes.values()) if (node.kind === "external-system" && node.authority?.startsWith("package:")) {
    // Preserve startsWith semantics even for declared authorities containing
    // extra @ delimiters; indexing must not silently narrow existing matches.
    for (let delimiter = node.authority.indexOf("@"); delimiter !== -1; delimiter = node.authority.indexOf("@", delimiter + 1)) {
      const prefix = node.authority.slice(0, delimiter + 1);
      for (const path of node.evidencePaths) {
        const key = `${prefix}\0${path}`, entries = premisesByPackagePath.get(key) ?? [];
        entries.push(node); premisesByPackagePath.set(key, entries);
      }
    }
  }
  let sliceStarted = performance.now();
  for (const [path, observation] of observations) {
    if (performance.now() - sliceStarted >= 25) { await yieldToEventLoop(); checkRuntimeOperationCancellation(); sliceStarted = performance.now(); }
    for (const reference of observation.localSymbolReferences) {
      const producer = byLocal.get(`${path}\0${reference.to}`), consumer = byLocal.get(`${path}\0${reference.from}`);
      if (producer && consumer) addEdge(edges, "references", producer.id, consumer.id, path, "static", undefined, reference.sites);
    }
    for (const reference of observation.importedSymbolReferences) {
      const consumer = byLocal.get(`${path}\0${reference.from}`);
      if (!consumer) continue;
      const imported = observation.imports.find(({ specifier }) => specifier === reference.specifier);
      let candidates = imported?.candidates.length === 1 ? byPath.get(imported.candidates[0]!) ?? [] : [];
      if (!candidates.length && !reference.specifier.startsWith(".")) {
        const pkg = packages.filter(({ name }) => reference.specifier === name || reference.specifier.startsWith(`${name}/`)).sort((left, right) => right.name.length - left.name.length)[0];
        if (pkg) candidates = byOwner.get(pkg.owner) ?? [];
      }
      // A typed object implementation can name an interface member
      // (`Contract.method`). The declaration module exports `Contract`, not a
      // separate runtime symbol for every interface member, so retain that
      // exact declaration anchor without widening to sibling exports.
      // A class member that has its own symbol (`Service.find`) is that symbol; its
      // class also matches as an anchor and must not make the member ambiguous.
      const exact = candidates.filter(({ location }) => location?.exportedName === reference.imported
        || (reference.imported !== "default" && location?.symbol === reference.imported));
      const targets = exact.length ? exact
        : candidates.filter(({ location }) => Boolean(location?.exportedName && reference.imported.startsWith(`${location.exportedName}.`)));
      if (targets.length === 1) addEdge(edges, "references", targets[0]!.id, consumer.id, path, "static", undefined, reference.sites);
      else {
        // A missing external declaration is not a missing dependency. The
        // source still proves that this exact consumer uses the package. Carry
        // that premise into symbol projection without importing every external
        // dependency used by sibling callables in the same file. This is static
        // use, not evidence of execution or of the package's effects.
        if (imported && imported.phase !== "type") {
          const authorityPrefix = `package:${externalPackageName(reference.specifier)}@`;
          const premises = premisesByPackagePath.get(`${authorityPrefix}\0${path}`) ?? [];
          const builtin = nodeBuiltinEffect(reference.specifier, reference.imported);
          if (builtin || knownPureImportedOperation(reference.specifier, reference.imported)) {
            if (builtin === "entropy" && reference.sites?.some(site => site.use === "direct-call")) {
              const entropy = addNode(nodes, "entropy", `${reference.specifier}#${reference.imported}`, null, [path], undefined, undefined, "node-crypto-entropy");
              addEdge(edges, "reads", entropy, consumer.id, path, "static", [reference.imported], reference.sites);
            }
          } else if (premises.length === 1) {
            const premise = premises[0]!;
            addEdge(edges, "references", premise.id, consumer.id, path, "static", [reference.imported], reference.sites);
            if (!closedWorld.has(premise.id) && reference.sites?.some(site => site.use === "direct-call" || site.use === "construction" || site.use === "callback-argument")) {
              // Reading an imported value and invoking an unknown implementation
              // are different claims. Do not infer purity from the import's
              // direction or invent edges to all other callers of this package.
              addUncertainty(uncertainties, "dynamic-resource", true, fileEnvelope ? files.get(path)?.id ?? consumer.id : consumer.id, path,
                `Invoked external operation '${reference.specifier}#${reference.imported}' has unknown outbound effects. Its import is an upstream premise, not authority that changed arguments cannot affect another system.`,
                "runtime-trace", consumer.location?.symbol, "output");
            }
          }
        }
        addUncertainty(uncertainties, "symbol-fallback", false, consumer.id, path, `Symbol '${reference.imported}' from '${reference.specifier}' did not resolve uniquely; the conservative file/component envelope remains authoritative.`, "source-inspection");
      }
    }
  }
  await projectOwnedInvocationEffects(nodes, edges, observations, fileEnvelope);
}

/** Semantics of the small Node crypto subset Resolve sees directly in source.
 * These are runtime-owned primitives, not versioned service dependencies.
 * Random values remain explicit entropy inputs; pure primitives produce no
 * outbound effect edge at all.  Unlisted built-ins keep the normal frontier. */
function nodeBuiltinEffect(specifier: string, imported?: string): "pure" | "entropy" | null {
  const normalized = specifier.startsWith("node:") ? specifier.slice("node:".length) : specifier;
  if (normalized !== "crypto") return null;
  if (["randomUUID", "randomBytes", "randomInt", "randomFill", "randomFillSync"].includes(imported ?? "")) return "entropy";
  return ["createHash", "createHmac", "timingSafeEqual", "hash", "getHashes", "getCiphers", "getCurves"].includes(imported ?? "") ? "pure" : null;
}

// Bare core specifiers resolve before package lookup in Node. Keep this
// explicit list conservative; a scoped or arbitrary bare package still uses
// the authenticated external-capability path. It is module-level so a large
// repository does not allocate one Set for every import edge.
const NODE_BUILTIN_SPECIFIERS = new Set([
  "assert", "assert/strict", "async_hooks", "buffer", "child_process",
  "cluster", "console", "constants", "crypto", "dgram", "diagnostics_channel",
  "dns", "dns/promises", "domain", "events", "fs", "fs/promises", "http",
  "http2", "https", "module", "net", "os", "path", "path/posix", "path/win32",
  "perf_hooks", "process", "punycode", "querystring", "readline", "readline/promises",
  "repl", "stream", "stream/promises", "stream/web", "string_decoder", "sys",
  "test", "timers", "timers/promises", "tls", "trace_events", "tty", "url",
  "util", "util/types", "v8", "vm", "wasi", "worker_threads", "zlib",
]);
function isNodeBuiltinSpecifier(specifier: string): boolean { return specifier.startsWith("node:") || NODE_BUILTIN_SPECIFIERS.has(specifier); }

/** A construction-only library operation can be semantically local even when
 * its package also contains transport code. Keep this exact allowlist tiny:
 * every entry has no outbound transport or durable-state effect by contract.
 * `TRPCError` is an Error subclass construction, while tRPC clients, links,
 * routers, and every other export remain open until a contract or trace proves
 * their effects. AsyncLocalStorage is process-local context; its use still
 * remains connected to the enclosing source symbol, it just cannot become a
 * service boundary on its own. */
function knownPureImportedOperation(specifier: string, imported: string): boolean {
  return (specifier === "@trpc/server" && imported === "TRPCError")
    || (specifier === "safe-stable-stringify" && imported === "stringify")
    || (specifier === "winston" && imported === "format")
    || ((specifier === "node:async_hooks" || specifier === "async_hooks") && imported === "AsyncLocalStorage")
    || ((specifier === "node:os" || specifier === "os") && imported === "tmpdir");
}

/** Tabulate owned outward effects separately from returned-value dependencies.
 * A caller can change whether/how a callee writes. Connecting caller -> callee
 * itself would then follow the callee's return edges into unrelated callers.
 * Instead propagate each observed resource operation through exact direct-call and callback-argument
 * witnesses. Callback registration only permits a possible effect; it does
 * not assert immediate execution or erase a scheduler boundary. The finite (callable, original operation) table handles recursion
 * without a depth cutoff. These are possible effects, never executed writes,
 * physical authority, exhaustive summaries, or permission to mock the callee. */
async function projectOwnedInvocationEffects(nodes: Map<string, NerveNode>, edges: Map<string, NerveEdge>, observations: ReadonlyMap<string, TopologySourceObservation>, fileEnvelope: boolean): Promise<void> {
  for (const [id, edge] of edges) if (edge.kind === "may-invoke-effect") edges.delete(id);
  const owned = new Map(edges);
  const files = new Map([...nodes.values()].filter(node => node.kind === "file").map(node => [node.name, node.id]));
  const indexes = new Map<string, { symbols: Map<string, NerveNode>; candidates: NerveEdge[] }>();
  for (const [path] of observations) indexes.set(path, { symbols: new Map(), candidates: [] });
  for (const node of nodes.values()) if (node.kind === "symbol" && node.location) indexes.get(node.location.path)?.symbols.set(node.location.symbol, node);
  for (const edge of owned.values()) {
    const file = files.get(edge.evidencePath);
    if (file && (edge.from === file || edge.to === file)) indexes.get(edge.evidencePath)?.candidates.push(edge);
  }
  let sliceStarted = performance.now();
  if (fileEnvelope) for (const [path, observation] of observations) {
    if (performance.now() - sliceStarted >= 25) { await yieldToEventLoop(); checkRuntimeOperationCancellation(); sliceStarted = performance.now(); }
    const file = files.get(path);
    if (file) rewireSymbolOwnedResources(path, file, observation.resources, nodes, owned, indexes.get(path));
  }
  const callers = new Map<string, Array<{ node: NerveNode; call: InvocationEffect["calls"][number] }>>();
  for (const edge of [...owned.values()].sort(byId)) {
    if (edge.kind !== "references") continue;
    const callee = nodes.get(edge.from), caller = nodes.get(edge.to);
    const sites = edge.referenceSites?.filter(site => site.use === "direct-call" || site.use === "construction" || site.use === "callback-argument") ?? [];
    if (callee?.kind !== "symbol" || caller?.kind !== "symbol" || !callee.location || !caller.location || !sites.length) continue;
    const coordinate = (node: NerveNode): InvocationCoordinate => ({ path: node.location!.path, symbol: node.location!.symbol });
    const entries = callers.get(callee.id) ?? [];
    entries.push({ node: caller, call: { caller: coordinate(caller), callee: coordinate(callee), sites } });
    callers.set(callee.id, entries);
  }
  // Every operation owned by one callable has the same reverse invocation
  // topology and deterministic shortest witness. Traverse that topology once,
  // sharing its immutable call arrays across all of the owner's operations.
  // This avoids an origin×caller queue and repeated full-chain canonicalization.
  const origins = new Map<string, NerveEdge[]>();
  for (const edge of [...owned.values()].sort(byId)) {
    const owner = nodes.get(edge.from), resource = nodes.get(edge.to);
    if (!OUTWARD_INVOCATION_OPERATIONS.has(edge.kind) || owner?.kind !== "symbol" || !owner.location || !resource || ["file", "symbol", "package"].includes(resource.kind)) continue;
    const entries = origins.get(owner.id) ?? []; entries.push(edge); origins.set(owner.id, entries);
  }
  const callDigests = new WeakMap<InvocationEffect["calls"][number], string>();
  for (const [ownerId, operations] of origins) {
    const owner = nodes.get(ownerId)!;
    const sourceOwner = { path: owner.location!.path, symbol: owner.location!.symbol };
    const queue: Array<{ owner: string; chain: InvocationCallChain | null; chainDigest: string }> = [{ owner: ownerId, chain: null, chainDigest: sha256("owned-invocation-chain:v2") }];
    const seen = new Set([ownerId]);
    for (let cursor = 0; cursor < queue.length; cursor++) {
      if (performance.now() - sliceStarted >= 25) { await yieldToEventLoop(); checkRuntimeOperationCancellation(); sliceStarted = performance.now(); }
      const current = queue[cursor]!;
      for (const { node: caller, call } of callers.get(current.owner) ?? []) {
        if (seen.has(caller.id)) continue;
        seen.add(caller.id);
        let callDigest = callDigests.get(call);
        if (!callDigest) { callDigest = sha256(canonical(call)); callDigests.set(call, callDigest); }
        const chainDigest = sha256(`${callDigest}\0${current.chainDigest}`);
        const chain: InvocationCallChain = { call, tail: current.chain };
        queue.push({ owner: caller.id, chain, chainDigest });
        // Most intermediate summaries disappear at the bounded graph cut.
        // Keep a persistent shared suffix until a retained witness is read;
        // its public JSON remains the complete ordinary call array.
        const getCalls = makeInvocationCallsGetter(chain);
        const from = fileEnvelope ? files.get(call.caller.path) : caller.id;
        if (!from) continue;
        for (const origin of operations) {
          const witness = { operationKind: origin.kind, sourceOwner } as InvocationEffect;
          Object.defineProperty(witness, "calls", { enumerable: true, get: getCalls });
          // Bind the same complete witness through a collision-resistant chain
          // digest. Identity no longer serializes its whole transitive suffix.
          const id = `edge:${sha256(JSON.stringify(["may-invoke-effect:v2", from, origin.to, origin.kind, ownerId, chainDigest])).slice(0, 24)}`;
          edges.set(id, { id, kind: "may-invoke-effect", from, to: origin.to, evidencePath: call.caller.path, evidence: "static", referenceSites: call.sites, invocationEffect: witness, ...(origin.resourceAccesses ? { resourceAccesses: origin.resourceAccesses } : {}) });
        }
      }
    }
  }
}

type InvocationCallChain = { call: InvocationEffect["calls"][number]; tail: InvocationCallChain | null };
/** A getter must not close over the projection's queue/maps. Once serialized,
 * retain only its public array, not both the array and persistent chain. */
function makeInvocationCallsGetter(pending: InvocationCallChain | null): () => InvocationEffect["calls"] {
  let materialized: InvocationEffect["calls"] | undefined;
  return () => {
    if (!materialized) {
      const calls: InvocationEffect["calls"] = [];
      for (let cursor = pending; cursor; cursor = cursor.tail) calls.push(cursor.call);
      materialized = Object.freeze(calls) as unknown as InvocationEffect["calls"];
      pending = null;
    }
    return materialized;
  };
}

async function readPackages(root: string, manifests: string[], nodes: Map<string, NerveNode>, uncertainties: Map<string, NerveUncertainty>): Promise<PackageRecord[]> {
  const records: PackageRecord[] = [];
  for (const manifestPath of [...new Set(manifests.map(cleanPath))].filter(isTopologyManifestPath).sort()) {
    try {
      const component = extractTopologyComponent(manifestPath, await readFile(join(root, manifestPath), "utf8"));
      if (!component) continue;
      const id = addNode(nodes, "package", `${component.adapter}:${component.name}`, component.owner, [component.manifestPath]);
      records.push({ id, ...component });
    } catch (error) {
      addUncertainty(uncertainties, "registry-invalid", true, null, manifestPath, `Package manifest could not be parsed: ${String(error)}`, "source-inspection");
    }
  }
  return records;
}

async function mergeRegistry(root: string, sourceKey: string, nodes: Map<string, NerveNode>, edges: Map<string, NerveEdge>, uncertainties: Map<string, NerveUncertainty>, closedWorld: Set<string>, attestation?: NerveTopologyAttestation, attestationTrust?: NerveTopologyAttestationTrust): Promise<void> {
  const path = ".resolve/nerve-topology.json";
  let registry: TopologyRegistry, registryBody: string;
  try { registryBody = await readFile(join(root, path), "utf8"); registry = JSON.parse(registryBody) as TopologyRegistry; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      applyAttestation(attestation, sourceKey, sha256(""), nodes, uncertainties, closedWorld, "host topology attestation", attestationTrust);
      return;
    }
    addUncertainty(uncertainties, "registry-invalid", true, null, path, `Topology registry is unreadable: ${String(error)}`, "source-inspection"); return;
  }
  if (registry.schemaVersion !== 1) { addUncertainty(uncertainties, "registry-invalid", true, null, path, "Topology registry schemaVersion must be 1.", "source-inspection"); return; }
  for (const entry of registry.nodes ?? []) {
    const id = addNode(nodes, entry.kind, entry.name, entry.owner ?? null, entry.evidencePaths ?? [path], entry.id, undefined, entry.authority ?? null);
    if (entry.id !== id) addUncertainty(uncertainties, "registry-invalid", true, null, path, `Topology node '${entry.id}' conflicts with another node.`, "source-inspection");
  }
  for (const edge of registry.edges ?? []) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) { addUncertainty(uncertainties, "registry-invalid", true, null, path, `Topology edge refers to missing node '${edge.from}' or '${edge.to}'.`, "source-inspection"); continue; }
    if (edge.evidence === "runtime-trace") { addUncertainty(uncertainties, "registry-invalid", true, null, path, "Repository topology cannot self-attest runtime-trace evidence.", "source-inspection"); continue; }
    addEdge(edges, edge.kind, edge.from, edge.to, edge.evidencePath, "declared");
  }
  if (registry.closedWorldResources?.length) addUncertainty(uncertainties, "registry-invalid", true, null, path, "Repository topology may add nodes and edges but cannot declare resources closed-world; supply a source-bound host attestation.", "topology-registry");
  applyAttestation(attestation, sourceKey, sha256(registryBody), nodes, uncertainties, closedWorld, path, attestationTrust);
}

function applyAttestation(attestation: NerveTopologyAttestation | undefined, sourceKey: string, registrySha256: string, nodes: Map<string, NerveNode>, uncertainties: Map<string, NerveUncertainty>, closedWorld: Set<string>, evidencePath: string, trust?: NerveTopologyAttestationTrust): void {
  if (!attestation) return;
  try { verifyNerveTopologyAttestation(attestation, { sourceKey, registrySha256 }, trust); }
  catch (error) { addUncertainty(uncertainties, "registry-invalid", true, null, evidencePath, `Host topology attestation was rejected: ${String(error)}`, "topology-registry"); return; }
  for (const id of attestation.closedWorldResources) {
    const selected = nodes.has(id) ? id : [...nodes.values()].find((node) => `${node.kind}:${node.name}` === id)?.id;
    if (!selected) addUncertainty(uncertainties, "registry-invalid", true, null, evidencePath, `Attested closed-world resource '${id}' does not exist.`, "topology-registry");
    else {
      const node = nodes.get(selected)!;
      if (["database", "cache", "queue", "endpoint", "schema", "external-system"].includes(node.kind) && !node.authority) addUncertainty(uncertainties, "registry-invalid", true, selected, evidencePath, `Attested resource '${id}' has unresolved authority and cannot be declared closed-world.`, "topology-registry");
      else closedWorld.add(selected);
    }
  }
}

async function approvedAuthorityBindings(root: string, sourceKey: string, attestation?: NerveTopologyAttestation, trust?: NerveTopologyAttestationTrust): Promise<NonNullable<NerveTopologyAttestation["authorityBindings"]>> {
  if (!attestation) return [];
  const registryBody = await readFile(join(root, ".resolve/nerve-topology.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    // A platform-owned topology inventory may attest an absent repository
    // registry.  Its empty-registry digest is still authenticated by the
    // host signer; absence must not silently discard valid v2 bindings.
    if (error.code === "ENOENT") return "";
    return null;
  });
  if (registryBody === null) return [];
  try { verifyNerveTopologyAttestation(attestation, { sourceKey, registrySha256: sha256(registryBody) }, trust); } catch { return []; }
  const scopes = attestation.authorityLedgerScopes ?? [];
  return (attestation.authorityBindings ?? []).filter(binding => validAuthorityBinding(binding) && binding.schemaVersion === 2 && authorityBindingCoveredByLedger(binding, scopes)).map((binding) => ({ ...binding, name: binding.name.trim(), sourcePath: cleanPath(binding.sourcePath), authority: binding.authority.trim() }));
}

async function approvedExternalCapabilities(root: string, sourceKey: string, attestation?: NerveTopologyAttestation, trust?: NerveTopologyAttestationTrust): Promise<NonNullable<NerveTopologyAttestation["externalDependencyCapabilities"]>> {
  if (!attestation) return [];
  const registryBody = await readFile(join(root, ".resolve/nerve-topology.json"), "utf8").catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? "" : null);
  if (registryBody === null) return [];
  try { verifyNerveTopologyAttestation(attestation, { sourceKey, registrySha256: sha256(registryBody) }, trust); } catch { return []; }
  return normalizeExternalCapabilities(attestation.externalDependencyCapabilities ?? []);
}

function externalPackageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

/** Content identity for operator-approved installed package source. Nested
 * dependencies are separate authorities and are intentionally excluded. */
export async function installedExternalPackageDigest(root: string, packageName: string, owner?: string | null): Promise<string | null> {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/iu.test(packageName)) return null;
  const rootReal = await realpath(root).catch(() => null);
  if (!rootReal) return null;
  const candidates = [join(root, "node_modules", ...packageName.split("/")), ...(owner && owner !== "." ? [join(root, owner, "node_modules", ...packageName.split("/"))] : [])];
  let directory: string | null = null;
  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate), info = await lstat(resolved);
      // pnpm commonly exposes a workspace-local symlink into a root-owned
      // content store. Follow it only inside the sealed repository tree;
      // external links remain unauthenticated.
      if (info.isDirectory() && (resolved === rootReal || resolved.startsWith(`${rootReal}${sep}`))) { directory = resolved; break; }
    } catch { /* next owned package location */ }
  }
  if (!directory) return null;
  const entries: Array<Record<string, unknown>> = [], queue: Array<{ directory: string; relative: string }> = [{ directory, relative: "." }];
  let totalBytes = 0;
  while (queue.length) {
    const current = queue.shift()!;
    for (const entry of await readdir(current.directory, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const relativePath = cleanPath(join(current.relative, entry.name)), full = join(current.directory, entry.name), info = await lstat(full);
      if (entry.isDirectory()) queue.push({ directory: full, relative: relativePath });
      else if (entry.isSymbolicLink()) entries.push({ path: relativePath, kind: "symlink", mode: info.mode & 0o7777, target: await readlink(full) });
      else if (entry.isFile()) {
        totalBytes += info.size;
        if (entries.length >= 50_000 || totalBytes > 256 * 1024 * 1024) throw new Error(`Installed package '${packageName}' exceeds the bounded effect-summary inventory.`);
        entries.push({ path: relativePath, kind: "file", mode: info.mode & 0o7777, bytes: info.size, sha256: sha256(await readFile(full)) });
      } else entries.push({ path: relativePath, kind: "other", mode: info.mode & 0o7777 });
    }
  }
  return sha256(canonical({ schemaVersion: 1, packageName, entries: entries.sort((left, right) => String(left.path).localeCompare(String(right.path))) }));
}

export function validNerveAuthorityAccess(value: unknown): value is NonNullable<NerveAuthorityBinding["access"]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const access = value as Partial<NonNullable<NerveAuthorityBinding["access"]>>;
  return typeof access.sourceSha256 === "string" && /^[a-f0-9]{64}$/.test(access.sourceSha256)
    && Number.isSafeInteger(access.startOffset) && Number(access.startOffset) >= 0
    && Number.isSafeInteger(access.endOffset) && Number(access.endOffset) > Number(access.startOffset)
    && typeof access.operation === "string" && Boolean(access.operation.trim());
}

function validAuthorityBinding(binding: NerveAuthorityBinding): boolean {
  const closing = binding.schemaVersion === 2;
  return ["database", "cache", "queue", "endpoint", "schema", "external-system"].includes(binding.kind)
    && (closing ? Boolean(binding.access && validNerveAuthorityAccess(binding.access) && binding.sealedTrace && digest(binding.sealedTrace.receiptSha256) && binding.sealedTrace.collectorId.trim() && digest(binding.exhaustiveScopeSha256 ?? "")) : binding.access === undefined || validNerveAuthorityAccess(binding.access))
    && (binding.canonicalName === undefined || typeof binding.canonicalName === "string" && Boolean(binding.canonicalName.trim()))
    && Boolean(binding.name.trim()) && Boolean(binding.authority.trim()) && cleanPath(binding.sourcePath) === binding.sourcePath && !binding.sourcePath.split("/").includes("..");
}

function authorityBindingMatches(binding: NerveAuthorityBinding, reference: TopologySourceObservation["resources"][number], path: string): boolean {
  if (binding.kind !== reference.kind || binding.name !== reference.name || binding.sourcePath !== path) return false;
  if (reference.authority && reference.authority !== binding.authority) return false;
  if (!binding.access) return true;
  const access = reference.access;
  return Boolean(access && access.sourcePath === path && access.offsetUnit === "utf16"
    && access.sourceSha256 === binding.access.sourceSha256 && access.startOffset === binding.access.startOffset
    && access.endOffset === binding.access.endOffset && access.operation === binding.access.operation);
}

function normalizeAuthorityBindings(bindings: readonly NerveAuthorityBinding[]): NerveAuthorityBinding[] {
  const seen = new Map<string, NerveAuthorityBinding[]>();
  for (const binding of bindings) {
    const identity = JSON.stringify([binding.kind, binding.name.trim(), cleanPath(binding.sourcePath)]);
    const prior = seen.get(identity) ?? [];
    if (prior.some(item => !item.access || !binding.access || item.access.startOffset === binding.access.startOffset && item.access.endOffset === binding.access.endOffset)) throw new Error("Topology authority binding repeats a source resource identity.");
    prior.push(binding); seen.set(identity, prior);
  }
  return bindings.map((binding) => ({ ...binding, name: binding.name.trim(), sourcePath: cleanPath(binding.sourcePath), authority: binding.authority.trim(), ...(binding.canonicalName !== undefined ? { canonicalName: binding.canonicalName.trim() } : {}) }))
    .sort((left, right) => `${left.kind}\0${left.name}\0${left.sourcePath}\0${left.authority}\0${canonical(left.access ?? null)}`.localeCompare(`${right.kind}\0${right.name}\0${right.sourcePath}\0${right.authority}\0${canonical(right.access ?? null)}`));
}
function authorityLedgerAccessIdentity(access: NerveAuthorityLedgerScope["accesses"][number]): string {
  return canonical({ kind: access.kind, name: access.name.trim(), sourcePath: cleanPath(access.sourcePath), access: access.access });
}
function authorityLedgerScopeDigest(accesses: readonly NerveAuthorityLedgerScope["accesses"][number][]): string {
  return sha256(canonical([...accesses].map((access) => ({ kind: access.kind, name: access.name.trim(), sourcePath: cleanPath(access.sourcePath), access: access.access })).sort((left, right) => canonical(left).localeCompare(canonical(right)))));
}
function validAuthorityLedgerScope(scope: NerveAuthorityLedgerScope): boolean {
  return Boolean(scope.sealedTrace?.collectorId?.trim()) && digest(scope.sealedTrace?.receiptSha256 ?? "") && digest(scope.exhaustiveScopeSha256)
    && Array.isArray(scope.accesses) && scope.accesses.length > 0
    && scope.accesses.every((access) => ["database", "cache", "queue", "endpoint", "schema", "external-system"].includes(access.kind)
      && Boolean(access.name.trim()) && cleanPath(access.sourcePath) === access.sourcePath && !access.sourcePath.split("/").includes("..") && validNerveAuthorityAccess(access.access))
    && new Set(scope.accesses.map(authorityLedgerAccessIdentity)).size === scope.accesses.length
    && scope.exhaustiveScopeSha256 === authorityLedgerScopeDigest(scope.accesses);
}
function normalizeAuthorityLedgerScopes(scopes: readonly NerveAuthorityLedgerScope[]): NerveAuthorityLedgerScope[] {
  return scopes.map((scope) => ({
    sealedTrace: { receiptSha256: scope.sealedTrace.receiptSha256.toLowerCase(), collectorId: scope.sealedTrace.collectorId.trim() },
    exhaustiveScopeSha256: scope.exhaustiveScopeSha256.toLowerCase(),
    accesses: [...scope.accesses].map((access) => ({ kind: access.kind, name: access.name.trim(), sourcePath: cleanPath(access.sourcePath), access: { ...access.access } }))
      .sort((left, right) => authorityLedgerAccessIdentity(left).localeCompare(authorityLedgerAccessIdentity(right))),
  })).sort((left, right) => `${left.exhaustiveScopeSha256}:${left.sealedTrace.receiptSha256}:${left.sealedTrace.collectorId}`.localeCompare(`${right.exhaustiveScopeSha256}:${right.sealedTrace.receiptSha256}:${right.sealedTrace.collectorId}`));
}
function authorityBindingCoveredByLedger(binding: NerveAuthorityBinding, scopes: readonly NerveAuthorityLedgerScope[]): boolean {
  if (binding.schemaVersion !== 2 || !binding.access || !binding.sealedTrace || !binding.exhaustiveScopeSha256) return false;
  const identity = authorityLedgerAccessIdentity({ kind: binding.kind, name: binding.name, sourcePath: binding.sourcePath, access: binding.access });
  return scopes.some((scope) => scope.exhaustiveScopeSha256 === binding.exhaustiveScopeSha256
    && scope.sealedTrace.receiptSha256 === binding.sealedTrace!.receiptSha256
    && scope.sealedTrace.collectorId === binding.sealedTrace!.collectorId
    && scope.accesses.some((access) => authorityLedgerAccessIdentity(access) === identity));
}
function externalCapabilityMatches(capability: NerveExternalDependencyCapability, kind: "node-package" | "github-action", identity: string, reference: string, sourcePath: string, sourceSha256: string | null): boolean {
  if ((capability.kind ?? "node-package") !== kind || capability.specifier !== identity) return false;
  // Legacy package summaries remain accepted only for Node's locally
  // authenticated installation digest. A GitHub Action can close only through
  // the v2 source-range evidence contract below.
  if (capability.schemaVersion !== 2) return kind === "node-package";
  const expectedOperation = kind === "node-package" ? "ecmascript-module-literal" : "github-actions-uses";
  return Boolean(sourceSha256 && capability.sourceCoverage?.some((access) => access.sourcePath === sourcePath
    && access.sourceSha256 === sourceSha256 && access.reference === reference && access.operation === expectedOperation)
    && validExternalCapabilityV2(capability));
}
function externalCapabilityAccessIdentity(access: NonNullable<NerveExternalDependencyCapability["sourceCoverage"]>[number]): string {
  return canonical([access.sourcePath, access.sourceSha256, access.reference, access.startOffset, access.endOffset, access.operation]);
}
function externalCapabilityScopeDigest(accesses: NonNullable<NerveExternalDependencyCapability["sourceCoverage"]>): string {
  return sha256(canonical(accesses.map(externalCapabilityAccessIdentity).sort()));
}
function validExternalCapabilityV2(value: NerveExternalDependencyCapability): boolean {
  const accesses = value.sourceCoverage;
  return value.schemaVersion === 2 && (value.kind === "node-package" || value.kind === "github-action")
    && Boolean(accesses?.length) && Boolean(value.sealedEvidence && digest(value.sealedEvidence.receiptSha256) && value.sealedEvidence.collectorId.trim())
    && digest(value.exhaustiveScopeSha256 ?? "") && value.exhaustiveScopeSha256 === externalCapabilityScopeDigest(accesses!)
    && accesses!.every((access) => cleanPath(access.sourcePath) === access.sourcePath && !access.sourcePath.split("/").includes("..")
      && digest(access.sourceSha256) && access.reference.trim() && Number.isSafeInteger(access.startOffset) && access.startOffset >= 0
      && Number.isSafeInteger(access.endOffset) && access.endOffset > access.startOffset
      && access.operation === (value.kind === "node-package" ? "ecmascript-module-literal" : "github-actions-uses"))
    && new Set(accesses!.map(externalCapabilityAccessIdentity)).size === accesses!.length;
}
function normalizeExternalCapabilities(values: readonly NerveExternalDependencyCapability[]): NerveExternalDependencyCapability[] {
  return values.map((value) => ({ schemaVersion: value.schemaVersion ?? 1, kind: value.kind ?? "node-package", specifier: value.specifier.trim(), packageSha256: value.packageSha256.toLowerCase(), effects: value.effects,
    ...(value.sourceCoverage ? { sourceCoverage: [...value.sourceCoverage].map((access) => ({ ...access, sourcePath: cleanPath(access.sourcePath), sourceSha256: access.sourceSha256.toLowerCase(), reference: access.reference.trim(), operation: access.operation.trim() })).sort((left, right) => externalCapabilityAccessIdentity(left).localeCompare(externalCapabilityAccessIdentity(right))) } : {}),
    ...(value.sealedEvidence ? { sealedEvidence: { receiptSha256: value.sealedEvidence.receiptSha256.toLowerCase(), collectorId: value.sealedEvidence.collectorId.trim() } } : {}),
    ...(value.exhaustiveScopeSha256 ? { exhaustiveScopeSha256: value.exhaustiveScopeSha256.toLowerCase() } : {}),
  })).sort((left, right) => canonical([left.kind, left.specifier, left.packageSha256]).localeCompare(canonical([right.kind, right.specifier, right.packageSha256])));
}

function topologyAttestationContentDigest(registrySha256: string, closedWorldResources: readonly string[], authorityBindings?: readonly NerveAuthorityBinding[], authorityLedgerScopes?: readonly NerveAuthorityLedgerScope[], externalDependencyCapabilities?: readonly NerveExternalDependencyCapability[]): string {
  return sha256(canonical({ registrySha256, closedWorldResources: [...closedWorldResources].sort(), authorityBindings: normalizeAuthorityBindings(authorityBindings ?? []), authorityLedgerScopes: normalizeAuthorityLedgerScopes(authorityLedgerScopes ?? []), externalDependencyCapabilities: normalizeExternalCapabilities(externalDependencyCapabilities ?? []) }));
}

function validateTopologyAttestationShape(value: Omit<NerveTopologyAttestation, "hmacSha256"> | NerveTopologyAttestation): void {
  const closed = value.closedWorldResources, bindings = value.authorityBindings ?? [], scopes = value.authorityLedgerScopes ?? [], external = value.externalDependencyCapabilities ?? [];
  if (value.schemaVersion !== 1 || !digest(value.sourceKey) || !digest(value.registrySha256) || !value.issuedBy.trim() || !digest(value.topologySha256) || !value.nonce.trim() || !Number.isFinite(Date.parse(value.issuedAt)) || !Number.isFinite(Date.parse(value.expiresAt))
    || !Array.isArray(closed) || closed.some((id) => !id.trim()) || new Set(closed).size !== closed.length || canonical(closed) !== canonical([...closed].sort())
    || bindings.some((binding) => !validAuthorityBinding(binding)) || canonical(bindings) !== canonical(normalizeAuthorityBindings(bindings))
    || scopes.some((scope) => !validAuthorityLedgerScope(scope)) || canonical(scopes) !== canonical(normalizeAuthorityLedgerScopes(scopes))
    || bindings.filter((binding) => binding.schemaVersion === 2).some((binding) => !authorityBindingCoveredByLedger(binding, scopes))
    || external.some((item) => !item.specifier.trim() || !digest(item.packageSha256) || item.effects !== "no-external-effects" || item.schemaVersion === 2 && !validExternalCapabilityV2(item) || item.schemaVersion !== undefined && item.schemaVersion !== 1 && item.schemaVersion !== 2 || item.kind !== undefined && item.kind !== "node-package" && item.kind !== "github-action") || new Set(external.map((item) => `${item.kind ?? "node-package"}:${item.specifier}`)).size !== external.length || canonical(external) !== canonical(normalizeExternalCapabilities(external))
    || (value.transition !== undefined && (!digest(value.transition.fromSourceKey) || !digest(value.transition.fromHmacSha256) || !digest(value.transition.premiseSha256)))
    || "hmacSha256" in value && !digest(value.hmacSha256)) throw new Error("Nerve topology attestation is malformed or non-canonical.");
}

function closure(roots: string[], edges: Iterable<NerveEdge>, reverse: boolean): Set<string> {
  return new Set(walkNerveGraph(roots, edges, { reverse }).keys());
}
function closureMechanismForGap(gap: NerveUncertainty): NerveGapClosureMechanism {
  if (gap.kind === "resource-authority") return "v2-authority-scope";
  if (gap.kind === "unresolved-import") return "import-resolver";
  if (gap.kind === "dynamic-resource") return "sealed-runtime-domain";
  if (gap.closure === "runtime-trace") return "sealed-runtime-trace";
  // The platform external-semantics collector already has a narrow v2
  // attestation protocol. Route only its exact unknown-effects frontier here;
  // arbitrary analyzer gaps remain static-adapter work. This is a plan for an
  // immutable artifact + source-range receipt, never a no-op dependency claim.
  if (gap.kind === "analysis-incomplete" && /^External dependency '[^']+' has no authenticated semantic effects summary\.$/u.test(gap.reason)) return "external-semantic-effects";
  if (gap.kind === "analysis-incomplete" || gap.kind === "symbol-fallback") return "static-adapter";
  return "topology-registry";
}
function closureRequirementForMechanism(mechanism: NerveGapClosureMechanism): NerveGapClosureRequirement {
  switch (mechanism) {
    case "static-adapter": return { kind: "source-adapter", requiredEvidence: "capability-pack-with-source-semantics" };
    case "import-resolver": return { kind: "import-resolution", requiredEvidence: "deterministic-resolver-and-source-config" };
    case "sealed-runtime-domain": return { kind: "sealed-runtime-domain", requiredEvidence: "source-bound-finite-domain-receipt" };
    case "sealed-runtime-trace": return { kind: "sealed-runtime-trace", requiredEvidence: "source-bound-exhaustive-trace-receipt" };
    case "v2-authority-scope": return { kind: "operator-authority-ledger-v2", attestationSchemaVersion: 2, requiredEvidence: "source-range-binding+sealed-trace+exhaustive-ledger-scope" };
    case "external-semantic-effects": return { kind: "external-semantic-effects", attestationSchemaVersion: 2, requiredEvidence: "immutable-artifact+source-range-coverage+authenticated-semantic-effects-summary" };
    case "topology-registry": return { kind: "topology-registry", requiredEvidence: "source-bound-registry-entry" };
  }
}
function globalTopologyGaps(gaps: readonly NerveUncertainty[]): NerveUncertainty[] {
  const kinds = new Set<NerveUncertainty["kind"]>(["dynamic-resource", "unresolved-import", "analysis-incomplete", "resource-authority", "registry-invalid"]);
  return gaps.filter(gap => kinds.has(gap.kind)).sort(byId);
}

/**
 * Conservative source reachability with one critical precision rule: a static
 * system boundary may identify the peer file, but it does not identify which
 * symbol inside that file ran. The peer is recorded as reached and becomes an
 * ambiguity cut. Continuing through its imports or its other ports would
 * conflate unrelated handlers in router/controller aggregation files. Runtime
 * traces may cross because they observed execution; symbol overlays use their
 * own exact reference closure below.
 */
function causalEnvelopeClosure(roots: string[], edges: readonly NerveEdge[], nodes: ReadonlyMap<string, NerveNode>, reverse: boolean): Set<string> {
  const validEdges = edges.filter(edge => nodes.has(edge.from) && nodes.has(edge.to));
  return new Set(walkNerveGraph(roots, validEdges, { reverse, expand: (edge, from, to) => !(mandatoryBoundaryKinds.has(nodes.get(from)!.kind)
    && nodes.get(to)!.kind === "file" && edge.evidence !== "runtime-trace") }).keys());
}

function boundedClosure(roots: string[], edges: Iterable<NerveEdge>, reverse: boolean, maxDepth: number): Set<string> {
  return new Set(walkNerveGraph(roots, edges, { reverse, maxDepth }).keys());
}

/** State roles are not mutually exclusive. Keep one witness per callable and
 * direction; the file projections remain display context, never a substitute
 * for a second callable's invariant obligation. */
function stateDomainEvidenceCuts(roots: string[], nodes: NerveNode[], edges: NerveEdge[], upstream: ReadonlySet<string>, downstream: ReadonlySet<string>): NerveGraph["cuts"] {
  const cuts = evidenceCuts(roots, nodes, edges, upstream, downstream, true).filter(cut => cut.direction === "root"
    || edges.some(edge => cut.edgeIds.includes(edge.id) && edge.kind === "contained-by" && edge.to === cut.targetNodeId));
  const causalEdges = edges.filter(({ kind }) => !["owns", "depends-on", "imports", "declares", "contained-by"].includes(kind));
  const byNode = new Map(nodes.map(node => [node.id, node]));
  for (const [direction, reverse] of [["upstream", true], ["downstream", false]] as const) {
    const tree = breadthTree(roots, causalEdges, reverse);
    for (const node of nodes.filter(({ id }) => !roots.includes(id))) {
      const path = reconstructPath(node.id, tree);
      if (!path) continue;
      cuts.push({ targetNodeId: node.id, direction, nodeIds: path.nodeIds, edgeIds: path.edges.map(edge => edge.id),
        evidencePaths: [...new Set([...path.nodeIds.flatMap(id => byNode.get(id)?.evidencePaths ?? []), ...path.edges.flatMap(nerveEdgeEvidencePaths)])].sort() });
    }
  }
  return cuts.sort((left, right) => `${left.targetNodeId}:${left.direction}`.localeCompare(`${right.targetNodeId}:${right.direction}`));
}

function evidenceCuts(roots: string[], nodes: NerveNode[], edges: NerveEdge[], upstream: ReadonlySet<string>, downstream: ReadonlySet<string>, symbolAnchored: boolean): NerveGraph["cuts"] {
  // Explanations must use the same causal relation as impact selection. A
  // shortest path through package ownership invents a causal witness, even
  // when the target was independently and correctly selected for regression.
  const excluded = new Set(symbolAnchored ? ["owns", "depends-on", "imports", "declares", "contained-by"] : ["owns", "declares", "contained-by"]);
  const causalEdges = edges.filter(({ kind }) => !excluded.has(kind));
  const downTree = breadthTree(roots, causalEdges, false), upTree = breadthTree(roots, causalEdges, true), byNode = new Map(nodes.map((node) => [node.id, node]));
  const projections = new Map<string, NerveEdge[]>();
  if (symbolAnchored) for (const edge of edges) if (edge.kind === "contained-by" && byNode.get(edge.from)?.kind === "symbol" && byNode.get(edge.to)?.kind === "file") {
    const items = projections.get(edge.to) ?? []; items.push(edge); projections.set(edge.to, items);
  }
  const cuts: NerveGraph["cuts"] = [];
  // Exact reached symbols are executable proof coordinates, not merely a way
  // to choose a containing file. Collapsing them loses distinct consumers in
  // the same file and can certify a different callable than the affected one.
  for (const node of nodes) {
    if (roots.includes(node.id)) { cuts.push({ targetNodeId: node.id, direction: "root", nodeIds: [node.id], edgeIds: [], evidencePaths: node.evidencePaths }); continue; }
    let direction = downTree.has(node.id) ? "downstream" as const : upTree.has(node.id) ? "upstream" as const : downstream.has(node.id) ? "downstream" as const : upstream.has(node.id) ? "upstream" as const : null;
    if (!direction) continue;
    let path = reconstructPath(node.id, direction === "downstream" ? downTree : upTree);
    if (!path && node.kind === "file") {
      // A file may summarize a reached symbol. Containment is permitted only
      // as this terminal display projection, never as a bridge to other code.
      const candidates = (projections.get(node.id) ?? []).flatMap((edge) => {
        const relation = roots.includes(edge.from) || downTree.has(edge.from) ? "downstream" as const : upTree.has(edge.from) ? "upstream" as const : null;
        if (!relation) return [];
        const witness = roots.includes(edge.from) ? { nodeIds: [edge.from], edges: [] as NerveEdge[] } : reconstructPath(edge.from, relation === "downstream" ? downTree : upTree);
        return witness ? [{ direction: relation, nodeIds: [...witness.nodeIds, node.id], edges: [...witness.edges, edge] }] : [];
      }).sort((left, right) => left.edges.length - right.edges.length || left.nodeIds.join("\0").localeCompare(right.nodeIds.join("\0")));
      const selected = candidates[0];
      if (selected) { path = selected; direction = selected.direction; }
    }
    if (!path) continue;
    const evidencePaths = [...new Set([...path.nodeIds.flatMap((id) => byNode.get(id)?.evidencePaths ?? []), ...path.edges.flatMap(nerveEdgeEvidencePaths)])].sort();
    cuts.push({ targetNodeId: node.id, direction, nodeIds: path.nodeIds, edgeIds: path.edges.map(({ id }) => id), evidencePaths });
  }
  return cuts.sort((left, right) => left.targetNodeId.localeCompare(right.targetNodeId));
}
function breadthTree(roots: string[], edges: NerveEdge[], reverse: boolean): Map<string, NerveWalkStep> {
  return walkNerveGraph(roots, edges, { reverse });
}
function reconstructPath(target: string, tree: ReadonlyMap<string, NerveWalkStep>): { nodeIds: string[]; edges: NerveEdge[] } | null {
  return reconstructNervePath(tree.get(target));
}

const sourceExtensions = [".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".ts", ".tsx", ".py", ".pyi", ".go", ".rs", ".java", ".kt", ".kts", ".cs", ".rb", ".php", ".scala", ".sql", ".proto", ".graphql", ".gql", ".prisma", ".yaml", ".yml", ".json"];
async function listInventoryPaths(root: string): Promise<string[]> {
  try {
    const { stdout } = await exec("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
    return stdout.split("\0").filter(Boolean).map(cleanPath).filter(path => !machineArtifactPath(path)).sort();
  } catch { return await walk(root, root); }
}
async function ignoredRuntimePaths(root: string): Promise<string[]> {
  try {
    // Directory receipts are the correct uncertainty boundary here. Expanding
    // pnpm, build, and tool caches into millions of ignored children adds no
    // causal precision and made graph construction scale with installed
    // dependencies rather than source.
    const { stdout } = await exec("git", ["-C", root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    return stdout.split("\0").filter(Boolean).map(cleanPath).filter(path => !machineArtifactPath(path)).sort();
  } catch (error) {
    // A non-Git workspace is inventoried by the filesystem walker. All other
    // discovery failures are unknown, not evidence that no ignored input exists.
    if (typeof (error as {stderr?: unknown}).stderr === "string"
      && /not a git repository/iu.test((error as {stderr: string}).stderr)) return [];
    throw new Error("Ignored execution-input discovery failed; graph completeness is unknown.", {cause:error});
  }
}
async function listSourceFiles(root: string, packs: readonly TopologyCapabilityPack[]): Promise<string[]> {
  // The inventory is the completeness boundary, so it must include every
  // tracked path rather than only paths an existing analyzer already knows.
  // Unknown executable/configuration files receive explicit receipts and can
  // block an impacted owner instead of disappearing from the graph.
  return (await listInventoryPaths(root)).filter((path) => !isTopologyManifestPath(path) && path !== ".resolve/nerve-topology.json");
}

async function cleanTrackedModes(root: string): Promise<{ modes: Map<string, number>; changed: Set<string> }> {
  try {
    const [{ stdout: staged }, { stdout: unstaged }, { stdout: indexed }, { stdout: untracked }] = await Promise.all([
      exec("git", ["-C", root, "diff", "--cached", "--name-only", "-z"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }),
      exec("git", ["-C", root, "diff", "--name-only", "-z"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }),
      exec("git", ["-C", root, "ls-files", "-s", "-z"], { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 }),
      exec("git", ["-C", root, "ls-files", "--others", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }),
    ]);
    const changed = new Set([...staged.split("\0"), ...unstaged.split("\0"), ...untracked.split("\0")].filter(Boolean).map(cleanPath));
    const modes = new Map<string, number>();
    for (const record of indexed.split("\0").filter(Boolean)) {
      const match = /^(\d+) [0-9a-f]+ 0\t([\s\S]+)$/u.exec(record);
      if (match?.[1] && match[2]) modes.set(cleanPath(match[2]), Number.parseInt(match[1], 8));
    }
    return { modes, changed };
  } catch {
    return { modes: new Map(), changed: new Set() };
  }
}
async function walk(root: string, directory: string): Promise<string[]> {
  const output: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && !MACHINE_ARTIFACT_DIRECTORY_NAMES.has(entry.name) && !["target", ".next"].includes(entry.name)) output.push(...await walk(root, join(directory, entry.name)));
    else if (entry.isFile()) output.push(cleanPath(relative(root, join(directory, entry.name))));
  }
  return output.sort();
}

// These are host/tool artifacts, not developer-owned repository input.  They
// can be created by a prior Resolve/QA run and must never influence a later
// project's source coordinate, package ownership, or blast radius.
const MACHINE_ARTIFACT_DIRECTORY_NAMES = new Set([".git", ".qa", ".resolve", ".agents", ".codex", ".claude", ".hutch", "node_modules", ".turbo", ".cache", "coverage", "dist", "build", "__pycache__"]);
const MACHINE_ARTIFACT_PREFIXES = [...MACHINE_ARTIFACT_DIRECTORY_NAMES].map(name => name);
function machineArtifactPath(path: string): boolean { return /(?:^|\/)tsconfig(?:\.[^/]+)?\.tsbuildinfo$/iu.test(path) || path.split("/").some(part => MACHINE_ARTIFACT_DIRECTORY_NAMES.has(part) || part === ".DS_Store"); }

async function completeTopologyManifestInventory(root: string, hints: readonly string[]): Promise<string[]> {
  const inventory = new Set((await listInventoryPaths(root)).filter(isTopologyManifestPath));
  // Preserve an explicitly supplied readable manifest for API compatibility in
  // exotic non-Git inventories, but never let hints subtract discovered
  // manifests. Unreadable hints remain visible to readPackages as graph gaps.
  for (const hint of hints.map(cleanPath).filter(isTopologyManifestPath)) inventory.add(hint);
  return [...inventory].sort();
}
async function readSources(root: string, paths: string[], packs: readonly TopologyCapabilityPack[], analyze: (path: string, body: string) => Promise<void>): Promise<NerveFileReceipt[]> {
  const receipts: NerveFileReceipt[] = [];
  const tracked = await cleanTrackedModes(root);
  for (let index = 0; index < paths.length; index += 4) await Promise.all(paths.slice(index, index + 4).map(async (path) => {
    checkRuntimeOperationCancellation();
    if (path === paths[index]) await reportRuntimeOperationProgress(`graph:source-analysis:${index}/${paths.length}`);
    const full = join(root, path);
    const extension = extname(path).toLowerCase();
    const packsNeedContentDiscovery = packs.some(({ fileExtensions }) => !fileExtensions?.length);
    const extensionHasPack = packs.some(({ fileExtensions }) => fileExtensions?.includes(extension));
    const cleanMode = tracked.changed.has(path) ? undefined : tracked.modes.get(path);
    if (cleanMode === 0o120000) {
      const target = await readlink(full);
      // A link is not source code and is never silently followed during static
      // analysis.  Its target is still committed source state, though: retain
      // a domain-separated byte witness so a later Worlds worker can
      // safely resolve it inside the clean world instead of being blocked by
      // an unauthenticated path.
      receipts.push({ path, sha256: sha256(Buffer.from(`resolve-symlink-v1\0${target}`)), bytes: Buffer.byteLength(target), disposition: "symlink", packIds: [], reason: "Tracked symlink target requires clean-world resolution before topology analysis." });
      return;
    }
    if (cleanMode !== undefined && !packsNeedContentDiscovery && !extensionHasPack && !potentiallyExecutableOrConfiguration(path, "", cleanMode)) {
      // The Git index proves both file kind and executable mode for an
      // unchanged tracked path. Avoid one filesystem metadata round-trip per
      // inert asset while preserving it in the complete inventory digest.
      receipts.push({ path, sha256: null, bytes: null, disposition: "unsupported", packIds: [], reason: `Tracked inert artifact has no topology capability pack ('${extension || "extensionless"}').` });
      return;
    }
    let info;
    try { info = await lstat(full); }
    catch (error) { receipts.push({ path, sha256: null, bytes: null, disposition: "read-failed", packIds: [], reason: `Source metadata could not be read: ${String(error)}` }); return; }
    if (info.isSymbolicLink()) {
      const target = await readlink(full);
      receipts.push({ path, sha256: sha256(Buffer.from(`resolve-symlink-v1\0${target}`)), bytes: Buffer.byteLength(target), disposition: "symlink", packIds: [], reason: "Tracked symlink target requires clean-world resolution before topology analysis." });
      return;
    }
    if (!info.isFile()) { receipts.push({ path, sha256: null, bytes: info.size, disposition: "read-failed", packIds: [], reason: "Tracked source path is not a regular file." }); return; }
    if (!packsNeedContentDiscovery && !extensionHasPack && !potentiallyExecutableOrConfiguration(path, "", info.mode)) {
      // The Git/fs inventory already commits these bytes. Reading every image,
      // document and unrelated inert artifact to rediscover that it has no
      // executable topology made a cold large-repository graph take minutes. Preserve a
      // receipt and promote the path to a blocker if analyzed code imports it;
      // do not spend I/O, memory and hashing on bytes no capability pack can
      // interpret.
      receipts.push({ path, sha256: null, bytes: info.size, disposition: "unsupported", packIds: [], reason: `Tracked inert artifact has no topology capability pack ('${extension || "extensionless"}').` });
      return;
    }
    const opaquePacks = packs.filter((pack) => pack.contentMode === "opaque" && pack.matches(path, ""));
    const textLimit = /(?:\.generated\.(?:[cm]?[jt]sx?)|\.(?:json|ya?ml))$/iu.test(path) ? MAX_GENERATED_OR_STRUCTURED_BYTES : MAX_TEXT_SOURCE_BYTES;
    if (info.size > textLimit && !opaquePacks.length) { receipts.push({ path, sha256: null, bytes: info.size, disposition: "oversize", packIds: [], reason: `Source exceeds the ${textLimit / 1_000_000} MB analyzer limit for this file class.` }); return; }
    let bytes: Buffer;
    try { bytes = await readFile(full); }
    catch (error) { receipts.push({ path, sha256: null, bytes: info.size, disposition: "read-failed", packIds: [], reason: `Source bytes could not be read: ${String(error)}` }); return; }
    const body = opaquePacks.length ? "" : bytes.toString("utf8");
    const selected = (opaquePacks.length ? opaquePacks : packs.filter((pack) => pack.matches(path, body))).map(({ id, version }) => `${id}@${version}`);
    const digest = sha256(bytes);
    if (!selected.length) {
      const topologyRelevant = potentiallyExecutableOrConfiguration(path, body, info.mode);
      receipts.push({
        path, sha256: digest, bytes: info.size, disposition: "unsupported", packIds: [],
        reason: topologyRelevant
          ? `Tracked executable or configuration surface has no topology capability pack ('${extname(path).toLowerCase() || "extensionless"}').`
          : `Tracked inert artifact has no topology capability pack ('${extname(path).toLowerCase() || "extensionless"}').`,
      });
      return;
    }
    await analyze(path, body);
    receipts.push({ path, sha256: digest, bytes: info.size, disposition: "analyzed", packIds: selected, reason: null });
  }));
  return receipts.sort((left, right) => left.path.localeCompare(right.path));
}

const potentiallyActiveExtensions = new Set([
  ...sourceExtensions,
  ".a", ".c", ".cc", ".cpp", ".cxx", ".dylib", ".h", ".hh", ".hpp", ".hxx", ".lib", ".lua", ".o", ".obj", ".so", ".swift", ".wasm",
  ".astro", ".bash", ".bat", ".bicep", ".cfg", ".cmd", ".conf", ".env", ".fish", ".gradle", ".hcl", ".ini", ".jinja", ".jinja2",
  ".make", ".mk", ".nix", ".properties", ".ps1", ".sh", ".tf", ".tfvars", ".tmpl", ".toml", ".tpl", ".xml", ".zsh",
  // Vue, Svelte, and Astro single-file components contain executable
  // templates/scripts plus build-selected configuration. Until a pack can
  // establish their imports and boundary semantics, they must block topology
  // certification instead of being labelled inert just because they are not
  // plain ECMAScript files.
  ".svelte", ".vue",
]);
function potentiallyExecutableOrConfiguration(path: string, body: string, mode: number): boolean {
  const name = path.split("/").at(-1)?.toLowerCase() ?? "", extension = extname(path).toLowerCase();
  if ((mode & 0o111) !== 0 || body.startsWith("#!")) return true;
  // A documentation file does not become executable merely by living beside a
  // script, chart, migration, or Terraform module. A real static import or
  // runtime file operation still makes its unsupported semantics causal below.
  if ([".md", ".rst", ".adoc"].includes(extension)) return false;
  if (potentiallyActiveExtensions.has(extension)) return true;
  if (/^(?:dockerfile(?:\..*)?|makefile|gnumakefile|procfile|jenkinsfile|tiltfile|vagrantfile|build|workspace|chart\.yaml|values(?:\..*)?\.ya?ml)$/iu.test(name)
    || /(?:^|\/)(?:helm|charts?|deploy(?:ment)?|infra(?:structure)?|terraform|scripts?|migrations?|codegen|generated)(?:\/|$)/iu.test(path)) return true;
  // Unknown tracked bytes are committed by the source inventory, but they are
  // not automatically executable. Their consumer must make them causal via an
  // import, runtime file operation, build/deploy manifest, or explicit root.
  // Calling every README and design asset an execution gap makes a repository
  // universe permanently open while adding no useful blast-radius evidence.
  return false;
}

async function nerveContextKey(root: string, manifests: string[], sourceKey: string, packs: readonly TopologyCapabilityPack[], attestation?: NerveTopologyAttestation, trust?: NerveTopologyAttestationTrust): Promise<string> {
  // Git's source coordinate intentionally excludes these paths. Cache their
  // discovery separately so a closed graph cannot survive a newly mounted
  // ignored input. Bytes remain bound by execution inventories, not this list.
  const ignoredInputs = await ignoredRuntimePaths(root);
  const manifestDigests = await Promise.all([...new Set(manifests.map(cleanPath))].sort().map(async (path) => [path, sha256(await readFile(join(root, path), "utf8").catch(() => "<unreadable>"))] as const));
  const registryDigest = sha256(await readFile(join(root, ".resolve/nerve-topology.json"), "utf8").catch(() => ""));
  const packDigests = packs.map((pack) => ({ id: pack.id, version: pack.version, implementation: sha256(`${pack.matches.toString()}\0${pack.extract.toString()}\0${pack.resourceOverlaps?.toString() ?? ""}`) })).sort((left, right) => left.id.localeCompare(right.id));
  let attestationTrustBinding: null | { status: "authenticated" | "rejected"; keyId?: string; issuers?: string[] } = null;
  if (attestation) {
    try {
      verifyNerveTopologyAttestation(attestation, { sourceKey, registrySha256: registryDigest }, trust);
      attestationTrustBinding = { status: "authenticated", keyId: createHmac("sha256", trust!.key).update("resolve:nerve-topology-attestation:key-id:v1").digest("hex"), issuers: [...trust!.trustedIssuers].sort() };
    } catch { attestationTrustBinding = { status: "rejected" }; }
  }
  return sha256(JSON.stringify({ schema: "nerve-context-v21", sourceKey, ignoredInputs, manifestDigests, registryDigest, packDigests, nerveEngineDigest: await nerveEngineDigest, attestation: attestation ?? null, attestationTrustBinding, platform: process.platform, pathSemantics: process.platform === "win32" ? "case-insensitive" : "case-sensitive" }));
}

async function sourceObservation(context: { path: string; body: string; sourcePaths: ReadonlySet<string>; owner: string | null; sourceStrings?: Readonly<Record<string,string>>; rustLibrary?: NonNullable<ReturnType<typeof rustLibraryTarget>>;rustDependencies?:Record<string,{path:string;conditional:boolean;manifestPaths?:string[]}> }, packs: readonly TopologyCapabilityPack[], sourceInventoryKey: string, cache?: NerveShardCache): Promise<TopologySourceObservation> {
  if (!cache) return extractSourceTopology(context, packs);
  const analyzerKey = `${await topologyAnalyzerDigest}|${packs.map((pack) => `${pack.id}@${pack.version}:${sha256(`${pack.matches.toString()}\0${pack.extract.toString()}`)}`).sort().join("|")}`;
  const ecma = /\.(?:[cm]?[jt]sx?)$/iu.test(context.path);
  const key = sha256(`syntax-shard-v3\0${context.path}\0${sha256(context.body)}\0${context.owner ?? "."}\0${JSON.stringify(context.sourceStrings ?? {})}\0${JSON.stringify(context.rustLibrary ?? null)}\0${JSON.stringify(context.rustDependencies??null)}\0${ecma ? "inventory-independent" : sourceInventoryKey}\0${analyzerKey}`);
  const value = cache.read<{ schemaVersion?: unknown; key?: unknown; observation?: unknown }>("syntax", key);
  if (value?.schemaVersion === 1 && value.key === key && validSourceObservation(value.observation)) return ecma
    ? { ...value.observation, imports: resolveEcmaImportCandidates(context.path, value.observation.imports, context.sourcePaths) }
    : value.observation;
  const extracted = extractSourceTopology(context, packs);
  // Candidate existence is an inventory fact, not a syntax fact. Store only
  // specifiers for ECMAScript and hydrate their candidates for each graph.
  const observation = ecma ? { ...extracted, imports: extracted.imports.map((item) => ({ ...item, candidates: [] })) } : extracted;
  cache.write("syntax", key, { schemaVersion: 1, key, observation });
  return ecma ? { ...observation, imports: resolveEcmaImportCandidates(context.path, observation.imports, context.sourcePaths) } : observation;
}

const nerveProjectionMaxBytes = 128 * 1024 * 1024;
async function readNerveProjection(directory: string, key: string, coordinate: NerveGraph["sourceCoordinate"]): Promise<NerveGraph | null> {
  try {
    const path = join(directory, `projection-v1-${key}.json`), info = await lstat(path);
    if (!info.isFile() || info.size > nerveProjectionMaxBytes) return null;
    const entry = JSON.parse(await readFile(path, "utf8")) as { key: string; digest: string; graph: NerveGraph };
    if (entry.key !== key || canonical(entry.graph?.sourceCoordinate) !== canonical(coordinate) || nerveGraphDigest(entry.graph) !== entry.digest) return null;
    verifyNerveGraphIntegrity(entry.graph);
    return entry.graph;
  } catch { return null; } // An optional cache never becomes a capability gate.
}
async function writeNerveProjection(directory: string, key: string, graph: NerveGraph): Promise<void> {
  let temporary: string | undefined;
  try {
    checkRuntimeOperationCancellation();
    const body = JSON.stringify({ key, digest: nerveGraphDigest(graph), graph });
    if (Buffer.byteLength(body) > nerveProjectionMaxBytes) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, `projection-v1-${key}.json`);
    temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, body, { mode: 0o600, flag: "wx" });
    checkRuntimeOperationCancellation();
    await replaceFile(temporary, path); temporary = undefined;
    const entries = (await readdir(directory, { withFileTypes: true })).filter(item => item.isFile() && /^projection-v1-[a-f0-9]{64}\.json$/u.test(item.name));
    const ranked = await Promise.all(entries.map(async item => { const file = join(directory, item.name); const info = await stat(file); return { file, size: info.size, mtime: info.mtimeMs }; }));
    ranked.sort((a, b) => a.file === path ? -1 : b.file === path ? 1 : b.mtime - a.mtime);
    let bytes = 0, count = 0;
    for (const entry of ranked) {
      bytes += entry.size; count += 1;
      if (count > 4 || bytes > 256 * 1024 * 1024) await unlink(entry.file).catch(() => undefined);
    }
  } catch { /* Retention is best-effort; source computation remains authoritative. */ }
  finally { if (temporary) await unlink(temporary).catch(() => undefined); }
  checkRuntimeOperationCancellation();
}
async function pruneNerveIndexCache(directory: string, current: string, retained = 2): Promise<void> {
  const entries = (await readdir(directory, { withFileTypes: true })).filter((entry) => entry.isFile() && /^[a-f0-9]{64}\.json$/u.test(entry.name));
  const ranked = await Promise.all(entries.map(async (entry) => ({ path: join(directory, entry.name), modified: (await stat(join(directory, entry.name))).mtimeMs })));
  const keep = new Set([current, ...ranked.sort((left, right) => right.modified - left.modified).slice(0, retained).map(({ path }) => path)]);
  await Promise.all(ranked.filter(({ path }) => !keep.has(path)).map(({ path }) => unlink(path).catch(() => undefined)));
}
function validSourceObservation(value: unknown): value is TopologySourceObservation {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<TopologySourceObservation>;
  return Array.isArray(item.packIds) && Array.isArray(item.imports) && Array.isArray(item.resources) && Array.isArray(item.dynamicBoundaryReasons) && Array.isArray(item.dynamicBoundaries) && Array.isArray(item.analysisGaps) && Array.isArray(item.symbols) && Array.isArray(item.localSymbolReferences) && Array.isArray(item.importedSymbolReferences);
}

function ownerFor(path: string, packages: PackageRecord[]): string | null {
  return packages.filter(({ owner }) => owner === "." || path === owner || path.startsWith(`${owner}/`)).sort((a, b) => b.owner.length - a.owner.length)[0]?.owner ?? ".";
}
function ownerOfNode(nodeId: string, nodes: ReadonlyMap<string, NerveNode>, packages: PackageRecord[]): string | null {
  const node = nodes.get(nodeId);
  if (!node) return null;
  if (node.owner) return node.owner;
  if (node.kind === "file") return ownerFor(node.name, packages);
  return null;
}
function ownersForNodeIds(nodeIds: Iterable<string>, nodes: ReadonlyMap<string, NerveNode>, packages: PackageRecord[]): Set<string> {
  return new Set([...nodeIds].flatMap((id) => { const owner = ownerOfNode(id, nodes, packages); return owner ? [owner] : []; }));
}
/** Return the smallest committed Python import-package roots that contain the
 * current file cone.  A non-Python file, or Python code outside a regular
 * package, deliberately widens the envelope back to repository root. */
function fallbackComponentScopesForNodeIds(nodeIds: Iterable<string>, nodes: ReadonlyMap<string, NerveNode>, receipts: readonly NerveFileReceipt[]): Set<string> {
  const inventory = new Set(receipts.map(({ path }) => cleanPath(path)));
  const scopes = new Set<string>();
  for (const id of nodeIds) {
    const node = nodes.get(id);
    if (node?.kind !== "file") continue;
    const scope = pythonImportPackageScope(node.name, inventory);
    if (scope === ".") return new Set(["."]);
    scopes.add(scope);
  }
  return scopes.size ? scopes : new Set(["."]);
}
function pythonImportPackageScope(path: string, inventory: ReadonlySet<string>): string {
  const normalized = cleanPath(path);
  if (!/\.pyi?$/u.test(normalized)) return ".";
  let directory = dirname(normalized), scope: string | null = null;
  while (directory !== ".") {
    if (!inventory.has(cleanPath(join(directory, "__init__.py")))) break;
    scope = directory;
    directory = dirname(directory);
  }
  return scope ?? ".";
}
function pathWithinFallbackComponentScope(path: string, scopes: ReadonlySet<string>): boolean {
  const normalized = cleanPath(path);
  return [...scopes].some(scope => scope === "." || normalized === scope || normalized.startsWith(`${scope}/`));
}
function ownerRelevant(nodeId: string, owners: ReadonlySet<string>, nodes: ReadonlyMap<string, NerveNode>, packages: PackageRecord[]): boolean {
  const owner = ownerOfNode(nodeId, nodes, packages);
  return owner ? owners.has(owner) : false;
}
/** Request, response and error are distinct causal ports but one protocol
 * endpoint identity. Resource nodes are source-file scoped before a deployed
 * authority is known, so scope follows that same granularity and never claims
 * that two files or route families share a service. */
function unresolvedEndpointAuthorityScope(reference: TopologySourceObservation["resources"][number], path: string): string | undefined {
  if (reference.kind !== "endpoint") return undefined;
  const family = reference.name.replace(/#(?:request|response|error)$/u, "");
  if (family === reference.name) return undefined;
  return `${cleanPath(path)}\0${family}`;
}

function addNode(nodes: Map<string, NerveNode>, kind: NerveNodeKind, name: string, owner: string | null, evidencePaths: string[], explicitId?: string, location?: NerveNode["location"], authority: string | null = null, authorityScope?: string): string {
  const id = explicitId ?? `${kind}:${sha256(`${kind}\0${name}`).slice(0, 24)}`;
  const current = nodes.get(id);
  if (current) {
    if (authorityScope && current.authorityScope && current.authorityScope !== authorityScope) throw new Error(`Node '${id}' has incompatible unresolved authority scopes.`);
    current.evidencePaths = [...new Set([...current.evidencePaths, ...evidencePaths.map(cleanPath)])].sort();
    if (authorityScope && !current.authorityScope) current.authorityScope = authorityScope;
  } else nodes.set(id, { id, kind, name, owner, authority, ...(authorityScope ? { authorityScope } : {}), evidencePaths: [...new Set(evidencePaths.map(cleanPath))].sort(), ...(location ? { location } : {}) });
  return id;
}
function addEdge(edges: Map<string, NerveEdge>, kind: NerveEdgeKind, from: string, to: string, evidencePath: string, evidence: NerveEdge["evidence"], importedNames?: readonly string[], referenceSites?: NerveEdge["referenceSites"], resourceAccesses?: NerveEdge["resourceAccesses"]): NerveEdge {
  const names = importedNames?.length ? [...new Set(importedNames)].sort() : undefined;
  const id = `edge:${sha256(`${kind}\0${from}\0${to}\0${cleanPath(evidencePath)}\0${names?.join("|") ?? ""}`).slice(0, 24)}`;
  const sites = [...new Map([...(edges.get(id)?.referenceSites ?? []), ...(referenceSites ?? [])].map(site => [JSON.stringify(site), site])).values()]
    .sort((left, right) => left.line - right.line || left.column - right.column || left.use.localeCompare(right.use));
  const accesses = [...new Map([...(edges.get(id)?.resourceAccesses ?? []), ...(resourceAccesses ?? [])].map(access => [canonical(access), access])).values()]
    .sort((left, right) => left.sourcePath.localeCompare(right.sourcePath) || left.startOffset - right.startOffset || left.operation.localeCompare(right.operation));
  const edge: NerveEdge = { id, kind, from, to, evidencePath: cleanPath(evidencePath), evidence, ...(names ? { importedNames: names } : {}), ...(sites.length ? { referenceSites: sites } : {}), ...(accesses.length ? { resourceAccesses: accesses } : {}) };
  edges.set(id, edge);
  return edge;
}
function addUncertainty(map: Map<string, NerveUncertainty>, kind: NerveUncertainty["kind"], blocking: boolean, nodeId: string | null, evidencePath: string, reason: string, closure: NerveUncertainty["closure"], sourceSymbol?: string, propagation?: NerveUncertainty["propagation"], authorityScope?: string): void {
  const id = `gap:${sha256(`${kind}\0${nodeId}\0${cleanPath(evidencePath)}\0${reason}\0${sourceSymbol ?? ""}${propagation ? `\0${propagation}` : ""}${authorityScope ? `\0${authorityScope}` : ""}`).slice(0, 24)}`;
  map.set(id, { id, kind, blocking, nodeId, evidencePath: cleanPath(evidencePath), reason, closure, ...(sourceSymbol ? { sourceSymbol } : {}), ...(propagation ? { propagation } : {}), ...(authorityScope ? { authorityScope } : {}) });
}
function cleanPath(path: string): string { return path.replace(/\\/gu, "/").replace(/^\.\//u, "") || "."; }
function sha256(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }
function signTopologyAttestation(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:nerve-topology-attestation:v1\0").update(canonical(value)).digest("hex"); }
function signNerveGraph(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:nerve-graph:v1\0").update(canonical(value)).digest("hex"); }
function requireReceiptKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Nerve graph receipt key must contain at least 32 bytes."); }
function digest(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function safeDigestEqual(left: string, right: string): boolean { return digest(left) && digest(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
async function moduleDigest(label: string, url: URL): Promise<string> { return await readFile(url).then((value) => sha256(value)).catch(() => sha256(`${label}-unreadable`)); }
function byId<T extends { id: string }>(left: T, right: T): number { return left.id.localeCompare(right.id); }
