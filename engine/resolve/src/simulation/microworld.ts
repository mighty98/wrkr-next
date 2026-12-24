/**
 * Resolve's compatibility facade for Worlds MicroWorld.
 *
 * Resolve owns causal discovery and turns Nerve obligations into sealed input
 * identities. Worlds owns the generic world/capability/execution receipt
 * model and all certification semantics. Keeping this file export-only makes
 * a second MicroWorld implementation impossible inside Resolve.
 */
export {
  MICRO_WORLD_FIDELITY,
  MICRO_WORLD_BEHAVIOR_DIMENSIONS,
  MICRO_WORLD_DIMENSIONS,
  microWorldDimensionsFromBehavior,
  MicroWorldKernel,
  microWorldRepetitionCoordinate,
  microWorldObservedReplayDigest,
  microWorldProofManifestDigest,
} from "@thewrkr/worlds/microworld";

export type {
  MicroWorldFidelity,
  MicroWorldDimension,
  BehaviorDeltaDimension,
  BoundarySemanticBasis,
  ExecutionPhase,
  ClaimProvenance,
  ClaimReceipt,
  BoundaryCapabilityReceipt,
  WorldReceipt,
  SliceReceipt,
  ExecutionSample,
  ExecutionReceipt,
  ParityReceipt,
  RepetitionPolicyReceipt,
  MicroWorldCandidate,
  FidelityAttempt,
  CertificationReceipt,
} from "@thewrkr/worlds/microworld";
