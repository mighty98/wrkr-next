import test from "node:test";
import assert from "node:assert/strict";
import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";
import { createControls } from "../src/controls.mjs";
import { createModuleAdapterRegistry } from "../src/module-adapter.mjs";
import {
  admitModuleTierPlan, admitModuleTierWorld, moduleGuestPlan, moduleTierPeer, moduleTierPlanJsonSchema, moduleTierWorldEvidence, sealModuleTierReceipt,
  validateModuleGuestAudit, validateModuleTierEvidence, validateModuleTierWorldEvidence,
} from "../src/module-tier.mjs";
import { sealWorldExecutionReceipt } from "../src/world-receipt.mjs";
import { admitProcessWorldPlan } from "../src/process-world.mjs";
import { assuranceDigest } from "../src/assurance-json.mjs";
import { anchor, fileDigest } from "./world-fixtures.mjs";

const revision = "0123456789abcdef0123456789abcdef01234567";
const moduleAdapter = { id: "go-module", version: "1.0.0", implementationDigest: fileDigest("3"), conformanceDigest: fileDigest("4") };
const processAdapter = { id: "process-world", version: "1.0.0", implementationDigest: fileDigest("1"), conformanceDigest: fileDigest("2") };
const manifest = { kind: "WorldsModuleAdapterManifest", version: 1, id: "go-module", adapterVersion: "1.0.0", language: "go", mechanism: "build-overlay", sourceExtensions: [".go"], entryHooks: ["go-build-overlay"],
  bindingForms: [{ code: "package-function-call", detail: "A call of an exported package-level function." }], operationModes: ["sync"], portKinds: ["boundary"],
  openFindings: [{ code: "go-dynamic-dispatch", detail: "A function value or method value is not a proven call site." }], conformance: ["control-runtime"] };
const registry = createModuleAdapterRegistry([{ manifest, identity: moduleAdapter }]);
const moduleCandidate = (exportName, line, operations, extra = {}) => ({
  tier: "module", coordinate: { kind: "module", language: "go", importer: "main.go", specifier: "example.com/shop/pay", exportName }, anchors: [anchor("main.go", line)],
  operations, capabilities: ["fail", "observe", "respond"], completeness: "exact", openFindings: [], ...extra,
});
const moduleInventory = (candidates = [moduleCandidate("Charge", 9, ["Charge"]), moduleCandidate("Refund", 12, ["Refund"]),
  moduleCandidate("Lookup", 15, ["Lookup"], { completeness: "open", openFindings: [{ code: "go-dynamic-dispatch", detail: "pay.Lookup is used as a function value." }] })]) => sealBoundaryInventory({
  source: { repository: "github.com/acme/shop", revision }, entry: { path: "main.go", symbol: null }, adapter: moduleAdapter, candidates,
  gaps: [{ code: "external-code-unscanned", detail: "Third-party code is not scanned.", anchors: [] }],
});
const processInventory = () => sealBoundaryInventory({
  source: { repository: "github.com/acme/shop", revision }, entry: { path: "main.go", symbol: null }, adapter: processAdapter, gaps: [],
  candidates: [{ tier: "process", coordinate: { kind: "process", channel: "argv", name: null }, anchors: [anchor("main.go", 5)], operations: ["read"], capabilities: ["supply"], completeness: "exact", openFindings: [] }],
});
const id = (inventory, name) => inventory.candidates.find((candidate) => candidate.coordinate.exportName === name).id;
const answer = (value, mode = "sync") => ({ mode, outcomes: [{ kind: "return", value, committed: true, ticks: 0 }] });
const empty = { arguments: [], argv: [], env: {}, stdin: null, files: [] };
const plan = (inventory, edit = (value) => value) => edit({
  kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: structuredClone(empty),
  cuts: [{ candidateId: id(inventory, "Charge"), operations: ["Charge"], capabilities: ["respond"], controlId: "payments" }],
  controls: { schemaVersion: 1, ports: [{ id: "payments", kind: "boundary", operations: { Charge: { mode: "sync", outcomes: [{ kind: "return", value: { id: "ch_1" }, committed: true, ticks: 0 }, { kind: "throw", error: "card declined", ambiguity: "clear-failure", ticks: 0 }] } } }] },
  networkModels: [], clock: null, randomSeed: null,
});
const mechanisms = { module: "build-overlay" };
const processPlan = (inventory) => ({ kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: { ...structuredClone(empty), argv: ["order"] },
  cuts: [{ candidateId: inventory.candidates[0].id, operations: ["read"], capabilities: ["supply"], controlId: null }], controls: null, networkModels: [], clock: null, randomSeed: null });

