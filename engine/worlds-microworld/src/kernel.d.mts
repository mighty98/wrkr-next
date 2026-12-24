export declare const MICRO_WORLD_FIDELITY: readonly ["symbol", "module", "process", "composition", "hybrid", "live"];
export declare const MICRO_WORLD_BEHAVIOR_DIMENSIONS: readonly ["value", "shape", "presence", "cardinality", "identity", "authority", "error", "timing", "ordering", "side-effect", "lifecycle"];
export declare const MICRO_WORLD_DIMENSIONS: readonly ["value", "shape", "presence", "cardinality", "identity", "authority", "error", "timing", "ordering", "side-effect", "lifecycle", "state", "failure"];
export type MicroWorldFidelity = typeof MICRO_WORLD_FIDELITY[number];
export type MicroWorldDimension = typeof MICRO_WORLD_DIMENSIONS[number];
export type BehaviorDeltaDimension = typeof MICRO_WORLD_BEHAVIOR_DIMENSIONS[number];
export type BoundarySemanticBasis = "owned-executable-contract" | "differential-cassette" | "live-observation" | "schema-only" | "model-inferred";
export type ExecutionPhase = "before" | "after" | "counterfactual";
export type ClaimProvenance = {
    kind: "standalone";
    evidenceSha256: string;
} | {
    /** Observed composition executions are not a determinism theorem. The
     * adapter must independently reconstruct graph and raw phase evidence. */
    kind: "causal-composition";
    baseGraphDigest: string;
    fixedGraphDigest: string;
    baseGraphReceiptSha256: string;
    fixedGraphReceiptSha256: string;
    obligationSetSha256: string;
    worldsBaseClosureSha256: string;
    worldsFixedClosureSha256: string;
    phaseReplaySha256: string;
} | {
    /** A host-owned lifecycle scenario whose complete import closure, closed
     * Nerve universes, code-free fixture, and boundary transcript are bound
     * directly into the claim. */
    kind: "causal-scenario";
    baseGraphDigest: string;
    fixedGraphDigest: string;
    baseGraphReceiptSha256: string;
    fixedGraphReceiptSha256: string;
    obligationSetSha256: string;
    worldsBaseClosureSha256: string;
    worldsFixedClosureSha256: string;
} | {
    /** Exact finite selector domain executed through one authenticated async
     * dependency adapter in closed base and fixed Nerve universes. */
    kind: "causal-controlled-dependency";
    baseGraphDigest: string;
    baseExecutionGraphDigest: string;
    fixedGraphDigest: string;
    baseGraphReceiptSha256: string;
    baseExecutionGraphReceiptSha256: string;
    fixedGraphReceiptSha256: string;
    obligationSetSha256: string;
    targetExecutionSetSha256: string;
    baseEnumeratorSha256: string;
    fixedEnumeratorSha256: string;
    moduleWorldSha256: string;
    assuranceScope: "global" | "bounded-cone";
    worldsBaseClosureSha256: string;
    worldsFixedClosureSha256: string;
} | {
    /** Language-neutral tracked executable observed in a complete immutable
     * source/toolchain world and bound to closed base/fixed causal graphs. */
    kind: "causal-process";
    baseGraphDigest: string;
    fixedGraphDigest: string;
    baseGraphReceiptSha256: string;
    fixedGraphReceiptSha256: string;
    obligationSetSha256: string;
    worldsBaseClosureSha256: string;
    worldsFixedClosureSha256: string;
} | {
    kind: "behavior-impact";
    sourceKey: string;
    graphDigest: string;
    impactCertificateSha256: string;
    universeReceiptSha256: string;
    obligationSetSha256: string;
};
interface SealedReceipt {
    schemaVersion: 1;
    hostMac: string;
}
export interface ClaimReceipt extends SealedReceipt {
    claimId: string;
    description: string;
    scope: {
        kind: "exact-fixture";
        invocationSha256: string;
    } | {
        kind: "finite-domain";
        domainSha256: string;
        caseCount: number;
        cases: Array<{
            caseId: string;
            selectedValueSha256: string;
            buggyObservationSha256: string;
            fixedObservationSha256: string;
        }>;
    };
    provenance: ClaimProvenance;
    fidelityFloor: MicroWorldFidelity;
    dimensions: MicroWorldDimension[];
    boundaryRequirements: Array<{
        boundaryId: string;
        dimensions: MicroWorldDimension[];
    }>;
    realWorldDependencies: Array<{
        id: string;
        requirement: "controlled" | "live-only";
    }>;
    buggyObservationSha256: string;
    fixedObservationSha256: string;
}
export interface BoundaryCapabilityReceipt extends SealedReceipt {
    capabilityId: string;
    boundaryId: string;
    adapterId: string;
    adapterVersion: string;
    fidelity: MicroWorldFidelity;
    semanticBasis: BoundarySemanticBasis;
    dimensions: MicroWorldDimension[];
    evidenceSha256: string;
}
export interface WorldReceipt extends SealedReceipt {
    worldId: string;
    fidelity: MicroWorldFidelity;
    capabilityIds: string[];
    fixtureDigest: string;
    seed: string;
    scheduleDigest: string;
    toolchainDigest: string;
    sealedEgress: boolean;
}
export interface SliceReceipt extends SealedReceipt {
    sliceId: string;
    worldId: string;
    fidelity: MicroWorldFidelity;
    includedBoundaryIds: string[];
    capabilityIds: string[];
    parentSliceId: string | null;
    rootBasis: "closed-static-slice" | "complete-world" | null;
    rootBasisEvidenceSha256: string | null;
}
export interface ExecutionSample {
    sampleId: string;
    attemptId: string;
    observationSha256: string;
    stateSha256: string;
    boundaryTranscriptSha256: string;
    outsideSliceSha256: string;
    /** Required for finite-domain claims; absent for one exact fixture. */
    caseId?: string;
}
export interface ExecutionReceipt extends SealedReceipt {
    executionId: string;
    phase: ExecutionPhase;
    claimId: string;
    worldId: string;
    sliceId: string;
    sourceDigest: string;
    patchDigest: string;
    fixtureDigest: string;
    seed: string;
    scheduleDigest: string;
    toolchainDigest: string;
    observedBoundaryIds: string[];
    escapedBoundaryIds: string[];
    samples: ExecutionSample[];
}
export interface ParityReceipt extends SealedReceipt {
    parityId: string;
    parentSliceId: string;
    childSliceId: string;
    phaseExecutions: Array<{
        phase: ExecutionPhase;
        parentExecutionId: string;
        childExecutionId: string;
    }>;
}
export interface RepetitionPolicyReceipt extends SealedReceipt {
    policyId: string;
    basis: "closed-deterministic" | "snapshot-deterministic" | "fresh-owner-observed";
    coordinateSha256: string;
    minimumSamples: Record<ExecutionPhase, number>;
    resetEvidenceSha256: string | null;
    observedReplay?: {
        scope: "recorded-attempts-only";
        projectionSha256: string;
        initializationContractSha256: string;
        attempts: Array<{
            attemptId: string;
            recordSha256: string;
            stateOwnerSha256: string;
        }>;
    };
}
export interface MicroWorldCandidate {
    world: WorldReceipt;
    slice: SliceReceipt;
    capabilities: BoundaryCapabilityReceipt[];
    executions: ExecutionReceipt[];
    repetitionPolicy: RepetitionPolicyReceipt;
    parentParity: ParityReceipt | null;
}
export interface FidelityAttempt {
    fidelity: MicroWorldFidelity;
    accepted: boolean;
    gaps: string[];
}
export interface CertificationReceipt extends SealedReceipt {
    certificateId: string;
    claimId: string;
    selectedFidelity: MicroWorldFidelity;
    worldId: string;
    sliceId: string;
    executionIds: string[];
    capabilityIds: string[];
    repetitionPolicyId: string;
    parityId: string | null;
    proofManifestSha256: string;
    keyId: string;
    attempts: FidelityAttempt[];
    /** Present only for observational composition proof. Never infer global
     * determinism, provider parity or unexecuted schedule coverage from it. */
    evidenceScope?: "recorded-attempts-only";
}
type Unsigned<T extends SealedReceipt, Id extends keyof T> = Omit<T, "schemaVersion" | "hostMac" | Id>;
/** Lossless adapter from Behavioral Graph delta dimensions. Unknown or newly
 * added graph dimensions fail instead of disappearing at the simulator seam. */
