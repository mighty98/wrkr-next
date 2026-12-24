import { assuranceDigest, canonicalAssuranceJson } from "./assurance-json.mjs";
import { validateBoundaryInventory } from "./boundary-inventory.mjs";
import { admitModuleWorldPlan } from "./module-adapter.mjs";
import { sealWorldExecutionReceipt, validateWorldExecutionReceipt } from "./world-receipt.mjs";

/**
 * Module world evidence: one function entered inside a world whose cut
 * module bindings were answered by a guest control runtime.
 *
 * Observe is the same for every language: the guest reports its control
 * audit and, per cut, how often the stand-in was bound at the importer and
 * how often the importer reached the cut module by another binding. Each cut
 * receipt is a pure function of that report, so a verifier recomputes it
 * instead of trusting it.
 */
export const MODULE_WORLD_LIMITS = Object.freeze({ events: 4096, entries: 1024, value: 256 * 1024, error: 4096, runs: 3 });
const digestHex = /^[a-f0-9]{64}$/u;

/** What the entered function did: returned a JSON value, or failed with an error text. */
export function validateModuleObservation(value) {
  if (!record(value)) throw new Error("Module observation is invalid.");
  exact(value, ["completed", "value", "error"], "module observation");
  if (typeof value.completed !== "boolean") throw new Error("Module observation needs a completed flag.");
  const encoded = canonicalAssuranceJson(value.value);
  if (encoded === undefined || Buffer.byteLength(encoded) > MODULE_WORLD_LIMITS.value) throw new Error("Module observation value must be bounded JSON.");
  if (value.completed ? value.error !== null : (typeof value.error !== "string" || !value.error || value.error.length > MODULE_WORLD_LIMITS.error || value.value !== null))
    throw new Error("A completed observation has no error; a failed one has an error and no value.");
  return freeze({ completed: value.completed, value: structuredClone(value.value), error: value.error });
}

/**
 * The installed package that defines a cut binding, as the guest proved it at
 * run time (a Ruby gem whose require paths hold the constant's definition).
 * It is the guest's claim; Resolve compares it with the package its analysis
 * named before it lets the cut discharge that package.
 */
export function validateModuleProvider(value) {
  if (!record(value)) throw new Error("Module provider is invalid.");
  exact(value, ["package", "version"], "module provider");
  if (typeof value.package !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value.package) || typeof value.version !== "string" || !/^[\x21-\x7e]{1,64}$/u.test(value.version))
    throw new Error("Module provider needs a package name and a version.");
  return { package: value.package, version: value.version };
}

/** The guest's own report: it loaded once, bound these cuts, and saw these escapes. */
export function validateModuleGuestReport(value) {
  if (!record(value)) throw new Error("Module guest report is invalid.");
  exact(value, ["guest", "loads", "installed", "escapes", ...(value.providers === undefined ? [] : ["providers"])], "module guest report");
  if (typeof value.guest !== "string" || !/^[a-z]{2,16}$/u.test(value.guest)) throw new Error("Module guest report names no guest.");
  if (!Number.isSafeInteger(value.loads) || value.loads < 0 || value.loads > 1000) throw new Error("Module guest loads must be a count.");
  // The installed package defining a cut binding, as the guest proved it at run time (see validateModuleProvider).
  if (value.providers !== undefined && (!record(value.providers) || Object.keys(value.providers).length > 256)) throw new Error("Module guest providers are invalid.");
  const providers = value.providers === undefined ? null : Object.fromEntries(Object.entries(value.providers).map(([candidateId, provider]) => [candidateId, validateModuleProvider(provider)]));
  return freeze({ guest: value.guest, loads: value.loads, installed: counts(value.installed, "installed"), escapes: counts(value.escapes, "escapes"), ...(providers ? { providers } : {}) });
}

/** Strictly validates a control audit as `controls.audit()` returns it. */
export function validateControlAudit(value) {
  if (!record(value)) throw new Error("Control audit is invalid.");
  exact(value, ["events", "unused", "unexpected", "pending"], "control audit");
  const events = list(value.events, MODULE_WORLD_LIMITS.events, "events").map((event) => {
    if (!record(event) || typeof event.controlId !== "string" || typeof event.operation !== "string" || !Number.isSafeInteger(event.attempt) || !Number.isSafeInteger(event.callSequence)
      || !(event.completionSequence === null || Number.isSafeInteger(event.completionSequence)) || !digestHex.test(event.argumentDigest ?? "")
      || !["return", "throw", "state", "queue"].includes(event.outcome) || typeof event.committed !== "boolean")
      throw new Error("Control audit event is invalid.");
    return event;
  });
  const unused = list(value.unused, MODULE_WORLD_LIMITS.entries, "unused").map((item) => {
    if (!record(item) || typeof item.controlId !== "string" || typeof item.operation !== "string" || !Number.isSafeInteger(item.remainingOutcomes) || item.remainingOutcomes < 1) throw new Error("Control audit unused entry is invalid.");
    return item;
  });
  const unexpected = list(value.unexpected, MODULE_WORLD_LIMITS.entries, "unexpected").map((item) => {
    if (!record(item) || typeof item.controlId !== "string" || typeof item.operation !== "string" || typeof item.error !== "string") throw new Error("Control audit unexpected entry is invalid.");
    return item;
  });
  const pending = list(value.pending, MODULE_WORLD_LIMITS.entries, "pending").map((item) => {
    if (!record(item) || typeof item.controlId !== "string" || typeof item.operation !== "string") throw new Error("Control audit pending entry is invalid.");
    return item;
  });
  return freeze(structuredClone({ events, unused, unexpected, pending }));
}