/** A guest run, simulated with the reference control runtime the language guests must match. */
function guestRun(admission, calls) {
  const controls = createControls(admission.plan.controls);
  const port = controls.hydrate({ $control: "payments" });
  for (const call of calls) { try { port.Charge(...call); } catch { /* the product saw the failure */ } }
  return { kind: "WorldsModuleGuestAudit", version: 1, planDigest: admission.planDigest, guest: { language: "go", mechanism: "build-overlay", runtime: "go1.22" },
    installed: [{ candidateId: admission.plan.cuts[0].candidateId, sites: 1, method: "call-site-rewrite" }], refused: [], audit: controls.audit(), escapes: [] };
}

test("a module tier admits only exact module cuts, each with its own port, and no inputs", () => {
  const inventory = moduleInventory();
  const admission = admitModuleTierPlan(plan(inventory), inventory, registry);
  assert.deepEqual(admission.mechanisms, { [id(inventory, "Charge")]: "build-overlay" });
  assert.throws(() => admitModuleTierPlan(plan(inventory, (value) => ({ ...value, cuts: [{ ...value.cuts[0], candidateId: id(inventory, "Lookup"), operations: ["Lookup"] }] })), inventory, registry), /open boundary/);
  assert.throws(() => admitModuleTierPlan(plan(inventory, (value) => ({ ...value, inputs: { ...empty, argv: ["x"] } })), inventory, registry), /arguments only|supplies no inputs/);
  assert.throws(() => admitModuleTierPlan(plan(inventory, (value) => ({ ...value, cuts: [] , controls: null })), inventory, registry), /at least one/);
  assert.throws(() => admitModuleTierPlan(plan(inventory), inventory, createModuleAdapterRegistry([])), /trusted module adapter/);
  assert.throws(() => admitModuleTierPlan(plan(inventory, (value) => ({ ...value, controls: { schemaVersion: 1, ports: [{ id: "payments", kind: "boundary", operations: { Charge: answer({}, "async") } }] } })), inventory, registry), /cannot answer async/);
  const shared = plan(inventory, (value) => ({ ...value, cuts: [...value.cuts, { candidateId: id(inventory, "Refund"), operations: ["Refund"], capabilities: ["respond"], controlId: "payments" }],
    controls: { schemaVersion: 1, ports: [{ id: "payments", kind: "boundary", operations: { Charge: answer({}), Refund: answer({}) } }] } }));
  assert.throws(() => admitModuleTierPlan(shared, inventory, registry), /its own control port/);
  assert.throws(() => admitModuleTierPlan({ ...plan(inventory), mechanisms: { module: "module-loader" } }, inventory, registry), /cannot choose a cut mechanism/);
  const schema = moduleTierPlanJsonSchema(inventory, registry);
  assert.deepEqual(schema.properties.cuts.items.anyOf.map((item) => item.properties.candidateId.enum[0]).sort(), [id(inventory, "Charge"), id(inventory, "Refund")].sort());
  assert.deepEqual(schema.properties.inputs.properties.argv, { type: "array", maxItems: 0 });
});

test("the guest plan carries each cut's port, operations, coordinate and anchors", () => {
  const inventory = moduleInventory();
  const admission = admitModuleTierPlan(plan(inventory), inventory, registry);
  const guest = moduleGuestPlan(admission, inventory);
  assert.equal(guest.mechanism, "build-overlay");
  assert.deepEqual(guest.cuts, [{ candidateId: id(inventory, "Charge"), controlId: "payments", operations: ["Charge"], coordinate: inventory.candidates.find((c) => c.coordinate.exportName === "Charge").coordinate, anchors: [{ path: "main.go", startLine: 9, endLine: 9 }] }]);
});

