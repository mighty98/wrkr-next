import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sealWorldExecutionReceipt } from "../src/world-receipt.mjs";
import { admitWorldPlan } from "../src/world-plan.mjs";
import { NETWORK_WORLD_MECHANISMS, NETWORK_MODEL_BASIS, admitNetworkWorldPlan, assertNetworkBindingsUnshadowed, networkFollowUps, networkWorldBindings, validateNetworkWorldEvidence, networkCutOutcomes } from "../src/network-world.mjs";
import { inventory as worldInventory, inventoryBody, candidates as worldCandidates, fileDigest } from "./world-fixtures.mjs";
import { sealBoundaryInventory } from "../src/boundary-inventory.mjs";

const inventory = worldInventory();
const stripe = inventory.candidates.find((candidate) => candidate.coordinate.kind === "network");
const plan = {
  kind: "WorldsWorldPlan", version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
  cuts: [{ candidateId: stripe.id, operations: ["POST /v1/charges"], capabilities: ["respond"], controlId: "charges" }],
  controls: null, networkModels: [{ id: "charges", kind: "replay", reference: fileDigest("9") }], clock: null, randomSeed: null,
};
const admission = admitWorldPlan(plan, inventory, NETWORK_WORLD_MECHANISMS);
function evidence({ basis = "replay", model = "replay", cut = {}, escapes = [] } = {}) {
  const receipt = sealWorldExecutionReceipt({ planDigest: admission.planDigest, inventoryDigest: admission.inventoryDigest, adapter: admission.adapter,
    cuts: [{ candidateId: stripe.id, mechanism: "dns-gateway", basis, calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: fileDigest("e"), ...cut }], escapes }, admission);
  return { kind: "WorldsNetworkWorldEvidence", version: 1, admittedDigest: fileDigest("a"), planDigest: admission.planDigest, inventoryDigest: admission.inventoryDigest,
    routes: [{ cutId: stripe.id, authority: "api.stripe.com:443", protocol: "https", model, artifactDigest: fileDigest("9") }],
    trust: { kind: "WorldsNetworkTrustInjection", version: 1, runtime: "go", mechanisms: ["SSL_CERT_FILE"], systemStores: [], findings: [], digest: fileDigest("d") }, receipt, gatewayLogDigest: fileDigest("c") };
}

test("network world evidence is re-admitted from the plan and its receipt read for outcomes", () => {
  assert.deepEqual(NETWORK_MODEL_BASIS, { "state-machine": "synthetic", emulator: "emulator", replay: "replay" });
  const validated = validateNetworkWorldEvidence(evidence({ escapes: [{ coordinate: { kind: "network", protocol: "tls", authority: "telemetry.example.io:443" }, disposition: "denied", attempts: 2, evidenceDigest: fileDigest("f") }] }), { plan, inventory });
  const outcomes = networkCutOutcomes(validated, "2026-10-01T00:00:00Z");
  assert.deepEqual(outcomes.cuts.map(({ candidateId, model, basis, fidelity, satisfied }) => ({ candidateId, model, basis, fidelity, satisfied })), [{ candidateId: stripe.id, model: "replay", basis: "replay", fidelity: { boundary: "simulated", label: "simulated" }, satisfied: true }]);
  assert.deepEqual(outcomes.gaps.map((gap) => [gap.code, gap.coordinate.authority, gap.attempts]), [["network-escape", "telemetry.example.io:443", 2]]);
});

test("IPv6-literal and ICMP crossings are escapes, and an ICMP gap names its message type", () => {
  const escape = (protocol, authority) => ({ coordinate: { kind: "network", protocol, authority }, disposition: "denied", attempts: 1, evidenceDigest: fileDigest("f") });
  const validated = validateNetworkWorldEvidence(evidence({ escapes: [escape("tcp", "[2001:db8::7]:443"), escape("icmp", "203.0.113.7:8"), escape("icmp", "[2001:db8::7]:128")] }), { plan, inventory });
  const gaps = networkCutOutcomes(validated, 0).gaps;
  assert.deepEqual(gaps.map((gap) => [gap.code, gap.coordinate.protocol, gap.coordinate.authority]).sort(), [["network-escape", "icmp", "203.0.113.7:8"], ["network-escape", "icmp", "[2001:db8::7]:128"], ["network-escape", "tcp", "[2001:db8::7]:443"]]);
  assert.match(gaps.find((gap) => gap.coordinate.authority === "203.0.113.7:8").detail, /1 ICMP type 8 message\(s\) to 203\.0\.113\.7/);
  assert.match(gaps.find((gap) => gap.coordinate.protocol === "tcp").detail, /1 tcp crossing\(s\) to \[2001:db8::7\]:443/);
});