/**
 * Which cut owns each control port: a cut owns its own port and every port
 * only its outcomes hand back (a client returning a session). Ports supplied
 * as entry arguments belong to no cut.
 */
export function moduleControlOwners(admission) {
  const owners = new Map();
  const argumentPorts = new Set(markers(admission.plan.inputs.arguments));
  for (const cut of admission.plan.cuts) if (!owners.has(cut.controlId)) owners.set(cut.controlId, cut.candidateId);
  const ports = new Map((admission.plan.controls?.ports ?? []).map((port) => [port.id, port]));
  for (let changed = true; changed;) {
    changed = false;
    for (const [portId, owner] of [...owners]) for (const operation of Object.values(ports.get(portId)?.operations ?? {})) {
      for (const outcome of operation.outcomes) for (const id of markers(outcome.value ?? null))
        if (!owners.has(id) && !argumentPorts.has(id)) { owners.set(id, owner); changed = true; }
    }
  }
  return owners;
}

/** The world execution receipt the guest's report proves, one cut receipt per admitted cut. */
export function moduleWorldReceipt(admission, inventoryValue, auditValue, guestValue) {
  const inventory = validateBoundaryInventory(inventoryValue);
  const audit = validateControlAudit(auditValue);
  const guest = validateModuleGuestReport(guestValue);
  const owners = moduleControlOwners(admission);
  const owned = (candidateId) => (item) => owners.get(item.controlId) === candidateId;
  const candidates = new Map(inventory.candidates.map((candidate) => [candidate.id, candidate]));
  const cuts = admission.plan.cuts.map((cut) => {
    const mine = owned(cut.candidateId);
    const installed = guest.loads > 0 && (guest.installed[cut.candidateId] ?? 0) > 0;
    const base = { candidateId: cut.candidateId, mechanism: admission.mechanisms[cut.candidateId], basis: "synthetic", calibration: null, installed };
    if (!installed) return { ...base, calls: 0, unused: [], unexpected: [], evidenceDigest: null };
    // The cut's own port names its operations; a port its outcomes handed back is named port.operation.
    const name = (item) => item.controlId === cut.controlId ? item.operation : `${item.controlId}.${item.operation}`;
    const events = audit.events.filter(mine);
    const unexpected = new Map();
    for (const item of audit.unexpected.filter(mine)) tally(unexpected, name(item), item.error, 1);
    for (const item of audit.pending.filter(mine)) tally(unexpected, name(item), "call never completed", 1);
    const unused = [];
    for (const item of audit.unused.filter(mine)) {
      if (item.controlId === cut.controlId && cut.operations.includes(item.operation)) unused.push({ operation: item.operation, remaining: item.remainingOutcomes });
      else tally(unexpected, name(item), "outcomes never used", item.remainingOutcomes);
    }
    return {
      ...base, calls: events.length, unused, unexpected: [...unexpected.values()],
      evidenceDigest: assuranceDigest({ events, unused: audit.unused.filter(mine), unexpected: audit.unexpected.filter(mine), pending: audit.pending.filter(mine) }),
    };
  });
  const escapes = Object.entries(guest.escapes).filter(([, attempts]) => attempts > 0).map(([candidateId, attempts]) => {
    const candidate = candidates.get(candidateId);
    if (!candidate) throw new Error(`Module guest reports an escape of an unknown boundary: ${candidateId}.`);
    return { coordinate: candidate.coordinate, disposition: "uncontrolled", attempts, evidenceDigest: null };
  });
  return sealWorldExecutionReceipt({ planDigest: admission.planDigest, inventoryDigest: inventory.digest, adapter: inventory.adapter, cuts, escapes }, admission);
}

/**
 * Re-admits the plan against the inventory with the trusted registry,
 * recomputes the receipt from the guest report and checks every digest.
 */
