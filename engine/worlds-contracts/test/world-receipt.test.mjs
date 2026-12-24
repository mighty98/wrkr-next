import test from "node:test";
import assert from "node:assert/strict";
import { assuranceDigest } from "../src/assurance-json.mjs";
import { cutFidelity } from "../src/world-fidelity.mjs";
import { admitWorldPlan } from "../src/world-plan.mjs";
import { sealWorldExecutionReceipt, validateWorldExecutionReceipt } from "../src/world-receipt.mjs";
import { adapter, byKind, fileDigest, inventory, mechanisms, validPlan } from "./world-fixtures.mjs";

const sealed = inventory();
const admission = admitWorldPlan(validPlan(sealed), sealed, mechanisms);
const exactId = (kind) => byKind(sealed, kind, (candidate) => candidate.completeness === "exact").id;
const basisFor = { module: "synthetic", network: "emulator", clock: "synthetic", random: "synthetic", process: "synthetic", storage: "engine", filesystem: "synthetic" };

function body() {
  return {
    planDigest: admission.planDigest, inventoryDigest: admission.inventoryDigest, adapter,
    cuts: admission.plan.cuts.map((cut) => {
      const kind = sealed.candidates.find((candidate) => candidate.id === cut.candidateId).coordinate.kind;
      return { candidateId: cut.candidateId, mechanism: admission.mechanisms[cut.candidateId], basis: basisFor[kind], calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: fileDigest("9") };
    }).reverse(),
    escapes: [
      { coordinate: { kind: "network", protocol: "https", authority: "telemetry.example.com:443" }, disposition: "denied", attempts: 2, evidenceDigest: null },
      { coordinate: { kind: "clock", source: "monotonic" }, disposition: "uncontrolled", attempts: 1, evidenceDigest: null },
    ],
  };
}
const reseal = (value) => { const { digest: _digest, ...rest } = value; return { ...rest, digest: assuranceDigest(rest) }; };
const tamper = (change) => { const copy = structuredClone(sealWorldExecutionReceipt(body(), admission)); change(copy); return reseal(copy); };

test("a receipt covering every admitted cut seals canonically and validates", () => {
  const receipt = sealWorldExecutionReceipt(body(), admission);
  assert.equal(receipt.kind, "WorldsWorldExecutionReceipt");
  assert.deepEqual(receipt.cuts.map((cut) => cut.candidateId), admission.plan.cuts.map((cut) => cut.candidateId));
  assert.equal(receipt.escapes.length, 2);
  assert.ok(Object.isFrozen(receipt) && Object.isFrozen(receipt.cuts[0]) && Object.isFrozen(receipt.escapes[0].coordinate));
  assert.deepEqual(validateWorldExecutionReceipt(structuredClone(receipt), admission), receipt);
  const shuffled = body(); shuffled.escapes.reverse(); shuffled.cuts.reverse();
  assert.equal(sealWorldExecutionReceipt(shuffled, admission).digest, receipt.digest);
});

test("fidelity is read from the receipt, not from the plan", () => {
  const receipt = sealWorldExecutionReceipt(body(), admission);
  const network = receipt.cuts.find((cut) => cut.candidateId === exactId("network"));
  assert.deepEqual(cutFidelity(network, "2026-09-30T00:00:00Z"), { boundary: "simulated", label: "simulated" });
  const calibrated = body();
  calibrated.cuts.find((cut) => cut.candidateId === exactId("network")).calibration = { receiptDigest: fileDigest("c"), validUntil: "2026-12-01T00:00:00.000Z" };
  const upgraded = sealWorldExecutionReceipt(calibrated, admission).cuts.find((cut) => cut.candidateId === exactId("network"));
  assert.deepEqual(cutFidelity(upgraded, "2026-09-30T00:00:00Z"), { boundary: "seeded", label: "calibrated" });
});