test("a cut that went unused or refused a call is not satisfied", () => {
  const validated = validateNetworkWorldEvidence(evidence({ cut: { unused: [{ operation: "POST /v1/charges", remaining: 1 }], unexpected: [{ operation: "GET /v1/balance", reason: "no-recorded-exchange", count: 1 }] } }), { plan, inventory });
  assert.deepEqual(networkCutOutcomes(validated, 0).cuts[0].reasons, ["unused:POST /v1/charges", "unexpected:GET /v1/balance:no-recorded-exchange"]);
});

test("evidence cannot raise its basis, change its model or answer another plan", () => {
  assert.throws(() => validateNetworkWorldEvidence(evidence({ basis: "live" }), { plan, inventory }), /basis its model kind does not have/);
  assert.throws(() => validateNetworkWorldEvidence(evidence({ basis: "emulator", model: "emulator" }), { plan, inventory }), /model its plan named/);
  const other = { ...plan, cuts: [{ ...plan.cuts[0], operations: ["POST /v1/charges"], capabilities: ["fail"] }] };
  assert.throws(() => validateNetworkWorldEvidence(evidence(), { plan: other, inventory }), /different plan/);
  assert.throws(() => validateNetworkWorldEvidence({ ...evidence(), routes: [] }, { plan, inventory }), /one route per admitted cut/);
});

test("the network world contract is exported by @thewrkr/worlds", async () => {
  const root = JSON.parse(readFileSync(fileURLToPath(new URL("../../worlds/package.json", import.meta.url)), "utf8"));
  assert.deepEqual(root.exports["./network-world"], { types: "./src/network-world.d.mts", default: "./src/network-world.mjs" });
  assert.equal((await import("@thewrkr/worlds/network-world")).admitNetworkWorldPlan, (await import("../src/network-world.mjs")).admitNetworkWorldPlan);
  assert.equal(await import("@thewrkr/worlds-contracts/network-world"), await import("../src/network-world.mjs"));
});

test("a network world plan carries network cuts only", () => {
  assert.equal(admitNetworkWorldPlan(plan, inventory).planDigest, admission.planDigest);
  assert.throws(() => admitNetworkWorldPlan({ ...plan, inputs: { ...plan.inputs, argv: ["--live"] } }, inventory), /network cuts only/);
  assert.throws(() => admitNetworkWorldPlan({ ...plan, cuts: [], networkModels: [] }, inventory), /at least one network cut/);
  const clock = inventory.candidates.find((candidate) => candidate.coordinate.kind === "clock");
  assert.throws(() => admitNetworkWorldPlan({ ...plan, cuts: [...plan.cuts, { candidateId: clock.id, operations: ["now"], capabilities: ["time"], controlId: null }], clock: { start: "2026-01-01T00:00:00Z", stepMs: 0 } }, inventory), /cannot install a cut on a clock boundary/);
});

