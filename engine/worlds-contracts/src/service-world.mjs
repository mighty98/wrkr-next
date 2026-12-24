import { assuranceDigest } from "./assurance-json.mjs";
import { validateBoundaryInventory } from "./boundary-inventory.mjs";
import { admitProcessWorldPlan, processWorldPlanJsonSchema, PROCESS_WORLD_LIMITS, WRITE_CHANGES } from "./process-world.mjs";
import { networkCutOutcomes, validateNetworkWorldEvidence } from "./network-world.mjs";
import { validateWorldExecutionReceipt } from "./world-receipt.mjs";
import { validateStorageWorldEvidence } from "./storage-world.mjs";
import { moduleTierInput, validateModuleTierEvidence } from "./module-tier.mjs";
import { composeWorldTiers, composedTierReceipts, networkTier, processTier, storageTier } from "./world-composition.mjs";

/**
 * A service world: the process world of a long-running HTTP service, composed
 * with the service's other tiers (its network world, a storage world, ...).
 *
 * The process tier supplies the service's env and files as cuts on the
 * boundaries that read them, cuts its clock and randomness through the same
 * guests a CLI process world uses, and observes its write-diff. A service is
 * started by its own image command, so a service world supplies no argv or
 * stdin and does not observe exit status or output streams: its observation
 * is the responses to the proof's requests and the files it wrote.
 *
 * The clock is per request. A world with a clock is frozen (stepMs 0: every
 * read returns the same instant) or stepped (each read advances one step).
 * `requestClock` holds one entry per request: an ISO instant the world's wall
 * clock is moved to before that request is sent, or null to keep running.
 * Instants never go back and never precede the plan's clock start. Every
 * request is a segment of the receipt with the clock reads it made.
 *
 * Determinism: the request sequence runs against two fresh instances of the
 * service in the same world. Their responses, write-diffs and outside calls
 * must agree, or the world is refused and the differing fields are named.
 */
export const SERVICE_WORLD_LIMITS = Object.freeze({ requests: 16, instances: 2, differences: 16 });
export const SERVICE_CLOCK_MODES = Object.freeze(["frozen", "stepped"]);
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const NOT_SUPPLIED = Object.freeze(["argv", "stdin"]);
const NOT_OBSERVED = Object.freeze(["exit", "stdout", "stderr"]);
const SEGMENT_COUNTERS = Object.freeze(["wallReads", "wallAnswers", "monotonicReads", "monotonicAnswers", "randomCalls", "randomBytes"]);

/** Process-world admission restricted to what a service world installs: env, files, clock and randomness. */
export function admitServiceProcessWorldPlan(plan, inventoryValue, adapterMechanisms) {
  const inventory = validateBoundaryInventory(inventoryValue);
  const admission = admitProcessWorldPlan(plan, inventory, adapterMechanisms);
  const candidates = new Map(inventory.candidates.map((candidate) => [candidate.id, candidate]));
  for (const cut of admission.plan.cuts) {
    const coordinate = candidates.get(cut.candidateId).coordinate;
    if (coordinate.kind !== "process") continue;
    if (NOT_SUPPLIED.includes(coordinate.channel)) throw new Error(`A service world supplies no ${coordinate.channel}: the service is started by its own image command.`);
    if (NOT_OBSERVED.includes(coordinate.channel)) throw new Error(`A service world observes responses and writes, not ${coordinate.channel === "exit" ? "exit status" : coordinate.channel}.`);
  }
  return admission;
}

/** The per-request clock schedule, checked against the admitted process plan. */
export function admitRequestClock(requestClock, { plan, inventory }) {
  if (!Array.isArray(requestClock) || requestClock.length < 1 || requestClock.length > SERVICE_WORLD_LIMITS.requests) throw new Error(`A service world schedules one to ${SERVICE_WORLD_LIMITS.requests} requests.`);
  const wallCut = plan.clock !== null && plan.cuts.some((cut) => inventory?.candidates.find((candidate) => candidate.id === cut.candidateId)?.coordinate.source === "wall");
  let floor = plan.clock === null ? null : Date.parse(plan.clock.start);
  return Object.freeze(requestClock.map((instant, index) => {
    if (instant === null) return null;
    if (!wallCut) throw new Error("A request can move the clock only in a world that cuts the wall clock.");
    if (typeof instant !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(instant) || Number.isNaN(Date.parse(instant))) throw new Error(`Request ${index} clock must be a UTC ISO instant.`);
    if (Date.parse(instant) < floor) throw new Error(`Request ${index} moves the clock back; a service world's clock never goes back.`);
    floor = Date.parse(instant);
    return new Date(floor).toISOString();
  }));
}

