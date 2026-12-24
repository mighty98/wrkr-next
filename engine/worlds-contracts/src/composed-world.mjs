import { assuranceDigest } from "./assurance-json.mjs";
import { validateProcessWorldEvidence } from "./process-world.mjs";
import { networkCutOutcomes, validateNetworkWorldEvidence } from "./network-world.mjs";
import { validateStorageWorldEvidence } from "./storage-world.mjs";
import { composeWorldTiers, composedTierReceipts, networkTier, processTier, storageTier } from "./world-composition.mjs";

/**
 * A controlled world made of a process world and a network world, a storage
 * world or both, for one committed entry. Each tier keeps its own inventory,
 * plan and installer: the process tier supplies argv, env, stdin, files, clock
 * and randomness; the network tier answers outbound connections through its
 * gateway; the storage tier runs the engines the program's data stores are
 * bound to. Composition adds one admission that binds every plan to the same
 * source and entry, and one receipt set that carries every tier's receipt.
 * No tier can stand in for another (the process tier cannot supply the
 * variable a storage cut binds), and an escape in any tier is a gap.
 */
export function admitComposedWorld({ process, network, storage } = {}) {
  if (!record(process) || (!record(network) && !record(storage))) throw new Error("A composed world needs a process world and a network or storage world.");
  const composition = composeWorldTiers([processTier(process), ...(record(network) ? [networkTier(network)] : []), ...(record(storage) ? [storageTier(storage)] : [])]);
  const body = { kind: "WorldsComposedWorldAdmission", version: 1, source: { ...composition.source }, entry: composition.entry, tiers: structuredClone(composition.tiers) };
  const { admissions } = composition;
  return freeze({ process: admissions.process, network: admissions.network ?? null, storage: admissions.storage?.world ?? null, composition, body, digest: assuranceDigest(body) });
}

/** The receipt set of one composed run: the admission it ran under and each tier's receipt. */
export function composedWorldEvidence({ admission, processReceipt, networkReceipt, storageReceipt }) {
  return freeze({ kind: "WorldsComposedWorldEvidence", version: 1, admissionDigest: admission.digest,
    receipts: composedTierReceipts(admission.composition, { process: processReceipt, ...(admission.network ? { network: networkReceipt } : {}), ...(admission.storage ? { storage: storageReceipt } : {}) }) });
}

/**
 * Re-admits a composed world from the execution evidence and the network and
 * storage worlds the proof asked for, checks each tier's receipt and that the
 * receipt set belongs to exactly that admission, and returns every validated
 * tier and every escape of any of them as a named gap.
 */
export function validateComposedWorldEvidence(execution, { networkPlan, networkInventory, storageWorld, now = Date.now() } = {}) {
  const withNetwork = networkPlan !== undefined || networkInventory !== undefined, withStorage = storageWorld !== undefined;
  if (!record(execution) || !record(execution.processWorld) || !record(execution.world) || (!withNetwork && !withStorage)
    || (withNetwork && execution.networkWorld === undefined) || (withStorage && execution.storageWorld === undefined))
    throw new Error("A composed world run must carry its process world, the network or storage world it ran and its receipt set.");
  const process = validateProcessWorldEvidence(execution.processWorld);
  const network = withNetwork ? validateNetworkWorldEvidence(execution.networkWorld, { plan: networkPlan, inventory: networkInventory }) : null;
  const storage = withStorage ? validateStorageWorldEvidence(execution.storageWorld, storageWorld) : null;
  const admission = admitComposedWorld({ process: { inventory: execution.processWorld.inventory, plan: execution.processWorld.plan, mechanisms: execution.processWorld.mechanisms },
    ...(withNetwork ? { network: { inventory: networkInventory, plan: networkPlan } } : {}), ...(withStorage ? { storage: storageWorld } : {}) });
  if (storage) for (const engine of storage.engines) for (const name of engine.binding.env)
    if (Object.hasOwn(process.admission.plan.inputs.env, name)) throw new Error(`The process world supplied ${name}, which the storage world bound to its engine.`);
  const world = execution.world;
  if (Object.keys(world).sort().join("\0") !== ["admissionDigest", "kind", "receipts", "version"].join("\0") || world.kind !== "WorldsComposedWorldEvidence" || world.version !== 1)
    throw new Error("The composed world receipt set is invalid.");
  if (world.admissionDigest !== admission.digest) throw new Error("The composed world ran under a different admission.");
  const expected = composedWorldEvidence({ admission, processReceipt: process.receipt, networkReceipt: network?.receipt, storageReceipt: storage?.receipt }).receipts;
  if (assuranceDigest(world.receipts) !== assuranceDigest(expected)) throw new Error("The composed world receipt set does not hold exactly its tiers' receipts.");
  const gaps = [
    ...process.receipt.escapes.map((escape) => ({ tier: "process", code: `uncontrolled-${escape.coordinate.kind}`, coordinate: structuredClone(escape.coordinate), attempts: escape.attempts })),
    ...(network ? networkCutOutcomes(network, now).gaps.map((gap) => ({ tier: "network", code: gap.code, coordinate: structuredClone(gap.coordinate), attempts: gap.attempts })) : []),
    ...(storage ? storage.receipt.escapes.map((escape) => ({ tier: "storage", code: "storage-escape", coordinate: structuredClone(escape.coordinate), attempts: escape.attempts })) : []),
  ];
  return freeze({ admission, process, network, storage, receipts: expected, gaps, digest: assuranceDigest({ admissionDigest: admission.digest, receipts: expected }) });
}

function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