test("the digest is recomputed and every admitted cut must appear exactly once", () => {
  const receipt = structuredClone(sealWorldExecutionReceipt(body(), admission));
  assert.throws(() => validateWorldExecutionReceipt({ ...receipt, digest: fileDigest("0") }, admission), /digest/);
  const changed = structuredClone(receipt); changed.cuts[0].calls = 99;
  assert.throws(() => validateWorldExecutionReceipt(changed, admission), /digest/);
  assert.throws(() => validateWorldExecutionReceipt(tamper((value) => { value.cuts.pop(); }), admission), /omits admitted cuts/);
  assert.throws(() => validateWorldExecutionReceipt(tamper((value) => { value.cuts.push(structuredClone(value.cuts.at(-1))); }), admission), /duplicated or not in canonical order/);
  const open = sealed.candidates.find((candidate) => candidate.completeness === "open");
  assert.throws(() => validateWorldExecutionReceipt(tamper((value) => { value.cuts.push({ ...structuredClone(value.cuts[0]), candidateId: open.id }); }), admission), /not admitted/);
  assert.throws(() => validateWorldExecutionReceipt(tamper((value) => { value.cuts.reverse(); }), admission), /canonical order/);
});

test("the receipt is bound to its admission and adapter", () => {
  assert.throws(() => validateWorldExecutionReceipt(tamper((value) => { value.planDigest = fileDigest("0"); }), admission), /different admitted plan/);
  assert.throws(() => validateWorldExecutionReceipt(tamper((value) => { value.inventoryDigest = fileDigest("0"); }), admission), /different boundary inventory/);
  assert.throws(() => validateWorldExecutionReceipt(tamper((value) => { value.adapter.version = "2.0.0"; }), admission), /different adapter/);
  assert.throws(() => validateWorldExecutionReceipt(tamper((value) => { value.cuts[0].mechanism = "build-overlay"; }), admission), /mechanism the adapter was not admitted with/);
  assert.throws(() => validateWorldExecutionReceipt(sealWorldExecutionReceipt(body(), admission), { plan: {} }), /admitted world plan/);
});

test("cut and escape entries are strict", () => {
  const reject = (change, pattern) => assert.throws(() => validateWorldExecutionReceipt(tamper(change), admission), pattern);
  reject((value) => { value.cuts[0].fidelity = "real"; }, /unknown fields/);
  reject((value) => { value.cuts[0].basis = "model"; }, /basis/);
  reject((value) => { value.cuts[0].calibration = { receiptDigest: "abc", validUntil: "2026-01-01T00:00:00Z" }; }, /calibration/);
  reject((value) => { value.cuts[0].installed = "yes"; }, /installed/);
  reject((value) => { value.cuts[0].installed = false; }, /not installed/);
  reject((value) => { value.cuts[0].calls = -1; }, /call count/);
  reject((value) => { value.cuts[0].unused = [{ operation: "drop", remaining: 1 }]; }, /did not control/);
  reject((value) => { value.cuts[0].unused = [{ operation: admission.plan.cuts[0].operations[0], remaining: 0 }]; }, /did not control/);
  reject((value) => { value.cuts[0].unexpected = [{ operation: "x", reason: "", count: 1 }]; }, /invalid unexpected/);
  reject((value) => { value.cuts[0].evidenceDigest = "abc"; }, /evidenceDigest/);
  reject((value) => { value.escapes[0].disposition = "allowed"; }, /disposition/);
  reject((value) => { value.escapes[0].coordinate = { kind: "network", protocol: "https", authority: "nope" }; }, /authority/);
  reject((value) => { value.escapes.push(structuredClone(value.escapes[0])); }, /duplicated or not in canonical order/);
  reject((value) => { value.signature = "x"; }, /unknown fields/);
  const moduleCut = admission.plan.cuts.find((cut) => cut.candidateId === exactId("module"));
  const ok = body();
  Object.assign(ok.cuts.find((cut) => cut.candidateId === moduleCut.candidateId), {
    unused: [{ operation: "query", remaining: 1 }, { operation: "insert", remaining: 2 }],
    unexpected: [{ operation: "drop", reason: "operation not declared", count: 1 }, { operation: "drop", reason: "control plan exhausted", count: 3 }],
  });
  const receipt = sealWorldExecutionReceipt(ok, admission).cuts.find((cut) => cut.candidateId === moduleCut.candidateId);
  assert.deepEqual(receipt.unused.map((item) => item.operation), ["insert", "query"]);
  assert.deepEqual(receipt.unexpected.map((item) => item.reason), ["control plan exhausted", "operation not declared"]);
  const skipped = body();
  Object.assign(skipped.cuts[0], { installed: false, calls: 0 });
  assert.equal(sealWorldExecutionReceipt(skipped, admission).cuts.some((cut) => !cut.installed), true);
});
