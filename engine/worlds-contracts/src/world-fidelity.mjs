/**
 * The one mapping from how a cut was actually installed (its receipt) to the
 * fidelity a proof may claim. Plans never carry fidelity; only receipts do.
 *
 * `boundary` is the assurance-node vocabulary (simulated < seeded < real) and
 * `label` is the customer-facing word for the same level. They move together.
 */
export const CUT_BASES = Object.freeze(["live", "engine", "replay", "synthetic", "emulator"]);
export const FIDELITY_BOUNDARIES = Object.freeze(["simulated", "seeded", "real"]);
export const FIDELITY_LABELS = Object.freeze(["simulated", "calibrated", "live"]);

const SIMULATED = Object.freeze({ boundary: "simulated", label: "simulated" });
const CALIBRATED = Object.freeze({ boundary: "seeded", label: "calibrated" });
const LIVE = Object.freeze({ boundary: "real", label: "live" });

/**
 * `current` applies when the receipt carries a calibration whose validUntil is
 * later than `now`; `uncalibrated` applies when it is absent or expired.
 */
export const CUT_FIDELITY_TABLE = Object.freeze({
  // The real provider answered. No calibration can raise or lower it.
  live: Object.freeze({ current: LIVE, uncalibrated: LIVE }),
  // A real engine (same product and version) run with synthetic data: its
  // software is the provider's own, so it is calibrated without a receipt, but
  // its data, configuration and account are not the customer's, so it is never
  // live (decided 2026-10-01; see the wrkr's universal worlds plan).
  engine: Object.freeze({ current: CALIBRATED, uncalibrated: CALIBRATED }),
  // A recorded capture is calibrated only while its attesting calibration
  // receipt is current, the same rule the control runtime enforces for tapes.
  replay: Object.freeze({ current: CALIBRATED, uncalibrated: SIMULATED }),
  // Model-authored or synthetic answers, and emulators, stay simulated until a
  // current calibration receipt shows they match the real provider.
  synthetic: Object.freeze({ current: CALIBRATED, uncalibrated: SIMULATED }),
  emulator: Object.freeze({ current: CALIBRATED, uncalibrated: SIMULATED }),
});

/** Fidelity of one cut, derived only from its execution receipt and a caller-supplied time. */
export function cutFidelity(cutReceipt, now) {
  if (!record(cutReceipt)) throw new Error("Cut fidelity requires a cut receipt.");
  if (!CUT_BASES.includes(cutReceipt.basis)) throw new Error("Cut receipt basis is not a known cut basis.");
  const at = instant(now);
  const entry = CUT_FIDELITY_TABLE[cutReceipt.basis];
  return calibrationCurrent(cutReceipt.calibration, at) ? entry.current : entry.uncalibrated;
}

/** Customer label for an assurance-node boundary fidelity, from the same table. */
export function fidelityLabel(boundary) {
  return FIDELITY_LABELS[rank(boundary)];
}
/** True when `boundary` is at least as strong as `minimum` (simulated < seeded < real). */
export function fidelityAtLeast(boundary, minimum) {
  return rank(boundary) >= rank(minimum);
}
/** The weakest of one or more boundary fidelities. */
export function weakestFidelity(boundaries) {
  if (!Array.isArray(boundaries) || boundaries.length === 0) throw new Error("Weakest fidelity needs at least one boundary fidelity.");
  return FIDELITY_BOUNDARIES[Math.min(...boundaries.map(rank))];
}

function rank(boundary) {
  const index = FIDELITY_BOUNDARIES.indexOf(boundary);
  if (index < 0) throw new Error(`Unknown fidelity boundary: ${String(boundary)}.`);
  return index;
}
function calibrationCurrent(value, at) {
  if (value === null) return false;
  if (!record(value) || Object.keys(value).sort().join("\0") !== "receiptDigest\0validUntil"
    || typeof value.receiptDigest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(value.receiptDigest)
    || typeof value.validUntil !== "string" || Number.isNaN(Date.parse(value.validUntil)))
    throw new Error("Cut receipt calibration must be null or { receiptDigest, validUntil }.");
  return Date.parse(value.validUntil) > at;
}
function instant(value) {
  const at = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : Number.NaN;
  if (!Number.isFinite(at)) throw new Error("Cut fidelity requires an explicit valid evaluation time.");
  return at;
}
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
