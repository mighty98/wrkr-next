import { validateComposedWorldEvidence, type ComposedTier } from "@thewrkr/worlds/composed-world";

/** A repository script's process world with its network world, storage world or both, verified as one composed world. */
export interface ComposedWorldNodeVerdict {
  version: 1;
  admissionDigest: string;
  receipts: Array<{ tier: ComposedTier; planDigest: string; digest: string }>;
  gaps: Array<{ tier: ComposedTier; code: string; coordinate: unknown; attempts: number }>;
}

type IntentNode = { id?: unknown; input?: { networkWorld?: { inventory: unknown; plan: unknown }; storageWorld?: unknown } };

/**
 * A script that asked for a network or storage world ran in a composed world:
 * its evidence must carry one receipt set that belongs to exactly one
 * admission of the process plan it ran and the network and storage worlds it
 * asked for (and no other tier). Every escape of any tier is returned as a gap.
 */
export function verifyComposedWorldResult(input: { node: IntentNode; adapterEvidence: unknown; now: Date }): ComposedWorldNodeVerdict {
  const network = input.node.input?.networkWorld, storage = input.node.input?.storageWorld;
  if (network === undefined && storage === undefined) throw new Error(`Proof node ${String(input.node.id)} asked for no network or storage world to compose.`);
  const verified = validateComposedWorldEvidence(input.adapterEvidence, {
    ...(network !== undefined ? { networkPlan: network.plan, networkInventory: network.inventory } : {}),
    ...(storage !== undefined ? { storageWorld: storage } : {}),
    now: input.now,
  });
  return { version: 1, admissionDigest: verified.admission.digest, receipts: verified.receipts.map(receipt => ({ ...receipt })), gaps: verified.gaps.map(gap => ({ tier: gap.tier, code: gap.code, coordinate: structuredClone(gap.coordinate), attempts: gap.attempts })) };
}
