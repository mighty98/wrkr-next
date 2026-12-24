import { assuranceDigest, canonicalAssuranceJson } from "./assurance-json.mjs";
import { validateBoundaryCoordinate, validateBoundaryInventory } from "./boundary-inventory.mjs";
import { admitModuleWorldPlan, moduleInventoryAdapter, moduleWorldPlanJsonSchema } from "./module-adapter.mjs";
import { moduleWorldReceipt, validateControlAudit, validateModuleProvider } from "./module-world.mjs";
export { validateModuleProvider };
import { validateProcessWorldEvidence } from "./process-world.mjs";
import { networkCutOutcomes, validateNetworkWorldEvidence } from "./network-world.mjs";
import { validateStorageWorldEvidence } from "./storage-world.mjs";
import { validateWorldExecutionReceipt } from "./world-receipt.mjs";
import { composeWorldTiers, composedTierReceipts } from "./world-composition.mjs";

/**
 * The module tier of a process world (T5 for the compiled and static
 * languages: JVM, .NET, Go, Rust), whose entry is a process rather than one
 * entered function.
 *
 * Its inventory lists only module boundaries a trusted module adapter proved
 * from source: a call from repository code (the importer) to one exported
 * symbol (a function or a type) of another package, crate, assembly or class.
 * A cut replaces exactly the proven call sites (or, for a dependency-injected
 * service, the registered service) with the guest control runtime, which
 * answers each call from the cut's own control port and keeps the audit the
 * cross-language control-runtime vectors define. The receipt is the module
 * world receipt that audit proves (moduleWorldReceipt), so a consumer
 * re-derives it instead of trusting it.
 *
 * The tier runs together with the other tiers of the same run (the process
 * world of a CLI entry, a network world, a storage world) under one
 * admission and one receipt set (admitModuleTierWorld).
 */
export const MODULE_GUEST_LIMITS = Object.freeze({ sites: 4096, escapes: 256, bytes: 4 * 1024 * 1024 });
export const MODULE_GUEST_PLAN_PATH = "/worlds-world/module-plan.json";
export const MODULE_GUEST_AUDIT_PATH = "/worlds-world/module-audit.json";
/** The environment a guest reads: where its plan is and where it writes its audit (after every change, by atomic rename). */
export const MODULE_GUEST_ENV = Object.freeze({ WORLDS_MODULE_PLAN: MODULE_GUEST_PLAN_PATH, WORLDS_MODULE_AUDIT: MODULE_GUEST_AUDIT_PATH });
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const codePattern = /^[a-z][a-z0-9-]{1,63}$/u;

/**
 * Module-tier admission: module world admission (trusted adapter, its own
 * mechanism, modes and port kinds) over a module inventory of a process
 * entry. The plan supplies no inputs at all (the process tier does), no
 * network models, clock or seed; it cuts at least one module boundary and
 * gives every cut its own control port, so each audit entry belongs to
 * exactly one cut.
 */
export function admitModuleTierPlan(plan, inventoryValue, registry) {
  const { inventory } = moduleInventoryAdapter(inventoryValue, registry);
  if (inventory.entry.symbol !== null) throw new Error("A module tier of a process world describes a process entry, not an entered function.");
  const admission = admitModuleWorldPlan(plan, inventory, registry);
  if (admission.plan.inputs.arguments.length) throw new Error("A module tier supplies no inputs; the process tier of the same world does.");
  if (admission.plan.networkModels.length || admission.plan.clock !== null || admission.plan.randomSeed !== null) throw new Error("A module tier takes no network models, clock or random seed.");
  if (!admission.plan.cuts.length) throw new Error("A module tier must cut at least one module boundary.");
  const ports = admission.plan.cuts.map((cut) => cut.controlId);
  if (new Set(ports).size !== ports.length) throw new Error("Each module cut needs its own control port.");
  return admission;
}

