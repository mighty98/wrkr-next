import { assuranceDigest, canonicalAssuranceJson } from "./assurance-json.mjs";
import { COORDINATE_KINDS, RANDOM_SOURCES, validateBoundaryInventory } from "./boundary-inventory.mjs";
import { validateControlPlan } from "./control.mjs";

/**
 * A world plan is the AI world author's proposal: which inventory candidates to
 * cut, with which operations and capabilities, and the inputs and controls for
 * them. It never names an install mechanism and never states a fidelity.
 */
export const CUT_MECHANISMS = Object.freeze([
  "build-overlay", "bytecode-redirect", "cargo-patch", "dns-gateway", "engine-container", "filesystem-overlay", "module-loader",
  "preload-clock", "preload-random", "process-input", "runtime-clock", "runtime-internal-random", "runtime-random", "startup-hook",
]);
/** The mechanisms an adapter may choose for each coordinate kind. */
export const MECHANISMS_BY_COORDINATE = Object.freeze({
  process: Object.freeze(["process-input"]),
  filesystem: Object.freeze(["filesystem-overlay"]),
  clock: Object.freeze(["preload-clock", "runtime-clock"]),
  random: Object.freeze(["preload-random", "runtime-internal-random", "runtime-random"]),
  network: Object.freeze(["dns-gateway"]),
  storage: Object.freeze(["engine-container"]),
  // build-overlay: Go `go build -overlay`; bytecode-redirect: JVM java agent;
  // cargo-patch: Rust build-time path override; startup-hook: .NET startup hook.
  module: Object.freeze(["build-overlay", "bytecode-redirect", "cargo-patch", "module-loader", "startup-hook"]),
});
export const NETWORK_MODEL_KINDS = Object.freeze(["emulator", "replay", "state-machine"]);
export const WORLD_PLAN_LIMITS = Object.freeze({
  cuts: 64, networkModels: 32, arguments: 12, argv: 64, env: 64, files: 64, textBytes: 256 * 1024, bytes: 1024 * 1024,
});
const CONTROLLED_BY = Object.freeze({ module: "control port", network: "network model" });
const controlIdPattern = /^[a-z][a-z0-9-]{1,63}$/u;
const envPattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/**
 * Admits a model-authored plan against the inventory it was written for. The
 * returned mechanisms map is chosen from `adapterMechanisms` (coordinate kind to
 * mechanism, declared by the adapter), never from the plan. An adapter may
 * also name a mechanism for one source of a kind ("random:runtime"); it
 * installs that source's cuts, and the kind's mechanism installs the rest.
 */