test("the receipt is derived from the guest audit: calls, unused outcomes, unexpected and pending calls", () => {
  const inventory = moduleInventory();
  const admission = admitModuleTierPlan(plan(inventory), inventory, registry);
  const clean = sealModuleTierReceipt({ admission, inventory, guestAudit: guestRun(admission, [[{ amount: 5 }], [{ amount: 6 }]]) });
  assert.deepEqual(clean.cuts[0], { candidateId: id(inventory, "Charge"), mechanism: "build-overlay", basis: "synthetic", calibration: null, installed: true, calls: 2, unused: [], unexpected: [], evidenceDigest: clean.cuts[0].evidenceDigest });
  const short = sealModuleTierReceipt({ admission, inventory, guestAudit: guestRun(admission, [[{ amount: 5 }]]) });
  assert.deepEqual(short.cuts[0].unused, [{ operation: "Charge", remaining: 1 }]);
  const extra = sealModuleTierReceipt({ admission, inventory, guestAudit: guestRun(admission, [[1], [2], [3]]) });
  assert.deepEqual(extra.cuts[0].unexpected, [{ operation: "Charge", reason: "control plan exhausted", count: 1 }]);
  const pending = guestRun(admission, [[1], [2]]);
  pending.audit.pending.push({ controlId: "payments", operation: "Charge", attempt: 3, stageId: "execute", callSequence: 9 });
  assert.deepEqual(sealModuleTierReceipt({ admission, inventory, guestAudit: pending }).cuts[0].unexpected, [{ operation: "Charge", reason: "call never completed", count: 1 }]);
  const refused = { ...guestRun(admission, []), installed: [], refused: [{ candidateId: id(inventory, "Charge"), reason: "the anchored line has no call to pay.Charge" }] };
  const notInstalled = sealModuleTierReceipt({ admission, inventory, guestAudit: refused });
  assert.equal(notInstalled.cuts[0].installed, false);
  assert.equal(notInstalled.cuts[0].calls, 0);
  const escaped = { ...guestRun(admission, [[1], [2]]), escapes: [{ coordinate: inventory.candidates.find((c) => c.coordinate.exportName === "Charge").coordinate, attempts: 2 }] };
  assert.deepEqual(sealModuleTierReceipt({ admission, inventory, guestAudit: escaped }).escapes.map((item) => [item.disposition, item.attempts]), [["uncontrolled", 2]]);
  const foreign = guestRun(admission, [[1]]);
  foreign.audit.events[0].controlId = "elsewhere";
  assert.throws(() => sealModuleTierReceipt({ admission, inventory, guestAudit: foreign }), /no cut owns/);
  assert.throws(() => sealModuleTierReceipt({ admission, inventory, guestAudit: { ...guestRun(admission, []), planDigest: fileDigest("7") } }), /different admitted plan/);
  assert.throws(() => validateModuleGuestAudit({ ...guestRun(admission, []), installed: [{ candidateId: "x", sites: 0, method: "call-site-rewrite" }] }), /positive site count/);
});

test("a guest may name the installed package that defines a cut binding, and only as a bounded package and version", () => {
  const inventory = moduleInventory();
  const base = guestRun(admitModuleTierPlan(plan(inventory), inventory, registry), []);
  const withProvider = { ...base, installed: [{ ...base.installed[0], provider: { package: "stripe", version: "13.0.0" } }] };
  assert.deepEqual(validateModuleGuestAudit(withProvider).installed[0].provider, { package: "stripe", version: "13.0.0" });
  assert.equal(validateModuleGuestAudit(base).installed[0].provider, undefined);
  for (const provider of [{ package: "stripe" }, { package: "../x", version: "1" }, { package: "stripe", version: "1", path: "/x" }])
    assert.throws(() => validateModuleGuestAudit({ ...base, installed: [{ ...base.installed[0], provider }] }), /provider/);
});

