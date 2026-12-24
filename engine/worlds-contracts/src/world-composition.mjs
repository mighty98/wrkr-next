import { validateBoundaryInventory } from "./boundary-inventory.mjs";
import { admitProcessWorldPlan } from "./process-world.mjs";
import { admitNetworkWorldPlan, networkWorldBindings } from "./network-world.mjs";
import { admitStorageWorld } from "./storage-world.mjs";

/**
 * How admitted tiers compose into one world: the single composition path for
 * every world made of tiers (a CLI's process world with its network and
 * storage worlds, a service world, a module tier and its peers). Each tier
 * keeps its own inventory, plan, admission and installer; composition only
 * binds them together:
 *
 * - every tier was discovered from the same source for the same entry;
 * - each tier's inventory holds only its own boundaries (the process tier's
 *   include the files its program reads and writes);
 * - no tier appears twice;
 * - a variable one tier binds (a network stand-in's address, a storage
 *   engine's DSN) is set by no other tier.
 *
 * The first tier leads (the process tier, or the module tier of a module
 * world); the others follow in name order, so the tier list, and every digest
 * over it, does not depend on the order a caller supplied them in.
 *
 * A tier is `{ tier, inventory, admit, entry?, binds?, sets? }`: `admit()`
 * runs that tier's own admission (returning at least planDigest,
 * inventoryDigest and adapter) and is called only after the tiers are known
 * to belong together; `entry(admission)` adds fields to the tier's entry in
 * the admission body; `binds(admission)` lists `{ key, what }` the tier binds
 * (`what` completes "which the <tier> world binds ..."); `sets(admission)`
 * lists the variables the tier supplies. This module never admits a plan.
 */
const tierPattern = /^[a-z][a-z0-9-]{1,31}$/u;
/** The boundary tiers a world tier inventories: the process tier also owns the files its program reads and writes. */
const OWNED = Object.freeze({ process: Object.freeze(["process", "filesystem"]) });

export function composeWorldTiers(tiers) {
  if (!Array.isArray(tiers) || !tiers.length || tiers.length > 8) throw new Error("A composed world needs one to eight tiers.");
  const entries = tiers.map((value) => {
    if (!record(value) || typeof value.tier !== "string" || !tierPattern.test(value.tier) || typeof value.admit !== "function") throw new Error("Each world tier needs a name, its inventory and its admission.");
    return { ...value, inventory: validateBoundaryInventory(value.inventory) };
  });
  const names = entries.map((entry) => entry.tier);
  const twice = names.find((name, index) => names.indexOf(name) !== index);
  if (twice) throw new Error(`A composed world names the ${twice} tier twice.`);
  const [lead] = entries;
  for (const entry of entries.slice(1)) {
    if (entry.inventory.source.repository !== lead.inventory.source.repository || entry.inventory.source.revision !== lead.inventory.source.revision)
      throw new Error(`The ${lead.tier} and ${entry.tier} worlds were discovered from different sources.`);
    if (entry.inventory.entry.path !== lead.inventory.entry.path || entry.inventory.entry.symbol !== null) throw new Error(`The ${lead.tier} and ${entry.tier} worlds describe different entries.`);
  }
  for (const entry of entries)
    if (entry.inventory.candidates.some((candidate) => !(OWNED[entry.tier] ?? [entry.tier]).includes(candidate.tier))) throw new Error("Each tier of a composed world inventories only its own boundaries.");
  for (const entry of entries) {
    entry.admission = entry.admit();
    if (!record(entry.admission) || entry.admission.inventoryDigest !== entry.inventory.digest) throw new Error(`The ${entry.tier} tier was admitted against a different inventory.`);
  }
  // A variable a tier binds belongs to it: no other tier may set or bind it too.
  for (const owner of entries) for (const binding of owner.binds?.(owner.admission) ?? [])
    for (const other of entries) {
      if (other === owner) continue;
      const sets = [...(other.sets?.(other.admission) ?? []), ...(other.binds?.(other.admission) ?? []).map((item) => item.key)];
      if (sets.includes(binding.key)) throw new Error(`The ${other.tier} world sets ${binding.key}, which the ${owner.tier} world binds ${binding.what}.`);
    }
  const ordered = [lead, ...entries.slice(1).sort((left, right) => (left.tier < right.tier ? -1 : 1))];
  return freeze({
    admissions: Object.fromEntries(entries.map((entry) => [entry.tier, entry.admission])),
    source: { ...lead.inventory.source }, entry: lead.inventory.entry.path,
    tiers: ordered.map((entry) => ({ tier: entry.tier, planDigest: entry.admission.planDigest, inventoryDigest: entry.admission.inventoryDigest, adapter: { ...entry.admission.adapter }, ...(entry.entry?.(entry.admission) ?? {}) })),
  });
}

/**
 * The tiers every world is made of. A process tier sets the variables its
 * plan supplies (`admit` is the process admission of the world's kind: a CLI
 * process world or a service's); a network tier binds the keys its cuts point
 * at their stand-ins; a storage tier binds each dataset's DSN variable to its
 * engine and names its admitted world in its entry.
 */
export function processTier({ inventory, plan, mechanisms }, admit = admitProcessWorldPlan) {
  return { tier: "process", inventory, admit: () => admit(plan, validateBoundaryInventory(inventory), mechanisms), sets: (admission) => Object.keys(admission.plan.inputs.env) };
}
export function networkTier({ inventory, plan }) {
  return { tier: "network", inventory, admit: () => admitNetworkWorldPlan(plan, validateBoundaryInventory(inventory)),
    binds: (admission) => networkWorldBindings(admission, inventory).map((binding) => ({ key: binding.key, what: "to its stand-in" })) };
}
export function storageTier(storage) {
  return { tier: "storage", inventory: storage?.inventory, admit: () => { const world = admitStorageWorld({ inventory: storage.inventory, plan: storage.plan, datasets: storage.datasets }); return { ...world.admission, world }; },
    entry: (admission) => ({ admittedDigest: admission.world.digest }), binds: (admission) => admission.world.datasets.map((item) => ({ key: item.dsnEnv, what: "to its engine" })) };
}

/** The receipt set of a composed run: each tier's receipt digest, in the admission's tier order. */
export function composedTierReceipts(composition, receipts) {
  if (!record(composition) || !Array.isArray(composition.tiers) || !record(receipts)) throw new Error("A receipt set needs the composition and one receipt per tier.");
  const names = composition.tiers.map((tier) => tier.tier);
  const extra = Object.keys(receipts).filter((tier) => !names.includes(tier));
  if (extra.length) throw new Error(`The composed world has no ${extra[0]} tier.`);
  return freeze(composition.tiers.map((tier) => {
    const digest = receipts[tier.tier]?.digest;
    if (typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(digest)) throw new Error(`The composed world lacks the receipt of its ${tier.tier} tier.`);
    return { tier: tier.tier, planDigest: tier.planDigest, digest };
  }));
}

function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
