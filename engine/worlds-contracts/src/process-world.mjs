import { assuranceDigest } from "./assurance-json.mjs";
import { validateBoundaryInventory } from "./boundary-inventory.mjs";
import { admitWorldPlan, worldPlanJsonSchema } from "./world-plan.mjs";
import { validateWorldExecutionReceipt } from "./world-receipt.mjs";
import { admitOwnerContainerDelivery } from "./owner-container-delivery.mjs";

/**
 * What one process world run observed, and the evidence that binds it to the
 * inventory, the admitted plan and the execution receipt. A consumer re-admits
 * the plan from these parts; it never trusts a fidelity, mechanism or cut list
 * that the evidence merely states.
 */
export const PROCESS_WORLD_LIMITS = Object.freeze({ stream: 1024 * 1024, writes: 256, writeContent: 64 * 1024 });
export const TERMINAL_LIMITS = Object.freeze({ steps: 64, planBytes: 65536, columns: 240, rows: 100 });
export const WRITE_CHANGES = Object.freeze(["added", "deleted", "modified"]);
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const counters = ["loads", "wallReads", "monotonicReads", "randomCalls", "randomBytes", "randomDeviceOpens"];
/** Counters of runtime guests; evidence sealed before they existed omits them. */
const runtimeCounters = ["runtimeLoads", "wallAnswers", "monotonicAnswers"];
/** Counters of the runtime randomness guest; evidence sealed before it existed omits them. */
const runtimeRandomCounters = ["runtimeRandomLoads", "runtimeRandomDraws", "runtimeRandomAnswers"];

/** A reviewed, literal interaction with a real PTY. Every sent byte is also
 * supplied by the admitted stdin cut; prompts are exact bytes, not patterns. */
function admitTerminalExchange(value, expectedInput) {
  if (!record(value)) throw new Error("Terminal plan is invalid.");
  exact(value, ["kind", "version", "columns", "rows", "steps"], "terminal plan");
  if (value.kind !== "WorldsTerminalPlan" || value.version !== 1 || !Number.isInteger(value.columns) || value.columns < 1 || value.columns > TERMINAL_LIMITS.columns || !Number.isInteger(value.rows) || value.rows < 1 || value.rows > TERMINAL_LIMITS.rows)
    throw new Error("Terminal plan needs bounded dimensions and version 1.");
  if (!Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > TERMINAL_LIMITS.steps) throw new Error("Terminal plan needs 1 to 64 steps.");
  let bytes = 0;
  const steps = value.steps.map(step => {
    if (!record(step)) throw new Error("Terminal step is invalid.");
    exact(step, ["waitFor", "send"], "terminal step");
    if (typeof step.waitFor !== "string" || !step.waitFor || step.waitFor.includes("\0") || typeof step.send !== "string" || !step.send || step.send.includes("\0")) throw new Error("Terminal steps need nonempty literal UTF-8 text without NUL.");
    bytes += Buffer.byteLength(step.waitFor) + Buffer.byteLength(step.send);
    return {waitFor: step.waitFor, send: step.send};
  });
  if (bytes > TERMINAL_LIMITS.planBytes) throw new Error("Terminal interaction exceeds its byte limit.");
  if (typeof expectedInput !== "string" || steps.map(step => step.send).join("") !== expectedInput) throw new Error("Terminal sends must equal the admitted input exactly.");
  return freeze({kind: value.kind, version: 1, columns: value.columns, rows: value.rows, steps});
}

export function admitTerminalPlan(value, processAdmission) {
  return admitTerminalExchange(value, processAdmission?.plan?.inputs?.stdin);
}

/** Owner Dockerfile terminals deliver reviewed bytes at the container edge;
 * they do not assert a source-read stdin cut. */
export function admitOwnerTerminalPlan(value, ownerDelivery) {
  const delivery = admitOwnerContainerDelivery(ownerDelivery);
  if (Object.hasOwn(delivery.environment, "TERM")) throw new Error("The terminal world owns TERM; owner delivery cannot replace it.");
  return admitTerminalExchange(value, delivery.stdin);
}

