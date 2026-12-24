import { createHash } from "node:crypto";
import { matchSealedLinuxInteractionSocket, openLinuxInteractionComposeSupport, runLinuxInteractionWorld, type LinuxInteractionComposeSupportInput, type LinuxInteractionWorldCapture, type LinuxInteractionWorldInput } from "./interaction-world.js";
import { normalizeHostSealedLinuxInteraction } from "./runtime-sensor.js";
import { verifyRuntimeTopologyReceipt, type RuntimeSourceEvidence, type RuntimeTopologyReceipt } from "./runtime-topology.js";

/**
 * One complete host-owned admission of a repository interaction through a
 * Worlds dependency closure.  Callers select source anchors and the
 * executable fixtures, but never a Docker network, container identity, raw
 * trace, or topology edge.  Those come exclusively from the worker lease and
 * the two Linux supervisors.
 */
export interface WorldsInteractionAdmissionInput {
  support: LinuxInteractionComposeSupportInput;
  interaction: Omit<LinuxInteractionWorldInput, "support">;
  topology: {
    client: { sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; sourceEvidence: RuntimeSourceEvidence[] };
    server: { sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; sourceEvidence: RuntimeSourceEvidence[] };
    hostKey: Uint8Array;
    sourceKey: string;
    runId: string;
    authority: string | null;
    expiresAt: string;
    issuedAt?: string;
  };
}

export interface WorldsInteractionAdmission {
  interaction: LinuxInteractionWorldCapture;
  topology: RuntimeTopologyReceipt;
}

/** Open, consume, and destroy the Worlds support lease exactly once.  A
 * failed launch or collector run is cleaned by the lower lifecycle; no partial
 * topology receipt is ever returned. */
export async function admitWorldsInteractionTopology(input: WorldsInteractionAdmissionInput): Promise<WorldsInteractionAdmission> {
  const support = await openLinuxInteractionComposeSupport(input.support);
  const interaction = await runLinuxInteractionWorld({ ...input.interaction, support });
  const topology = normalizeHostSealedLinuxInteraction({ interaction, ...input.topology });
  return { interaction, topology };
}

/** Recheck a retained admission without replaying product code.  This proves a
 * stored topology receipt still names the exact sealed interaction artifact;
 * it does not promote a stale receipt beyond RuntimeTopology expiry checks. */
/** Verify every persisted Worlds interaction retained in a Resolve state.
 * The source coordinate is read from the sealed topology itself only to choose
 * the expected verification coordinate; it is then authenticated by the
 * receipt signature. Duplicate coordinates would let one interaction be
 * presented twice as independent coverage, so they fail closed. */
export function verifyWorldsInteractionAdmissions(admissions: readonly WorldsInteractionAdmission[] | undefined, key: Uint8Array, now?: Date): string[] {
  const seen = new Set<string>();
  return (admissions ?? []).map((admission) => {
    const sourceKey = admission?.topology?.sourceKey;
    if (typeof sourceKey !== "string" || !sourceKey || seen.has(sourceKey)) throw new Error("Worlds interaction admissions must have unique sealed source coordinates.");
    seen.add(sourceKey);
    return verifyWorldsInteractionAdmission({ admission, sourceKey, key, ...(now ? { now } : {}) });
  });
}

export function verifyWorldsInteractionAdmission(input: {
  admission: WorldsInteractionAdmission;
  sourceKey: string;
  key: Uint8Array;
  now?: Date;
}): string {
  const receiptSha256 = verifyRuntimeTopologyReceipt(input.admission.topology, {
    sourceKey: input.sourceKey, key: input.key, trustedIssuers: new Set(["resolve-host-sealed-interaction@1"]), ...(input.now ? { now: input.now } : {}),
  });
  const interaction = input.admission.interaction, match = matchSealedLinuxInteractionSocket(interaction);
  const artifactSha256 = sha({ clientRawSha256: interaction.client.raw.sha256, serverRawSha256: interaction.service.raw.sha256, networkMembershipSha256: interaction.networkMembership.observedSha256, correlationSha256: match.correlationSha256 });
  if (input.admission.topology.artifactSha256 !== artifactSha256) throw new Error("Persisted interaction topology does not bind its exact raw traces, bridge membership, and socket correlation.");
  return receiptSha256;
}

function sha(value: unknown): string { return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex"); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
