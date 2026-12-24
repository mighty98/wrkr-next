import { createHash } from "node:crypto";
import { canonicalJson } from "@thewrkr/worlds-core/core/kernel";

const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const SCOPE = new Set(["global", "bounded-cone"]);

/**
 * Compile the portable boundary between a causal-analysis engine and a
 * the wrkr execution.  the wrkr deliberately does not infer the graph:
 * it accepts a complete, content-addressed closure from an authenticated
 * caller and makes that exact closure part of the world coordinate.
 */
export function compileCausalClosure(input) {
  const body = structuredClone(input);
  validate(body);
  const plan = {
    apiVersion: "worlds.dev/v1alpha1",
    kind: "CausalClosurePlan",
    source: body.source,
    closure: {
      ...body.closure,
      roots: normalizedEntries(body.closure.roots),
      participants: normalizedEntries(body.closure.participants),
      boundaries: normalizedEntries(body.closure.boundaries),
      obligations: normalizedEntries(body.closure.obligations),
    },
  };
  return Object.freeze({ ...plan, digest: digest(plan) });
}

/** Reject altered, incomplete, or non-canonical persisted plans. */
export function verifyCausalClosure(plan) {
  if (!plan || typeof plan !== "object" || !DIGEST.test(plan.digest ?? "")) throw new Error("Causal closure plan is malformed.");
  const { digest: actual, ...body } = plan;
  const rebuilt = compileCausalClosure(body);
  if (actual !== rebuilt.digest || canonicalJson(plan) !== canonicalJson(rebuilt)) throw new Error("Causal closure plan failed integrity verification.");
  return rebuilt;
}

function validate(input) {
  if (input?.apiVersion !== "worlds.dev/v1alpha1" || input.kind !== "CausalClosurePlan") throw new Error("Causal closure plan has an unsupported API version or kind.");
  const source = input.source;
  if (!source || typeof source.revision !== "string" || !source.revision.trim() || ![source.inventoryDigest, source.analysisDigest].every(value => DIGEST.test(value ?? ""))) throw new Error("Causal closure plan needs an immutable source coordinate.");
  const closure = input.closure;
  if (!closure || typeof closure.id !== "string" || !closure.id.trim() || ![closure.digest, closure.authorityReceiptDigest].every(value => DIGEST.test(value ?? "")) || !SCOPE.has(closure.scope)) throw new Error("Causal closure plan needs an authenticated closure coordinate.");
  for (const field of ["roots", "participants", "boundaries", "obligations"]) {
    // A complete closure can have no external boundary at all: for example a
    // pure source computation exercised inside an otherwise isolated world.
    // Preserve that fact as an explicit empty set.  Participants and proof
    // obligations still must exist, so an empty graph cannot masquerade as a
    // certified world.
    if (!Array.isArray(closure[field]) || (field !== "roots" && field !== "boundaries" && closure[field].length === 0)) throw new Error(`Causal closure '${field}' must be a declared set${field === "boundaries" ? "" : " with at least one entry"}.`);
    validateEntries(closure[field], field);
  }
}

function validateEntries(entries, field) {
  const ids = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string" || !entry.id.trim() || !DIGEST.test(entry.digest ?? "") || ids.has(entry.id)) throw new Error(`Causal closure ${field} contain an invalid or duplicate entry.`);
    ids.add(entry.id);
  }
}

function normalizedEntries(entries) {
  return entries.map(({ id, digest }) => ({ id, digest })).sort((left, right) => left.id.localeCompare(right.id));
}

function digest(value) {
  return `sha256:${createHash("sha256").update(canonicalJson(value)).digest("hex")}`;
}