function validateTerminalObservation(value, stdout, plan) {
  if (!record(value)) throw new Error("Terminal observation is invalid.");
  exact(value, ["kind", "version", "planDigest", "outputDigest", "steps"], "terminal observation");
  if (value.kind !== "WorldsTerminalObservation" || value.version !== 1 || value.planDigest !== assuranceDigest(plan) || value.outputDigest !== assuranceDigest(stdout) || !Array.isArray(value.steps) || value.steps.length !== plan.steps.length)
    throw new Error("Terminal observation does not match its admitted plan and output.");
  const output = Buffer.from(stdout, "utf8");
  let priorEnd = 0;
  for (let index = 0; index < plan.steps.length; index += 1) {
    const observed = value.steps[index], step = plan.steps[index];
    if (!record(observed)) throw new Error("Terminal step observation is invalid.");
    exact(observed, ["matchedStart", "matchedEnd", "outputAtSend", "sendDigest"], "terminal step observation");
    const wanted = Buffer.from(step.waitFor, "utf8");
    if (!Number.isSafeInteger(observed.matchedStart) || !Number.isSafeInteger(observed.matchedEnd) || !Number.isSafeInteger(observed.outputAtSend) || observed.matchedStart < priorEnd || observed.matchedEnd !== observed.matchedStart + wanted.length || observed.outputAtSend < observed.matchedEnd || observed.outputAtSend > output.length || !output.subarray(observed.matchedStart, observed.matchedEnd).equals(wanted) || observed.sendDigest !== assuranceDigest(step.send))
      throw new Error("Terminal step was not observed in order or its sent bytes differ.");
    priorEnd = observed.outputAtSend;
  }
  return freeze(value);
}

/**
 * Process-world admission: the shared world-plan admission plus the rules that
 * make every supplied input a declared cut. An env value, argv, stdin or file
 * the plan supplies must be cut on the inventory boundary that reads it, and a
 * cut that supplies an input must come with that input. A process entry takes
 * no call arguments, module controls or network models.
 */
export function admitProcessWorldPlan(plan, inventoryValue, adapterMechanisms) {
  const inventory = validateBoundaryInventory(inventoryValue);
  if (inventory.entry.symbol !== null) throw new Error("A process world runs a process entry, not an exported symbol.");
  const admission = admitWorldPlan(plan, inventory, adapterMechanisms);
  const { inputs } = admission.plan;
  if (inputs.arguments.length || admission.plan.controls !== null || admission.plan.networkModels.length)
    throw new Error("A process world takes no call arguments, module controls or network models.");
  const candidates = new Map(inventory.candidates.map((candidate) => [candidate.id, candidate]));
  const cut = admission.plan.cuts.map((item) => ({ ...item, coordinate: candidates.get(item.candidateId).coordinate }));
  const supplies = (item) => item.capabilities.includes("supply");
  const envCuts = new Set(cut.filter((item) => item.coordinate.kind === "process" && item.coordinate.channel === "env" && supplies(item)).map((item) => item.coordinate.name));
  for (const name of Object.keys(inputs.env)) if (!envCuts.has(name)) throw new Error(`World env ${name} is supplied without a cut on the boundary that reads it.`);
  for (const name of envCuts) if (!Object.hasOwn(inputs.env, name)) throw new Error(`Env cut ${name} supplies no value.`);
  const channelCut = (channel) => cut.some((item) => item.coordinate.kind === "process" && item.coordinate.channel === channel && supplies(item));
  if (inputs.argv.length && !channelCut("argv")) throw new Error("World argv is supplied without an argv cut.");
  if (!inputs.argv.length && channelCut("argv")) throw new Error("An argv cut supplies no arguments.");
  if ((inputs.stdin !== null) !== channelCut("stdin")) throw new Error("World stdin and the stdin cut must come together.");
  const fileCuts = new Set(cut.filter((item) => item.coordinate.kind === "filesystem" && item.coordinate.access !== "write" && supplies(item)).map((item) => item.coordinate.path));
  for (const file of inputs.files) if (!fileCuts.has(file.path)) throw new Error(`World file ${file.path} is supplied without a cut on the boundary that reads it.`);
  for (const path of fileCuts) if (!inputs.files.some((file) => file.path === path)) throw new Error(`File cut ${path} supplies no content.`);
  return admission;
}

/**
 * The world-author schema for one process inventory: only exact boundaries the
 * adapter can install are offered, env names and file paths are enums of the
 * boundaries that read them, and module arguments, controls and network models
 * are absent.
 */
