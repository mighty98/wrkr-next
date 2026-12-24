import { createHash } from "node:crypto";
import { compileCausalClosure, verifyCausalClosure, type WorldsCausalClosurePlan } from "@thewrkr/worlds";
import { deriveNerveProofObligations } from "./coverage-obligations.js";
import { nerveCertificationFailure, nerveGraphDigest, nerveMandatoryBoundaries, verifyNerveGraphReceipt, type NerveAssuranceScope, type NerveGraph, type NerveGraphReceipt } from "./nerve-graph.js";

export interface NerveWorldsClosure {
  plan: WorldsCausalClosurePlan;
  digest: string;
}

/**
 * The only bridge from Resolve's causal analysis to Worlds execution.
 * A world cannot be admitted from an open graph, and its plan commits every
 * graph root, full upstream/downstream participant set, mandatory boundary,
 * and required proof obligation.
 */
export function compileNerveWorldsClosure(input: {
  graph: NerveGraph;
  receipt: NerveGraphReceipt;
  key: Uint8Array;
  scope: NerveAssuranceScope;
}): NerveWorldsClosure {
  verifyNerveGraphReceipt(input.receipt, input.graph, input.key);
  const failure = nerveCertificationFailure(input.graph, input.scope);
  if (failure) throw new Error(`Worlds cannot materialize an open Nerve closure: ${failure}.`);
  return compileClosure(input);
}

/**
 * Seal the exact graph frontier used for a runtime-discovery observation.
 * This is deliberately separate from `compileNerveWorldsClosure`: an open
 * cone may be executed to collect evidence, but its closure cannot certify a
 * product claim until the normal certification gate accepts it.
 */
export function compileNerveWorldsObservationClosure(input: {
  graph: NerveGraph;
  receipt: NerveGraphReceipt;
  key: Uint8Array;
}): NerveWorldsClosure {
  verifyNerveGraphReceipt(input.receipt, input.graph, input.key);
  return compileClosure({ ...input, scope: "bounded-cone" });
}

function compileClosure(input: {
  graph: NerveGraph;
  receipt: NerveGraphReceipt;
  key: Uint8Array;
  scope: NerveAssuranceScope;
}): NerveWorldsClosure {
  const nodes = new Map(input.graph.nodes.map(node => [node.id, node]));
  const entry = (id: string, value: unknown) => ({ id, digest: pwDigest(value) });
  const unresolved = input.graph.uncertainties.filter(({ blocking }) => blocking)
    .map(({ id, kind, nodeId, reason, evidencePath }) => ({ id, kind, nodeId, reason, evidencePath }));
  const boundaries = [
    ...nerveMandatoryBoundaries(input.graph).map(boundary => ({ id: boundary.nodeId, value: boundary })),
    ...unresolved.map(gap => ({ id: `frontier:${gap.id}`, value: gap })),
  ];
  const obligations = deriveNerveProofObligations(input.graph);
  // A source-only causal cone has no external boundary to close.  Its empty
  // boundary set is still part of the signed coordinate; only missing proof
  // obligations make the graph unable to support a behavioral claim.
  if (!obligations.length) throw new Error("Nerve graph cannot produce a complete Worlds observation coordinate without proof obligations.");
  const plan = compileCausalClosure({
    apiVersion: "worlds.dev/v1alpha1",
    kind: "CausalClosurePlan",
    source: {
      revision: input.graph.sourceCoordinate.revision,
      inventoryDigest: pwDigest(input.graph.sourceCoordinate.inventorySha256),
      analysisDigest: pwDigest(input.graph.sourceCoordinate.analysisContextSha256),
    },
    closure: {
      id: input.graph.graphId,
      digest: pwDigest(nerveGraphDigest(input.graph)),
      authorityReceiptDigest: pwDigest(canonical(input.receipt)),
      scope: input.scope,
      roots: input.graph.rootNodeIds.map(id => entry(id, nodes.get(id) ?? { id })),
      participants: closureParticipants(input.graph).map(({ id, value }) => entry(id, value)),
      boundaries: boundaries.map(({ id, value }) => entry(id, value)),
      obligations: obligations.map(obligation => entry(obligation.id, obligation)),
    },
  });
  const verified = verifyCausalClosure(plan);
  return Object.freeze({ plan: verified, digest: verified.digest.slice("sha256:".length) });
}

function pwDigest(value: unknown): string {
  const text = typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value) ? value.toLowerCase() : sha(canonical(value));
  return `sha256:${text}`;
}
/** State-invariant graphs deliberately stay separate from the causal cone so
 * their independent writers are not mislabeled downstream. They are still
 * execution premises and must be committed to the Worlds world plan. */
function closureParticipants(graph: NerveGraph): Array<{ id: string; value: unknown }> {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const ids = [...new Set([graph.graphId, ...graph.rootNodeIds, ...graph.upstreamNodeIds, ...graph.downstreamNodeIds, ...graph.impactedNodeIds])].sort();
  const current = ids.map(id => ({ id: `${graph.graphId}:${id}`, value: id === graph.graphId ? { graphId: graph.graphId, sourceCoordinate: graph.sourceCoordinate } : nodes.get(id) ?? { id } }));
  return graph.invariantDomain ? [...current, ...closureParticipants(graph.invariantDomain)] : current;
}
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
