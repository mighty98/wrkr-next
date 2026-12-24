export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
  teamKey: string;
  labels: string[];
}

export interface RepositoryConfig {
  linearTeam: string;
  github: string;
  localPath: string;
  baseBranch: string;
  pullRequestBase?: string;
  regressionCommands: string[][];
  setupCommands: string[][];
  services?: import("./runtime/managed-service.js").ManagedServiceRecipe[];
  nativeToolchains?: import("./workflow/native-toolchain.js").NativeToolchainRecipe[];
  /** Extra preparation needed only when this run can exercise a browser surface. */
  browserSetupCommands?: string[][];
  browser?: boolean;
  trustRepositoryPolicies?: boolean;
  /** Arbitrary repositories require a substrate with a measured host-kernel
   * shield. Trusted-product is an explicit operator decision, never inferred. */
  executionTrust?: "trusted-product" | "untrusted";
  /** Opaque source identity carried into Worlds browser-world receipts.
   * It is never a product class or a code path selector. */
  browserWorldIdentity?: string;
  huntScopes?: string[];
  liveProofProfiles?: LiveProofProfile[];
  /** Operator-owned file outside the target repository, bound to one exact source capsule and topology registry digest. */
  topologyAttestationFile?: string;
  /** Operator-owned HMAC key for authenticating the topology attestation. The
   * key is read only by Resolve's host runtime and is never copied into the
   * target workspace or agent-visible evidence. */
  topologyAttestationKeyFile?: string;
  /** Exact operator-configured issuer identity accepted for this repository. */
  topologyAttestationIssuer?: string;
  /** Operator-owned adapter manifests. They are outside the target tree so
   * product code cannot widen its own proof authority. */
  causalAdapterFiles?: string[];
  /** Operator-owned sanitized recorded-event bundles. Target code cannot edit
   * its input corpus, routing expectations, or privacy projection. */
  eventAdapterFiles?: string[];
  /** Durable private key authenticating the sanitized corpus across runs. */
  eventCorpusKeyFile?: string;
}

export interface LiveProofProfile {
  name: string;
  environmentLabel: string;
  /** Optional pinned Hutch environments. Omit to let Hutch resolve one per immutable branch revision. */
  beforeEnvironment?: string;
  afterEnvironment?: string;
  environmentFile?: string;
  runtimeProfile: string;
  timeoutMinutes: number;
  authentication?: LiveProofAuthenticationProfile;
}

export interface LiveProofAuthenticationProfile {
  /** An operator-owned executable outside Resolve that emits the generic
   * sealed session-boundary protocol. Product login code never enters Resolve. */
  adapter: "external-session-boundary";
  /** Private host inventory. Resolve normalizes it before authd inherits it. */
  accountsFile: string;
  accountsFormat: "resolve-v1";
  provider: "github" | "gitlab" | "bitbucket";
  /** Optional exact private-inventory actor. When present, Resolve must use
   * this account and may not substitute another account with similar traits. */
  accountId?: string;
  role: "admin" | "member" | "none";
  minimumOrganizationCount: number;
  requiredCapabilities: string[];
  loginButtonName: string;
  logoutButtonName: string;
  providerOrigin: string;
}

export interface LiveProofRequest {
  profile: string;
  scenario: string;
}

export interface BrowserVisualPredicate {
  kind: "text-visible" | "selector-exists" | "selector-text-exact";
  value: string | null;
  selector: string | null;
  identitySelector: string | null;
}

export interface LiveProofArtifact {
  path: string;
  sha256: string;
  bytes: number;
  kind: "video" | "screenshot" | "trace" | "report" | "log" | "steps" | "diagnostic";
}

export interface LiveProofScenarioResult {
  name: string;
  status: "passed" | "failed" | "other";
}

export interface LiveProofTargetAttestation {
  schemaVersion: 1;
  provider: "hutch";
  environmentId: string;
  requestedBranch: string;
  reportedBranch: string | null;
  requestedRevision: string;
  servedRevision: string;
  url: string;
  origin: string;
  attestationSha256: string;
}

