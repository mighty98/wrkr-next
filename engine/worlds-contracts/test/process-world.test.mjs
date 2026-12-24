import test from "node:test";
import assert from "node:assert/strict";
import { assuranceDigest } from "../src/assurance-json.mjs";
import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";
import { sealWorldExecutionReceipt } from "../src/world-receipt.mjs";
import { admitProcessWorldPlan, processWorldPlanJsonSchema, validateProcessObservation, validateProcessWorldEvidence } from "../src/process-world.mjs";
import { anchor, adapter } from "./world-fixtures.mjs";

const candidate = (coordinate, line, operations, capabilities, extra = {}) => ({
  tier: coordinate.kind === "filesystem" ? "filesystem" : "process", coordinate, anchors: [anchor("cli.py", line)], operations, capabilities, completeness: "exact", openFindings: [], ...extra,
});
const inventory = () => sealBoundaryInventory({
  source: { repository: "github.com/acme/cli", revision: "0123456789abcdef0123456789abcdef01234567" },
  entry: { path: "cli.py", symbol: null }, adapter, gaps: [],
  candidates: [
    candidate({ kind: "process", channel: "argv", name: null }, 2, ["read"], ["supply"]),
    candidate({ kind: "process", channel: "env", name: "PW_NAME" }, 3, ["read"], ["supply"]),
    candidate({ kind: "process", channel: "env", name: "HIDDEN" }, 4, ["read"], ["supply"], { completeness: "open", openFindings: [{ code: "dynamic-env-read", detail: "Read through a computed name." }] }),
    candidate({ kind: "process", channel: "stdin", name: null }, 5, ["read"], ["supply"]),
    candidate({ kind: "process", channel: "stdout", name: null }, 9, ["write"], ["observe"]),
    candidate({ kind: "process", channel: "exit", name: null }, 10, ["exit"], ["observe"]),
    candidate({ kind: "filesystem", path: "input.txt", access: "read" }, 6, ["read"], ["supply"]),
    candidate({ kind: "filesystem", path: "result.txt", access: "write" }, 7, ["write"], ["observe"]),
    candidate({ kind: "clock", source: "wall" }, 8, ["now"], ["time"]),
    candidate({ kind: "random", source: "secure" }, 8, ["bytes"], ["seed"]),
  ],
});
const mechanisms = { process: "process-input", filesystem: "filesystem-overlay", clock: "preload-clock", random: "preload-random" };
const id = (sealed, test) => sealed.candidates.find((item) => test(item.coordinate)).id;
const plan = (sealed, inputs = {}) => ({
  kind: "WorldsWorldPlan", version: 1, inventoryDigest: sealed.digest,
  inputs: { arguments: [], argv: ["a"], env: { PW_NAME: "Ada" }, stdin: "hello", files: [{ path: "input.txt", content: "x" }], ...inputs },
  cuts: [
    { candidateId: id(sealed, (c) => c.channel === "argv"), operations: ["read"], capabilities: ["supply"], controlId: null },
    { candidateId: id(sealed, (c) => c.name === "PW_NAME"), operations: ["read"], capabilities: ["supply"], controlId: null },
    { candidateId: id(sealed, (c) => c.channel === "stdin"), operations: ["read"], capabilities: ["supply"], controlId: null },
    { candidateId: id(sealed, (c) => c.path === "input.txt"), operations: ["read"], capabilities: ["supply"], controlId: null },
    { candidateId: id(sealed, (c) => c.path === "result.txt"), operations: ["write"], capabilities: ["observe"], controlId: null },
    { candidateId: id(sealed, (c) => c.kind === "clock"), operations: ["now"], capabilities: ["time"], controlId: null },
    { candidateId: id(sealed, (c) => c.kind === "random"), operations: ["bytes"], capabilities: ["seed"], controlId: null },
  ],
  controls: null, networkModels: [], clock: { start: "2024-01-01T00:00:00.000Z", stepMs: 0 }, randomSeed: 7,
});

