import type { BrowserVisualPredicate, CommandEvidence, EvidenceRole, ReproductionEvidence, ReproductionOracle, SemanticOracle } from "../contracts.js";
import type { NerveCompositionBinding, NerveCompositionExecutionReceipt } from "../evidence/composition-proof-binding.js";
import type { WorldsInteractionAdmission } from "./worlds-interaction-admission.js";
import type { NerveGraph, NerveReachSite, NerveTopologyAttestation } from "./nerve-graph.js";
import type { FailureApplicabilityRequirement } from "./failure-applicability.js";
import type { ExecutableWorldProof } from "../simulation/world-proof.js";
import type { GraphFrontierSession } from "./graph-frontier-session.js";
import type { SourceContractLedger } from "./source-contract-ledger.js";
import type { CausalAdapterManifestV1 } from "./causal-protocol.js";
import type { CoverageFrontier, NerveFixedProofPlan, NerveNonEffectProof, NerveProofObligation, NerveResourcePreparationReceipt, NerveTargetExecutionReceipt } from "./coverage-obligations.js";
import type { ImportedEventCorpusV1, RecordedEventAdapterProfileV1 } from "../simulation/recorded-event-adapter.js";
import type { EventFanoutReceiptV1 } from "../simulation/event-fanout-world.js";
import type { BoundaryControlBindingReferenceV1, BoundaryControlContractV1 } from "../simulation/boundary-control-contract.js";

export interface RuntimeConfig {
  workspace: string;
  evidenceDirectory: string;
  statePath: string;
  /** Host-owned admission shared by runs; never supplied by a target agent. */
  preparationAdmission?: { stateDirectory: string; deadlineAt: number };
  regressionCommands: string[][];
  executionMode: "docker" | "host";
  executionTrust: "trusted-product" | "untrusted";
  sandboxImage: string;
  /** Operator-approved recipes for disposable infrastructure, not customer endpoints. */
  services?: import("./managed-service.js").ManagedServiceRecipe[];
  dockerHost?: string;
  allowPatches: boolean;
  role: RuntimeRole;
  /** Host-selected navigation budget; not a proof or coverage scope. */
  scoutPurpose?: "source-location";
  policyFiles: string[];
  failureModel?: { depth: "standard" | "deep"; observationFirst?: boolean; observationRoots?: string[] };
  nerveIndexCache?: { directory: string; sourceKey: string };
  nerveTopologyAttestation?: NerveTopologyAttestation;
  /** Absolute host-only key path. The key bytes never enter this config. */
  nerveTopologyAttestationKeyFile?: string;
  nerveTopologyAttestationIssuer?: string;
  /** Explicit host-operated RuntimeTopology issuers allowed to advance the
   * durable Nerve frontier. These names are admission policy, never data read
   * from the target repository or an observed process. */
  runtimeTopologyHostIssuers?: string[];
  /** Host-owned manifests for source-instrumented process proofs.  A process
   * without one remains observed-but-unbounded. */
  causalAdapters?: CausalAdapterManifestV1[];
  eventAdapters?: Array<{ profile: RecordedEventAdapterProfileV1; corpus: ImportedEventCorpusV1 }>;
  /** Absolute host-only path; key bytes are never serialized into config. */
  eventCorpusKeyFile?: string;
}

export type RuntimeRole = EvidenceRole;

export interface FailureStateOwner {
  id: string;
  kind: "database" | "cache" | "browser" | "memory" | "queue" | "provider" | "configuration" | "other";
  description: string;
  identityDimensions: string[];
  lifetime: string;
  paths: string[];
}

export interface FailureBoundary {
  id: string;
  description: string;
  producer: string;
  consumer: string;
  stateOwnerIds: string[];
  paths: string[];
  /** Host-derived Nerve resource nodes represented by this boundary. */
  graphNodeIds?: string[];
  /** Exact host-derived executable export/control authority. Required by the
   * runtime Failure Atlas; optional only for legacy/library callers that do not
   * claim certifying control coverage. */
  exportName?: string;
  controlContractId?: string;
}

export interface FailureControlVector {
  id: string;
  category: string;
  description: string;
  values: string[];
  boundaryIds: string[];
  paths: string[];
  /** Paths are evidence, never execution authority. Each runtime-scheduled
   * boundary needs one host-issued source port binding. */
  bindings?: BoundaryControlBindingReferenceV1[];
}

