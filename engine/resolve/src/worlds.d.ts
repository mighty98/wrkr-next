declare module "@thewrkr/worlds" {
  export interface WorldsGlobalMicroWorldCertificate {
    kind: "WorldsGlobalMicroWorldCertificate";
    version: 1;
    issuer: "worlds-microworld@1";
    repository: string;
    baseRevision: string;
    headRevision: string;
    microWorldCertificateId: string;
    microWorldManifestSha256: `sha256:${string}`;
    causalEvidenceSha256: `sha256:${string}`;
    targetExecutionSha256: `sha256:${string}`;
    runtimeStateSha256: `sha256:${string}`;
    scope: "global";
    fullProductAcceptance: true;
    nonce: string;
    issuedAt: string;
    certificateSha256: string;
    hmacSha256: string;
  }
  export function issueGlobalMicroWorldCertificate(input: { repository: string; baseRevision: string; headRevision: string; microWorld: { certificateId: string; proofManifestSha256: `sha256:${string}` }; causalEvidence: { scope: "global"; status: "closed"; sha256: `sha256:${string}` }; targetExecution: { status: "complete"; cleanupVerified: true; sha256: `sha256:${string}` }; runtimeStateSha256: `sha256:${string}`; key: Uint8Array; now?: Date }): WorldsGlobalMicroWorldCertificate;
  export function verifyGlobalMicroWorldCertificate(certificate: WorldsGlobalMicroWorldCertificate, input: { repository: string; baseRevision: string; headRevision: string; microWorld: { certificateId: string; proofManifestSha256: `sha256:${string}` }; causalEvidence: { scope: "global"; status: "closed"; sha256: `sha256:${string}` }; targetExecution: { status: "complete"; cleanupVerified: true; sha256: `sha256:${string}` }; runtimeStateSha256: `sha256:${string}`; key: Uint8Array; now?: Date }): WorldsGlobalMicroWorldCertificate;
  export interface WorldsMicroWorldCertificationCoordinate {
    kind: "WorldsMicroWorldCertificationCoordinate";
    version: 1;
    source: { revision: string; inventoryDigest: string };
    claimDigest: `sha256:${string}`;
    worldDigest: `sha256:${string}`;
    executionDigests: readonly `sha256:${string}`[];
    scope: "bounded" | "global";
    digest: `sha256:${string}`;
  }
  export function compileMicroWorldCertificationCoordinate(input: { source: { revision: string; inventoryDigest: string }; claimDigest: `sha256:${string}`; worldDigest: `sha256:${string}`; executionDigests: readonly `sha256:${string}`[]; scope?: "bounded" | "global" }): WorldsMicroWorldCertificationCoordinate;
  export class MicroWorldCertificationKernel {
    constructor(key: Uint8Array);
    seal(coordinate: WorldsMicroWorldCertificationCoordinate): { coordinate: WorldsMicroWorldCertificationCoordinate; signature: string };
    verify(sealed: { coordinate: WorldsMicroWorldCertificationCoordinate; signature: string }): WorldsMicroWorldCertificationCoordinate;
  }
  export interface WorldsOpaqueMicroWorldCoordinate { kind: "WorldsMicroWorldReconstructionCoordinate"; version: 1; claimId: string; worldId: string; sliceId: string; fixtureDigest: `sha256:${string}`; seed: string; scheduleDigest: `sha256:${string}`; toolchainDigest: `sha256:${string}`; digest: `sha256:${string}`; }
  export interface WorldsOpaqueMicroWorldCertificate { kind: "WorldsOpaqueMicroWorldCertificate"; version: 1; claimId: string; worldId: string; sliceId: string; fidelity: string; executionIds: string[]; capabilityIds: string[]; coordinateDigest: `sha256:${string}`; parentParityDigest: `sha256:${string}` | null; scope: "opaque-identities-only"; signature: string; }
  export function microWorldOpaqueReconstructionCoordinate(input: Record<string, unknown>): WorldsOpaqueMicroWorldCoordinate;
  export function reconstructOpaqueMicroWorldCertificate(input: { key: Uint8Array; candidate: Record<string, unknown>; certificate?: WorldsOpaqueMicroWorldCertificate }): WorldsOpaqueMicroWorldCertificate;
  export class MicroWorldOpaqueCertificationKernel {
    constructor(key: Uint8Array);
    certify(candidate: Record<string, unknown>): WorldsOpaqueMicroWorldCertificate;
    verify(candidate: Record<string, unknown>, certificate: WorldsOpaqueMicroWorldCertificate): WorldsOpaqueMicroWorldCertificate;
  }
  export interface WorldsPrivateDockerControlResult { exitCode: number | null; stdout: string; stderr: string; }
  export type WorldsPrivateDockerControlExec = (args: string[], timeoutSeconds: number) => Promise<WorldsPrivateDockerControlResult>;
  export interface WorldsOwnedPrivateDockerNetworkLease {
    kind: "WorldsOwnedPrivateDockerNetworkLease";
    version: 1;
    name: string;
    scope: string;
    label: { key: "dev.worlds.private-network"; value: string };
    internal: true;
    noMasquerade: true;
  }
  export function openOwnedPrivateDockerNetwork(input: { execute: WorldsPrivateDockerControlExec; scope: string; name?: string; timeoutSeconds?: number }): Promise<WorldsOwnedPrivateDockerNetworkLease>;
  export function closeOwnedPrivateDockerNetwork(input: { execute: WorldsPrivateDockerControlExec; lease: WorldsOwnedPrivateDockerNetworkLease; timeoutMs?: number; stableAbsenceMs?: number; pollMs?: number }): Promise<WorldsOwnedPrivateDockerNetworkLease & { status: "destroyed"; cleanup: { stableAbsenceMs: number } }>;
  export interface WorldsWorldCoordinate { attemptId: string; worldId: string; }
  export interface WorldsCausalClosurePlan {
    apiVersion: "worlds.dev/v1alpha1";
    kind: "CausalClosurePlan";
    source: { revision: string; inventoryDigest: string; analysisDigest: string };
    closure: { id: string; digest: string; authorityReceiptDigest: string; scope: "global" | "bounded-cone"; roots: Array<{ id: string; digest: string }>; participants: Array<{ id: string; digest: string }>; boundaries: Array<{ id: string; digest: string }>; obligations: Array<{ id: string; digest: string }> };
    digest: string;
  }
  export function compileCausalClosure(input: Omit<WorldsCausalClosurePlan, "digest">): WorldsCausalClosurePlan;
  export function verifyCausalClosure(input: WorldsCausalClosurePlan): WorldsCausalClosurePlan;
  export interface WorldsAuthorityCollectionSchedule {
    kind: "WorldsAuthorityCollectionSchedule";
    version: 1;
    status: "scheduled-not-evidence";
    source: { revision: string; inventoryDigest: `sha256:${string}`; analysisDigest: `sha256:${string}` };
    collector: { id: string; implementationDigest: `sha256:${string}` };
    scopeDigest: `sha256:${string}`;
    scopeCount: number;
    batchSize: number;
    batches: Array<{
      index: number;
      scopeDigest: `sha256:${string}`;
      entries: Array<{ kind: string; name: string; sourcePath: string; access: { sourceSha256: `sha256:${string}`; startOffset: number; endOffset: number; operation: string } }>;
      digest: `sha256:${string}`;
    }>;
    digest: `sha256:${string}`;
  }
  export function scheduleAuthorityCollection(input: { source: { revision: string; inventoryDigest: string; analysisDigest: string }; collector: { id: string; implementationDigest: string }; requiredScope: Array<{ kind: string; name: string; sourcePath: string; access: { sourceSha256: string; startOffset: number; endOffset: number; operation: string } }>; batchSize?: number }): WorldsAuthorityCollectionSchedule;
  export interface WorldsPreparedWorld<Result, Cleanup> {
    execute(): Promise<Result>;
    dispose(): Promise<Cleanup>;
  }
  export interface WorldsSyntheticBrowserIdentity {
    token: string;
    fingerprint: string;
    actor: string;
    issuer: string;
    dispose(): Promise<void>;
  }
  export function issueSyntheticBrowserIdentity(input: { directory: string; worldId: string; target: string; revision: string; actor: string; tenant?: string; roles?: string[]; audience?: string }): WorldsSyntheticBrowserIdentity;
  export function installSyntheticBrowserSession(page: unknown, input: { baseUrl: string; sessionStorage?: Record<string, string>; localStorage?: Record<string, string> }): Promise<{ sessionKeys: readonly string[]; localKeys: readonly string[] }>;
  export function clearBrowserSession(page: unknown, input: { sessionKeys?: readonly string[]; localKeys?: readonly string[]; clearAll?: boolean }): Promise<{ cleared: true }>;
  export function sanitizeIsolatedWorkspace(input: { workspace: string }): Promise<{
    kind: "WorldsIsolatedWorkspaceSanitizationReceipt";
    version: 1;
    workspace: string;
    inspected: number;
    removed: string[];
    trackedSourceUntouched: true;
    digest: `sha256:${string}`;
  }>;
  export function preparePnpmPortableDependencyPlatform(input: { workspace: string; platforms?: Array<"linux/arm64"> }): Promise<{
    kind: "WorldsPnpmPlatformPreparation";
    version: 1;
    status: "not-applicable" | "already-declared" | "prepared";
    workspace: string;
    platforms: string[];
    originalDigest: string | null;
    mutationDigest: string | null;
    restore(): Promise<void>;
  }>;
  export interface WorldsWorldLease {
    attemptId: string;
    worldId: string;
    execute<Result>(work: () => Promise<Result>): Promise<Result>;
    dispose(): Promise<unknown>;
  }
  export function openWorldLease(input: {
    prepare(coordinate: WorldsWorldCoordinate): Promise<{ dispose(): Promise<unknown> }>;
    identity?: WorldsWorldCoordinate;
  }): Promise<WorldsWorldLease>;
  export function executeWorldLease<Result, Cleanup>(input: {
    prepare(coordinate: WorldsWorldCoordinate): Promise<WorldsPreparedWorld<Result, Cleanup>>;
    identity?: WorldsWorldCoordinate;
  }): Promise<{ attemptId: string; worldId: string; result: Result; cleanup: Cleanup }>;
  export interface WorldsComposeWorkspaceSession {
    kind: "ComposeWorkspaceSession";
    version: 4;
    status: "launched" | "observed" | "destroyed";
    network: string;
    workspaceId: string;
    configSha256: string;
    services: string[];
    ownedOverrideFile: string;
    healthProbeImage: string | null;
    sourceHealthProbes: Array<{ service: string; url: string; timeoutMs: number }>;
  }
  export function launchComposeWorkspace(input: { context?: string; composeFile: string; overrideFiles?: string[]; envFile?: string; project: string; rootService?: string; rootServices?: string[]; environment?: Record<string, string>; stateDirectory: string; sourceBuildReceipts?: Record<string, { image: string; revision: string; sourceDigest: string; effectiveSourceDigest: string }> }): Promise<WorldsComposeWorkspaceSession>;
  export function observeComposeWorkspace(session: WorldsComposeWorkspaceSession): Promise<WorldsComposeWorkspaceSession & { membership: { memberIds: string[]; sha256: string } }>;
  export function destroyComposeWorkspace(session: WorldsComposeWorkspaceSession): Promise<WorldsComposeWorkspaceSession>;
  export function sealEscalationReceipt(input: { source: { revision: string }; code: string; nextSafeAction: string; cleanup: Record<string, unknown> }): Record<string, unknown>;
  export function verifyFullProductExecutionCompleteness(input: { prerequisites: Record<string, unknown>; observations: Record<string, unknown>[]; buildClosure: Record<string, unknown>; key: Uint8Array }): Record<string, unknown>;
  export function verifySealedExecutionCoverageObservation(input: { prerequisites: Record<string, unknown>; observation: Record<string, unknown>; key: Uint8Array }): Record<string, unknown>;
}