export function processWorldPlanJsonSchema(inventoryValue, adapterMechanisms) {
  const inventory = validateBoundaryInventory(inventoryValue);
  if (!record(adapterMechanisms)) throw new Error("Adapter mechanisms must map coordinate kinds to mechanisms.");
  const schema = structuredClone(worldPlanJsonSchema(inventory));
  const installable = new Set(inventory.candidates.filter((candidate) => candidate.completeness === "exact" && Object.hasOwn(adapterMechanisms, candidate.coordinate.kind)).map((candidate) => candidate.id));
  const cuts = schema.properties.cuts;
  const offered = (cuts.items?.anyOf ?? []).filter((item) => installable.has(item.properties.candidateId.enum[0]));
  cuts.maxItems = offered.length;
  if (offered.length) cuts.items = { anyOf: offered }; else delete cuts.items;
  const exact = inventory.candidates.filter((candidate) => installable.has(candidate.id));
  const envNames = exact.filter((candidate) => candidate.coordinate.kind === "process" && candidate.coordinate.channel === "env" && candidate.capabilities.includes("supply")).map((candidate) => candidate.coordinate.name);
  const filePaths = exact.filter((candidate) => candidate.coordinate.kind === "filesystem" && candidate.coordinate.access !== "write" && !candidate.coordinate.path.startsWith("/") && candidate.capabilities.includes("supply")).map((candidate) => candidate.coordinate.path);
  const inputs = schema.properties.inputs.properties;
  inputs.arguments = { type: "array", maxItems: 0 };
  inputs.env.maxProperties = envNames.length;
  inputs.env.propertyNames = envNames.length ? { enum: envNames } : { not: {} };
  inputs.files.maxItems = filePaths.length;
  inputs.files.items.properties.path = filePaths.length ? { type: "string", enum: filePaths } : { not: {} };
  schema.properties.controls = { type: "null" };
  schema.properties.networkModels = { type: "array", maxItems: 0 };
  schema.description = "A controlled process world for one entry point. Every supplied input must be cut on the boundary that reads it. Install mechanisms and fidelity are decided by Worlds, not by this plan.";
  return freeze(schema);
}

/** Exit status, the two output streams and the write-diff of one process world. */
export function validateProcessObservation(value) {
  if (!record(value)) throw new Error("Process observation is invalid.");
  exact(value, ["exitCode", "stdout", "stderr", "writes", ...(Object.hasOwn(value, "terminal") ? ["terminal"] : [])], "process observation");
  if (!Number.isInteger(value.exitCode) || value.exitCode < 0 || value.exitCode > 255) throw new Error("Process observation exitCode must be 0 to 255.");
  for (const stream of ["stdout", "stderr"])
    if (typeof value[stream] !== "string" || Buffer.byteLength(value[stream]) > PROCESS_WORLD_LIMITS.stream) throw new Error(`Process observation ${stream} must be bounded text.`);
  if (Object.hasOwn(value, "terminal")) {
    const terminal = value.terminal;
    if (!record(terminal)) throw new Error("Process terminal observation is invalid.");
    exact(terminal, ["kind", "version", "planDigest", "outputDigest", "steps"], "process terminal observation");
    if (terminal.kind !== "WorldsTerminalObservation" || terminal.version !== 1 || !digestPattern.test(terminal.planDigest) || terminal.outputDigest !== assuranceDigest(value.stdout) || value.stderr !== "" || !Array.isArray(terminal.steps) || terminal.steps.length < 1 || terminal.steps.length > TERMINAL_LIMITS.steps)
      throw new Error("Process terminal observation is malformed or differs from its output.");
  }
  if (!Array.isArray(value.writes) || value.writes.length > PROCESS_WORLD_LIMITS.writes) throw new Error("Process observation writes must be a bounded list.");
  const writes = value.writes.map((write) => {
    if (!record(write)) throw new Error("Process write is invalid.");
    exact(write, ["path", "change", "digest", "bytes", "content"], "process write");
    if (typeof write.path !== "string" || !write.path.startsWith("/") || write.path.length > 1024 || write.path.includes("\0") || write.path.split("/").slice(1).some((part) => !part || part === "." || part === ".."))
      throw new Error("Process write path must be a normalised absolute path.");
    if (!WRITE_CHANGES.includes(write.change)) throw new Error("Process write change must be added, modified or deleted.");
    if (write.change === "deleted") {
      if (write.digest !== null || write.bytes !== null || write.content !== null) throw new Error("A deleted path has no digest, size or content.");
    } else {
      if (!digestPattern.test(write.digest ?? "") || !Number.isSafeInteger(write.bytes) || write.bytes < 0) throw new Error("A written file needs its digest and size.");
      if (write.content !== null && (typeof write.content !== "string" || Buffer.byteLength(write.content) !== write.bytes || write.bytes > PROCESS_WORLD_LIMITS.writeContent))
        throw new Error("Written file content is retained only as the exact bounded text of the file.");
    }
    return { path: write.path, change: write.change, digest: write.digest, bytes: write.bytes, content: write.content };
  });
  for (let index = 1; index < writes.length; index += 1) if (writes[index - 1].path >= writes[index].path) throw new Error("Process writes must be unique and sorted by path.");
  return freeze({ exitCode: value.exitCode, stdout: value.stdout, stderr: value.stderr, writes, ...(Object.hasOwn(value, "terminal") ? {terminal: value.terminal} : {}) });
}

