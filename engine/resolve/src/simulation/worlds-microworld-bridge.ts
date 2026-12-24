import { createHash } from "node:crypto";
import { microWorldOpaqueReconstructionCoordinate, reconstructOpaqueMicroWorldCertificate } from "@thewrkr/worlds";
import { MICRO_WORLD_FIDELITY, type ClaimReceipt, type MicroWorldCandidate } from "./microworld.js";

export interface WorldsMicroWorldCertificationBridge {
  coordinate: ReturnType<typeof microWorldOpaqueReconstructionCoordinate>;
  certificate: ReturnType<typeof reconstructOpaqueMicroWorldCertificate>;
}

/** Translate an already-validated Resolve candidate into Worlds's opaque
 * certification ABI. Graphs, commands, authorities, and runtime handles remain
 * Resolve-owned; only their sealed identities cross this boundary. */
export function certifyWorldsMicroWorldCoordinate(input: {
  key: Uint8Array;
  claim: ClaimReceipt;
  candidate: MicroWorldCandidate;
}): WorldsMicroWorldCertificationBridge {
  assertFidelityFloor(input.claim, input.candidate);
  const opaque = opaqueCandidate(input.claim, input.candidate);
  const coordinate = microWorldOpaqueReconstructionCoordinate(opaque);
  opaque.repetitionPolicy.coordinateDigest = coordinate.digest;
  const certificate = reconstructOpaqueMicroWorldCertificate({ key: input.key, candidate: opaque });
  return { coordinate, certificate };
}

export function verifyWorldsMicroWorldCoordinate(input: {
  key: Uint8Array;
  claim: ClaimReceipt;
  candidate: MicroWorldCandidate;
  bridge: WorldsMicroWorldCertificationBridge;
}): void {
  const expected = certifyWorldsMicroWorldCoordinate(input);
  const opaque = opaqueCandidate(input.claim, input.candidate);
  const coordinate = microWorldOpaqueReconstructionCoordinate(opaque);
  opaque.repetitionPolicy.coordinateDigest = coordinate.digest;
  const verified = reconstructOpaqueMicroWorldCertificate({ key: input.key, candidate: opaque, certificate: input.bridge.certificate });
  if (canonical(expected) !== canonical(input.bridge) || canonical(verified) !== canonical(expected.certificate)) throw new Error("Worlds MicroWorld bridge does not bind Resolve's certified opaque candidate.");
}

/** Defence in depth: the opaque ABI records the slice fidelity but does not
 * compare it with the claim, so the bridge refuses a slice below the claim's
 * floor (raised by real-world dependencies) even if kernel certification was
 * skipped. */
function assertFidelityFloor(claim: ClaimReceipt, candidate: MicroWorldCandidate): void {
  const rank = (value: string): number => { const index = (MICRO_WORLD_FIDELITY as readonly string[]).indexOf(value); if (index < 0) throw new Error(`Unknown MicroWorld fidelity '${value}'.`); return index; };
  let required = rank(claim.fidelityFloor);
  if (claim.realWorldDependencies.some(({ requirement }) => requirement === "controlled")) required = Math.max(required, rank("hybrid"));
  if (claim.realWorldDependencies.some(({ requirement }) => requirement === "live-only")) required = rank("live");
  const actual = Math.min(rank(candidate.world.fidelity), rank(candidate.slice.fidelity));
  if (actual < required) throw new Error(`Worlds MicroWorld bridge refuses the candidate: Claim requires at least '${MICRO_WORLD_FIDELITY[required]}' fidelity; slice is '${candidate.slice.fidelity}'.`);
}

function opaqueCandidate(claim: ClaimReceipt, candidate: MicroWorldCandidate): any {
  return {
    claim: { claimId: claim.claimId, fidelityFloor: claim.fidelityFloor, dimensions: [...claim.dimensions], boundaryRequirements: claim.boundaryRequirements.map(({ boundaryId, dimensions }) => ({ boundaryId, dimensions: [...dimensions] })), scopeDigest: digest(claim.scope) },
    world: { worldId: candidate.world.worldId, fidelity: candidate.world.fidelity, capabilityIds: [...candidate.world.capabilityIds], fixtureDigest: identityDigest(candidate.world.fixtureDigest), seed: candidate.world.seed, scheduleDigest: identityDigest(candidate.world.scheduleDigest), toolchainDigest: identityDigest(candidate.world.toolchainDigest), sealedEgress: candidate.world.sealedEgress },
    slice: { sliceId: candidate.slice.sliceId, worldId: candidate.slice.worldId, fidelity: candidate.slice.fidelity, boundaryIds: [...candidate.slice.includedBoundaryIds], capabilityIds: [...candidate.slice.capabilityIds], parentSliceId: candidate.slice.parentSliceId },
    capabilities: candidate.capabilities.map(item => ({ capabilityId: item.capabilityId, boundaryId: item.boundaryId, fidelity: item.fidelity, semanticBasis: item.semanticBasis, dimensions: [...item.dimensions], evidenceDigest: identityDigest(item.evidenceSha256) })),
    executions: candidate.executions.map(item => ({ executionId: item.executionId, phase: item.phase, claimId: item.claimId, worldId: item.worldId, sliceId: item.sliceId, sourceDigest: identityDigest(item.sourceDigest), patchDigest: identityDigest(item.patchDigest), samples: item.samples.map(sample => ({ sampleId: sample.sampleId, attemptId: sample.attemptId, observationDigest: identityDigest(sample.observationSha256), stateDigest: identityDigest(sample.stateSha256), boundaryTranscriptDigest: identityDigest(sample.boundaryTranscriptSha256), outsideSliceDigest: identityDigest(sample.outsideSliceSha256) })), escapedBoundaryIds: [...item.escapedBoundaryIds] })),
    repetitionPolicy: { basis: candidate.repetitionPolicy.basis, coordinateDigest: "sha256:" + "0".repeat(64), minimumSamples: { ...candidate.repetitionPolicy.minimumSamples }, resetDigest: candidate.repetitionPolicy.resetEvidenceSha256 },
    parentParity: candidate.parentParity ? { parentSliceId: candidate.parentParity.parentSliceId, childSliceId: candidate.parentParity.childSliceId, phaseDigest: digest(candidate.parentParity.phaseExecutions) } : null,
  };
}
function digest(value: unknown): `sha256:${string}` { return `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`; }
/** Resolve stores internal SHA-256 identities without an algorithm prefix.
 * The public Worlds ABI requires an explicit digest algorithm, so retain
 * the exact byte identity rather than re-hashing a digest string. */
function identityDigest(value: string): `sha256:${string}` {
  if (/^sha256:[a-f0-9]{64}$/iu.test(value)) return value.toLowerCase() as `sha256:${string}`;
  if (/^[a-f0-9]{64}$/iu.test(value)) return `sha256:${value.toLowerCase()}` as `sha256:${string}`;
  return digest(value);
}
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { return Array.isArray(value) ? value.map(stable) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])) : value; }