/** The world-author schema for one module-tier inventory: module cuts and their control ports only. */
export function moduleTierPlanJsonSchema(inventoryValue, registry) {
  const { inventory } = moduleInventoryAdapter(inventoryValue, registry);
  const schema = structuredClone(moduleWorldPlanJsonSchema(inventory, registry));
  const inputs = schema.properties.inputs.properties;
  inputs.arguments = { type: "array", maxItems: 0 };
  inputs.argv = { type: "array", maxItems: 0 };
  inputs.env = { type: "object", maxProperties: 0 };
  inputs.stdin = { type: "null" };
  inputs.files = { type: "array", maxItems: 0 };
  schema.properties.cuts.minItems = 1;
  schema.properties.controls = schema.properties.controls.anyOf.find((item) => item.type === "object");
  schema.properties.networkModels = { type: "array", maxItems: 0 };
  schema.properties.clock = { type: "null" };
  schema.properties.randomSeed = { type: "null" };
  schema.description = `The module tier of a controlled world for one process entry: which proven module boundaries to cut and the control port that answers each. Each cut has its own port, whose operations are exactly the cut's operations. ${schema.description}`;
  return freeze(schema);
}

/**
 * What the host hands the guest: the admitted controls and, per cut, its
 * port, operations and the source coordinate and anchors the installer must
 * find. The guest installs exactly these sites and nothing else.
 */
export function moduleGuestPlan(admission, inventoryValue) {
  const inventory = validateBoundaryInventory(inventoryValue);
  if (admission?.inventoryDigest !== inventory.digest) throw new Error("Module guest plan needs the inventory its admission was made for.");
  const candidates = new Map(inventory.candidates.map((candidate) => [candidate.id, candidate]));
  const cuts = admission.plan.cuts.map((cut) => {
    const candidate = candidates.get(cut.candidateId);
    return { candidateId: cut.candidateId, controlId: cut.controlId, operations: [...cut.operations], coordinate: { ...candidate.coordinate },
      anchors: candidate.anchors.map((anchor) => ({ path: anchor.path, startLine: anchor.startLine, endLine: anchor.endLine })) };
  });
  return freeze({ kind: "WorldsModuleGuestPlan", version: 1, planDigest: admission.planDigest, mechanism: admission.mechanisms[cuts[0]?.candidateId] ?? null, controls: structuredClone(admission.plan.controls), cuts });
}

/**
 * Validates the audit file a guest wrote. `installed` lists, per cut, how many
 * source sites (or registered services) the guest replaced and how; a cut it
 * could not install is listed in `refused` with the reason. `audit` is the
 * control-runtime audit exactly as the conformance vectors define it.
 * `escapes` are crossings of a cut boundary that reached the real code.
 */
export function validateModuleGuestAudit(value) {
  if (!record(value)) throw new Error("Module guest audit is invalid.");
  exact(value, ["kind", "version", "planDigest", "guest", "installed", "refused", "audit", "escapes"], "module guest audit");
  if (value.kind !== "WorldsModuleGuestAudit" || value.version !== 1) throw new Error("Module guest audit kind or version is invalid.");
  if (Buffer.byteLength(canonicalAssuranceJson(value)) > MODULE_GUEST_LIMITS.bytes) throw new Error("Module guest audit exceeds its byte limit.");
  if (!digestPattern.test(value.planDigest ?? "")) throw new Error("Module guest audit planDigest is invalid.");
  if (!record(value.guest)) throw new Error("Module guest identity is invalid.");
  exact(value.guest, ["language", "mechanism", "runtime"], "module guest identity");
  if (![value.guest.language, value.guest.mechanism, value.guest.runtime].every((item) => typeof item === "string" && /^[\x21-\x7e]{1,128}$/u.test(item))) throw new Error("Module guest identity is invalid.");
  const installed = bounded(value.installed, MODULE_GUEST_LIMITS.sites, "installed").map((item) => {
    if (!record(item)) throw new Error("Module guest installation is invalid.");
    exact(item, ["candidateId", "sites", "method", ...(item.provider === undefined ? [] : ["provider"])], "module guest installation");
    if (typeof item.candidateId !== "string" || !Number.isSafeInteger(item.sites) || item.sites < 1 || typeof item.method !== "string" || !codePattern.test(item.method))
      throw new Error("Module guest installation needs a candidate id, a positive site count and a kebab-case method.");
    return { candidateId: item.candidateId, sites: item.sites, method: item.method, ...(item.provider === undefined ? {} : { provider: validateModuleProvider(item.provider) }) };
  });
  const refused = bounded(value.refused, MODULE_GUEST_LIMITS.sites, "refused").map((item) => {
    if (!record(item)) throw new Error("Module guest refusal is invalid.");
    exact(item, ["candidateId", "reason"], "module guest refusal");
    if (typeof item.candidateId !== "string" || typeof item.reason !== "string" || !item.reason.trim() || item.reason.length > 500) throw new Error("Module guest refusal needs a candidate id and a bounded reason.");
    return { candidateId: item.candidateId, reason: item.reason };
  });
  const ids = [...installed, ...refused].map((item) => item.candidateId);
  if (new Set(ids).size !== ids.length) throw new Error("Module guest audit reports one cut twice.");
  const audit = validateControlAudit(value.audit);
  const escapes = bounded(value.escapes, MODULE_GUEST_LIMITS.escapes, "escapes").map((item) => {
    if (!record(item)) throw new Error("Module guest escape is invalid.");
    exact(item, ["coordinate", "attempts"], "module guest escape");
    const coordinate = validateBoundaryCoordinate(item.coordinate);
    if (coordinate.kind !== "module" || !Number.isSafeInteger(item.attempts) || item.attempts < 1) throw new Error("Module guest escape needs a module coordinate and an attempt count.");
    return { coordinate, attempts: item.attempts };
  });
  return freeze({ kind: value.kind, version: 1, planDigest: value.planDigest, guest: { ...value.guest }, installed, refused, audit: structuredClone(audit), escapes });
}