export interface FailureInvariant {
  id: string;
  statement: string;
  oracle: string;
  boundaryIds: string[];
  vectorIds: string[];
  paths: string[];
  checks?: import("../evidence/invariant-checks.js").InvariantOutputCheck[] | undefined;
}

export interface FailureWorkflow {
  id: string;
  description: string;
  initialStateId: string;
  stateOwnerIds: string[];
  states: Array<{ id: string; description: string; terminal: boolean }>;
  transitions: Array<{
    id: string;
    fromStateId: string;
    toStateId: string;
    trigger: string;
    boundaryIds: string[];
    sideEffects: string[];
    interruptionPoints: string[];
    paths: string[];
  }>;
  paths: string[];
}

export interface FailureInteraction {
  id: string;
  kind: "control-assignment" | "workflow-transition";
  boundaryId: string;
  vectorIds: string[];
  assignment: Record<string, string>;
  workflowId: string | null;
  transitionPath: string[];
  interruptionPoint: string | null;
  /** Host-derived wire name; interruptionPoint remains the human description. */
  interruptionGate?: string;
  rationale: string;
  priority: number;
}

export interface FailureAtlas {
  schemaVersion: 1;
  planId: string;
  depth: "standard" | "deep";
  createdAt: string;
  stateOwners: FailureStateOwner[];
  boundaries: FailureBoundary[];
  controlVectors: FailureControlVector[];
  invariants: FailureInvariant[];
  workflows: FailureWorkflow[];
  applicabilityRequirements: FailureApplicabilityRequirement[];
  scheduledInteractions: FailureInteraction[];
  /** Host-derived omissions retained during incremental execution. Any entry
   * prevents investigation completion, even if all scheduled checks pass. */
  openCoverageObligations?: string[];
  boundaryControlContracts?: BoundaryControlContractV1[];
  /** Host-derived axes remain distinct from model-authored vectors. Open
   * domains stay visible even when every scheduled exact fixture succeeds. */
  coverageFrontier?: CoverageFrontier;
  causalCone?: {
    graphId: string;
    graphSha256: string;
    mandatoryBoundaryNodeIds: string[];
  };
}

export interface VisualProofEvidence {
  phase: "before" | "after";
  observationId: string;
  probeObservationId: string;
  predicateSha256: string;
  predicate: BrowserVisualPredicate;
  satisfied: boolean;
  context: { identityFingerprint: string; origin: string; route: string; viewport: { width: number; height: number }; locale: string; timezone: string };
  screenshotPath: string;
  sha256: string;
  bytes: number;
  description: string;
  treeDigest: string;
  timestamp: string;
}

export type ChangeImpactCategory = "state-identity" | "ordering-concurrency" | "errors-retries-cleanup" | "data-contracts-persistence" | "side-effects-integrations" | "ui-accessibility" | "compatibility-migrations" | "observability-operations";
export interface ChangeImpactPlan {
  schemaVersion: 1;
  createdAt: string;
  rootCauseBoundary: string;
  rootCausePaths: string[];
  invariants: Array<{ statement: string; paths: string[] }>;
  impacts: Array<{ category: ChangeImpactCategory; disposition: "affected" | "unaffected" | "not-applicable"; analysis: string; paths: string[] }>;
  requiredChecks: Array<{ argv: string[]; rationale: string; categories: ChangeImpactCategory[] }>;
  /** One pre-edit, typed semantic contract per downstream Nerve obligation.
   * A shared reproduction oracle is intentionally not an implicit binding. */
  proofBindings?: NerveProofBinding[];
}

export type NerveProofBinding =
  | NerveCompositionBinding
  | { obligationId: string; targetNodeId: string; mode: "semantic-execution"; boundaryPath: string; exportName: string; argumentsJson: string; fixedOracle: { semantic: SemanticOracle }; resourcePreparationId?: string | undefined; templateCommandId?: string | undefined }
  | { obligationId: string; targetNodeId: string; mode: "authenticated-non-effect"; invariant: string; reason: string; reviewPaths: string[] };

export interface ImpactDiscovery {
  schemaVersion: 1;
  createdAt: string;
  rootCausePaths: string[];
  rootCauseAnchors: Array<{ path: string; symbol: string }>;
  surfaces: Array<{ adapter: string; owner: string; manifestPath: string; relation: "owner" | "direct-consumer" | "transitive-consumer" | "transitive-producer" | "shared-resource"; dependsOn?: string; nodeId?: string }>;
  nerveGraph: NerveGraph;
  /** Stable obligations derived from downstream Nerve cuts, never authored by
   * the model or reconstructed from its result prose. */
  proofObligations?: NerveProofObligation[];
  /** Per changed site, the entry routes that execute it and the resources its reaching path reads or writes: the
   * preconditions a downstream input generator drives multi-step setup from. Derived from the graph's upstream cuts and
   * resource edges (`deriveNerveReachPlan`); never model-authored. */
  reachPlan?: NerveReachSite[];
  /** Missing legacy values are interpreted as the safer, unqualified global claim. */
  assuranceScope?: "global" | "bounded-cone";
}

