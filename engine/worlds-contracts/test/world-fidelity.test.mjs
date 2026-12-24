import test from "node:test";
import assert from "node:assert/strict";
import { CUT_BASES, CUT_FIDELITY_TABLE, cutFidelity } from "../src/world-fidelity.mjs";

const now = "2026-09-30T12:00:00.000Z";
const digest = `sha256:${"a".repeat(64)}`;
const calibrations = {
  present: { receiptDigest: digest, validUntil: "2026-10-01T00:00:00.000Z" },
  absent: null,
  expired: { receiptDigest: digest, validUntil: "2026-09-29T00:00:00.000Z" },
};
const simulated = { boundary: "simulated", label: "simulated" };
const calibrated = { boundary: "seeded", label: "calibrated" };
const live = { boundary: "real", label: "live" };
const expected = {
  live: { present: live, absent: live, expired: live },
  engine: { present: calibrated, absent: calibrated, expired: calibrated },
  replay: { present: calibrated, absent: simulated, expired: simulated },
  synthetic: { present: calibrated, absent: simulated, expired: simulated },
  emulator: { present: calibrated, absent: simulated, expired: simulated },
};

test("every cut basis maps to exactly one fidelity for each calibration state", () => {
  assert.deepEqual([...CUT_BASES].sort(), Object.keys(expected).sort());
  for (const basis of CUT_BASES) for (const [state, calibration] of Object.entries(calibrations)) {
    assert.deepEqual(cutFidelity({ basis, calibration }, now), expected[basis][state], `${basis} with ${state} calibration`);
  }
});

test("the exported table is the single frozen mapping", () => {
  assert.ok(Object.isFrozen(CUT_FIDELITY_TABLE));
  for (const basis of CUT_BASES) {
    assert.ok(Object.isFrozen(CUT_FIDELITY_TABLE[basis]));
    assert.deepEqual(CUT_FIDELITY_TABLE[basis].current, expected[basis].present);
    assert.deepEqual(CUT_FIDELITY_TABLE[basis].uncalibrated, expected[basis].absent);
  }
  assert.throws(() => { CUT_FIDELITY_TABLE.synthetic.current.label = "live"; }, TypeError);
});

test("a calibration expiring exactly now is expired", () => {
  const edge = { basis: "emulator", calibration: { receiptDigest: digest, validUntil: now } };
  assert.deepEqual(cutFidelity(edge, now), simulated);
  assert.deepEqual(cutFidelity(edge, new Date(Date.parse(now) - 1)), calibrated);
  assert.deepEqual(cutFidelity(edge, Date.parse(now) - 1), calibrated);
});

test("fidelity reads only the receipt it is given and rejects malformed inputs", () => {
  assert.throws(() => cutFidelity({ basis: "model", calibration: null }, now), /basis/);
  assert.throws(() => cutFidelity({ calibration: null }, now), /basis/);
  assert.throws(() => cutFidelity({ basis: "emulator" }, now), /calibration/);
  assert.throws(() => cutFidelity({ basis: "emulator", calibration: { receiptDigest: "abc", validUntil: now } }, now), /calibration/);
  assert.throws(() => cutFidelity({ basis: "emulator", calibration: { receiptDigest: digest, validUntil: "soon" } }, now), /calibration/);
  assert.throws(() => cutFidelity({ basis: "emulator", calibration: { receiptDigest: digest, validUntil: now, status: "calibrated" } }, now), /calibration/);
  assert.throws(() => cutFidelity({ basis: "emulator", calibration: null }), /time/);
  assert.throws(() => cutFidelity({ basis: "emulator", calibration: null }, "yesterday"), /time/);
  assert.throws(() => cutFidelity(null, now), /receipt/);
});

test("boundary rank and label come from the same table as cut fidelity", async () => {
  const { FIDELITY_BOUNDARIES, fidelityLabel, fidelityAtLeast, weakestFidelity } = await import("../src/world-fidelity.mjs");
  assert.deepEqual(FIDELITY_BOUNDARIES.map(fidelityLabel), ["simulated", "calibrated", "live"]);
  for (const basis of CUT_BASES) for (const state of ["current", "uncalibrated"]) {
    const entry = CUT_FIDELITY_TABLE[basis][state];
    assert.equal(fidelityLabel(entry.boundary), entry.label, `${basis} ${state}`);
  }
  assert.equal(fidelityAtLeast("real", "seeded"), true);
  assert.equal(fidelityAtLeast("seeded", "seeded"), true);
  assert.equal(fidelityAtLeast("simulated", "seeded"), false);
  assert.equal(weakestFidelity(["real", "seeded", "real"]), "seeded");
  assert.throws(() => weakestFidelity([]), /at least one/);
  assert.throws(() => fidelityLabel("controlled"), /boundary/);
  assert.throws(() => fidelityAtLeast("real", "virtual"), /boundary/);
});