/**
 * Re-admits the plan against the inventory with the adapter's declared
 * mechanisms, then validates the receipt and observation against that
 * admission. Returns the admission, the receipt and the observation.
 */
export function validateProcessWorldEvidence(value, {ownerDelivery} = {}) {
  if (!record(value)) throw new Error("Process world evidence is invalid.");
  exact(value, ["kind", "version", "inventory", "plan", "mechanisms", "receipt", "observation", "observationDigest", "control", ...(Object.hasOwn(value, "terminalPlan") ? ["terminalPlan"] : [])], "process world evidence");
  if (value.kind !== "WorldsProcessWorldEvidence" || value.version !== 1) throw new Error("Process world evidence kind or version is invalid.");
  const inventory = validateBoundaryInventory(value.inventory);
  const admission = admitProcessWorldPlan(value.plan, inventory, value.mechanisms);
  const receipt = validateWorldExecutionReceipt(value.receipt, admission);
  const observation = validateProcessObservation(value.observation);
  const terminalPlan = Object.hasOwn(value, "terminalPlan") ? ownerDelivery === undefined
    ? admitTerminalPlan(value.terminalPlan, admission)
    : admitOwnerTerminalPlan(value.terminalPlan, ownerDelivery) : null;
  if (ownerDelivery !== undefined && (admission.plan.inputs.stdin !== null || admission.plan.cuts.some(cut => {
    const coordinate = inventory.candidates.find(candidate => candidate.id === cut.candidateId)?.coordinate;
    return coordinate?.kind === "process" && coordinate.channel === "stdin";
  }))) throw new Error("Owner terminal input cannot also claim a source-read stdin cut.");
  if (Boolean(terminalPlan) !== Object.hasOwn(observation, "terminal")) throw new Error("Terminal plan and observation must appear together.");
  if (terminalPlan) {
    if (admission.plan.cuts.some(cut => { const coordinate = inventory.candidates.find(candidate => candidate.id === cut.candidateId)?.coordinate; return coordinate?.kind === "process" && coordinate.channel === "stderr"; })) throw new Error("A PTY cannot separately observe a stderr cut.");
    if (observation.stderr !== "") throw new Error("A PTY merges its output streams into stdout.");
    validateTerminalObservation(observation.terminal, observation.stdout, terminalPlan);
  }
  if (value.observationDigest !== assuranceDigest(observation)) throw new Error("Process world observation digest does not match the observation.");
  let control = null;
  if (value.control !== null) {
    if (!record(value.control)) throw new Error("Process control counters are invalid.");
    const has = (group) => group.some((key) => Object.hasOwn(value.control, key));
    const randomness = has(runtimeRandomCounters);
    const keys = [...counters, ...(randomness || has(runtimeCounters) ? runtimeCounters : []), ...(randomness ? runtimeRandomCounters : [])];
    exact(value.control, keys, "process control counters");
    if (keys.some((key) => !Number.isSafeInteger(value.control[key]) || value.control[key] < 0)) throw new Error("Process control counters must be non-negative integers.");
    if (randomness && value.control.runtimeRandomAnswers > value.control.runtimeRandomDraws) throw new Error("The runtime randomness guest cannot answer more draws than it counted.");
    control = Object.fromEntries(keys.map((key) => [key, value.control[key]]));
  }
  return freeze({ admission, receipt, observation, observationDigest: value.observationDigest, control, ...(terminalPlan ? {terminalPlan} : {}) });
}

function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`The ${label} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