/**
 * The module tier's execution receipt: exactly the module world receipt the
 * guest audit proves. A cut is installed when the guest replaced at least one
 * site and refused none; a guest that wrote no audit never loaded.
 */
export function sealModuleTierReceipt({ admission, inventory: inventoryValue, guestAudit }) {
  const inventory = validateBoundaryInventory(inventoryValue);
  const audit = validateModuleGuestAudit(guestAudit);
  if (audit.planDigest !== admission.planDigest) throw new Error("The module guest audit is for a different admitted plan.");
  const cuts = new Map(admission.plan.cuts.map((cut) => [cut.candidateId, cut]));
  for (const item of [...audit.installed, ...audit.refused]) if (!cuts.has(item.candidateId)) throw new Error(`The module guest reports a cut that was not admitted: ${item.candidateId}.`);
  const ports = new Set(admission.plan.cuts.map((cut) => cut.controlId));
  for (const entry of [...audit.audit.events, ...audit.audit.unexpected, ...audit.audit.unused, ...audit.audit.pending])
    if (!ports.has(entry.controlId)) throw new Error(`The module guest audit names a control port no cut owns: ${String(entry.controlId)}.`);
  const candidates = new Map(inventory.candidates.map((candidate) => [canonicalAssuranceJson(candidate.coordinate), candidate.id]));
  const installed = Object.fromEntries(audit.installed.filter((item) => !audit.refused.some((refusal) => refusal.candidateId === item.candidateId)).map((item) => [item.candidateId, item.sites]));
  const escapes = {};
  for (const escape of audit.escapes) {
    const id = candidates.get(canonicalAssuranceJson(escape.coordinate));
    if (!id || !cuts.has(id)) throw new Error("The module guest reports an escape of a boundary that is not cut.");
    escapes[id] = (escapes[id] ?? 0) + escape.attempts;
  }
  return moduleWorldReceipt(admission, inventory, audit.audit, { guest: guestName(audit.guest.language), loads: audit.guest.runtime === "not-loaded" ? 0 : 1, installed, escapes });
}

/**
 * Re-admits the module tier from its evidence with the trusted registry and
 * re-derives its receipt from the guest audit; the evidence's receipt must be
 * exactly that one.
 */