export function admitWorldPlan(plan, inventoryValue, adapterMechanisms) {
  const inventory = validateBoundaryInventory(inventoryValue);
  const installable = mechanismTable(adapterMechanisms);
  if (!record(plan)) throw new Error("World plan is invalid.");
  if (Object.hasOwn(plan, "mechanisms") || (Array.isArray(plan.cuts) && plan.cuts.some((cut) => record(cut) && Object.hasOwn(cut, "mechanism"))))
    throw new Error("World plan cannot choose a cut mechanism; the adapter chooses it.");
  exact(plan, ["kind", "version", "inventoryDigest", "inputs", "cuts", "controls", "networkModels", "clock", "randomSeed"], "world plan");
  if (plan.kind !== "WorldsWorldPlan" || plan.version !== 1) throw new Error("World plan kind or version is invalid.");
  if (plan.inventoryDigest !== inventory.digest) {
    // The plan is bound to the exact inventory it was authored for; admitting it against a different one would let a
    // cut mean a boundary the author never saw, so this stays a refusal. But a changed inventory is not always a changed
    // world: when a change adds or moves a module, the rediscovered inventory can differ only in boundaries this plan
    // never cuts, while every boundary it does cut is unchanged (candidate ids are content digests of coordinate and
    // anchors, so an id that is still present is provably the same boundary). Name which case this is, so the host can
    // repair by re-authoring against the current inventory rather than being left with an opaque block.
    const present = new Set(inventory.candidates.map((candidate) => candidate.id));
    const cutIds = Array.isArray(plan.cuts) ? [...new Set(plan.cuts.flatMap((cut) => record(cut) && typeof cut.candidateId === "string" ? [cut.candidateId] : []))].sort(compare) : [];
    const missing = cutIds.filter((id) => !present.has(id));
    throw new Error(missing.length
      ? `World plan was written for a different boundary inventory: ${missing.length} boundary ${missing.length === 1 ? "it cuts is" : "it cuts are"} no longer in the rediscovered inventory (${missing.join(", ")}); re-author the world against the current inventory.`
      : `World plan was written for a different boundary inventory, but every boundary it cuts is still present; the inventory changed only in boundaries the plan does not cut. Re-author the world against the current inventory digest (${inventory.digest}) to admit it.`);
  }
  const encoded = canonicalAssuranceJson(plan);
  if (typeof encoded !== "string" || Buffer.byteLength(encoded) > WORLD_PLAN_LIMITS.bytes) throw new Error("World plan exceeds its byte limit.");
  const inputs = worldInputs(plan.inputs);
  const networkModels = list(plan.networkModels, WORLD_PLAN_LIMITS.networkModels, "networkModels").map(networkModel);
  unique(networkModels.map((model) => model.id), "network model id");
  const clock = worldClock(plan.clock);
  const randomSeed = seed(plan.randomSeed);
  const candidates = new Map(inventory.candidates.map((candidate) => [candidate.id, candidate]));
  const seen = new Set();
  const cuts = list(plan.cuts, WORLD_PLAN_LIMITS.cuts, "cuts").map((value) => {
    if (!record(value)) throw new Error("World cut is invalid.");
    exact(value, ["candidateId", "operations", "capabilities", "controlId"], "world cut");
    const candidate = candidates.get(value.candidateId);
    if (!candidate) throw new Error(`World cut names a boundary that is not in the inventory: ${String(value.candidateId)}.`);
    if (seen.has(candidate.id)) throw new Error(`World plan cuts boundary ${candidate.id} more than once.`);
    seen.add(candidate.id);
    if (candidate.completeness !== "exact") throw new Error(`World cut targets open boundary ${candidate.id}; only exact boundaries can be cut.`);
    const operations = subset(value.operations, candidate.operations, `operation of ${candidate.id}`);
    const capabilities = subset(value.capabilities, candidate.capabilities, `capability of ${candidate.id}`);
    const kind = candidate.coordinate.kind;
    if (CONTROLLED_BY[kind]) {
      if (typeof value.controlId !== "string" || !controlIdPattern.test(value.controlId)) throw new Error(`World cut ${candidate.id} needs the id of its ${CONTROLLED_BY[kind]}.`);
    } else if (value.controlId !== null) throw new Error(`World cut ${candidate.id} is controlled through plan inputs and takes no controlId.`);
    if (!installable[kind]) throw new Error(`Adapter cannot install a cut on a ${kind} boundary: ${candidate.id}.`);
    return { candidateId: candidate.id, operations, capabilities, controlId: value.controlId, kind, mechanism: installable[`${kind}:${candidate.coordinate.source}`] ?? installable[kind] };
  }).sort((left, right) => compare(left.candidateId, right.candidateId));
  const controls = admittedControls(plan.controls, inputs.arguments, cuts.filter((cut) => cut.kind === "module"));
  const models = new Set(networkModels.map((model) => model.id));
  for (const cut of cuts) if (cut.kind === "network" && !models.has(cut.controlId)) throw new Error(`World cut ${cut.candidateId} names an unknown network model: ${cut.controlId}.`);
  for (const model of models) if (!cuts.some((cut) => cut.kind === "network" && cut.controlId === model)) throw new Error(`Network model ${model} is not bound to any network cut.`);
  if ((clock !== null) !== cuts.some((cut) => cut.kind === "clock")) throw new Error("A clock setting requires a clock cut, and a clock cut requires a clock setting.");
  if ((randomSeed !== null) !== cuts.some((cut) => cut.kind === "random")) throw new Error("A random seed requires a random cut, and a random cut requires a random seed.");
  const admitted = {
    kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs,
    cuts: cuts.map(({ kind: _kind, mechanism: _mechanism, ...cut }) => cut), controls, networkModels: [...networkModels].sort((left, right) => compare(left.id, right.id)), clock, randomSeed,
  };
  const mechanisms = Object.fromEntries(cuts.map((cut) => [cut.candidateId, cut.mechanism]));
  return freeze({ plan: admitted, planDigest: assuranceDigest(admitted), inventoryDigest: inventory.digest, adapter: inventory.adapter, mechanisms });
}

