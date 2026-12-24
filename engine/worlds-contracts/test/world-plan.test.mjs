import test from "node:test";
import assert from "node:assert/strict";
import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";
import { admitWorldPlan, CUT_MECHANISMS, MECHANISMS_BY_COORDINATE, worldPlanJsonSchema } from "../src/world-plan.mjs";
import { anchor, answer, byKind, candidates, inventory, inventoryBody, mechanisms, validPlan } from "./world-fixtures.mjs";

const edit = (change, sealed = inventory()) => { const plan = validPlan(sealed); change(plan, sealed); return plan; };
const cutOf = (plan, sealed, kind) => plan.cuts.find((cut) => cut.candidateId === byKind(sealed, kind, (candidate) => candidate.completeness === "exact").id);

test("a valid plan is admitted with adapter-chosen mechanisms and a canonical digest", () => {
  const sealed = inventory();
  const admitted = admitWorldPlan(validPlan(sealed), sealed, mechanisms);
  assert.equal(admitted.inventoryDigest, sealed.digest);
  assert.deepEqual(admitted.adapter, sealed.adapter);
  assert.match(admitted.planDigest, /^sha256:[a-f0-9]{64}$/u);
  assert.deepEqual(admitted.plan.cuts.map((cut) => cut.candidateId), admitted.plan.cuts.map((cut) => cut.candidateId).sort());
  assert.deepEqual(cutOf(admitted.plan, sealed, "module").operations, ["insert", "query"]);
  assert.equal(admitted.plan.clock.start, "2026-01-01T00:00:00.000Z");
  for (const cut of admitted.plan.cuts) {
    const candidate = sealed.candidates.find((item) => item.id === cut.candidateId);
    assert.equal(admitted.mechanisms[cut.candidateId], mechanisms[candidate.coordinate.kind]);
    assert.ok(!Object.hasOwn(cut, "mechanism"));
  }
  assert.equal(Object.keys(admitted.mechanisms).length, admitted.plan.cuts.length);
  assert.ok(Object.isFrozen(admitted) && Object.isFrozen(admitted.plan.cuts[0]) && Object.isFrozen(admitted.mechanisms));
  const shuffled = edit((plan) => { plan.cuts.reverse(); plan.cuts.forEach((cut) => cut.operations.reverse()); });
  assert.equal(admitWorldPlan(shuffled, sealed, mechanisms).planDigest, admitted.planDigest);
  const other = admitWorldPlan(validPlan(sealed), sealed, { ...mechanisms, module: "build-overlay", clock: "preload-clock" });
  assert.equal(other.planDigest, admitted.planDigest, "the mechanism is not part of the plan");
  assert.equal(other.mechanisms[cutOf(admitted.plan, sealed, "module").candidateId], "build-overlay");
});

test("admission rejects boundaries, operations and capabilities the inventory did not prove", () => {
  const sealed = inventory();
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.cuts[0].candidateId = `BND-${"0".repeat(32)}`; }, sealed), sealed, mechanisms), /not in the inventory/);
  const open = sealed.candidates.find((candidate) => candidate.completeness === "open");
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.cuts.push({ candidateId: open.id, operations: ["$call"], capabilities: ["respond"], controlId: "db" }); }, sealed), sealed, mechanisms), /open boundary/);
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.cuts[0].operations.push("drop"); }, sealed), sealed, mechanisms), /operation the inventory did not prove: drop/);
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.cuts[0].capabilities = ["delay"]; }, sealed), sealed, mechanisms), /capability the inventory did not prove: delay/);
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.cuts[0].operations = []; }, sealed), sealed, mechanisms), /at least one operation/);
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.cuts[0].operations = ["query", "query"]; }, sealed), sealed, mechanisms), /duplicate operation/);
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.cuts.push(structuredClone(plan.cuts[2])); }, sealed), sealed, mechanisms), /more than once/);
});

test("the plan can never choose a mechanism", () => {
  const sealed = inventory();
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.cuts[0].mechanism = "module-loader"; }, sealed), sealed, mechanisms), /cannot choose a cut mechanism/);
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.mechanisms = {}; }, sealed), sealed, mechanisms), /cannot choose a cut mechanism/);
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.cuts[0].fidelity = "real"; }, sealed), sealed, mechanisms), /unknown fields/);
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.fidelity = "real"; }, sealed), sealed, mechanisms), /unknown fields/);
});

