import test from "node:test";
import assert from "node:assert/strict";
import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";
import { admitModuleWorldPlan, createModuleAdapterRegistry, moduleAdapterIdentity } from "../src/module-adapter.mjs";
import { moduleControlOwners, moduleWorldReceipt, validateModuleObservation } from "../src/module-world.mjs";
import { anchor } from "./world-fixtures.mjs";

const manifest = {
  kind: "WorldsModuleAdapterManifest", version: 1, id: "python-module", adapterVersion: "1.0.0", language: "python", mechanism: "module-loader",
  sourceExtensions: [".py"], entryHooks: ["sitecustomize"], bindingForms: [{ code: "from-import", detail: "x" }], operationModes: ["async", "sync"],
  portKinds: ["boundary"], openFindings: [{ code: "reassigned-binding", detail: "x" }], conformance: ["control-runtime"],
};
const identity = moduleAdapterIdentity(manifest, { implementation: [{ name: "a.mjs", bytes: "a" }], conformance: [{ name: "v.json", bytes: "{}" }] });
const registry = createModuleAdapterRegistry([{ manifest, identity }]);
const inventory = sealBoundaryInventory({
  source: { repository: "r", revision: "0".repeat(40) }, entry: { path: "app/orders.py", symbol: "run" }, adapter: identity, gaps: [],
  candidates: [{ tier: "module", coordinate: { kind: "module", language: "python", importer: "app/orders.py", specifier: "app.db", exportName: "client" }, anchors: [anchor("app/orders.py", 1)], operations: ["connect"], capabilities: ["respond"], completeness: "exact", openFindings: [] }],
});
const sync = (value, count = 1) => ({ mode: "sync", outcomes: Array.from({ length: count }, () => ({ kind: "return", value, committed: false, ticks: 0 })) });
const admission = admitModuleWorldPlan({
  kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [{ $control: "clock" }], argv: [], env: {}, stdin: null, files: [] },
  cuts: [{ candidateId: inventory.candidates[0].id, operations: ["connect"], capabilities: ["respond"], controlId: "db" }],
  controls: { schemaVersion: 1, ports: [
    { id: "db", kind: "boundary", operations: { connect: sync({ $control: "session" }) } },
    { id: "session", kind: "boundary", operations: { query: sync([], 2) } },
    { id: "clock", kind: "boundary", operations: { now: sync(1) } },
  ] },
  networkModels: [], clock: null, randomSeed: null,
}, inventory, registry);
const event = (controlId, operation, sequence) => ({ callSequence: sequence, completionSequence: sequence + 1, stageId: "execute", causes: [], controlId, kind: "boundary", operation, attempt: 1, argumentDigest: "a".repeat(64), argumentShape: "null", outcome: "return", ambiguity: null, committed: false, value: null, error: null, calibration: null });
const id = inventory.candidates[0].id;

test("a cut owns its port and every port its outcomes hand back; argument ports belong to no cut", () => {
  assert.deepEqual([...moduleControlOwners(admission)], [["db", id], ["session", id]]);
});

test("the receipt counts the cut's calls, names a handed-back port's leftovers, and refuses an uninstalled cut's calls", () => {
  const audit = { events: [event("db", "connect", 0), event("session", "query", 2), event("clock", "now", 4)], unused: [{ controlId: "session", operation: "query", remainingOutcomes: 1 }], unexpected: [], pending: [] };
  const receipt = moduleWorldReceipt(admission, inventory, audit, { guest: "python", loads: 1, installed: { [id]: 1 }, escapes: {} });
  assert.equal(receipt.cuts[0].calls, 2);
  assert.deepEqual(receipt.cuts[0].unused, []);
  assert.deepEqual(receipt.cuts[0].unexpected, [{ operation: "session.query", reason: "outcomes never used", count: 1 }]);
  const silent = moduleWorldReceipt(admission, inventory, audit, { guest: "python", loads: 1, installed: {}, escapes: {} });
  assert.deepEqual([silent.cuts[0].installed, silent.cuts[0].calls, silent.cuts[0].evidenceDigest], [false, 0, null]);
  const escaped = moduleWorldReceipt(admission, inventory, audit, { guest: "python", loads: 1, installed: { [id]: 1 }, escapes: { [id]: 2 } });
  assert.deepEqual(escaped.escapes, [{ coordinate: inventory.candidates[0].coordinate, disposition: "uncontrolled", attempts: 2, evidenceDigest: null }]);
  assert.throws(() => moduleWorldReceipt(admission, inventory, audit, { guest: "python", loads: 1, installed: {}, escapes: { [`BND-${"0".repeat(32)}`]: 1 } }), /unknown boundary/u);
});

test("an observation either returned JSON or failed with an error, never both", () => {
  assert.deepEqual(validateModuleObservation({ completed: true, value: { a: 1 }, error: null }), { completed: true, value: { a: 1 }, error: null });
  assert.throws(() => validateModuleObservation({ completed: false, value: 1, error: "x" }), /failed one has an error and no value/u);
  assert.throws(() => validateModuleObservation({ completed: true, value: null, error: "x" }), /completed observation has no error/u);
});