test("a process plan admits when every supplied input is cut on the boundary that reads it", () => {
  const sealed = inventory();
  const admission = admitProcessWorldPlan(plan(sealed), sealed, mechanisms);
  assert.equal(admission.plan.cuts.length, 7);
  assert.equal(Object.values(admission.mechanisms).filter((mechanism) => mechanism === "process-input").length, 3);
});

test("process admission refuses inputs without cuts and cuts without inputs", () => {
  const sealed = inventory();
  const without = (predicate) => ({ ...plan(sealed), cuts: plan(sealed).cuts.filter((cut) => !predicate(sealed.candidates.find((item) => item.id === cut.candidateId).coordinate)) });
  assert.throws(() => admitProcessWorldPlan({ ...plan(sealed), inputs: { ...plan(sealed).inputs, env: { PW_NAME: "Ada", OTHER: "1" } } }, sealed, mechanisms), /OTHER is supplied without a cut/);
  assert.throws(() => admitProcessWorldPlan({ ...without((c) => c.name === "PW_NAME") }, sealed, mechanisms), /PW_NAME is supplied without a cut/);
  assert.throws(() => admitProcessWorldPlan({ ...plan(sealed), inputs: { ...plan(sealed).inputs, env: {} } }, sealed, mechanisms), /Env cut PW_NAME supplies no value/);
  assert.throws(() => admitProcessWorldPlan(without((c) => c.channel === "argv"), sealed, mechanisms), /argv is supplied without an argv cut/);
  assert.throws(() => admitProcessWorldPlan({ ...plan(sealed), inputs: { ...plan(sealed).inputs, argv: [] } }, sealed, mechanisms), /argv cut supplies no arguments/);
  assert.throws(() => admitProcessWorldPlan({ ...plan(sealed), inputs: { ...plan(sealed).inputs, stdin: null } }, sealed, mechanisms), /stdin/);
  assert.throws(() => admitProcessWorldPlan(without((c) => c.path === "input.txt"), sealed, mechanisms), /input.txt is supplied without a cut/);
  assert.throws(() => admitProcessWorldPlan({ ...plan(sealed), inputs: { ...plan(sealed).inputs, files: [] } }, sealed, mechanisms), /File cut input.txt supplies no content/);
  assert.throws(() => admitProcessWorldPlan({ ...plan(sealed), inputs: { ...plan(sealed).inputs, arguments: [1] } }, sealed, mechanisms), /no call arguments/);
  assert.throws(() => admitProcessWorldPlan(plan(sealed), sealed, { process: "process-input", filesystem: "filesystem-overlay" }), /cannot install a cut on a clock boundary/);
});

test("the process world-author schema offers only installable exact boundaries and their input names", () => {
  const sealed = inventory();
  const schema = processWorldPlanJsonSchema(sealed, { process: "process-input", filesystem: "filesystem-overlay" });
  const offered = schema.properties.cuts.items.anyOf.map((item) => item.properties.candidateId.enum[0]);
  assert.equal(offered.length, 7);
  assert.ok(!offered.includes(id(sealed, (c) => c.kind === "clock")));
  assert.ok(!offered.includes(id(sealed, (c) => c.name === "HIDDEN")), "open boundaries are never offered");
  assert.deepEqual(schema.properties.inputs.properties.env.propertyNames, { enum: ["PW_NAME"] });
  assert.deepEqual(schema.properties.inputs.properties.files.items.properties.path, { type: "string", enum: ["input.txt"] });
  assert.deepEqual(schema.properties.controls, { type: "null" });
  assert.equal(schema.properties.inputs.properties.arguments.maxItems, 0);
});

