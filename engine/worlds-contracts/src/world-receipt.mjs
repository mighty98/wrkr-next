import { assuranceDigest, canonicalAssuranceJson } from "./assurance-json.mjs";
import { validateBoundaryAdapter, validateBoundaryCoordinate } from "./boundary-inventory.mjs";
import { cutFidelity } from "./world-fidelity.mjs";

/**
 * What actually happened when an admitted world ran: one receipt per admitted
 * cut, plus every boundary crossing the world did not model (escapes). The
 * fidelity of a cut is computed from its receipt with cutFidelity, never from
 * the plan.
 */
export const ESCAPE_DISPOSITIONS = Object.freeze(["denied", "uncontrolled"]);
export const WORLD_RECEIPT_LIMITS = Object.freeze({ cuts: 64, entries: 64, escapes: 256, count: 1_000_000, bytes: 1024 * 1024 });
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const operationPattern = /^[\x21-\x7e](?:[\x20-\x7e]{0,126}[\x21-\x7e])?$/u;

/** Sorts cuts, escapes and per-cut lists into canonical order, computes the digest and validates. */
export function sealWorldExecutionReceipt(body, admission) {
  if (!record(body)) throw new Error("World execution receipt body is invalid.");
  exact(body, ["planDigest", "inventoryDigest", "adapter", "cuts", "escapes"], "receipt body");
  const cuts = list(body.cuts, WORLD_RECEIPT_LIMITS.cuts, "cuts").map((cut) => record(cut) ? {
    ...cut,
    unused: Array.isArray(cut.unused) ? [...cut.unused].sort((left, right) => compare(left?.operation, right?.operation)) : cut.unused,
    unexpected: Array.isArray(cut.unexpected) ? sortByKey(cut.unexpected, (item) => canonicalAssuranceJson([item?.operation, item?.reason])) : cut.unexpected,
  } : cut).sort((left, right) => compare(left?.candidateId, right?.candidateId));
  const escapes = sortByKey(list(body.escapes, WORLD_RECEIPT_LIMITS.escapes, "escapes"), escapeKey);
  const unsealed = { kind: "WorldsWorldExecutionReceipt", version: 1, planDigest: body.planDigest, inventoryDigest: body.inventoryDigest, adapter: body.adapter, cuts, escapes };
  return validateWorldExecutionReceipt({ ...unsealed, digest: assuranceDigest(unsealed) }, admission);
}

/** Validates a receipt against the admission it claims to execute: digest, adapter, and exactly one receipt per admitted cut. */
export function validateWorldExecutionReceipt(value, admission) {
  const admitted = admissionView(admission);
  if (!record(value)) throw new Error("World execution receipt is invalid.");
  exact(value, ["kind", "version", "planDigest", "inventoryDigest", "adapter", "cuts", "escapes", "digest"], "receipt");
  if (value.kind !== "WorldsWorldExecutionReceipt" || value.version !== 1) throw new Error("World execution receipt kind or version is invalid.");
  const encoded = canonicalAssuranceJson(value);
  if (typeof encoded !== "string" || Buffer.byteLength(encoded) > WORLD_RECEIPT_LIMITS.bytes) throw new Error("World execution receipt exceeds its byte limit.");
  if (value.planDigest !== admitted.planDigest) throw new Error("World execution receipt is for a different admitted plan.");
  if (value.inventoryDigest !== admitted.inventoryDigest) throw new Error("World execution receipt is for a different boundary inventory.");
  const adapter = validateBoundaryAdapter(value.adapter);
  if (canonicalAssuranceJson(adapter) !== canonicalAssuranceJson(admitted.adapter)) throw new Error("World execution receipt was produced by a different adapter than the inventory's.");
  const cuts = list(value.cuts, WORLD_RECEIPT_LIMITS.cuts, "cuts").map((cut) => cutReceipt(cut, admitted));
  canonicalOrder(cuts.map((cut) => cut.candidateId), "cuts");
  const missing = [...admitted.cuts.keys()].filter((id) => !cuts.some((cut) => cut.candidateId === id));
  if (missing.length) throw new Error(`World execution receipt omits admitted cuts: ${missing.join(", ")}.`);
  const escapes = list(value.escapes, WORLD_RECEIPT_LIMITS.escapes, "escapes").map(escape);
  canonicalOrder(escapes.map(escapeKey), "escapes");
  const body = { kind: value.kind, version: 1, planDigest: value.planDigest, inventoryDigest: value.inventoryDigest, adapter, cuts, escapes };
  if (value.digest !== assuranceDigest(body)) throw new Error("World execution receipt digest does not match its content.");
  return freeze({ ...body, digest: value.digest });
}