export function validateModuleTierEvidence(value, registry) {
  if (!record(value)) throw new Error("Module tier evidence is invalid.");
  exact(value, ["kind", "version", "inventory", "plan", "receipt", "guestAudit"], "module tier evidence");
  if (value.kind !== "WorldsModuleTierEvidence" || value.version !== 1) throw new Error("Module tier evidence kind or version is invalid.");
  const { inventory, entry } = moduleInventoryAdapter(value.inventory, registry);
  const admission = admitModuleTierPlan(value.plan, inventory, registry);
  if (canonicalAssuranceJson(admission.plan) !== canonicalAssuranceJson(value.plan)) throw new Error("Module tier evidence carries a plan that is not in its admitted form.");
  const receipt = validateWorldExecutionReceipt(value.receipt, admission);
  const guestAudit = validateModuleGuestAudit(value.guestAudit);
  if (guestAudit.guest.language !== entry.manifest.language || guestAudit.guest.mechanism !== entry.manifest.mechanism) throw new Error("The module audit was written by a guest of another language or mechanism.");
  const derived = sealModuleTierReceipt({ admission, inventory, guestAudit });
  if (derived.digest !== receipt.digest) throw new Error("The module tier receipt is not the one its guest audit implies.");
  return freeze({ inventory, admission, receipt, guestAudit, entry });
}

/**
 * The module tier as one tier of a world it does not lead (a service world,
 * whose lead is the process tier): its plan is admitted by module-tier
 * admission with the trusted registry, through the one world composition.
 */
export function moduleTierInput({ inventory, plan }, registry) {
  return Object.freeze({ tier: "module", inventory, admit: () => admitModuleTierPlan(plan, validateBoundaryInventory(inventory), registry) });
}

/** One tier a module tier runs together with, named by its own admission: the process world of a CLI entry, a network world, a storage world. */
export function moduleTierPeer(tier, admission, inventoryValue) {
  const inventory = validateBoundaryInventory(inventoryValue);
  if (typeof tier !== "string" || !/^[a-z][a-z0-9-]{1,31}$/u.test(tier) || tier === "module") throw new Error("A module tier peer needs the name of another tier.");
  if (admission?.inventoryDigest !== inventory.digest || !/^sha256:[a-f0-9]{64}$/u.test(admission?.planDigest ?? "")) throw new Error(`The ${tier} tier admission does not belong to its inventory.`);
  return Object.freeze({ tier, inventory, admit: () => ({ planDigest: admission.planDigest, inventoryDigest: inventory.digest, adapter: { ...inventory.adapter } }) });
}

/**
 * One admission binding the module tier to every other tier of the same run
 * (its peers), through the one world composition: the same source and
 * entry, each tier named by its own plan and inventory digests and holding
 * only its own boundaries. A CLI entry's module tier always has its process
 * world as a peer and may have a network world, a storage world or both; a
 * service session's module tier runs beside the session's network world, if
 * any. No peer can stand in for the module tier, and an escape in any tier is
 * a gap.
 */
export function admitModuleTierWorld({ module, peers = [] } = {}, registry) {
  if (!record(module) || !Array.isArray(peers)) throw new Error("A module tier world needs its module tier and a list of peer tiers.");
  const composition = composeWorldTiers([{ tier: "module", inventory: module.inventory, admit: () => admitModuleTierPlan(module.plan, validateBoundaryInventory(module.inventory), registry) }, ...peers]);
  const body = { kind: "WorldsModuleTierWorldAdmission", version: 1, source: { ...composition.source }, entry: composition.entry, tiers: structuredClone(composition.tiers) };
  return freeze({ module: composition.admissions.module, peers: composition.tiers.slice(1), composition, body, digest: assuranceDigest(body) });
}

/** The receipt set of one run with a module tier: the admission it ran under and every tier's receipt. */
export function moduleTierWorldEvidence({ admission, moduleReceipt, peerReceipts = {} }) {
  return freeze({ kind: "WorldsModuleTierWorldEvidence", version: 1, admissionDigest: admission.digest,
    receipts: composedTierReceipts(admission.composition, { module: moduleReceipt, ...peerReceipts }) });
}

/**
 * Re-admits a run's module tier and its peers from execution evidence: the
 * process world (when the evidence carries one), the network world (when the
 * proof asked for one; its plan and inventory come from the request), the
 * storage world (likewise, from the request), and any further tier a caller
 * has already verified (`peers`: {tier, admission,
 * inventory, receipt, gaps}). Checks the module tier receipt against its guest
 * audit, the receipt set against exactly this admission, and names every
 * escape of every tier as a gap.
 */