test("module evidence must hold exactly the receipt its guest audit implies", () => {
  const inventory = moduleInventory();
  const admission = admitModuleTierPlan(plan(inventory), inventory, registry);
  const guestAudit = guestRun(admission, [[1], [2]]);
  const receipt = sealModuleTierReceipt({ admission, inventory, guestAudit });
  const evidence = { kind: "WorldsModuleTierEvidence", version: 1, inventory, plan: admission.plan, receipt, guestAudit };
  assert.equal(validateModuleTierEvidence(evidence, registry).receipt.digest, receipt.digest);
  const flattering = sealWorldExecutionReceipt({ planDigest: admission.planDigest, inventoryDigest: inventory.digest, adapter: inventory.adapter,
    cuts: [{ ...receipt.cuts[0], calls: 2, unused: [], unexpected: [] }], escapes: [] }, admission);
  const shortAudit = guestRun(admission, [[1]]);
  assert.throws(() => validateModuleTierEvidence({ ...evidence, receipt: flattering, guestAudit: shortAudit }, registry), /not the one its guest audit implies/);
});

test("a module tier world binds the module tier to its peers by their own admissions and names every tier's escapes as gaps", () => {
  const inventory = moduleInventory(), processSealed = processInventory();
  const processAdmission = admitProcessWorldPlan(processPlan(processSealed), processSealed, { process: "process-input" });
  const peers = [moduleTierPeer("process", processAdmission, processSealed)];
  const composed = admitModuleTierWorld({ module: { inventory, plan: plan(inventory) }, peers }, registry);
  assert.deepEqual(composed.body.tiers.map((tier) => [tier.tier, tier.adapter.id]), [["module", "go-module"], ["process", "process-world"]]);
  const other = sealBoundaryInventory({ ...moduleInventoryBody(inventory), entry: { path: "cmd/other.go", symbol: null } });
  assert.throws(() => admitModuleTierWorld({ module: { inventory: other, plan: plan(other) }, peers }, registry), /different entries/);
  assert.throws(() => admitModuleTierWorld({ module: { inventory, plan: plan(inventory) }, peers: [...peers, peers[0]] }, registry), /twice/);
  // A service session has no process world: the module tier may stand alone or beside a network world.
  assert.deepEqual(admitModuleTierWorld({ module: { inventory, plan: plan(inventory) } }, registry).body.tiers.map((tier) => tier.tier), ["module"]);
  const guestAudit = { ...guestRun(composed.module, [[1], [2]]), escapes: [{ coordinate: inventory.candidates.find((c) => c.coordinate.exportName === "Charge").coordinate, attempts: 1 }] };
  const moduleReceipt = sealModuleTierReceipt({ admission: composed.module, inventory, guestAudit });
  const processReceipt = sealWorldExecutionReceipt({ planDigest: processAdmission.planDigest, inventoryDigest: processSealed.digest, adapter: processAdapter,
    cuts: [{ candidateId: processSealed.candidates[0].id, mechanism: "process-input", basis: "synthetic", calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: null }], escapes: [] }, processAdmission);
  const observation = { exitCode: 0, stdout: "ok\n", stderr: "", writes: [] };
  const execution = {
    processWorld: { kind: "WorldsProcessWorldEvidence", version: 1, inventory: processSealed, plan: processAdmission.plan, mechanisms: { process: "process-input" }, receipt: processReceipt, observation, observationDigest: assuranceDigest(observation), control: null },
    moduleTier: { kind: "WorldsModuleTierEvidence", version: 1, inventory, plan: composed.module.plan, receipt: moduleReceipt, guestAudit },
    moduleTierSet: moduleTierWorldEvidence({ admission: composed, moduleReceipt, peerReceipts: { process: processReceipt } }),
  };
  assert.throws(() => moduleTierWorldEvidence({ admission: composed, moduleReceipt }), /lacks the receipt of its process tier/);
  const verified = validateModuleTierWorldEvidence(execution, registry);
  assert.deepEqual(verified.gaps.map((gap) => [gap.tier, gap.code]), [["module", "uncontrolled-module"]]);
  assert.throws(() => validateModuleTierWorldEvidence({ ...execution, moduleTierSet: { ...execution.moduleTierSet, admissionDigest: fileDigest("8") } }, registry), /different admission/);
  const { processWorld: _process, ...withoutProcess } = execution;
  assert.throws(() => validateModuleTierWorldEvidence(withoutProcess, registry), /different admission/);
  // A further verified tier (a storage world, say) joins generically.
  const storageSealed = sealBoundaryInventory({ source: processSealed.source, entry: processSealed.entry, adapter: { id: "storage-discovery", version: "1", implementationDigest: fileDigest("3"), conformanceDigest: fileDigest("4") }, gaps: [],
    candidates: [{ tier: "storage", coordinate: { kind: "storage", engine: "redis", dsnEnv: "REDIS_URL" }, anchors: processSealed.candidates[0].anchors, operations: ["GET"], capabilities: ["respond"], completeness: "exact", openFindings: [] }] });
  const storagePeer = { tier: "storage", admission: { planDigest: fileDigest("5"), inventoryDigest: storageSealed.digest }, inventory: storageSealed, receipt: { digest: fileDigest("6") }, gaps: [{ code: "uncontrolled-storage", coordinate: { kind: "storage", engine: "redis", dsnEnv: "REDIS_URL" }, attempts: 1 }] };
  const withStorage = admitModuleTierWorld({ module: { inventory, plan: plan(inventory) }, peers: [...peers, moduleTierPeer("storage", storagePeer.admission, storageSealed)] }, registry);
  // A peer that inventories another tier's boundaries is refused, as in every composed world.
  assert.throws(() => admitModuleTierWorld({ module: { inventory, plan: plan(inventory) }, peers: [...peers, moduleTierPeer("storage", { planDigest: fileDigest("5"), inventoryDigest: processSealed.digest }, processSealed)] }, registry), /only its own boundaries/);
  const stored = validateModuleTierWorldEvidence({ ...execution, moduleTierSet: moduleTierWorldEvidence({ admission: withStorage, moduleReceipt, peerReceipts: { process: processReceipt, storage: storagePeer.receipt } }) }, registry, { peers: [storagePeer] });
  assert.deepEqual(stored.receipts.map((item) => item.tier), ["module", "process", "storage"]);
  assert.ok(stored.gaps.some((gap) => gap.tier === "storage"));
  assert.throws(() => validateModuleTierWorldEvidence({ ...execution, storageWorld: {} }, registry), /needs the storage world the proof asked for/);
});