test("a calibrated network cut carries the receipt that calibrates exactly its stand-in", async () => {
  const { admitNetworkCalibrationRequest, calibrationObservation, compareCalibrationCase, sealNetworkCalibrationReceipt } = await import("../src/network-calibration.mjs");
  const ok = calibrationObservation({ status: 200, headers: { "content-type": "application/json" }, body: '{"id":"ch_1"}' });
  const seal = ({ method = "POST", artifact = fileDigest("9") } = {}) => {
    const request = { kind: "WorldsNetworkCalibrationRequest", version: 1, subject: { protocol: "https", authority: "api.stripe.com:443", model: "replay", reference: artifact }, cases: [{ id: "charges", method: "GET", path: "/v1/charges", compare: "shape" }], credential: null, maxAgeHours: 24, budget: { requests: 1, responseBytes: 1024, timeoutMs: 1000 } };
    admitNetworkCalibrationRequest(request);
    return sealNetworkCalibrationReceipt({ request, artifactDigest: artifact, cases: request.cases.map((item) => compareCalibrationCase({ ...item, method }, ok, ok, ok)), calibratedAt: "2026-10-01T00:00:00Z", used: { requests: 1, responseBytes: 13 } });
  };
  // The fixture's cut admits "POST /v1/charges", which no read-only probe sends; a cut admitting
  // "GET /v1/charges" is calibrated by a calibration that probed that method and path.
  const getInventory = sealBoundaryInventory(inventoryBody({ candidates: worldCandidates().map((candidate) => candidate.tier === "network" ? { ...candidate, operations: ["GET /v1/charges"] } : candidate) }));
  const getOnly = { ...plan, inventoryDigest: getInventory.digest, cuts: [{ ...plan.cuts[0], candidateId: getInventory.candidates.find((candidate) => candidate.tier === "network").id, operations: ["GET /v1/charges"] }] };
  const getAdmission = admitWorldPlan(getOnly, getInventory, NETWORK_WORLD_MECHANISMS);
  const receipt = seal({ method: "GET" });
  const calibrated = (calibration, calibrations, chosen = getAdmission) => {
    const sealed = sealWorldExecutionReceipt({ planDigest: chosen.planDigest, inventoryDigest: chosen.inventoryDigest, adapter: chosen.adapter,
      cuts: [{ candidateId: chosen.plan.cuts[0].candidateId, mechanism: "dns-gateway", basis: "replay", calibration, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: fileDigest("e") }], escapes: [] }, chosen);
    const base = evidence();
    return { ...base, planDigest: chosen.planDigest, inventoryDigest: chosen.inventoryDigest, routes: [{ ...base.routes[0], cutId: chosen.plan.cuts[0].candidateId }], receipt: sealed, ...(calibrations ? { calibrations } : {}) };
  };
  const claim = { receiptDigest: receipt.digest, validUntil: receipt.validUntil };
  const validated = validateNetworkWorldEvidence(calibrated(claim, [receipt]), { plan: getOnly, inventory: getInventory });
  assert.deepEqual(validated.calibrations.map((item) => item.digest), [receipt.digest]);
  assert.deepEqual(networkCutOutcomes(validated, "2026-10-01T12:00:00Z").cuts[0].fidelity, { boundary: "seeded", label: "calibrated" });
  assert.deepEqual(networkCutOutcomes(validated, "2026-10-02T00:00:01Z").cuts[0].fidelity, { boundary: "simulated", label: "simulated" });
  // A claimed calibration without its receipt, or with a receipt of another stand-in, method or validity, is refused.
  assert.throws(() => validateNetworkWorldEvidence(calibrated(claim), { plan: getOnly, inventory: getInventory }), /claims a calibration no carried receipt/);
  const other = seal({ method: "GET", artifact: fileDigest("8") });
  assert.throws(() => validateNetworkWorldEvidence(calibrated({ receiptDigest: other.digest, validUntil: other.validUntil }, [other]), { plan: getOnly, inventory: getInventory }), /claims a calibration no carried receipt/);
  assert.throws(() => validateNetworkWorldEvidence(calibrated({ ...claim, validUntil: "2026-10-05T00:00:00.000Z" }, [receipt]), { plan: getOnly, inventory: getInventory }), /claims a calibration no carried receipt/);
  assert.throws(() => validateNetworkWorldEvidence(calibrated(claim, [receipt], admission), { plan, inventory }), /claims a calibration no carried receipt/);
  assert.throws(() => validateNetworkWorldEvidence(calibrated(null, [receipt]), { plan: getOnly, inventory: getInventory }), /calibration no cut claims/);
  assert.throws(() => validateNetworkWorldEvidence(calibrated(claim, [{ ...receipt, status: "diverged" }]), { plan: getOnly, inventory: getInventory }), /does not follow|digest/);
});

const boundInventory = (bindings, gaps = []) => sealBoundaryInventory(inventoryBody({ gaps, candidates: worldCandidates().map((candidate) => candidate.tier === "network"
  ? { ...candidate, coordinate: { kind: "network", protocol: "https", authority: "payments-url.env.worlds.invalid:443" }, bindings } : candidate) }));
const boundPlan = (bound) => ({ ...plan, inventoryDigest: bound.digest, cuts: [{ ...plan.cuts[0], candidateId: bound.candidates.find((candidate) => candidate.tier === "network").id }] });
function boundEvidence(bound, { routeBindings, escapes = [] } = {}) {
  const chosen = admitWorldPlan(boundPlan(bound), bound, NETWORK_WORLD_MECHANISMS);
  const cutId = chosen.plan.cuts[0].candidateId;
  const receipt = sealWorldExecutionReceipt({ planDigest: chosen.planDigest, inventoryDigest: chosen.inventoryDigest, adapter: chosen.adapter,
    cuts: [{ candidateId: cutId, mechanism: "dns-gateway", basis: "replay", calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: fileDigest("e") }], escapes }, chosen);
  const base = evidence();
  const bindings = routeBindings ?? bound.candidates.find((candidate) => candidate.id === cutId).bindings;
  return { ...base, planDigest: chosen.planDigest, inventoryDigest: chosen.inventoryDigest, receipt,
    routes: [{ cutId, authority: "payments-url.env.worlds.invalid:443", protocol: "https", model: "replay", artifactDigest: fileDigest("9"), ...(bindings ? { bindings } : {}) }] };
}