export interface LiveProofPhase {
  phase: "before" | "after";
  expected: "failed" | "passed";
  status: "passed" | "failed" | "blocked";
  revision: string;
  branch: string;
  mode?: "live" | "hybrid";
  environment: string;
  startedAt: string;
  completedAt: string;
  exitCode: number | null;
  scenarios: LiveProofScenarioResult[];
  context?: {
    /** Fingerprint of the operator-authorized test actor, never a raw identity. */
    identityFingerprint: string;
    /** Product-visible identity is evidence, not a comparison key: a defect may change it. */
    observedIdentityFingerprint: string;
    /** Independently captured hash of the exact visible identity selector used by the probe. */
    visibleIdentityFingerprint: string;
    origin: string;
    route: string;
    featurePath: string;
    viewport: { width: number; height: number };
    locale: string;
    timezone: string;
    /** Host-derived control-plane attestation bound to this exact browser target. */
    target: LiveProofTargetAttestation;
  };
  semanticProbe?: { observationId: string; predicateSha256: string; satisfied: boolean; context: { identityFingerprint: string; origin: string; route: string; viewport: { width: number; height: number }; locale: string; timezone: string } };
  artifacts: LiveProofArtifact[];
  error: string | null;
  recoveredFromRunId?: string;
}

export interface LiveProofRecord {
  schemaVersion: 1;
  status: "passed" | "failed" | "blocked";
  profile: string;
  environmentLabel: string;
  scenario: string;
  /** Absent when selector validation blocked before a real run began. */
  mode?: "live" | "hybrid";
  simulationRequired: true;
  before: LiveProofPhase | null;
  after: LiveProofPhase | null;
  manifestPath: string;
  warning: string | null;
}

export interface ResolveConfig {
  root: string;
  stateDirectory: string;
  model: string;
  escalationModel?: string;
  adjudicationModel?: string;
  criticModel?: string;
  highRiskReviewModel?: string;
  scoutModel?: string;
  reasoningEffort: ReasoningEffort;
  maxTicketMinutes: number;
  maxTicketCostUsd: number;
  /** Maximum wall time for one adversarial provider turn. A timed-out turn is
   * retained as unpriced/pending and may be retried in a fresh context while
   * the global ticket deadline and retry allowance still permit it. */
  maxReviewTurnMinutes?: number;
  /** Maximum fresh-context retries for reviewer infrastructure failures or
   * provider turns that produce no certifiable verdict. */
  maxReviewerRetries?: number;
  /** Maximum number of distinct, executable judge counterexamples that may be
   * remediated before Resolve returns unresolved. Time and cost limits still
   * take precedence. */
  maxAdversarialRemediations?: number;
  publish: boolean;
  executionMode: "docker" | "host";
  sandboxImage: string;
  repositories: RepositoryConfig[];
  linearApiKey?: string;
  linearWebhookSecret?: string;
  openAiApiKey?: string;
  githubToken?: string;
  githubAppId?: string;
  githubAppPrivateKeyPath?: string;
  githubInstallationId?: string;
}

export interface Suspicion {
  id: string;
  rank: number;
  hypothesis: string;
  diagnosisPlanId: string;
  predictedObservation: string;
  expectedDiscriminator: string;
  disposition: "supported" | "contradicted" | "inconclusive";
  experimentCommandIds: string[];
  evidenceBindings: Array<{ kind: "command" | "source"; commandId?: string; path?: string; observation: string }>;
  evidenceFor: string[];
  evidenceAgainst: string[];
  test: string;
  outcome: "confirmed" | "rejected" | "unresolved";
}