function cutReceipt(value, admitted) {
  if (!record(value)) throw new Error("Cut receipt is invalid.");
  exact(value, ["candidateId", "mechanism", "basis", "calibration", "installed", "calls", "unused", "unexpected", "evidenceDigest"], "cut receipt");
  const planned = admitted.cuts.get(value.candidateId);
  if (!planned) throw new Error(`World execution receipt reports a cut that was not admitted: ${String(value.candidateId)}.`);
  if (value.mechanism !== admitted.mechanisms[value.candidateId]) throw new Error(`Cut ${value.candidateId} was installed by a mechanism the adapter was not admitted with.`);
  // Validates basis and calibration exactly as fidelity will read them later.
  cutFidelity(value, 0);
  if (typeof value.installed !== "boolean" || !count(value.calls, 0)) throw new Error(`Cut ${value.candidateId} receipt needs installed and a call count.`);
  const unused = list(value.unused, WORLD_RECEIPT_LIMITS.entries, "unused outcomes").map((item) => {
    if (!record(item)) throw new Error("Unused outcome entry is invalid.");
    exact(item, ["operation", "remaining"], "unused outcome entry");
    if (!planned.operations.includes(item.operation) || !count(item.remaining, 1)) throw new Error(`Cut ${value.candidateId} reports unused outcomes for an operation it did not control.`);
    return { operation: item.operation, remaining: item.remaining };
  });
  canonicalOrder(unused.map((item) => item.operation), "unused outcomes");
  const unexpected = list(value.unexpected, WORLD_RECEIPT_LIMITS.entries, "unexpected calls").map((item) => {
    if (!record(item)) throw new Error("Unexpected call entry is invalid.");
    exact(item, ["operation", "reason", "count"], "unexpected call entry");
    if (typeof item.operation !== "string" || !operationPattern.test(item.operation) || typeof item.reason !== "string" || !item.reason.trim() || item.reason.length > 200 || !count(item.count, 1))
      throw new Error(`Cut ${value.candidateId} has an invalid unexpected call entry.`);
    return { operation: item.operation, reason: item.reason, count: item.count };
  });
  canonicalOrder(unexpected.map((item) => canonicalAssuranceJson([item.operation, item.reason])), "unexpected calls");
  if (!value.installed && (value.calls || unused.length || unexpected.length)) throw new Error(`Cut ${value.candidateId} was not installed, so it cannot report calls.`);
  if (value.evidenceDigest !== null && !digestPattern.test(value.evidenceDigest ?? "")) throw new Error(`Cut ${value.candidateId} evidenceDigest is invalid.`);
  return {
    candidateId: value.candidateId, mechanism: value.mechanism, basis: value.basis,
    calibration: value.calibration === null ? null : { receiptDigest: value.calibration.receiptDigest, validUntil: value.calibration.validUntil },
    installed: value.installed, calls: value.calls, unused, unexpected, evidenceDigest: value.evidenceDigest,
  };
}
function escape(value) {
  if (!record(value)) throw new Error("Escape is invalid.");
  exact(value, ["coordinate", "disposition", "attempts", "evidenceDigest"], "escape");
  if (!ESCAPE_DISPOSITIONS.includes(value.disposition) || !count(value.attempts, 1) || (value.evidenceDigest !== null && !digestPattern.test(value.evidenceDigest ?? "")))
    throw new Error("Escape needs a coordinate, a denied or uncontrolled disposition, an attempt count and an evidence digest or null.");
  return { coordinate: validateBoundaryCoordinate(value.coordinate), disposition: value.disposition, attempts: value.attempts, evidenceDigest: value.evidenceDigest };
}
function admissionView(value) {
  if (!record(value) || !record(value.plan) || !Array.isArray(value.plan.cuts) || !record(value.mechanisms) || typeof value.planDigest !== "string" || typeof value.inventoryDigest !== "string")
    throw new Error("World execution receipt must be checked against an admitted world plan.");
  return { planDigest: value.planDigest, inventoryDigest: value.inventoryDigest, adapter: value.adapter, mechanisms: value.mechanisms, cuts: new Map(value.plan.cuts.map((cut) => [cut.candidateId, cut])) };
}
function escapeKey(value) { return canonicalAssuranceJson([value?.coordinate, value?.disposition]); }
function sortByKey(items, key) { return items.map((item) => [key(item), item]).sort(([left], [right]) => compare(left, right)).map(([, item]) => item); }
function canonicalOrder(keys, label) {
  for (let index = 1; index < keys.length; index += 1)
    if (compare(keys[index - 1], keys[index]) >= 0) throw new Error(`World execution receipt ${label} are duplicated or not in canonical order.`);
}
function count(value, min) { return Number.isInteger(value) && value >= min && value <= WORLD_RECEIPT_LIMITS.count; }
function list(value, max, label) {
  if (!Array.isArray(value) || value.length > max) throw new Error(`World execution receipt ${label} must be a list of at most ${max} items.`);
  return value;
}
function compare(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys, label) {
  if (Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) throw new Error(`World execution ${label} has missing or unknown fields.`);
}
function freeze(value) {
  if (value && typeof value === "object") { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