declare module "@thewrkr/worlds" {
  export interface WorldsRuntimeDomainCollectionSchedule {
    kind: "WorldsRuntimeDomainCollectionSchedule";
    version: 1;
    status: "scheduled-not-evidence";
    source: { revision: string; inventoryDigest: `sha256:${string}`; analysisDigest: `sha256:${string}` };
    collector: { id: string; implementationDigest: `sha256:${string}` };
    enumerator: { id: string; implementationDigest: `sha256:${string}`; conformanceDigest: `sha256:${string}` };
    scopeDigest: `sha256:${string}`;
    scopeCount: number;
    batchSize: number;
    batches: Array<{ index: number; scopeDigest: `sha256:${string}`; entries: Array<{ uncertaintyId: string; uncertaintyKind: "dynamic-resource"; evidence: { path: string; sourceSha256: `sha256:${string}` }; reasonSha256: `sha256:${string}` }>; digest: `sha256:${string}` }>;
    digest: `sha256:${string}`;
  }
  export function scheduleRuntimeDomainCollection(input: { source: { revision: string; inventoryDigest: string; analysisDigest: string }; collector: { id: string; implementationDigest: string }; enumerator: { id: string; implementationDigest: string; conformanceDigest: string }; requiredScope: Array<{ uncertaintyId: string; uncertaintyKind: "dynamic-resource"; evidence: { path: string; sourceSha256: string }; reasonSha256: string }>; batchSize?: number }): WorldsRuntimeDomainCollectionSchedule;
}