test("a bound cut's route names exactly the keys the world set, and its outcome shows them", () => {
  const bound = boundInventory([{ source: "env", key: "PAYMENTS_URL", value: "https://payments-url.env.worlds.invalid" }]);
  const admission = admitNetworkWorldPlan(boundPlan(bound), bound);
  assert.deepEqual(networkWorldBindings(admission, bound).map(({ key, value }) => [key, value]), [["PAYMENTS_URL", "https://payments-url.env.worlds.invalid"]]);
  const validated = validateNetworkWorldEvidence(boundEvidence(bound), { plan: boundPlan(bound), inventory: bound });
  assert.deepEqual(networkCutOutcomes(validated, 0).cuts[0].bindings, [{ key: "PAYMENTS_URL", value: "https://payments-url.env.worlds.invalid" }]);
  assert.throws(() => validateNetworkWorldEvidence(boundEvidence(bound, { routeBindings: [] }), { plan: boundPlan(bound), inventory: bound }), /exactly its cut's bindings|missing or unknown/);
  assert.throws(() => validateNetworkWorldEvidence(boundEvidence(bound, { routeBindings: [{ source: "env", key: "OTHER_URL", value: "https://payments-url.env.worlds.invalid" }] }), { plan: boundPlan(bound), inventory: bound }), /exactly its cut's bindings/);
  // An unbound cut's route carries no bindings field at all.
  assert.throws(() => validateNetworkWorldEvidence({ ...evidence(), routes: [{ ...evidence().routes[0], bindings: [] }] }, { plan, inventory }), /missing or unknown/);
  assert.deepEqual(networkCutOutcomes(validateNetworkWorldEvidence(evidence(), { plan, inventory }), 0).cuts[0].bindings, []);
  assert.throws(() => assertNetworkBindingsUnshadowed(networkWorldBindings(admission, bound), { PAYMENTS_URL: "https://real.example.com" }, "The runtime command"), /The runtime command sets PAYMENTS_URL/);
  assert.doesNotThrow(() => assertNetworkBindingsUnshadowed(networkWorldBindings(admission, bound), { OTHER: "1" }));
});

test("every escape becomes a follow-up naming the source sites that may have made the call", () => {
  const gap = (code, detail, line) => ({ code, detail, anchors: [{ path: "src/pay.ts", startLine: line, endLine: line, sourceDigest: fileDigest("b") }] });
  const bound = boundInventory([{ source: "env", key: "PAYMENTS_URL", value: "https://payments-url.env.worlds.invalid" }], [
    gap("network-authority-dynamic", "The https endpoint on this line builds its authority at run time (*.tenants.example.com), so no source proves which host it calls.", 9),
    gap("network-authority-from-environment", "The endpoint comes from the environment variable LEDGER_URL; no client call it reaches is proven.", 12),
    gap("dynamic-import", "unrelated", 40),
  ]);
  const escapes = [
    { coordinate: { kind: "network", protocol: "tls", authority: "acme.tenants.example.com:443" }, disposition: "denied", attempts: 3, evidenceDigest: fileDigest("f") },
    { coordinate: { kind: "network", protocol: "http", authority: "10.0.0.9:80" }, disposition: "denied", attempts: 1, evidenceDigest: fileDigest("0") },
  ];
  const validated = validateNetworkWorldEvidence(boundEvidence(bound, { escapes }), { plan: boundPlan(bound), inventory: bound });
  const followUps = networkCutOutcomes(validated, 0).followUps;
  assert.deepEqual(followUps.map((item) => [item.authority, item.attempts, item.callers.map((caller) => `${caller.line}:${caller.match}`)]), [
    ["10.0.0.9:80", 1, ["12:possible", "9:possible"]],
    ["acme.tenants.example.com:443", 3, ["9:named"]],
  ]);
  assert.deepEqual(networkFollowUps([], bound), []);
  assert.deepEqual(followUps.map((item) => item.candidateId), [null, null]);
  // An escape to an authority the inventory proves names that candidate: the plan only left it uncut.
  const uncut = networkFollowUps([{ coordinate: { kind: "network", protocol: "tls", authority: "payments-url.env.worlds.invalid:443" }, disposition: "denied", attempts: 1, evidenceDigest: null }], bound);
  assert.deepEqual(uncut.map((item) => [item.candidateId, item.callers.map((caller) => `${caller.path}:${caller.line}:${caller.code}`)]), [[bound.candidates.find((candidate) => candidate.tier === "network").id, ["src/pay.ts:7:network-candidate"]]]);
  // The escape is still a gap of the run it came from.
  assert.equal(networkCutOutcomes(validated, 0).gaps.length, 2);
});