export function validateModuleWorldEvidence(value, registry) {
  if (!record(value)) throw new Error("Module world evidence is invalid.");
  exact(value, ["kind", "version", "language", "inventory", "plan", "receipt", "observation", "observationDigest", "audit", "guest", "determinismRuns"], "module world evidence");
  if (value.kind !== "WorldsModuleWorldEvidence" || value.version !== 1) throw new Error("Module world evidence kind or version is invalid.");
  const inventory = validateBoundaryInventory(value.inventory);
  const admission = admitModuleWorldPlan(value.plan, inventory, registry);
  if (canonicalAssuranceJson(admission.plan) !== canonicalAssuranceJson(value.plan)) throw new Error("Module world evidence carries a plan that is not in its admitted form.");
  const entry = registry.trusted(inventory.adapter);
  if (value.language !== entry.manifest.language) throw new Error("Module world evidence names another language than its adapter.");
  const receipt = validateWorldExecutionReceipt(value.receipt, admission);
  const recomputed = moduleWorldReceipt(admission, inventory, value.audit, value.guest);
  if (receipt.digest !== recomputed.digest) throw new Error("Module world receipt differs from what the guest report proves.");
  const observation = validateModuleObservation(value.observation);
  if (value.observationDigest !== assuranceDigest(observation)) throw new Error("Module world observation digest is invalid.");
  if (!Number.isSafeInteger(value.determinismRuns) || value.determinismRuns < 1 || value.determinismRuns > MODULE_WORLD_LIMITS.runs) throw new Error("Module world determinism runs are invalid.");
  return freeze({ admission, inventory, receipt, observation, observationDigest: value.observationDigest, audit: validateControlAudit(value.audit), guest: validateModuleGuestReport(value.guest), language: value.language, determinismRuns: value.determinismRuns, entry });
}

/**
 * Rebind: moves an admitted module world to a candidate revision of the same
 * entry. Every cut must name the same binding (importer, specifier, export),
 * still be exact, and be called through the same operations. The arguments,
 * controls and every other part of the plan stay exactly as reviewed; only
 * the inventory digest and the candidate ids move.
 */
export function rebindModuleWorld({ base, candidate, registry }) {
  const admitted = admitModuleWorldPlan(base.plan, base.inventory, registry);
  const target = candidate.inventory;
  if (canonicalAssuranceJson(target.entry) !== canonicalAssuranceJson(base.inventory.entry)) throw Object.assign(new Error('A module world rebinds only to the same entry function'), {code: 'MODULE_REBIND_ENTRY_CHANGED'});
  if (target.adapter.id !== base.inventory.adapter.id) throw Object.assign(new Error('A module world rebinds only through the same adapter'), {code: 'MODULE_REBIND_ADAPTER_CHANGED'});
  const before = new Map(base.inventory.candidates.map(item => [item.id, item]));
  const after = new Map(target.candidates.map(item => [canonicalAssuranceJson(item.coordinate), item]));
  const moved = admitted.plan.cuts.map(cut => {
    const original = before.get(cut.candidateId);
    const next = after.get(canonicalAssuranceJson(original.coordinate));
    if (!next) throw Object.assign(new Error(`The candidate no longer imports the cut binding ${original.coordinate.exportName} from ${original.coordinate.specifier}`), {code: 'MODULE_REBIND_BINDING_REMOVED'});
    if (next.completeness !== 'exact') throw Object.assign(new Error(`The cut binding ${original.coordinate.exportName} is no longer exact: ${next.openFindings.map(item => item.code).join(', ')}`), {code: 'MODULE_REBIND_BINDING_OPEN'});
    if (canonicalAssuranceJson(next.operations) !== canonicalAssuranceJson(original.operations)) throw Object.assign(new Error(`The candidate calls the cut binding ${original.coordinate.exportName} through other operations`), {code: 'MODULE_REBIND_OPERATIONS_CHANGED'});
    return {from: cut.candidateId, to: next.id, coordinate: original.coordinate, cut: {...cut, candidateId: next.id}};
  });
  const plan = {...admitted.plan, inventoryDigest: target.digest, cuts: moved.map(item => item.cut)};
  const admission = admitModuleWorldPlan(plan, target, registry);
  const evidence = {kind: 'WorldsModuleWorldRebinding', version: 1, baseInventoryDigest: base.inventory.digest, candidateInventoryDigest: target.digest,
    basePlanDigest: admitted.planDigest, candidatePlanDigest: admission.planDigest, cuts: moved.map(({from, to, coordinate}) => ({from, to, coordinate}))};
  return Object.freeze({plan: admission.plan, admission, evidence: {...evidence, digest: assuranceDigest(evidence)}});
}

function tally(map, operation, reason, count) {
  const key = `${operation}\0${reason}`;
  const prior = map.get(key);
  if (prior) prior.count += count; else map.set(key, { operation, reason: reason.slice(0, 200), count });
}
function markers(value, found = []) {
  if (Array.isArray(value)) { for (const item of value) markers(item, found); return found; }
  if (!record(value)) return found;
  if (Object.keys(value).length === 1 && typeof value.$control === "string") { found.push(value.$control); return found; }
  for (const item of Object.values(value)) markers(item, found);
  return found;
}
function counts(value, label) {
  if (!record(value) || Object.keys(value).length > MODULE_WORLD_LIMITS.entries) throw new Error(`Module guest ${label} must be a bounded map.`);
  return Object.fromEntries(Object.keys(value).sort().map((key) => {
    if (!/^BND-[a-f0-9]{32}$/u.test(key) || !Number.isSafeInteger(value[key]) || value[key] < 0) throw new Error(`Module guest ${label} must count candidate ids.`);
    return [key, value[key]];
  }));
}
function list(value, max, label) {
  if (!Array.isArray(value) || value.length > max) throw new Error(`Control audit ${label} must be a bounded list.`);
  return value;
}
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`The ${label} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