declare module "@thewrkr/worlds" {
  export interface WorldsResidualClosureSchedule {
    kind: "WorldsResidualClosureSchedule";
    version: 1;
    status: "scheduled-not-evidence";
    scopeCount: number;
    batchSize: number;
    batches: Array<{ index: number; entries: Array<{ gapId: string; mechanism: "static-adapter" | "import-resolver" | "external-semantic-effects"; requirement: string; evidence: { path: string; sourceSha256: `sha256:${string}` }; reasonSha256: `sha256:${string}` }>; digest: `sha256:${string}` }>;
    digest: `sha256:${string}`;
  }
  export interface WorldsResidualClosureBatchObservation {
    kind: "WorldsResidualClosureBatchObservation";
    version: 1;
    scheduleDigest: `sha256:${string}`;
    batchDigest: `sha256:${string}`;
    observations: Array<Record<string, unknown>>;
    digest: `sha256:${string}`;
  }
  export interface WorldsResidualClosureAggregate {
    kind: "WorldsResidualClosureAggregate";
    version: 1;
    status: "host-causal-attestation-required" | "evidence-incomplete";
    scheduleDigest: `sha256:${string}`;
    scopeCount: number;
    batchObservations: WorldsResidualClosureBatchObservation[];
    unresolvedCount: number;
    closureClaim: false;
    digest: `sha256:${string}`;
  }
  export function scheduleResidualClosureWork(input: { source: { revision: string; inventoryDigest: string; analysisDigest: string }; worker: { id: string; implementationDigest: string }; requiredScope: Array<{ gapId: string; mechanism: "static-adapter" | "import-resolver" | "external-semantic-effects"; requirement: string; evidence: { path: string; sourceSha256: string }; reasonSha256: string }>; batchSize?: number }): WorldsResidualClosureSchedule;
  export function aggregateResidualClosureWork(input: { schedule: WorldsResidualClosureSchedule; observations: WorldsResidualClosureBatchObservation[]; trust: { issuer: string; publicKey: string | Buffer | object; now?: string | Date } }): WorldsResidualClosureAggregate;
}