export declare function microWorldDimensionsFromBehavior(dimensions: readonly BehaviorDeltaDimension[]): MicroWorldDimension[];
/** Host-owned honesty kernel and receipt ABI. It seals and verifies facts emitted
 * by adapters, but deliberately does not execute or infer adapter semantics. */
export declare class MicroWorldKernel {
    #private;
    constructor(key: Uint8Array);
    claim(input: Unsigned<ClaimReceipt, "claimId">): ClaimReceipt;
    verifyClaimReceipt(claim: ClaimReceipt): void;
    capability(input: Unsigned<BoundaryCapabilityReceipt, "capabilityId">): BoundaryCapabilityReceipt;
    world(input: Unsigned<WorldReceipt, "worldId">): WorldReceipt;
    slice(input: Unsigned<SliceReceipt, "sliceId">): SliceReceipt;
    execution(input: Unsigned<ExecutionReceipt, "executionId">): ExecutionReceipt;
    parity(input: Unsigned<ParityReceipt, "parityId">): ParityReceipt;
    repetitionPolicy(input: Unsigned<RepetitionPolicyReceipt, "policyId">): RepetitionPolicyReceipt;
    certify(claim: ClaimReceipt, candidates: MicroWorldCandidate[]): CertificationReceipt;
    verifyCertification(claim: ClaimReceipt, candidates: MicroWorldCandidate[], certificate: CertificationReceipt): void;
    private candidateGaps;
    private parityGaps;
    private verifyCandidateReceipts;
    private seal;
    private verify;
}
export declare function microWorldRepetitionCoordinate(claim: ClaimReceipt, world: WorldReceipt, slice: SliceReceipt): string;
export declare function microWorldObservedReplayDigest(replay: NonNullable<RepetitionPolicyReceipt["observedReplay"]>): string;
export declare function microWorldProofManifestDigest(claim: ClaimReceipt, candidate: MicroWorldCandidate): string;
export {};