function moduleInventoryBody(sealed) {
  return { source: sealed.source, entry: sealed.entry, adapter: sealed.adapter, gaps: sealed.gaps, candidates: sealed.candidates.map(({ id: _id, ...candidate }) => candidate) };
}

test("a module tier joins a service world as one more tier, admitted with the trusted registry", async () => {
  const { moduleTierInput } = await import("../src/module-tier.mjs");
  const { admitServiceWorld } = await import("../src/service-world.mjs");
  const inventory = moduleInventory(), processSealed = processInventory();
  const servicePlan = { kind: "WorldsWorldPlan", version: 1, inventoryDigest: processSealed.digest, inputs: structuredClone(empty), cuts: [], controls: null, networkModels: [], clock: null, randomSeed: null };
  const world = admitServiceWorld({ process: { inventory: processSealed, plan: servicePlan, mechanisms: { process: "process-input" } }, requestClock: [null], tiers: [moduleTierInput({ inventory, plan: plan(inventory) }, registry)] });
  assert.deepEqual(world.body.tiers.map((tier) => [tier.tier, tier.adapter.id]), [["process", "process-world"], ["module", "go-module"]]);
  assert.equal(world.admissions.module.plan.cuts.length, plan(inventory).cuts.length);
  // The module plan is held to module-tier admission: a tier that cuts nothing is refused.
  assert.throws(() => admitServiceWorld({ process: { inventory: processSealed, plan: servicePlan, mechanisms: { process: "process-input" } }, requestClock: [null], tiers: [moduleTierInput({ inventory, plan: plan(inventory, (value) => ({ ...value, cuts: [], controls: null })) }, registry)] }), /at least one module boundary|module/);
});