const observation = { exitCode: 0, stdout: "hi\n", stderr: "", writes: [{ path: "/app/result.txt", change: "added", digest: `sha256:${"f".repeat(64)}`, bytes: 3, content: "Ada" }] };
const evidence = () => {
  const sealed = inventory();
  const admission = admitProcessWorldPlan(plan(sealed), sealed, mechanisms);
  const receipt = sealWorldExecutionReceipt({
    planDigest: admission.planDigest, inventoryDigest: sealed.digest, adapter, escapes: [],
    cuts: admission.plan.cuts.map((cut) => ({ candidateId: cut.candidateId, mechanism: admission.mechanisms[cut.candidateId], basis: "synthetic", calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: null })),
  }, admission);
  return { kind: "WorldsProcessWorldEvidence", version: 1, inventory: sealed, plan: admission.plan, mechanisms, receipt, observation, observationDigest: assuranceDigest(observation), control: { loads: 1, wallReads: 1, monotonicReads: 0, randomCalls: 1, randomBytes: 8, randomDeviceOpens: 0 } };
};

test("process world evidence re-admits its plan and binds the observation", () => {
  const verified = validateProcessWorldEvidence(evidence());
  assert.equal(verified.receipt.cuts.length, 7);
  assert.equal(verified.observation.writes[0].content, "Ada");
  assert.throws(() => validateProcessWorldEvidence({ ...evidence(), observationDigest: `sha256:${"0".repeat(64)}` }), /observation digest/);
  assert.throws(() => validateProcessWorldEvidence({ ...evidence(), mechanisms: { ...mechanisms, clock: "runtime-clock" } }), /mechanism/);
  assert.throws(() => validateProcessWorldEvidence({ ...evidence(), control: { loads: -1, wallReads: 0, monotonicReads: 0, randomCalls: 0, randomBytes: 0, randomDeviceOpens: 0 } }), /counters/);
  assert.equal(validateProcessWorldEvidence({ ...evidence(), control: null }).control, null);
  const runtime = { loads: 0, wallReads: 1, monotonicReads: 0, randomCalls: 1, randomBytes: 8, randomDeviceOpens: 0, runtimeLoads: 1, wallAnswers: 1, monotonicAnswers: 0 };
  assert.deepEqual(validateProcessWorldEvidence({ ...evidence(), control: runtime }).control, runtime, "runtime guest counters are kept");
  assert.throws(() => validateProcessWorldEvidence({ ...evidence(), control: { ...runtime, monotonicAnswers: undefined } }), /counters/, "runtime guest counters come together");
  const randomness = { ...runtime, runtimeRandomLoads: 1, runtimeRandomDraws: 9, runtimeRandomAnswers: 7 };
  assert.deepEqual(validateProcessWorldEvidence({ ...evidence(), control: randomness }).control, randomness, "runtime randomness counters are kept");
  assert.throws(() => validateProcessWorldEvidence({ ...evidence(), control: { ...randomness, runtimeRandomAnswers: undefined } }), /counters/, "runtime randomness counters come together");
  assert.throws(() => validateProcessWorldEvidence({ ...evidence(), control: { ...randomness, runtimeRandomAnswers: 10 } }), /more draws than/, "a guest cannot answer more draws than it counted");
});

test("process observations are exact, bounded and sorted", () => {
  assert.throws(() => validateProcessObservation({ ...observation, exitCode: 256 }), /exitCode/);
  assert.throws(() => validateProcessObservation({ ...observation, writes: [{ ...observation.writes[0], path: "app/result.txt" }] }), /absolute/);
  assert.throws(() => validateProcessObservation({ ...observation, writes: [{ ...observation.writes[0], content: "Adam" }] }), /exact bounded text/);
  assert.throws(() => validateProcessObservation({ ...observation, writes: [{ path: "/a", change: "deleted", digest: `sha256:${"f".repeat(64)}`, bytes: 1, content: null }] }), /deleted/);
  assert.throws(() => validateProcessObservation({ ...observation, writes: [observation.writes[0], observation.writes[0]] }), /sorted/);
  assert.deepEqual(validateProcessObservation({ ...observation, writes: [{ path: "/a", change: "deleted", digest: null, bytes: null, content: null }] }).writes[0].change, "deleted");
});