/**
 * The JSON schema that constrains the AI world author for one inventory:
 * candidateId is an enum of the exact candidate ids, and each candidate's
 * operations and capabilities are enums of what the inventory proved.
 */
export function worldPlanJsonSchema(inventoryValue) {
  const inventory = validateBoundaryInventory(inventoryValue);
  const exactCandidates = inventory.candidates.filter((candidate) => candidate.completeness === "exact");
  const cuts = { type: "array", maxItems: Math.min(exactCandidates.length, WORLD_PLAN_LIMITS.cuts), description: "At most one cut per boundary. Only the listed boundary ids exist." };
  if (exactCandidates.length) cuts.items = { anyOf: exactCandidates.map(cutSchema) };
  const text = { type: "string", maxLength: WORLD_PLAN_LIMITS.textBytes };
  return freeze({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "WorldsWorldPlan",
    description: "A controlled world for one entry point. Install mechanisms and fidelity are decided by Worlds, not by this plan.",
    type: "object", additionalProperties: false,
    required: ["kind", "version", "inventoryDigest", "inputs", "cuts", "controls", "networkModels", "clock", "randomSeed"],
    properties: {
      kind: { type: "string", enum: ["WorldsWorldPlan"] },
      version: { type: "integer", enum: [1] },
      inventoryDigest: { type: "string", enum: [inventory.digest] },
      inputs: {
        type: "object", additionalProperties: false, required: ["arguments", "argv", "env", "stdin", "files"],
        properties: {
          arguments: { type: "array", maxItems: WORLD_PLAN_LIMITS.arguments, description: "Entry arguments. {\"$control\": id} stands for a control port." },
          argv: { type: "array", maxItems: WORLD_PLAN_LIMITS.argv, items: { type: "string", maxLength: 4096 } },
          env: { type: "object", maxProperties: WORLD_PLAN_LIMITS.env, propertyNames: { pattern: envPattern.source }, additionalProperties: { type: "string", maxLength: 4096 } },
          stdin: { anyOf: [{ type: "null" }, text] },
          files: { type: "array", maxItems: WORLD_PLAN_LIMITS.files, items: { type: "object", additionalProperties: false, required: ["path", "content"], properties: { path: { type: "string", maxLength: 1024 }, content: text } } },
        },
      },
      cuts,
      controls: controlPlanSchema(),
      networkModels: {
        type: "array", maxItems: WORLD_PLAN_LIMITS.networkModels,
        items: { type: "object", additionalProperties: false, required: ["id", "kind", "reference"], properties: { id: { type: "string", pattern: controlIdPattern.source }, kind: { type: "string", enum: [...NETWORK_MODEL_KINDS] }, reference: { type: "string", minLength: 1, maxLength: 512 } } },
      },
      clock: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, required: ["start", "stepMs"], properties: { start: { type: "string", format: "date-time" }, stepMs: { type: "integer", minimum: 0, maximum: 86_400_000 }, reads: { type: "integer", minimum: 1, maximum: 1_000_000, description: "The most reads of each controlled clock the world answers; a composed network world issues certificates valid for every one of them." } } }] },
      randomSeed: { anyOf: [{ type: "null" }, { type: "integer", minimum: 0, maximum: 4_294_967_295 }] },
    },
  });
}