test("admission is bound to one inventory and to the adapter's mechanism declaration", () => {
  const sealed = inventory();
  assert.throws(() => admitWorldPlan(edit((plan) => { plan.inventoryDigest = `sha256:${"0".repeat(64)}`; }, sealed), sealed, mechanisms), /different boundary inventory/);
  const tampered = structuredClone(sealed); tampered.candidates[0].operations.push("zzz");
  assert.throws(() => admitWorldPlan(validPlan(sealed), tampered, mechanisms), /digest/);
  const { clock: _clock, ...withoutClock } = mechanisms;
  assert.throws(() => admitWorldPlan(validPlan(sealed), sealed, withoutClock), /cannot install a cut on a clock boundary/);
  assert.throws(() => admitWorldPlan(validPlan(sealed), sealed, { ...mechanisms, clock: "dns-gateway" }), /cannot install a clock cut/);
  assert.throws(() => admitWorldPlan(validPlan(sealed), sealed, { ...mechanisms, queue: "module-loader" }), /unknown coordinate kind/);
  assert.deepEqual([...new Set(Object.values(MECHANISMS_BY_COORDINATE).flat())].sort(), [...CUT_MECHANISMS].sort());
});

test("an inventory that changed only in boundaries the plan does not cut is named as reconcilable, not blocked opaquely", () => {
  const sealed = inventory();
  // A change added a new module (the exact shape of the blind run: a refactor that moves logic into a new file). The
  // rediscovered inventory gains a candidate the plan never cuts, so its digest differs though every cut is unchanged.
  const addedModule = { tier: "module", coordinate: { kind: "module", language: "ecmascript", importer: "src/orders.ts", specifier: "./rules.js", exportName: "validate" },
    anchors: [anchor("src/rules.ts", 1, "e")], operations: ["$call"], capabilities: ["respond"], completeness: "exact", openFindings: [] };
  const withNewModule = sealBoundaryInventory(inventoryBody({ candidates: [...candidates(), addedModule] }));
  assert.notEqual(withNewModule.digest, sealed.digest);
  assert.throws(() => admitWorldPlan(validPlan(sealed), withNewModule, mechanisms),
    (error) => /different boundary inventory/u.test(error.message) && /every boundary it cuts is still present/u.test(error.message) && error.message.includes(withNewModule.digest));

  // When the change instead removes or alters a boundary the plan does cut, the plan truly cannot be re-admitted, and
  // the refusal names the boundary that is gone so the host re-authors rather than guessing.
  const withoutClock = sealBoundaryInventory(inventoryBody({ candidates: candidates().filter((candidate) => candidate.coordinate.kind !== "clock") }));
  const clockId = byKind(sealed, "clock").id;
  assert.throws(() => admitWorldPlan(validPlan(sealed), withoutClock, mechanisms),
    (error) => /different boundary inventory/u.test(error.message) && /no longer in the rediscovered inventory/u.test(error.message) && error.message.includes(clockId));
});

test("an adapter may install one source of a coordinate kind with its own mechanism", () => {
  const runtime = { tier: "process", coordinate: { kind: "random", source: "runtime" }, anchors: [anchor("src/orders.ts", 22)], operations: ["select"], capabilities: ["seed"], completeness: "exact", openFindings: [] };
  const sealed = sealBoundaryInventory(inventoryBody({ candidates: [...candidates(), runtime] }));
  const plan = validPlan(sealed);
  const [pseudoId, runtimeId] = ["pseudo", "runtime"].map((source) => sealed.candidates.find((candidate) => candidate.coordinate.kind === "random" && candidate.coordinate.source === source).id);
  plan.cuts = plan.cuts.filter((cut) => !sealed.candidates.some((candidate) => candidate.id === cut.candidateId && candidate.coordinate.kind === "random"));
  plan.cuts.push({ candidateId: pseudoId, operations: ["next"], capabilities: ["seed"], controlId: null }, { candidateId: runtimeId, operations: ["select"], capabilities: ["seed"], controlId: null });
  const admitted = admitWorldPlan(plan, sealed, { ...mechanisms, "random:runtime": "runtime-internal-random" });
  assert.equal(admitted.mechanisms[runtimeId], "runtime-internal-random");
  assert.equal(admitted.mechanisms[pseudoId], "runtime-random", "other sources keep the kind's mechanism");
  assert.equal(admitWorldPlan(plan, sealed, mechanisms).mechanisms[runtimeId], "runtime-random", "without a source mechanism the kind's mechanism installs it");
  assert.throws(() => admitWorldPlan(plan, sealed, { ...mechanisms, "random:runtime": "preload-clock" }), /cannot install a random cut/);
  assert.throws(() => admitWorldPlan(plan, sealed, { ...mechanisms, "queue:runtime": "runtime-random" }), /unknown coordinate kind/);
  assert.throws(() => admitWorldPlan(plan, sealed, { ...mechanisms, "random:dice": "runtime-random" }), /unknown random source/);
  const { random: _random, ...sourceOnly } = mechanisms;
  assert.throws(() => admitWorldPlan(plan, sealed, { ...sourceOnly, "random:runtime": "runtime-internal-random" }), /cannot install a cut on a random boundary/, "a source mechanism does not make the whole kind installable");
});