/** frozen, stepped, or null for a world without a clock. */
export function serviceClockMode(plan) { return plan.clock === null ? null : plan.clock.stepMs === 0 ? "frozen" : "stepped"; }

/**
 * The world-author schema for a service world: the process plan restricted
 * to env, file, clock and random cuts, and one clock entry per request.
 */
export function serviceWorldInputJsonSchema(inventoryValue, adapterMechanisms, { requests }) {
  const inventory = validateBoundaryInventory(inventoryValue);
  if (!Number.isSafeInteger(requests) || requests < 1 || requests > SERVICE_WORLD_LIMITS.requests) throw new Error(`A service world schedules one to ${SERVICE_WORLD_LIMITS.requests} requests.`);
  const plan = structuredClone(processWorldPlanJsonSchema(inventory, adapterMechanisms));
  const excluded = new Set(inventory.candidates.filter((candidate) => candidate.coordinate.kind === "process" && [...NOT_SUPPLIED, ...NOT_OBSERVED].includes(candidate.coordinate.channel)).map((candidate) => candidate.id));
  const cuts = plan.properties.cuts;
  const offered = (cuts.items?.anyOf ?? []).filter((item) => !excluded.has(item.properties.candidateId.enum[0]));
  cuts.maxItems = offered.length;
  if (offered.length) cuts.items = { anyOf: offered }; else delete cuts.items;
  plan.properties.inputs.properties.argv = { type: "array", maxItems: 0 };
  plan.properties.inputs.properties.stdin = { type: "null" };
  plan.description = "A controlled world for one HTTP service. Supply env and files only through cuts on the boundaries that read them; cut the clock and randomness to make responses reproducible. Install mechanisms and fidelity are decided by Worlds, not by this plan.";
  return freeze({
    $schema: "https://json-schema.org/draft/2020-12/schema", title: "WorldsServiceWorldInput", type: "object", additionalProperties: false, required: ["plan", "requestClock"],
    properties: {
      plan,
      requestClock: { type: "array", minItems: requests, maxItems: requests, description: "One entry per request, in order: the UTC instant the wall clock is moved to before the request, or null to let it keep running. Needs a wall clock cut; instants never go back.",
        items: { anyOf: [{ type: "null" }, { type: "string", format: "date-time" }] } },
    },
  });
}

/**
 * One admission for a service world: the process tier, its request clock,
 * and every other tier (networkTier, storageTier or any tier of
 * world-composition) bound to the same source and entry.
 */
export function admitServiceWorld({ process, requestClock, tiers = [] } = {}) {
  if (!record(process) || !Array.isArray(tiers)) throw new Error("A service world needs its process world and a list of other tiers.");
  const inventory = validateBoundaryInventory(process.inventory);
  const composition = composeWorldTiers([processTier({ inventory, plan: process.plan, mechanisms: process.mechanisms }, admitServiceProcessWorldPlan), ...tiers]);
  const processAdmission = composition.admissions.process;
  const schedule = admitRequestClock(requestClock, { plan: processAdmission.plan, inventory });
  const body = { kind: "WorldsServiceWorldAdmission", version: 1, source: { ...composition.source }, entry: composition.entry,
    clock: { mode: serviceClockMode(processAdmission.plan), requestClock: [...schedule] }, instances: SERVICE_WORLD_LIMITS.instances, tiers: structuredClone(composition.tiers) };
  return freeze({ process: processAdmission, admissions: composition.admissions, composition, requestClock: schedule, body, digest: assuranceDigest(body) });
}