export function validateModuleTierWorldEvidence(execution, registry, { networkPlan, networkInventory, storageWorld, peers = [], now = Date.now() } = {}) {
  if (!record(execution) || !record(execution.moduleTier) || !record(execution.moduleTierSet)) throw new Error("A run with a module tier must carry its module tier and its receipt set.");
  const module = validateModuleTierEvidence(execution.moduleTier, registry);
  const verified = [];
  let process = null, network = null;
  if (execution.processWorld !== undefined) {
    process = validateProcessWorldEvidence(execution.processWorld);
    verified.push({ tier: "process", admission: process.admission, inventory: execution.processWorld.inventory, receipt: process.receipt,
      gaps: process.receipt.escapes.map((escape) => ({ code: `uncontrolled-${escape.coordinate.kind}`, coordinate: structuredClone(escape.coordinate), attempts: escape.attempts })) });
  }
  if (execution.networkWorld !== undefined) {
    if (networkPlan === undefined || networkInventory === undefined) throw new Error("A module tier world with a network world needs the network plan and inventory the proof asked for.");
    network = validateNetworkWorldEvidence(execution.networkWorld, { plan: networkPlan, inventory: networkInventory });
    verified.push({ tier: "network", admission: network.admission, inventory: networkInventory, receipt: network.receipt,
      gaps: networkCutOutcomes(network, now).gaps.map((gap) => ({ code: gap.code, coordinate: structuredClone(gap.coordinate), attempts: gap.attempts })) });
  }
  let storage = null;
  if (execution.storageWorld !== undefined) {
    if (storageWorld === undefined) throw new Error("A module tier world with a storage world needs the storage world the proof asked for.");
    storage = validateStorageWorldEvidence(execution.storageWorld, storageWorld);
    verified.push({ tier: "storage", admission: storage.admission, inventory: storageWorld.inventory, receipt: storage.receipt,
      gaps: storage.receipt.escapes.map((escape) => ({ code: "storage-escape", coordinate: structuredClone(escape.coordinate), attempts: escape.attempts })) });
  }
  verified.push(...peers);
  const admission = admitModuleTierWorld({ module: { inventory: execution.moduleTier.inventory, plan: execution.moduleTier.plan }, peers: verified.map((peer) => moduleTierPeer(peer.tier, peer.admission, peer.inventory)) }, registry);
  const set = execution.moduleTierSet;
  exact(set, ["kind", "version", "admissionDigest", "receipts"], "module tier world receipt set");
  if (set.kind !== "WorldsModuleTierWorldEvidence" || set.version !== 1) throw new Error("The module tier world receipt set is invalid.");
  if (set.admissionDigest !== admission.digest) throw new Error("The module tier and its peers ran under a different admission.");
  const expected = moduleTierWorldEvidence({ admission, moduleReceipt: module.receipt, peerReceipts: Object.fromEntries(verified.map((peer) => [peer.tier, peer.receipt])) }).receipts;
  if (assuranceDigest(set.receipts) !== assuranceDigest(expected)) throw new Error("The module tier world receipt set does not hold exactly its tiers' receipts.");
  const gaps = [
    ...verified.flatMap((peer) => (peer.gaps ?? []).map((gap) => ({ tier: peer.tier, ...gap }))),
    ...module.receipt.escapes.map((escape) => ({ tier: "module", code: "uncontrolled-module", coordinate: structuredClone(escape.coordinate), attempts: escape.attempts })),
  ];
  return freeze({ admission, module, process, network, storage, receipts: expected, gaps, digest: assuranceDigest({ admissionDigest: admission.digest, receipts: expected }) });
}

/** The module world guest name of a module language: a short lower-case slug. */
function guestName(language) { return String(language).replace(/[^a-z]/gu, "").slice(0, 16).padEnd(2, "x"); }
function bounded(value, max, label) {
  if (!Array.isArray(value) || value.length > max) throw new Error(`Module guest audit ${label} must be a list of at most ${max} items.`);
  return value;
}
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`The ${label} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