declare module "@thewrkr/worlds/source-candidates" {
  export interface SourceCandidateReceipt { schemaVersion: 1 | 2; kind: "WorldsSourceCandidate"; tenantId: string; repositoryId: string; baseRevision: string; patchDigest: string; revision: string; tree: string; paths: string[]; repository: string; sourceAuthority?: {sourceAccessRef:string;grantGeneration:number} }
  export function materializeSourceCandidate(input: { tenantId: string; repositoryId: string; baseRevision: string; patch: string; patchDigest: string; repository: string; directory: string }): Promise<SourceCandidateReceipt>;
  export function findSourceCandidate(input: { tenantId: string; repositoryId: string; revision: string; directory: string }): Promise<SourceCandidateReceipt | null>;
  export function importSourceCandidateDelta(input: {tenantId:string;repositoryId:string;sourceAuthority:{sourceAccessRef:string;grantGeneration:number};baseRevision:string;patchDigest:string;revision:string;tree:string;repository:string;directory:string;bundleFile:string;bundleBytes:number;bundleDigest:string;maxProjectedBytes:number;maxEntries:number}):Promise<SourceCandidateReceipt>;
  export function retireSourceCandidate(input:{tenantId:string;repositoryId:string;sourceAuthority:{sourceAccessRef:string;grantGeneration:number};baseRevision:string;patchDigest:string;directory:string}):Promise<{kind:'WorldsCandidateRetirement';version:1;removed:true}>;
  export function retireAbandonedSourceCandidateStaging(input:{tenantId:string;repositoryId:string;directory:string}):Promise<{kind:'WorldsCandidateStagingRetirement';version:1;removed:number}>;
}

declare module "@thewrkr/worlds/http-upgrade-proxy" {
 export function proxyHttpUpgrade(request: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer, options: {url:string;authorization?:string;expiresAt:number;onClose?:(event:{kind:'WorldsCdpUpgradeClose';version:1;at:string;reason:string;upgraded:boolean})=>void}): () => void;
}

declare module "@thewrkr/worlds/python-attribute-resolution" {
  export function validatePythonAttributeResolution(value: unknown, entrypointDigest: string): unknown;
}

declare module "@thewrkr/worlds/python-registry-observation" {
  export function validatePythonFiniteRegistryObservation(value: unknown, entrypointDigest: string): unknown;
}

declare module "@thewrkr/worlds" {
  export function verifyAssuranceProofIntent(intent: unknown, context: { revision: string; proofNodeIds: readonly string[] }): unknown;
  export function canonicalAssuranceJson(value: unknown): string;
  export function assuranceDigest(value: unknown): string;
  export class LocalObjectStore {
    constructor(input: {directory: string});
    put(kind: string, value: unknown): Promise<{kind: string;digest: string;bytes: number;reused: boolean}>;
    get(kind: string, digest: string): Promise<unknown>;
  }
}