/** What a service world observed: the digest of its responses and its write-diff. */
export function validateServiceObservation(value) {
  if (!record(value)) throw new Error("Service observation is invalid.");
  exact(value, ["outputDigest", "writes"], "service observation");
  if (!digestPattern.test(value.outputDigest ?? "")) throw new Error("Service observation needs the digest of its responses.");
  if (!Array.isArray(value.writes) || value.writes.length > PROCESS_WORLD_LIMITS.writes) throw new Error("Service observation writes must be a bounded list.");
  const writes = value.writes.map((write) => {
    if (!record(write)) throw new Error("Service write is invalid.");
    exact(write, ["path", "change", "digest", "bytes", "content"], "service write");
    if (typeof write.path !== "string" || !write.path.startsWith("/") || write.path.includes("\0") || write.path.split("/").slice(1).some((part) => !part || part === "." || part === "..")) throw new Error("Service write path must be a normalised absolute path.");
    if (!WRITE_CHANGES.includes(write.change)) throw new Error("Service write change must be added, modified or deleted.");
    if (write.change === "deleted" ? write.digest !== null || write.bytes !== null || write.content !== null : !digestPattern.test(write.digest ?? "") || !Number.isSafeInteger(write.bytes) || write.bytes < 0
      || (write.content !== null && (typeof write.content !== "string" || Buffer.byteLength(write.content) !== write.bytes || write.bytes > PROCESS_WORLD_LIMITS.writeContent)))
      throw new Error("Service write needs its digest, size and, at most, its exact bounded text.");
    return { path: write.path, change: write.change, digest: write.digest, bytes: write.bytes, content: write.content };
  });
  for (let index = 1; index < writes.length; index += 1) if (writes[index - 1].path >= writes[index].path) throw new Error("Service writes must be unique and sorted by path.");
  return freeze({ outputDigest: value.outputDigest, writes });
}

/** The digest both instances must agree on: responses, writes and the outside calls each tier saw. */
export function serviceInstanceDigest({ observationDigest, outsideDigest }) { return assuranceDigest({ observationDigest, outsideDigest }); }

/**
 * Names the fields where two instances of a service world differ, as JSON
 * paths (`output.steps[1].body.id`, `writes[/app/data.json]`,
 * `outside.network.cuts[0].calls`), at most SERVICE_WORLD_LIMITS.differences.
 */
export function serviceWorldDifferences(left, right) {
  const found = [];
  const walk = (a, b, at) => {
    if (found.length >= SERVICE_WORLD_LIMITS.differences) return;
    if (Object.is(a, b)) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      const keyed = at.endsWith("writes") && [...a, ...b].every((item) => record(item) && typeof item.path === "string");
      if (keyed) {
        const paths = [...new Set([...a, ...b].map((item) => item.path))].sort();
        for (const file of paths) walk(a.find((item) => item.path === file), b.find((item) => item.path === file), `${at}[${file}]`);
        return;
      }
      if (a.length !== b.length) { found.push(`${at}.length`); return; }
      a.forEach((item, index) => walk(item, b[index], `${at}[${index}]`));
      return;
    }
    if (record(a) && record(b)) {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) walk(a[key], b[key], at ? `${at}.${key}` : key);
      return;
    }
    found.push(at || "(value)");
  };
  walk(left, right, "");
  return Object.freeze(found);
}

/**
 * Re-admits a service world from the execution evidence and the tiers the
 * proof asked for, checks the process receipt, the request segments, that
 * both instances agreed and that the receipt set holds exactly each tier's
 * receipt, and returns every escape of any tier as a named gap.
 *
 * `networkPlan`/`networkInventory` re-admit the network tier, and
 * `storageWorld` (the storage world the proof asked for) the storage tier,
 * and `moduleRegistry` (the trusted module adapter registry) the module tier,
 * when the execution carries one. `tiers` adds any other tier as
 * `{ tier, inventory, admit, receipt }`, its receipt already validated by
 * that tier's own contract.
 */