function cutSchema(candidate) {
  const kind = candidate.coordinate.kind;
  return {
    type: "object", additionalProperties: false, required: ["candidateId", "operations", "capabilities", "controlId"],
    description: `${candidate.tier} boundary ${canonicalAssuranceJson(candidate.coordinate)}`,
    properties: {
      candidateId: { type: "string", enum: [candidate.id] },
      operations: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: [...candidate.operations] } },
      capabilities: { type: "array", minItems: 1, uniqueItems: true, items: { type: "string", enum: [...candidate.capabilities] } },
      controlId: CONTROLLED_BY[kind] ? { type: "string", pattern: controlIdPattern.source, description: `Id of the ${CONTROLLED_BY[kind]} that stands in for this boundary.` } : { type: "null" },
    },
  };
}
function controlPlanSchema() {
  const ticks = { type: "integer", minimum: 0, maximum: 1000 };
  const outcome = (kind, properties) => ({ type: "object", additionalProperties: false, required: ["kind", ...Object.keys(properties), "ticks"], properties: { kind: { type: "string", enum: [kind] }, ...properties, ticks } });
  const outcomes = [
    outcome("return", { value: {}, committed: { type: "boolean" } }),
    outcome("throw", { error: { type: "string", minLength: 1 }, ambiguity: { type: "string", enum: ["clear-failure", "commit-with-response-lost"] } }),
    outcome("state", { action: { type: "string", enum: ["put"] }, key: {}, value: {} }),
    outcome("state", { action: { type: "string", enum: ["get", "delete"] }, key: {} }),
    outcome("queue", { action: { type: "string", enum: ["publish"] }, channel: {}, value: {}, copies: { type: "integer", minimum: 1, maximum: 10 } }),
    outcome("queue", { action: { type: "string", enum: ["consume"] }, channel: {} }),
  ];
  const operation = { type: "object", additionalProperties: false, required: ["mode", "outcomes"], properties: { mode: { type: "string", enum: ["async", "sync"] }, outcomes: { type: "array", minItems: 1, maxItems: 20, items: { anyOf: outcomes } } } };
  const port = {
    type: "object", additionalProperties: false, required: ["id", "kind", "operations"],
    properties: {
      id: { type: "string", pattern: controlIdPattern.source },
      kind: { type: "string", enum: ["boundary", "clock", "identity", "queue", "state"] },
      operations: { type: "object", minProperties: 1, maxProperties: 32, propertyNames: { pattern: "^[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*){0,5}$" }, additionalProperties: operation },
    },
  };
  return { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, required: ["schemaVersion", "ports"], properties: { schemaVersion: { type: "integer", enum: [1] }, ports: { type: "array", minItems: 1, maxItems: 12, items: port } } }] };
}