export interface CausalConeDiscovery {
  schemaVersion: 1;
  createdAt: string;
  seedPaths: string[];
  seedAnchors: Array<{ path: string; symbol: string }>;
  graphId: string;
  graphSha256: string;
  artifact: string;
  certifiableWithinObservedCone: boolean;
  universe: NerveGraph["universe"];
  mandatoryBoundaries: Array<{
    nodeId: string;
    kind: NerveGraph["nodes"][number]["kind"];
    name: string;
    evidencePaths: string[];
  }>;
  boundaryFrontier: {
    count: number;
    sha256: string;
    examples: Array<{
      nodeId: string;
      kind: NerveGraph["nodes"][number]["kind"];
      name: string;
      evidencePaths: string[];
      evidencePathCount: number;
      causalWitnessPathCount: number;
      evidencePathsTruncated: boolean;
    }>;
  };
}

export interface RuntimeExperimentReceipt {
  interactionId: string;
  commandId: string;
  selectedValues: Record<string, string>;
  transitionPath: string[];
  interruptionPoint: string | null;
  /** Missing on legacy state and exploratory for all arbitrary repository harnesses. */
  provenance?: "exploratory-harness" | "owned-node-boundary" | "owned-process-boundary";
  controlManifestSha256?: string;
  receiptObserved?: true;
  observationSha256: string;
  controlledBoundary?: {
    schemaVersion: 1;
    adapter: "node-export";
    atlasPlanId: string;
    boundaryId: string;
    boundaryPath: string;
    exportName: string;
    argumentsTemplateJson: string;
    argumentsJson: string;
    moduleMocksTemplateJson?: string;
    moduleMocksJson?: string;
    sourceTreeDigest: string;
    boundarySha256: string;
    observationSha256: string;
    ownedBoundaryReceiptSha256: string;
    bindingSha256: string;
  } | {
    schemaVersion: 1;
    adapter: "process-entrypoint";
    atlasPlanId: string;
    boundaryId: string;
    boundaryPath: string;
    exportName: "$process";
    argumentsTemplateJson: string;
    argumentsJson: string;
    sourceTreeDigest: string;
    boundarySha256: string;
    observationSha256: string;
    ownedBoundaryReceiptSha256: string;
    processWorldAdmissionSha256: string;
    bindingSha256: string;
  };
  recordedAt: string;
}