export function validateServiceWorldExecution(execution, { networkPlan, networkInventory, storageWorld, moduleRegistry, tiers = [], now = Date.now() } = {}) {
  if (!record(execution) || !record(execution.serviceWorld)) throw new Error("A service world run must carry its service world evidence.");
  const value = execution.serviceWorld;
  exact(value, ["kind", "version", "admissionDigest", "inventory", "plan", "mechanisms", "requestClock", "receipt", "observation", "observationDigest", "segments", "control", "instances", "receipts"], "service world evidence");
  if (value.kind !== "WorldsServiceWorldEvidence" || value.version !== 1) throw new Error("Service world evidence kind or version is invalid.");
  if ((execution.networkWorld === undefined) !== (networkPlan === undefined)) throw new Error("A service world's network tier must be both asked for and run.");
  const network = execution.networkWorld === undefined ? null : validateNetworkWorldEvidence(execution.networkWorld, { plan: networkPlan, inventory: networkInventory });
  if ((execution.storageWorld === undefined) !== (storageWorld === undefined)) throw new Error("A service world's storage tier must be both asked for and run.");
  const storage = execution.storageWorld === undefined ? null : validateStorageWorldEvidence(execution.storageWorld, storageWorld);
  // A module tier is re-admitted with the trusted module adapter registry and its receipt re-derived from its guest audit.
  if (execution.moduleTier !== undefined && moduleRegistry === undefined) throw new Error("A service world with a module tier is checked against the trusted module adapter registry.");
  const module = execution.moduleTier === undefined ? null : validateModuleTierEvidence(execution.moduleTier, moduleRegistry);
  const others = tiers.map((tier) => { if (!record(tier) || !record(tier.receipt)) throw new Error("Each extra tier needs its validated receipt."); return tier; });
  const admission = admitServiceWorld({ process: { inventory: value.inventory, plan: value.plan, mechanisms: value.mechanisms }, requestClock: value.requestClock,
    tiers: [...(network ? [networkTier({ inventory: networkInventory, plan: networkPlan })] : []), ...(storage ? [storageTier(storageWorld)] : []), ...(module ? [moduleTierInput({ inventory: execution.moduleTier.inventory, plan: execution.moduleTier.plan }, moduleRegistry)] : []), ...others.map(({ receipt: _receipt, ...tier }) => tier)] });
  if (value.admissionDigest !== admission.digest) throw new Error("The service world ran under a different admission.");
  const receipt = validateWorldExecutionReceipt(value.receipt, admission.process);
  const observation = validateServiceObservation(value.observation);
  if (value.observationDigest !== assuranceDigest(observation)) throw new Error("Service world observation digest does not match the observation.");
  if (execution.outputDigest !== undefined && execution.outputDigest !== observation.outputDigest) throw new Error("The service output differs from the responses its world observed.");
  const control = counters(value.control);
  const segments = segmentList(value.segments, admission.requestClock, control);
  if (!Array.isArray(value.instances) || value.instances.length !== SERVICE_WORLD_LIMITS.instances) throw new Error(`A service world runs its requests against ${SERVICE_WORLD_LIMITS.instances} fresh instances.`);
  const instances = value.instances.map((instance) => {
    if (!record(instance)) throw new Error("Service instance is invalid.");
    exact(instance, ["observationDigest", "outsideDigest", "digest"], "service instance");
    if (!digestPattern.test(instance.observationDigest ?? "") || (instance.outsideDigest !== null && !digestPattern.test(instance.outsideDigest ?? "")) || instance.digest !== serviceInstanceDigest(instance)) throw new Error("Service instance digests are invalid.");
    return { observationDigest: instance.observationDigest, outsideDigest: instance.outsideDigest, digest: instance.digest };
  });
  if (new Set(instances.map((instance) => instance.digest)).size !== 1 || instances[0].observationDigest !== value.observationDigest) throw new Error("The service world's instances disagree; a nondeterministic world is refused, never passed.");
  if ((instances[0].outsideDigest === null) !== (network === null && storage === null && module === null && others.length === 0)) throw new Error("The service instances must record the outside calls of every outside tier.");
  const receipts = composedTierReceipts(admission.composition, { process: receipt, ...(network ? { network: network.receipt } : {}), ...(storage ? { storage: storage.receipt } : {}), ...(module ? { module: module.receipt } : {}), ...Object.fromEntries(others.map((tier) => [tier.tier, tier.receipt])) });
  if (assuranceDigest(value.receipts) !== assuranceDigest(receipts)) throw new Error("The service world receipt set does not hold exactly its tiers' receipts.");
  const gaps = [
    ...receipt.escapes.map((escape) => ({ tier: "process", code: `uncontrolled-${escape.coordinate.kind}`, coordinate: structuredClone(escape.coordinate), attempts: escape.attempts,
      detail: `The service world observed ${escape.attempts} ${escape.coordinate.kind} access${escape.attempts === 1 ? "" : "es"} that no admitted cut controlled.` })),
    ...(network ? networkCutOutcomes(network, now).gaps.map((gap) => ({ tier: "network", code: gap.code, coordinate: structuredClone(gap.coordinate), attempts: gap.attempts, detail: gap.detail })) : []),
    ...(module ? module.receipt.escapes.map((escape) => ({ tier: "module", code: "uncontrolled-module", coordinate: structuredClone(escape.coordinate), attempts: escape.attempts, detail: `The service world's module tier saw ${escape.attempts} call${escape.attempts === 1 ? "" : "s"} across a module boundary no admitted cut replaced.` })) : []),
    ...(storage ? storage.receipt.escapes.map((escape) => ({ tier: "storage", code: "storage-escape", coordinate: structuredClone(escape.coordinate), attempts: escape.attempts, detail: `The service world's storage tier saw ${escape.attempts} data store access${escape.attempts === 1 ? "" : "es"} that no admitted cut served.` })) : []),
  ];
  return freeze({ admission, process: { admission: admission.process, receipt, observation, observationDigest: value.observationDigest, control }, network, storage, module, segments, instances, receipts, gaps,
    digest: assuranceDigest({ admissionDigest: admission.digest, receipts }) });
}