export interface CommandEvidence {
  id: string;
  role: EvidenceRole;
  argv: string[];
  cwd: string;
  purpose: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  startedAt: string;
  completedAt: string;
  treeBefore: string;
  treeAfter: string;
  /** Host-issued proof that stdout is an observation returned by an owned
   * production boundary, rather than text selected by an arbitrary harness. */
  boundaryProvenance?: AnyOwnedBoundaryProvenance;
  /** A whole fresh-service scenario, never a disguised single export call.
   * Raw actions/state remain in its authenticated record. Its stdout is the
   * frozen predicate vector, not a claim of identical raw values or closed
   * causal coverage. Final graph/world admission is separate. */
  compositionProvenance?: {
    adapter: "service-composition";
    adapterVersion: 1;
    planId: string;
    recordArtifact: string;
    recordSha256: string;
    planSha256: string;
  };
  executionIsolation?: ExecutionIsolationReceipt;
  /** Exact compiler input/output mapping retained from the executed support
   * bundle. This is build correspondence, not callable-entry or path proof. */
  sourceTransform?: {
    claim: "source-to-emission-only";
    artifactPath: string;
    sha256: string;
    supportBundleSha256: string;
    entryCount: number;
  };
  /** Language-neutral execution and causal artifacts emitted by the selected
   * measured substrate. These references are content-bound; raw traces live
   * beside the command evidence rather than bloating durable runtime state. */
  executionWorld?: {
    attemptId: string;
    providerId: string;
    artifactPath: string;
    sha256: string;
    /** Host-measured coordinates required to compare B0/F/F/B1 worlds without
     * treating a coincident output as determinism. No field has an inferred
     * default: omission makes process-world certification unavailable. */
    proofCoordinate: {
      resetPolicySha256: string;
      schedulePolicySha256: string;
      claims: {
        deterministicState: boolean;
        deterministicTime: boolean;
        deterministicRandomness: boolean;
        deterministicScheduling: boolean;
      };
      /** Effects observed by the execution collector but not closed by a
       * host-owned semantic adapter or deterministic provider. */
      openRuntimeEffectKinds: Array<"state" | "clock" | "random" | "synchronize" | "signal">;
      /** Exact Nerve → Worlds closure requested at the execution boundary.
       * Null is an authenticated absence, not a closure inferred later. */
      causalClosure?: { mode: "optional" | "required"; scope: "global"; digest: string } | null;
    };
  };
  causalSession?: { sessionId: string; bounded: boolean; openFrontierIds: string[]; artifactPath: string; sha256: string; receiptArtifactPath?: string; receiptSha256?: string };
  /** Authenticated identity of the host-private collector channel. This is
   * evidence origin, not by itself a claim that source/IP mapping is closed. */
  hostCausalProbe?: { probeId: string; artifactPath: string; sha256: string; channel: "host-private-execution-observation" };
  processWorld?: { status: "certified" | "observed" | "blocked"; artifactPath: string; blocker?: string; admission?: import("./runtime/process-world-admission.js").ProcessWorldAdmissionReceiptV1 };
  boundaryFabric?: { planArtifactPath: string; planSha256: string; receiptArtifactPath: string; receiptSha256: string; stateOwnerId: string; exchangeCount: number };
  /** Exact same-process semantic-call to supervised adapter exchange binding. */
  asyncModuleBoundary?: {
    domain: import("./runtime/async-module-boundary.js").AsyncModuleBoundaryDomainV1;
    correlationArtifactPath: string;
    correlationSha256: string;
  };
  /** Host authentication that the observed Node stdout came from the exact
   * deliberately pure local ECMAScript source universe, not arbitrary target
   * code capable of reading or forging the runner marker. */
  pureEcmaBoundary?: PureEcmaBoundaryReceiptV1;
  /** Exact same-invocation callable entry, not branch/data-flow completeness. */
  sourceExecution?: import("./evidence/source-execution.js").SourceExecutionReceiptV1;
  /** Observations are kept separately until exact mapped target/oracle
   * admission. This reference alone never discharges a graph obligation. */
  sourceObservation?: { adapter: "external-node-inspector@1"; claim: "invocation-window-callable-counts"; artifactPath: string; sha256: string };
  sourceReturnAttestation?: import("./evidence/source-return-values.js").SourceReturnAttestation;
  runtimeTopology?: { artifactPath: string; sha256: string; issuer: string; gapCount: number };
}