test("cuts must be linked to exactly the controls that stand in for them", () => {
  const sealed = inventory();
  const reject = (change, pattern) => assert.throws(() => admitWorldPlan(edit(change, sealed), sealed, mechanisms), pattern);
  reject((plan) => { cutOf(plan, sealed, "module").controlId = "cache"; }, /unknown port: cache|unknown control port/);
  reject((plan) => { plan.controls.ports[0].operations.delete = answer(true); }, /controls operation delete, which no admitted cut declares/);
  reject((plan) => { delete plan.controls.ports[0].operations.insert; }, /does not control cut operation insert/);
  reject((plan) => { plan.controls = null; }, /has no controls/);
  reject((plan) => { plan.controls.ports.push({ id: "spare", kind: "state", operations: { get: answer(null) } }); }, /unused port: spare/);
  reject((plan) => { plan.controls.ports[0].operations.query.replay = {}; }, /Control operation is invalid/);
  reject((plan) => { cutOf(plan, sealed, "module").controlId = null; }, /needs the id of its control port/);
  reject((plan) => { cutOf(plan, sealed, "network").controlId = "paypal"; }, /unknown network model: paypal/);
  reject((plan) => { plan.networkModels.push({ id: "paypal", kind: "emulator", reference: "paypal-sandbox" }); }, /paypal is not bound/);
  reject((plan) => { plan.networkModels.push(structuredClone(plan.networkModels[0])); }, /duplicate network model id/);
  reject((plan) => { cutOf(plan, sealed, "process").controlId = "db"; }, /takes no controlId/);
  reject((plan) => { plan.clock = null; }, /clock setting/);
  reject((plan) => { plan.cuts = plan.cuts.filter((cut) => cut.candidateId !== byKind(sealed, "clock").id); }, /clock setting/);
  reject((plan) => { plan.randomSeed = null; }, /random seed/);
  reject((plan) => { plan.randomSeed = -1; }, /unsigned 32-bit/);
  reject((plan) => { plan.clock.stepMs = 1.5; }, /stepMs/);
  reject((plan) => { plan.clock.reads = 0; }, /reads/);
  reject((plan) => { plan.clock.reads = 1_000_001; }, /reads/);
  reject((plan) => { plan.clock.reads = 2.5; }, /reads/);
});

test("a stepping clock may declare how many reads it answers", () => {
  const sealed = inventory();
  const admitted = admitWorldPlan(edit((plan) => { plan.clock.reads = 40; }, sealed), sealed, mechanisms);
  assert.equal(admitted.plan.clock.reads, 40);
  assert.equal(Object.hasOwn(admitWorldPlan(validPlan(sealed), sealed, mechanisms).plan.clock, "reads"), false, "an undeclared range stays absent");
  assert.equal(worldPlanJsonSchema(sealed).properties.clock.anyOf[1].properties.reads.maximum, 1_000_000);
});

test("inputs are strict and bounded", () => {
  const sealed = inventory();
  const reject = (change, pattern) => assert.throws(() => admitWorldPlan(edit(change, sealed), sealed, mechanisms), pattern);
  reject((plan) => { plan.inputs.cwd = "/"; }, /unknown fields/);
  reject((plan) => { plan.inputs.env["bad-name"] = "x"; }, /env name is invalid/);
  reject((plan) => { plan.inputs.env.API_KEY = 7; }, /bounded string/);
  reject((plan) => { plan.inputs.files.push({ path: "../etc/passwd", content: "" }); }, /relative POSIX path/);
  reject((plan) => { plan.inputs.files.push({ path: "config/app.json", content: "[]" }); }, /duplicate input file path/);
  reject((plan) => { plan.inputs.stdin = "x".repeat(256 * 1024 + 1); }, /stdin/);
  reject((plan) => { plan.inputs.arguments = Array.from({ length: 13 }, () => 1); }, /arguments must be a list of at most 12/);
});