function counters(value) {
  if (!record(value)) throw new Error("Service world control counters are invalid.");
  const keys = ["loads", "wallReads", "monotonicReads", "randomCalls", "randomBytes", "randomDeviceOpens", "runtimeLoads", "wallAnswers", "monotonicAnswers", "runtimeRandomLoads", "runtimeRandomDraws", "runtimeRandomAnswers"];
  exact(value, keys, "service world control counters");
  if (keys.some((key) => !Number.isSafeInteger(value[key]) || value[key] < 0)) throw new Error("Service world control counters must be non-negative integers.");
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

function segmentList(value, requestClock, control) {
  if (!Array.isArray(value) || value.length !== requestClock.length + 1) throw new Error("A service world records its startup and one segment per request.");
  const totals = Object.fromEntries(SEGMENT_COUNTERS.map((key) => [key, 0]));
  const segments = value.map((segment, index) => {
    if (!record(segment)) throw new Error("Service segment is invalid.");
    exact(segment, ["phase", "index", "clock", ...SEGMENT_COUNTERS], "service segment");
    const startup = index === 0;
    if (segment.phase !== (startup ? "startup" : "request") || segment.index !== (startup ? null : index - 1)) throw new Error("Service segments are the startup, then each request in order.");
    if (segment.clock !== (startup ? null : requestClock[index - 1])) throw new Error(`Service segment ${index} ran at a different clock than its schedule.`);
    for (const key of SEGMENT_COUNTERS) {
      if (!Number.isSafeInteger(segment[key]) || segment[key] < 0) throw new Error("Service segment counters must be non-negative integers.");
      totals[key] += segment[key];
    }
    return { phase: segment.phase, index: segment.index, clock: segment.clock, ...Object.fromEntries(SEGMENT_COUNTERS.map((key) => [key, segment[key]])) };
  });
  for (const key of SEGMENT_COUNTERS) if (totals[key] > control[key]) throw new Error(`Service segments count more ${key} than the world's guests recorded.`);
  return segments;
}

function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`The ${label} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