export interface RuntimeState {
  automaticContractInspections?: Array<{ treeDigest: string; queryKey: string; status: "attempted" | "completed" | "failed"; reason?: string }>;
  schemaVersion: 1;
  /** Exact Resolve executable that admitted this proof ledger. */
  engineBuildSha256?: string;
  baseRevision: string;
  commands: CommandEvidence[];
  reproduction: ReproductionEvidence | null;
  verificationCommandId: string | null;
  counterfactualProof: { revertedCommandId: string; revertedCommandIds?: string[]; fixedTreeDigest: string; revertedTreeDigest: string; patchSha256: string; restoredAt: string } | null;
  simulationAttempts?: { beforeCommandIds: string[]; afterCommandIds: string[]; counterfactualCommandIds: string[] } | null;
  microWorldProof?: ExecutableWorldProof | null;
  /** Sealed Worlds dependency interactions used by a composed proof. The
   * complete raw-capture admission is retained so publication can re-verify
   * its signature and artifact binding without replaying product code. */
  worldsInteractionAdmissions?: WorldsInteractionAdmission[];
  eventFanoutProofs?: Array<{ profileId: string; commandId: string; artifact: string; receipt: EventFanoutReceiptV1 }>;
  experiments: RuntimeExperimentReceipt[];
  diagnosisPlan: DiagnosisPlan | null;
  /** Superseded causal portfolios remain immutable and auditable. A new plan
   * may be frozen only after the previous plan completed without support. */
  diagnosisPlanHistory?: DiagnosisPlan[];
  diagnosisExperiments: DiagnosisExperimentReceipt[];
  inspections: Array<{ timestamp: string; role: RuntimeRole; tool: string; path?: string; pattern?: string; glob?: string; disposition?: "covered" | "concern"; categories?: ChangeImpactCategory[]; reason?: string }>;
  patches: Array<{ timestamp: string; commandCount: number; sha256: string; artifact: string; files: string[]; treeAfter?: string }>;
  failureAtlas: FailureAtlas | null;
  boundaryControlContracts?: BoundaryControlContractV1[];
  /** Last host validation failure from failure_model_plan. This preserves the
   * actionable root cause when the model cannot repair its plan in the same
   * turn; the orchestrator must not replace it with a generic missing-plan
   * message. */
  failureAtlasRejection?: string | null;
  failureAtlasHistory?: Array<{ previousPlanId: string; nextPlanId: string; artifact: string; sha256: string }>;
  /** Immutable source/applicability contract captured by the single
   * failure_model_requirements call. Later exploratory reads must not move the
   * planner's goalposts or pull unrelated transitive files into the Atlas. */
  failurePlanningScope?: {
    graphSha256: string;
    sourcePaths: string[];
    applicability: FailureApplicabilityRequirement[];
    frozenAt: string;
  } | null;
  causalConeDiscovery?: CausalConeDiscovery | null;
  visualProof: VisualProofEvidence[];
  impactDiscovery: ImpactDiscovery | null;
  changeImpact: ChangeImpactPlan | null;
  fixedProofPlan?: NerveFixedProofPlan | null;
  fixedProofPlanHistory?: NerveFixedProofPlan[];
  /** Host-issued, source-versioned closure evidence. Model output can neither
   * populate nor mutate this session. */
  graphFrontierSession?: GraphFrontierSession | null;
  graphFrontierHistory?: GraphFrontierSession[];
  sourceContractLedger?: SourceContractLedger | null;
  /** Superseded plans remain evidence, but cannot authorize new work. */
  graphPlanHistory?: Array<{
    createdAt: string;
    graphIdBefore: string;
    graphIdAfter: string;
    causalConeDiscovery: RuntimeState["causalConeDiscovery"];
    impactDiscovery: RuntimeState["impactDiscovery"];
    failurePlanningScope: RuntimeState["failurePlanningScope"];
    failureAtlas: RuntimeState["failureAtlas"];
    experiments: RuntimeState["experiments"];
    changeImpact: RuntimeState["changeImpact"];
  }>;
  /** Host-authenticated static non-effect exceptions. Missing entries do not
   * weaken the executable obligation gate. */
  nerveNonEffectProofs?: NerveNonEffectProof[];
  /** Host-HMAC receipts tying typed post-fix observations to exact graph targets. */
  nerveTargetExecutionReceipts?: NerveTargetExecutionReceipt[];
  nerveCompositionExecutionReceipts?: NerveCompositionExecutionReceipt[];
  nerveResourcePreparations?: NerveResourcePreparationReceipt[];
  nerveVerificationCommandIds?: Record<string, string>;
  /** Every traced process world is retained even when it is blocked. A missing
   * runtime adapter is evidence and must survive the command that exposed it. */
  processWorlds?: Array<{
    commandId: string;
    createdAt: string;
    status: "observed" | "certified" | "blocked";
    executionWorldArtifact?: string;
    causalSessionArtifact?: string;
    runtimeTopologyArtifact?: string;
    openFrontierIds: string[];
    blocker?: string;
  }>;
}

export interface DiagnosisPlanHypothesis {
  id: string;
  rank: number;
  hypothesis: string;
  predictedObservation: string;
  expectedDiscriminator: string;
  sourcePaths: string[];
  experiment: {
    argv: string[];
    cwd: string;
    purpose: string;
    supportOracle: ReproductionOracle;
    contradictionOracle: ReproductionOracle;
  };
}

export interface DiagnosisPlan {
  schemaVersion: 1;
  planId: string;
  reproductionCommandId: string;
  frozenAtCommandCount: number;
  hypotheses: DiagnosisPlanHypothesis[];
  excludedAlternatives: Array<{ hypothesis: string; reason: string; paths: string[] }>;
  createdAt: string;
}

export interface DiagnosisExperimentReceipt {
  planId: string;
  hypothesisId: string;
  commandId: string;
  supportMatched: boolean;
  contradictionMatched: boolean;
  disposition: "supported" | "contradicted" | "inconclusive";
  observationSha256: string;
  recordedAt: string;
}