test("the author schema enumerates exact candidate ids and per-candidate operations", () => {
  const sealed = inventory();
  const schema = worldPlanJsonSchema(sealed);
  const variants = schema.properties.cuts.items.anyOf;
  const exact = sealed.candidates.filter((candidate) => candidate.completeness === "exact");
  assert.deepEqual(variants.flatMap((variant) => variant.properties.candidateId.enum).sort(), exact.map((candidate) => candidate.id).sort());
  assert.ok(!variants.some((variant) => variant.properties.candidateId.enum.includes(sealed.candidates.find((candidate) => candidate.completeness === "open").id)));
  for (const variant of variants) {
    const candidate = sealed.candidates.find((item) => item.id === variant.properties.candidateId.enum[0]);
    assert.deepEqual(variant.properties.operations.items.enum, candidate.operations);
    assert.deepEqual(variant.properties.capabilities.items.enum, candidate.capabilities);
    assert.equal(variant.additionalProperties, false);
    assert.deepEqual(variant.properties.controlId, ["module", "network"].includes(candidate.coordinate.kind) ? variant.properties.controlId : { type: "null" });
  }
  assert.deepEqual(schema.properties.inventoryDigest.enum, [sealed.digest]);
  assert.equal(schema.properties.cuts.maxItems, exact.length);
  const offered = new Set();
  const collect = (node) => { if (Array.isArray(node)) node.forEach(collect); else if (node && typeof node === "object") { Object.keys(node.properties ?? {}).forEach((key) => offered.add(key)); Object.values(node).forEach(collect); } };
  collect(schema);
  assert.ok(offered.has("candidateId") && offered.has("operations"));
  for (const forbidden of ["mechanism", "mechanisms", "fidelity", "basis", "calibration", "replay"]) assert.ok(!offered.has(forbidden), `the schema offers no ${forbidden} field`);
  assert.ok(Object.isFrozen(schema.properties.cuts.items.anyOf[0].properties.operations.items.enum));
  const none = worldPlanJsonSchema(sealBoundaryInventory(inventoryBody({ candidates: candidates().filter((candidate) => candidate.completeness === "open") })));
  assert.equal(none.properties.cuts.maxItems, 0);
  assert.equal(none.properties.cuts.items, undefined);
});

test("the author schema accepts every admissible plan and rejects invented boundaries", () => {
  const sealed = inventory();
  const schema = worldPlanJsonSchema(sealed);
  assert.deepEqual(conforms(schema, validPlan(sealed)), []);
  assert.notDeepEqual(conforms(schema, edit((plan) => { plan.cuts[0].candidateId = `BND-${"0".repeat(32)}`; }, sealed)), []);
  assert.notDeepEqual(conforms(schema, edit((plan) => { plan.cuts[0].operations.push("drop"); }, sealed)), []);
  assert.notDeepEqual(conforms(schema, edit((plan) => { plan.cuts[0].mechanism = "module-loader"; }, sealed)), []);
  assert.notDeepEqual(conforms(schema, edit((plan) => { plan.inventoryDigest = `sha256:${"0".repeat(64)}`; }, sealed)), []);
  assert.notDeepEqual(conforms(schema, edit((plan) => { cutOf(plan, sealed, "clock").controlId = "clock"; }, sealed)), []);
  assert.notDeepEqual(conforms(schema, edit((plan) => { plan.controls.ports[0].operations.query.outcomes[0].ticks = -1; }, sealed)), []);
});

/** A small JSON Schema subset checker covering every keyword the author schema uses. */
function conforms(schema, value, path = "$") {
  if (schema === true || (schema && Object.keys(schema).length === 0)) return [];
  const errors = [];
  const type = value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value;
  if (schema.type && !(schema.type === type || (schema.type === "number" && type === "integer"))) return [`${path}: expected ${schema.type}`];
  if (schema.enum && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) errors.push(`${path}: not in enum`);
  if (schema.anyOf && schema.anyOf.every((option) => conforms(option, value, path).length)) errors.push(`${path}: matches no anyOf branch`);
  if (type === "string") {
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(value)) errors.push(`${path}: pattern`);
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: minLength`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: maxLength`);
  }
  if (type === "integer" || type === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: minimum`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: maximum`);
  }
  if (type === "array") {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: minItems`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: maxItems`);
    if (schema.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) errors.push(`${path}: uniqueItems`);
    if (schema.items) value.forEach((item, index) => errors.push(...conforms(schema.items, item, `${path}[${index}]`)));
  }
  if (type === "object") {
    const keys = Object.keys(value);
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push(`${path}: missing ${key}`);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) errors.push(`${path}: minProperties`);
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) errors.push(`${path}: maxProperties`);
    for (const key of keys) {
      if (schema.propertyNames) errors.push(...conforms({ type: "string", ...schema.propertyNames }, key, `${path}.<${key}>`));
      if (schema.properties && Object.hasOwn(schema.properties, key)) errors.push(...conforms(schema.properties[key], value[key], `${path}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${path}: unexpected ${key}`);
      else if (schema.additionalProperties) errors.push(...conforms(schema.additionalProperties, value[key], `${path}.${key}`));
    }
  }
  return errors;
}