export interface PureEcmaBoundaryReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-pure-ecma-boundary@1";
  executionMode: "isolated-docker" | "host-pure-snapshot";
  commandId: string;
  treeDigest: string;
  boundaryPath: string;
  boundarySha256: string;
  invocationSha256: string;
  observationSha256: string;
  sourceEnvelope: import("./simulation/ecma-pure-universe.js").EcmaPureSourceEnvelopeV1;
  sourceSnapshotSha256: string;
  executionTreeSha256: string;
  supportTreeSha256: string;
  effectiveExecutionSha256: string;
  isolationReceiptSha256: string | null;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export interface DockerExecutionIsolationReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-docker-boundary@1";
  commandId: string;
  invocationSha256: string;
  observationSha256: string;
  treeDigest: string;
  boundarySha256: string;
  imageDigest: string;
  network: "none";
  workspaceMount: "snapshot-ro";
  evidenceMount: "absent";
  sourceSnapshotSha256: string;
  supportBundleSha256: string;
  privateMount: false;
  capabilitiesDropped: true;
  noNewPrivileges: true;
  readOnlyRoot: true;
  toolchainDigest: string;
  processIdentity: string;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

/** Substrate-neutral proof of the properties enforced around one execution. */
export interface ExecutionIsolationReceiptV2 {
  schemaVersion: 2;
  issuer: "resolve-execution-boundary@2";
  commandId: string;
  invocationSha256: string;
  observationSha256: string;
  treeDigest: string;
  boundarySha256: string;
  substrate: {
    id: string;
    kind: "linux-native" | "docker" | "wasi" | "gvisor" | "microvm";
    implementationSha256: string;
    artifactDigest: string;
  };
  capabilities: import("./runtime/execution-substrate.js").ExecutionCapability[];
  enforcement: {
    network: "sealed";
    source: "snapshot-read-only";
    evidence: "absent";
    privateMount: false;
    root: "read-only";
    privileges: "restricted";
    process: "fresh";
  };
  sourceSnapshotSha256: string;
  supportBundleSha256: string;
  toolchainDigest: string;
  processIdentity: string;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

/** Complete, host-measured identity of the finite byte namespaces exposed to
 * one certifying process.  Unlike a lockfile or Git tree, these roots include
 * ignored dependencies, generated build output, loaders, and support code. */
export interface EffectiveExecutionClosureV1 {
  schemaVersion: 1;
  algorithm: "resolve-complete-mount-merkle@1";
  workspace: ExecutionTreeCommitmentV1;
  support: ExecutionTreeCommitmentV1;
  launch: {
    argv: string[];
    cwd: string;
    environmentSha256: string;
    mountPlanSha256: string;
  };
  compositionSha256: string;
}

export interface ExecutionTreeCommitmentV1 {
  inventoryMode: "complete-tree" | "static-source-closure" | "exact-support";
  rootSha256: string;
  /** Digest of every non-source entry.  It must remain invariant across a
   * causal before/fix/counterfactual proof. */
  auxiliarySha256: string;
  entryCount: number;
  fileCount: number;
  totalBytes: number;
}

export interface ExecutionIsolationReceiptV3 {
  schemaVersion: 3;
  issuer: "resolve-execution-boundary@3";
  commandId: string;
  invocationSha256: string;
  observationSha256: string;
  treeDigest: string;
  boundarySha256: string;
  substrate: ExecutionIsolationReceiptV2["substrate"];
  capabilities: ExecutionIsolationReceiptV2["capabilities"];
  enforcement: ExecutionIsolationReceiptV2["enforcement"];
  sourceSnapshotSha256: string;
  supportBundleSha256: string;
  effectiveExecution: EffectiveExecutionClosureV1;
  toolchainDigest: string;
  processIdentity: string;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export type ExecutionIsolationReceipt = DockerExecutionIsolationReceiptV1 | ExecutionIsolationReceiptV2 | ExecutionIsolationReceiptV3;

export interface OwnedBoundaryProvenance {
  schemaVersion: 1;
  adapter: "node-export";
  /** v5 is a host-owned multi-step lifecycle scenario. */
  adapterVersion: 1 | 2 | 3 | 4 | 5;
  /** Product return values only; mock transcripts have a separate contract.
   * Missing on legacy JSON-normalized receipts, which are not interchangeable. */
  valueEncoding?: "resolve-data-observation@1";
  boundaryPath: string;
  exportName: string;
  argumentsJson: string;
  /** Present only for v2's code-free, host-owned dependency world. */
  moduleMocksJson?: string;
  /** Exact host-selected route evidence. The plan keeps its original control
   * ID across a fix; each replay revalidates the same route on current source. */
  protocolInvocations?: import("./simulation/trpc-caller.js").TrpcCallerAuthority[];
  /** Host-validated deterministic Web Platform state installed before import.
   * The canonical payload and its operation trace are bound into the command
   * observation; no ambient browser profile or customer session is reused. */
  ambientJson?: string;
  /** Present for v3/v4. It proves which local sources remained real, which
   * non-local boundaries were eligible for replacement, and (v4) any exact
   * source-hashed local dependency edges deliberately cut by the host. */
  moduleClosure?: {
    schemaVersion: 1 | 2;
    boundaryPath: string;
    sourceFiles: Array<{ path: string; sha256: string }>;
    localEdges: Array<{ from: string; specifier: string; to: string }>;
    localCuts?: Array<{ from: string; specifier: string; to: string; sha256: string }>;
    mockableImports: string[];
    sha256: string;
  };
  boundarySha256: string;
  treeDigest: string;
  invocationSha256: string;
  observationSha256: string;
  receiptSha256: string;
}

/** Language-neutral observation of one tracked executable product entrypoint.
 * The host chooses the executable from entryPath; callers can supply arguments
 * but cannot substitute an interpreter, shell, preload hook, or eval string. */
export interface OwnedProcessBoundaryProvenance {
  schemaVersion: 1;
  adapter: "process-entrypoint";
  adapterVersion: 1 | 2;
  boundaryPath: string;
  exportName: "$process";
  argumentsJson: string;
  /** v2 binds an encrypted host-owned plan into exact replay without placing
   * state or payload bytes in durable runtime state. */
  boundaryPlanSha256?: string;
  boundaryPlanSealed?: { algorithm: "aes-256-gcm"; ivBase64: string; ciphertextBase64: string; tagBase64: string };
  boundarySha256: string;
  treeDigest: string;
  invocationSha256: string;
  observationSha256: string;
  observation: {
    schemaVersion: 1;
    exitCode: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
    stdoutTruncated: false;
    stderrTruncated: false;
  };
  receiptSha256: string;
}

export type AnyOwnedBoundaryProvenance = OwnedBoundaryProvenance | OwnedProcessBoundaryProvenance;

export type EvidenceRole = "resolver" | "nemesis" | "scout" | "falsifier" | "fixer" | "breaker" | "reviewer";

export interface ReproductionOracle {
  exitCode?: number | undefined;
  stdoutContains?: string | undefined;
  stderrContains?: string | undefined;
  combinedContains?: string | undefined;
  semantic?: SemanticOracle | undefined;
}

export interface SemanticOracle {
  schemaVersion: 1;
  contract: { statement: string; evidencePaths: string[] };
  assertions: SemanticOracleAssertion[];
}

export type SemanticOracleAssertion =
  | { kind: "process"; field: "exitCode"; value: number | null }
  | { kind: "process"; field: "signal"; value: string | null }
  | { kind: "text"; channel: "stdout" | "stderr" | "combined"; operator: "contains" | "equals" | "matches"; value: string }
  | { kind: "json"; channel: "stdout" | "stderr"; pointer: string; operator: "equals"; value: string | number | boolean | null }
  | { kind: "json"; channel: "stdout" | "stderr"; pointer: string; operator: "exists"; value: boolean };

export interface ReproductionEvidence {
  commandId: string;
  steps: string[];
  observed: string;
  buggyOracle: ReproductionOracle;
  fixedOracle: ReproductionOracle;
}

export interface ResolutionResult {
  schemaVersion: 1;
  status: "fixed" | "unresolved" | "blocked";
  summary: string;
  reproduction: ReproductionEvidence | null;
  suspicions: Suspicion[];
  rootCause: string | null;
  rootCauseHypothesisId: string | null;
  changedFiles: string[];
  focusedVerificationCommandIds: string[];
  regressionCommandIds: string[];
  proof: string[];
  residualRisk: string[];
  proofModeDecision: {
    mode: "mock" | "hybrid" | "live";
    simulationSufficient: boolean;
    rationale: string;
    realWorldDependencies: string[];
  };
  liveProofScenarioSelector?: string | null;
  visualProof?: Array<{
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
  }>;
  impactDiscovery?: {
    rootCausePaths: string[];
    rootCauseAnchors?: Array<{ path: string; symbol: string }>;
    assuranceScope?: "global" | "bounded-cone";
    surfaces: Array<{ adapter: string; owner: string; manifestPath: string; relation: "owner" | "direct-consumer" | "transitive-consumer" | "transitive-producer" | "shared-resource"; dependsOn?: string; nodeId?: string }>;
    nerveGraph?: { graphId: string; certifiable: boolean; impactedNodeIds: string[]; uncertainties: Array<{ id: string; blocking: boolean; reason: string }>; universe?: { status: "open" | "closed"; gapCount: number; gapSha256: string; gapKinds: Array<{ kind: string; count: number }>; exampleEvidencePaths: string[] } };
  };
  changeImpact?: {
    rootCauseBoundary: string;
    invariants: Array<{ statement: string; paths: string[] }>;
    impacts: Array<{ category: string; disposition: "affected" | "unaffected" | "not-applicable"; analysis: string; paths: string[] }>;
    requiredChecks: Array<{ argv: string[]; rationale: string; categories: string[] }>;
  };
}

export interface RunRecord {
  schemaVersion: 1;
  runId: string;
  issue: LinearIssue;
  repository: string;
  model: string;
  baseRevision: string;
  headRevision: string | null;
  branch: string | null;
  pullRequestUrl: string | null;
  status: "running" | "simulation-fixed" | "live-proof-running" | "live-proof-blocked" | "certified" | "published" | "fixed" | "unresolved" | "blocked" | "failed";
  startedAt: string;
  completedAt: string | null;
  result: ResolutionResult | null;
  error: string | null;
  recoveredFromRunId?: string;
  ticketBudgetId?: string;
  attempts?: Array<{ runId: string; model: string; status: RunRecord["status"]; error: string | null }>;
  liveProof?: LiveProofRecord;
  adversarialReview?: AdversarialReviewRecord;
  assurance?: AssuranceRecord;
  routing?: { risk: "low" | "medium" | "high"; model: string; reasons: string[]; hostSignals: string[]; scoutSignals: string[] };
  sourceCapsuleId?: string;
  toolchainCapsuleId?: string;
  dependencyCapsuleId?: string;
  buildCapsuleId?: string;
  worldCapsuleId?: string;
  probeCapsuleId?: string;
  evidenceCapsuleId?: string;
  proofAdmissionId?: string;
}

export type ReviewClaim = "reproduction-validity" | "diagnosis-causality" | "patch-correctness" | "blast-radius-coverage" | "proof-integrity";
export interface AdversarialReviewRecord {
  schemaVersion: 1;
  verdict: "pass" | "challenge";
  risk: "low" | "medium" | "high";
  model: string;
  summary: string;
  claims: Array<{ claim: ReviewClaim; verdict: "supported" | "challenged"; reasoning: string; citations: Array<{ evidenceId: string; observation: string }>; counterexample: string | null; requiredAction: string | null }>;
  alternativeHypotheses: Array<{ hypothesis: string; outcome: "ruled-out" | "plausible"; evidence: string; evidenceIds: string[]; decisiveExperiment: string }>;
  missingChecks: string[];
  independentCommandIds: string[];
  reviewedAt: string;
}

export interface AssuranceRecord {
  schemaVersion: 1;
  score: number;
  threshold: number;
  grade: "insufficient" | "strong" | "very-strong" | "maximum-observed";
  risk: "low" | "medium" | "high";
  factors: Array<{ name: string; earned: number; possible: number; evidence: string }>;
}

export interface NemesisFinding {
  id: string;
  title: string;
  severity: "critical" | "high" | "medium" | "low";
  confidence: "high" | "medium";
  summary: string;
  impact: string;
  commandId: string;
  steps: string[];
  observed: string;
  expected: string;
  buggyOracle: ReproductionOracle;
  rankedSuspicions: string[];
  suspectedFiles: string[];
}

export interface NemesisAttackExperiment {
  attackClass: string;
  interactionIds: string[];
  scenario: string;
  boundary: string;
  experiment: string;
  outcome: "confirmed" | "rejected" | "blocked" | "not-applicable";
  commandId: string | null;
  evidence: string;
  paths: string[];
}

export interface NemesisResult {
  schemaVersion: 1;
  summary: string;
  coverage: {
    scopes: string[];
    inspectedFiles: string[];
    surfaces: string[];
    attackClasses: string[];
    attackLedger: NemesisAttackExperiment[];
    failureAtlas?: {
      planId: string;
      stateOwners: number;
      boundaries: number;
      controlVectors: number;
      invariants: number;
      workflows: number;
      scheduledInteractions: number;
      valueAssignmentObligations: number;
      transitionObligations: number;
      coveredInteractions: number;
      blockedInteractions: number;
    };
    adaptiveAssurance?: {
      epochId: string;
      qualityGoals: number;
      mechanismFacts: number;
      cells: number;
      coveredCells: number;
      unresolvedCells: number;
      requiredDepthUnits: number;
      achievedDepthUnits: number;
      openFrontier: number;
      confirmedDefectCells: number;
      certifiable: boolean;
    };
    untestedGaps: string[];
  };
  findings: NemesisFinding[];
  leads: Array<{
    title: string;
    priority: number;
    severityPotential: "critical" | "high" | "medium" | "low";
    likelihood: "high" | "medium" | "low";
    evidenceStrength: "strong" | "moderate" | "weak";
    costToProve: "low" | "medium" | "high";
    reason: string;
    evidenceFor: string[];
    evidenceAgainst: string[];
    contractEvidence: string[];
    controlVectors: string[];
    workflowPaths: string[];
    suspectedFiles: string[];
    nextExperiment: string;
  }>;
}

export interface HuntRecord {
  schemaVersion: 1;
  status?: "succeeded" | "incomplete";
  error?: string | null;
  runId: string;
  repository: string;
  model: string;
  baseRevision: string;
  brief: string;
  startedAt: string;
  completedAt: string;
  result: NemesisResult;
  resolvedRuns: RunRecord[];
  ticketBudgetId?: string;
}

export interface AgentMcpServer {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface AgentRunInput {
  model: string;
  reasoningEffort: ReasoningEffort;
  workspacePath: string;
  instructions: string;
  prompt: string;
  outputSchema: Record<string, unknown>;
  mcpServers: AgentMcpServer[];
  apiKey: string;
  /** Resume one exact provider thread for a related stage. Independent review
   * intentionally omits this to preserve a fresh context. */
  resumeToken?: string;
  signal?: AbortSignal;
  /** Maximum time the provider may produce no stream event. Resolve races the
   * SDK iterator itself so an ignored AbortSignal cannot leave a stage live. */
  providerSilenceTimeoutMs?: number;
  onEvent?: (event: unknown) => Promise<void>;
}

export interface AgentRunOutput {
  output: unknown;
  resumeToken: string | null;
  usage: Record<string, unknown>;
}

export interface AgentRuntime {
  run(input: AgentRunInput): Promise<AgentRunOutput>;
}