function admittedControls(value, argumentsValue, moduleCuts) {
  if (value === null) {
    if (moduleCuts.length) throw new Error(`Module cut ${moduleCuts[0].candidateId} needs a control port, but the plan has no controls.`);
    return null;
  }
  const controls = validateControlPlan(value, [...argumentsValue, ...moduleCuts.map((cut) => ({ $control: cut.controlId }))]);
  const ports = new Map(controls.ports.map((port) => [port.id, port]));
  const covered = new Map();
  for (const cut of moduleCuts) {
    const port = ports.get(cut.controlId);
    if (!port) throw new Error(`Module cut ${cut.candidateId} names an unknown control port: ${cut.controlId}.`);
    for (const operation of cut.operations)
      if (!Object.hasOwn(port.operations, operation)) throw new Error(`Control port ${port.id} does not control cut operation ${operation} of ${cut.candidateId}.`);
    covered.set(port.id, new Set([...(covered.get(port.id) ?? []), ...cut.operations]));
  }
  for (const [id, operations] of covered)
    for (const operation of Object.keys(ports.get(id).operations))
      if (!operations.has(operation)) throw new Error(`Control port ${id} controls operation ${operation}, which no admitted cut declares.`);
  return controls;
}
function worldInputs(value) {
  if (!record(value)) throw new Error("World plan inputs are invalid.");
  exact(value, ["arguments", "argv", "env", "stdin", "files"], "world inputs");
  const argumentsValue = list(value.arguments, WORLD_PLAN_LIMITS.arguments, "arguments");
  const argv = list(value.argv, WORLD_PLAN_LIMITS.argv, "argv").map((item) => text(item, 4096, "argv entry"));
  if (!record(value.env) || Object.keys(value.env).length > WORLD_PLAN_LIMITS.env) throw new Error("World plan env must be a bounded object.");
  const env = Object.fromEntries(Object.keys(value.env).sort(compare).map((name) => {
    if (!envPattern.test(name)) throw new Error(`World plan env name is invalid: ${name}.`);
    return [name, text(value.env[name], 4096, `env ${name}`)];
  }));
  const stdin = value.stdin === null ? null : text(value.stdin, WORLD_PLAN_LIMITS.textBytes, "stdin");
  const files = list(value.files, WORLD_PLAN_LIMITS.files, "files").map((file) => {
    if (!record(file)) throw new Error("World plan file is invalid.");
    exact(file, ["path", "content"], "world file");
    return { path: relativePath(file.path), content: text(file.content, WORLD_PLAN_LIMITS.textBytes, `file ${file.path}`) };
  }).sort((left, right) => compare(left.path, right.path));
  unique(files.map((file) => file.path), "input file path");
  return { arguments: structuredClone(argumentsValue), argv, env, stdin, files };
}
function networkModel(value) {
  if (!record(value)) throw new Error("Network model is invalid.");
  exact(value, ["id", "kind", "reference"], "network model");
  if (typeof value.id !== "string" || !controlIdPattern.test(value.id) || !NETWORK_MODEL_KINDS.includes(value.kind)
    || typeof value.reference !== "string" || !value.reference.trim() || value.reference.length > 512)
    throw new Error("Network model needs an id, a kind and a bounded reference.");
  return { id: value.id, kind: value.kind, reference: value.reference };
}
function worldClock(value) {
  if (value === null) return null;
  if (!record(value)) throw new Error("World clock is invalid.");
  exact(value, Object.hasOwn(value, "reads") ? ["start", "stepMs", "reads"] : ["start", "stepMs"], "world clock");
  if (typeof value.start !== "string" || Number.isNaN(Date.parse(value.start)) || !Number.isInteger(value.stepMs) || value.stepMs < 0 || value.stepMs > 86_400_000)
    throw new Error("World clock needs an ISO start time and a stepMs between 0 and one day.");
  // `reads` declares the stepping range: the most reads of each controlled clock the world answers.
  if (Object.hasOwn(value, "reads") && (!Number.isInteger(value.reads) || value.reads < 1 || value.reads > 1_000_000)) throw new Error("World clock reads must be an integer from 1 to 1000000.");
  return { start: new Date(value.start).toISOString(), stepMs: value.stepMs, ...(Object.hasOwn(value, "reads") ? { reads: value.reads } : {}) };
}
function seed(value) {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > 4_294_967_295) throw new Error("World random seed must be null or an unsigned 32-bit integer.");
  return value;
}
function mechanismTable(value) {
  if (!record(value)) throw new Error("Adapter mechanisms must map coordinate kinds to mechanisms.");
  for (const [key, mechanism] of Object.entries(value)) {
    const [kind, source, ...rest] = key.split(":");
    if (!COORDINATE_KINDS.includes(kind) || rest.length) throw new Error(`Adapter mechanisms name an unknown coordinate kind: ${key}.`);
    if (source !== undefined && !(kind === "random" && RANDOM_SOURCES.includes(source))) throw new Error(`Adapter mechanisms name an unknown ${kind} source: ${key}.`);
    if (!MECHANISMS_BY_COORDINATE[kind].includes(mechanism)) throw new Error(`Adapter mechanism ${String(mechanism)} cannot install a ${kind} cut.`);
  }
  return value;
}
function subset(value, allowed, label) {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`World cut must list at least one ${label}.`);
  for (const item of value) if (!allowed.includes(item)) throw new Error(`World cut uses an ${label.split(" ")[0]} the inventory did not prove: ${String(item)} (${label}).`);
  unique(value, label);
  return [...value].sort(compare);
}
function relativePath(value) {
  if (typeof value !== "string" || !value || value.length > 1024 || value.startsWith("/") || /[\\\0]/u.test(value)
    || value.split("/").some((part) => part === "" || part === "." || part === ".."))
    throw new Error("World plan file path must be a normalised relative POSIX path.");
  return value;
}
function text(value, max, label) {
  if (typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value) > max) throw new Error(`World plan ${label} must be a bounded string without NUL.`);
  return value;
}
function list(value, max, label) {
  if (!Array.isArray(value) || value.length > max) throw new Error(`World plan ${label} must be a list of at most ${max} items.`);
  return value;
}
function unique(values, label) { if (new Set(values).size !== values.length) throw new Error(`World plan has a duplicate ${label}.`); }
function compare(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`World ${label.replace(/^world /u, "")} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
