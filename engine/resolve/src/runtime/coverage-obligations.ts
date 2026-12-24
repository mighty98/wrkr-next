import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CommandEvidence, ReproductionEvidence, SemanticOracle } from "../contracts.js";
import { evaluateOracle } from "../evidence/oracle.js";
import { verifyNerveCompositionExecutionReceipt, type NerveCompositionExecutionReceipt } from "../evidence/composition-proof-binding.js";
import { cleanEvidencePath } from "../evidence/path.js";
import { verifyExecutionIsolationReceipt } from "../evidence/execution-isolation.js";
import { verifySourceExecutionReceipt } from "../evidence/source-execution.js";
import { hasSourceReturnOracle, verifySourceReturnValues } from "../evidence/source-return-values.js";
import { nerveEdgeEvidencePaths, nerveGraphDigest, verifyNerveGraphReceipt, type NerveGraph, type NerveGraphReceipt, type NerveNodeKind } from "./nerve-graph.js";
import { verifyExecutionWorldRunReceipt, type ExecutionWorldRunReceipt } from "./execution-world-provider.js";
import { verifyAsyncModuleBoundaryCorrelation, type AsyncModuleBoundaryCorrelationReceiptV1 } from "./async-module-boundary.js";
import { verifyRuntimeTopologyReceipt, type RuntimeTopologyReceipt, type RuntimeTopologyDomainAuthorityTrust } from "./runtime-topology.js";
import { parseInvocationPlan } from "../simulation/module-world.js";
import type { CausalConeDiscovery, FailureBoundary, FailureControlVector, FailureStateOwner, FailureWorkflow, NerveProofBinding } from "./types.js";

export type CoverageAxisSource = "schema" | "type" | "configuration" | "topology" | "state-lifetime" | "boundary" | "observed-transition";

export interface CoverageAxisCandidate {
  id: string;
  source: CoverageAxisSource;
  domain: string;
  description: string;
  paths: string[];
  values: string[];
  enumeration: "finite" | "open";
  /** Why the declared/observed values do or do not close the whole domain. */
  closureBasis: string;
}

export type CoverageAxisDispositionStatus =
  | "bound-finite"
  | "represented-structure"
  | "unresolved-unmatched-finite"
  | "unresolved-open-domain";

/** Host-owned accounting for one discovered axis. A finite source candidate
 * never disappears merely because the submitted model did not mention it: it
 * remains an unmatched finite release gap until a source-bound vector adopts
 * it. Typed workflow axes are already represented by the validated workflow
 * graph and therefore have an explicit structural disposition. */
export interface CoverageAxisDisposition {
  axisId: string;
  status: CoverageAxisDispositionStatus;
  vectorIds: string[];
  reason: string;
}

export interface CoverageFrontier {
  schemaVersion: 1;
  candidates: CoverageAxisCandidate[];
  dispositions: CoverageAxisDisposition[];
  unresolved: Array<{
    axisId: string;
    domain: string;
    paths: string[];
    reason: string;
    status: Extract<CoverageAxisDispositionStatus, "unresolved-unmatched-finite" | "unresolved-open-domain">;
  }>;
}

interface CoverageSource { path: string; body: string }

/** Deterministic, host-owned candidate extraction. It intentionally produces
 * candidates rather than inferred requirements: open strings, numeric ranges,
 * exact config fixtures, boundary failures, and observed transitions retain an
 * unresolved frontier until a stronger authority supplies a finite domain. */
export function deriveCoverageFrontier(input: {
  sources?: CoverageSource[];
  causalCone?: CausalConeDiscovery;
  stateOwners?: FailureStateOwner[];
  boundaries?: FailureBoundary[];
  workflows?: FailureWorkflow[];
}): CoverageFrontier {
  const candidates: CoverageAxisCandidate[] = [];
  for (const source of input.sources ?? []) deriveSourceAxes(source, candidates);
  for (const boundary of input.causalCone?.mandatoryBoundaries ?? []) addAxis(candidates, {
    source: "topology", domain: `topology:${boundary.kind}:${boundary.name}`,
    description: `Reached ${boundary.kind} boundary '${boundary.name}'.`, paths: boundary.evidencePaths,
    values: ["success", "failure"], enumeration: "open",
    closureBasis: "A static topology edge identifies a boundary but cannot enumerate its failures, timing, payloads, or remote states.",
  });
  for (const owner of input.stateOwners ?? []) {
    addAxis(candidates, {
      source: "state-lifetime", domain: `lifetime:${owner.id}`, description: `${owner.description} (${owner.lifetime})`, paths: owner.paths,
      values: ["fresh", "expired", "replaced", "abandoned"], enumeration: "open",
      closureBasis: "Named lifecycle partitions do not enumerate time, identity generations, or interleavings.",
    });
    for (const dimension of owner.identityDimensions) addAxis(candidates, {
      source: "state-lifetime", domain: `identity:${owner.id}:${dimension}`, description: `Identity dimension '${dimension}' of state owner '${owner.id}'.`, paths: owner.paths,
      values: ["same", "different", "missing"], enumeration: "open",
      closureBasis: "Example identity relations do not enumerate the identity value domain.",
    });
  }
  for (const boundary of input.boundaries ?? []) addAxis(candidates, {
    source: "boundary", domain: `boundary:${boundary.id}`, description: boundary.description, paths: boundary.paths,
    values: ["success", "failure", "timeout", "partial", "duplicate"], enumeration: "open",
    closureBasis: "Generic boundary partitions do not enumerate provider states, payloads, timing, or failure modes.",
  });
  for (const workflow of input.workflows ?? []) {
    addAxis(candidates, {
      source: "observed-transition", domain: `workflow-states:${workflow.id}`, description: workflow.description, paths: workflow.paths,
      values: workflow.states.map(({ id }) => id), enumeration: "finite",
      closureBasis: "The submitted typed workflow declares this exact finite state set; it does not close triggers or external domains.",
    });
    addAxis(candidates, {
      source: "observed-transition", domain: `workflow-transitions:${workflow.id}`, description: `Declared transitions for '${workflow.id}'.`, paths: workflow.paths,
      values: workflow.transitions.map(({ id }) => id), enumeration: "finite",
      closureBasis: "The submitted typed workflow declares this exact finite transition set; execution fixtures remain individual observations.",
    });
    for (const transition of workflow.transitions) addAxis(candidates, {
      source: "observed-transition", domain: `transition-interruptions:${workflow.id}:${transition.id}`, description: `Interruption points for '${workflow.id}/${transition.id}'.`, paths: transition.paths,
      values: transition.interruptionPoints, enumeration: transition.interruptionPoints.length > 0 ? "finite" : "open",
      closureBasis: transition.interruptionPoints.length > 0
        ? "The typed transition declares these interruption points; values outside this declared graph are not inferred."
        : "An observed transition without declared interruption points cannot prove that no interruptible side effect exists.",
    });
  }
  const unique = [...new Map(candidates.map((candidate) => [candidate.id, candidate])).values()].sort((left, right) => left.id.localeCompare(right.id));
  return frontierWithDispositions(unique, new Map());
}

/** Bind host-discovered finite axes to the submitted semantic model without
 * weakening the open-world frontier. Every candidate receives exactly one
 * disposition, and finite candidates with no semantic binding remain
 * unresolved rather than being silently omitted from validation/reporting. */
export function bindCoverageAxisDispositions(
  frontier: CoverageFrontier,
  vectors: FailureControlVector[],
  boundaries: FailureBoundary[] = [],
): CoverageFrontier {
  const bindings = new Map<string, string[]>();
  for (const axis of frontier.candidates) {
    if (axis.enumeration !== "finite" || !requiresVectorBinding(axis)) continue;
    const matches = matchingVectors(axis, vectors, boundaries);
    if (matches.length) bindings.set(axis.id, matches.map(({ id }) => id).sort());
  }
  return frontierWithDispositions(frontier.candidates, bindings);
}

/** Verify model coverage without converting an exact fixture into domain
 * closure. Finite axes require every declared value. Open axes remain in the
 * returned frontier even when a vector happens to contain the suggested
 * partitions. */
export function validateCoverageAxisCoverage(
  frontier: CoverageFrontier,
  vectors: FailureControlVector[],
  boundaries: FailureBoundary[] = [],
  options: { requireUnmatchedFinite?: boolean } = { requireUnmatchedFinite: true },
): string[] {
  const errors: string[] = [];
  errors.push(...validateCoverageDispositionIntegrity(frontier));
  for (const axis of frontier.candidates) {
    // Typed model structure already has dedicated reference/reachability and
    // transition scheduling validators. Keep its derived axes visible in the
    // frontier without demanding redundant name-based vectors. Independently
    // discovered source/schema/config axes do require an explicit vector.
    if (axis.enumeration === "open" || !requiresVectorBinding(axis)) continue;
    const matches = matchingVectors(axis, vectors, boundaries);
    if (!matches.length) {
      // Static extraction establishes a candidate domain, not runtime
      // reachability.  A caller may explicitly promote every finite candidate
      // (the standalone validator's conservative default), while the Failure
      // Atlas promotes a candidate only when a semantic vector binds it.  This
      // prevents an unrelated type declaration elsewhere in the causal cone
      // from becoming hundreds of fabricated mandatory experiments.
      if (options.requireUnmatchedFinite !== false) errors.push(`Failure model omitted host-derived coverage axis '${axis.domain}' (${axis.id}) from ${axis.paths.join(", ")}.`);
      continue;
    }
    // Finite literal domains are exact. In particular, the empty string is a
    // real value and must not normalize into optional absence ("missing").
    const values = new Set(matches.flatMap(({ values }) => values));
    const missing = axis.values.filter((value) => !values.has(value));
    if (missing.length) errors.push(`Coverage axis '${axis.domain}' omitted declared finite values: ${missing.map((value) => value === "" ? `""` : value).join(", ")}.`);
  }
  return errors;
}

function frontierWithDispositions(candidates: CoverageAxisCandidate[], bindings: ReadonlyMap<string, string[]>): CoverageFrontier {
  const dispositions: CoverageAxisDisposition[] = candidates.map((axis) => {
    if (axis.enumeration === "open") return { axisId: axis.id, status: "unresolved-open-domain", vectorIds: [], reason: axis.closureBasis };
    if (!requiresVectorBinding(axis)) return {
      axisId: axis.id,
      status: "represented-structure",
      vectorIds: [],
      reason: "The validated typed workflow graph explicitly represents this exact finite state/transition domain.",
    };
    const vectorIds = bindings.get(axis.id) ?? [];
    return vectorIds.length
      ? { axisId: axis.id, status: "bound-finite", vectorIds, reason: "A source-bound semantic control vector adopts this exact finite domain." }
      : { axisId: axis.id, status: "unresolved-unmatched-finite", vectorIds: [], reason: "The host discovered an exact finite source domain, but no submitted source-bound semantic control vector adopts it; runtime reachability and coverage remain unproven." };
  });
  const dispositionById = new Map(dispositions.map((item) => [item.axisId, item]));
  const unresolved: CoverageFrontier["unresolved"] = candidates.flatMap((axis) => {
    const disposition = dispositionById.get(axis.id)!;
    if (disposition.status !== "unresolved-open-domain" && disposition.status !== "unresolved-unmatched-finite") return [];
    return [{ axisId: axis.id, domain: axis.domain, paths: axis.paths, reason: disposition.reason, status: disposition.status }];
  });
  return { schemaVersion: 1, candidates, dispositions, unresolved };
}

function requiresVectorBinding(axis: CoverageAxisCandidate): boolean {
  return ["schema", "type", "configuration"].includes(axis.source);
}

function matchingVectors(axis: CoverageAxisCandidate, vectors: FailureControlVector[], boundaries: FailureBoundary[]): FailureControlVector[] {
  const paths = new Set(axis.paths.map(clean));
  const tokens = domainTokens(axis.domain);
  const boundaryId = axis.source === "boundary" ? axis.domain.slice("boundary:".length) : null;
  return vectors.filter((vector) => vector.paths.some((path) => paths.has(clean(path))) && (
    (boundaryId !== null && vector.boundaryIds.includes(boundaryId) && boundaries.some(({ id }) => id === boundaryId))
    || tokens.some((token) => semanticToken(`${vector.id} ${vector.category} ${vector.description}`, token))
  ));
}

function validateCoverageDispositionIntegrity(frontier: CoverageFrontier): string[] {
  const errors: string[] = [];
  const candidateIds = new Set(frontier.candidates.map(({ id }) => id));
  const counts = new Map<string, number>();
  for (const disposition of frontier.dispositions ?? []) {
    counts.set(disposition.axisId, (counts.get(disposition.axisId) ?? 0) + 1);
    if (!candidateIds.has(disposition.axisId)) errors.push(`Coverage disposition cites unknown axis '${disposition.axisId}'.`);
  }
  for (const axis of frontier.candidates) if (counts.get(axis.id) !== 1) errors.push(`Coverage axis '${axis.domain}' (${axis.id}) requires exactly one explicit host disposition.`);
  const unresolvedIds = new Set(frontier.unresolved.map(({ axisId }) => axisId));
  for (const disposition of frontier.dispositions ?? []) {
    const unresolved = disposition.status === "unresolved-open-domain" || disposition.status === "unresolved-unmatched-finite";
    if (unresolved !== unresolvedIds.has(disposition.axisId)) errors.push(`Coverage axis '${disposition.axisId}' has inconsistent disposition/frontier accounting.`);
  }
  return errors;
}

export interface NerveProofObligation {
  id: string;
  /** Fresh bounded-observation planning only. Exact IDs remain mandatory for
   * closure certification, execution receipts and all result reuse. */
  observationDigest?: string;
  graphId: string;
  sourceRevision: string;
  targetNodeId: string;
  targetKind: NerveNodeKind;
  targetName: string;
  direction: "downstream" | "upstream";
  /** State-domain coverage is independent of causal change propagation. */
  scope?: "state-invariant";
  nodeIds: string[];
  edgeIds: string[];
  evidencePaths: string[];
  targetEvidencePaths: string[];
  /** Exact final causal edge for a bounded resource witness path. Parallel
   * resource paths intentionally become distinct proof obligations. */
  resourcePathTerminalEdgeId?: string;
}

export interface NerveProofBindingRequirement {
  obligation: NerveProofObligation;
  semanticExecution: {
    requirement: string;
    allowedBoundaryPaths: string[];
    template: Extract<NerveProofBinding, { mode: "semantic-execution" }> | null;
  };
  authenticatedNonEffect: { requirement: string; available: false };
  resourceExecution: { available: boolean; target: { nodeId: string; kind: NerveNodeKind; name: string; authority: string | null; adjacentEdgeIds: string[] }; nextTool: "nerve_proof_binding_prepare" | null; requirement: string };
}

/** Additional post-patch regression contracts are explicitly distinct from the
 * immutable pre-patch bug oracle and obligations. The graph on which they were
 * prepared is retained, so later runtime observations cannot rewrite it. */
export interface NerveFixedProofPlan {
  schemaVersion: 1;
  baseGraphSha256: string;
  patchSha256: string;
  graph: NerveGraph;
  graphReceipt: NerveGraphReceipt;
  bindings: NerveProofBinding[];
}

export interface NerveProofTransition {
  preserved: Array<{ baseObligationId: string; fixedObligationId: string }>;
  introduced: NerveProofObligation[];
  retired: NerveProofObligation[];
}

/** Compare logical witness paths, not just filenames/target IDs or versioned
 * line numbers. A different state role, authority, path or reference use is a
 * new requirement even when the target's display name is unchanged. */
export function deriveNerveProofTransition(base: NerveGraph, fixed: NerveGraph): NerveProofTransition {
  const before = deriveNerveProofObligations(base), after = deriveNerveProofObligations(fixed);
  const index = new Map<string, NerveProofObligation[]>();
  for (const item of before) {
    const key = logicalObligationCoordinate(base, item);
    index.set(key, [...(index.get(key) ?? []), item]);
  }
  const preserved: NerveProofTransition["preserved"] = [], introduced: NerveProofObligation[] = [], used = new Set<string>();
  for (const item of after) {
    const matches = index.get(logicalObligationCoordinate(fixed, item)) ?? [];
    if (matches.length === 1 && !used.has(matches[0]!.id)) {
      used.add(matches[0]!.id);
      preserved.push({ baseObligationId: matches[0]!.id, fixedObligationId: item.id });
    } else introduced.push(item);
  }
  return { preserved, introduced, retired: before.filter(({ id }) => !used.has(id)) };
}

function logicalObligationCoordinate(graph: NerveGraph, item: NerveProofObligation): string {
  graph = nerveProofGraphForObligation(graph, item);
  const nodes = item.nodeIds.map(id => {
    const node = graph.nodes.find(candidate => candidate.id === id);
    if (!node) throw new Error("Proof transition contains a missing witness node.");
    return { id, coordinate: nerveLogicalNodeCoordinate(node) };
  });
  const edges = item.edgeIds.map(id => {
    const edge = graph.edges.find(candidate => candidate.id === id);
    if (!edge) throw new Error("Proof transition contains a missing witness edge.");
    return logicalEdgeCoordinate(edge);
  });
  const target = graph.nodes.find(({ id }) => id === item.targetNodeId);
  if (!target) throw new Error("Proof transition contains a missing target.");
  return canonical({ target: nerveLogicalNodeCoordinate(target), scope: item.scope ?? "causal", direction: item.direction, terminalEdge: item.resourcePathTerminalEdgeId ?? null, nodes, edges, targetEvidencePaths: item.targetEvidencePaths });
}

export function validateNerveFixedProofPlan(input: { baseGraph: NerveGraph; fixedGraph: NerveGraph; patchSha256: string; plan?: NerveFixedProofPlan | null; key: Uint8Array; requireComplete?: boolean }): NerveProofObligation[] {
  const required = deriveNerveProofTransition(input.baseGraph, input.fixedGraph).introduced;
  const plan = input.plan;
  if (!plan) {
    if (required.length) throw new Error(`New fixed-version Nerve obligations require a frozen regression plan: ${required.map(({ id }) => id).join(", ")}.`);
    return [];
  }
  verifyNerveGraphReceipt(plan.graphReceipt, plan.graph, input.key);
  if (plan.schemaVersion !== 1 || plan.baseGraphSha256 !== nerveGraphDigest(input.baseGraph) || plan.patchSha256 !== input.patchSha256 || plan.graph.sourceCoordinate.revision !== input.fixedGraph.sourceCoordinate.revision) throw new Error("Fixed-version proof plan belongs to another base, patch or source revision.");
  const prepared = deriveNerveProofTransition(input.baseGraph, plan.graph).introduced;
  const expectedIds = required.map(({ id }) => id).sort(), preparedIds = prepared.map(({ id }) => id).sort(), boundIds = plan.bindings.map(({ obligationId }) => obligationId).sort();
  if (canonical(expectedIds) !== canonical(preparedIds) || (input.requireComplete !== false && canonical(expectedIds) !== canonical(boundIds)) || boundIds.some(id => !expectedIds.includes(id)) || new Set(boundIds).size !== boundIds.length
    || required.some(item => !prepared.some(prior => prior.id === item.id && logicalObligationCoordinate(plan.graph, prior) === logicalObligationCoordinate(input.fixedGraph, item)))
    || plan.bindings.some(binding => binding.mode === "authenticated-non-effect")) throw new Error("Fixed-version proof plan has missing, changed, duplicate or non-executable regression bindings.");
  return prepared;
}

export interface NerveResourcePreparationReceipt {
  schemaVersion: 1; issuer: "resolve-nerve-resource-preparation@1"; id: string;
  obligationId: string; obligationSha256: string; baseGraphSha256: string; baseTreeDigest: string;
  target: { nodeId: string; kind: NerveNodeKind; name: string; authority: string; adjacentEdgeIds: string[]; adjacentEdgesSha256: string };
  templateCommandId: string; boundaryReceiptSha256: string; isolationReceiptSha256: string;
  executionWorldSha256: string; boundaryFabricReceiptSha256: string; topologyReceiptSha256: string; correlationSha256: string;
  semanticSha256: string; issuedAt: string; nonce: string; hmacSha256: string;
}

export interface NerveTargetExecutionReceipt {
  schemaVersion: 1;
  issuer: "resolve-nerve-target-execution@1";
  obligationId: string;
  obligationSha256: string;
  graphSha256: string;
  target: { nodeId: string; kind: NerveNodeKind; authority: string | null; edgeIds: string[]; sourceSymbolNodeId?: string; sourceReferenceEdgeIds?: string[]; sourceExecutionSha256?: string; adjacentEdgesSha256?: string };
  bindingSha256: string;
  commandId: string;
  boundaryReceiptSha256: string;
  isolationReceiptSha256: string;
  fixedTreeDigest: string;
  baseGraphSha256?: string; fixedGraphSha256?: string; patchSha256?: string; resourcePreparationSha256?: string;
  executionWorldSha256?: string; boundaryFabricReceiptSha256?: string; topologyReceiptSha256?: string; correlationSha256?: string;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

/** Freeze one stable executable obligation for every mandatory downstream cut.
 * Static package/ownership grouping nodes are graph context, not executable
 * boundaries; source nodes and mandatory side-effect/control kinds are gated.
 * Resource boundaries that somehow lack a cut are emitted too, so graph-shape
 * drift can never silently orphan a mandatory boundary. */
export function deriveNerveProofObligations(graph: NerveGraph): NerveProofObligation[] {
  // Persisted development/test fixtures predating authenticated source
  // coordinates cannot yield stable executable obligations. Production graph
  // construction always supplies the coordinate; validation of new runs is
  // therefore strict without crashing legacy read paths.
  if (!graph.sourceCoordinate?.revision) return [];
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const obligations: NerveProofObligation[] = graph.invariantDomain ? deriveNerveProofObligations(graph.invariantDomain) : [];
  const stateDomain = graph.query?.kind === "state-domain";
  const witnessIndex = createResourceWitnessIndex(graph);
  for (const cut of graph.cuts.filter(({ direction }) => direction === "downstream" || stateDomain && direction === "upstream")) {
    const target = nodes.get(cut.targetNodeId);
    if (!target) throw new Error(`Nerve downstream cut '${cut.targetNodeId}' has no target node.`);
    if (stateDomain && cut.direction === "upstream" && !["file", "symbol"].includes(target.kind)) continue;
    // A display projection must not duplicate or hide individual callable
    // obligations. Unrefined file-owned operations remain explicit instead.
    if (target.kind === "file" && graph.edges.some(edge => cut.edgeIds.includes(edge.id) && edge.kind === "contained-by" && edge.to === target.id
      && graph.cuts.some(sourceCut => sourceCut.targetNodeId === edge.from && (sourceCut.direction === cut.direction || sourceCut.direction === "root")))) continue;
    if (!["file", "symbol"].includes(target.kind) && !mandatoryKinds.has(target.kind)) continue;
    if (resourceKinds.has(target.kind)) {
      for (const witness of resourceWitnessCuts(graph, target, cut, witnessIndex)) obligations.push(obligation(graph, target, witness.cut, witness.terminalEdgeId));
    } else obligations.push(obligation(graph, target, cut));
  }
  for (const target of graph.nodes.filter(({ id, kind }) => graph.downstreamNodeIds.includes(id) && mandatoryKinds.has(kind))) {
    if (!obligations.some(({ graphId, targetNodeId }) => graphId === graph.graphId && targetNodeId === target.id)) {
      const fallback = { targetNodeId: target.id, direction: "downstream" as const, nodeIds: [target.id], edgeIds: [], evidencePaths: target.evidencePaths };
      const witnesses = resourceKinds.has(target.kind) ? resourceWitnessCuts(graph, target, fallback, witnessIndex) : [];
      if (witnesses.length) for (const witness of witnesses) obligations.push(obligation(graph, target, witness.cut, witness.terminalEdgeId));
      else obligations.push(obligation(graph, target, fallback));
    }
  }
  // A repository can legitimately expose its complete product behavior at a
  // source root: a CLI, worker, or single-file service may have no downstream
  // graph cut until its first owned execution observes one.  Such a closed
  // graph still needs a concrete behavioral obligation to bind into a
  // Worlds closure.  The root obligation is deliberately used only when
  // no executable cut was derived, so it cannot replace a more specific
  // downstream effect obligation.
  if (!obligations.length) {
    for (const rootId of graph.rootNodeIds) {
      const target = nodes.get(rootId);
      if (!target || !["file", "symbol"].includes(target.kind)) continue;
      obligations.push(obligation(graph, target, {
        targetNodeId: target.id,
        direction: "downstream",
        nodeIds: [target.id],
        edgeIds: [],
        evidencePaths: target.evidencePaths,
      }));
    }
  }
  return [...new Map(obligations.map((item) => [item.id, item])).values()].sort((left, right) => left.id.localeCompare(right.id));
}

/** Public, copyable planning requirements. A semantic template is offered only
 * when the frozen owned boundary directly names the exact source file/symbol
 * or an authenticated runtime observation identifies the internal callable.
 * Resource targets need a measured runtime target transcript and are never
 * papered over by a matching source path. */
export function nerveProofBindingRequirements(graph: NerveGraph, reproduction: ReproductionEvidence, command: CommandEvidence, key?: Uint8Array): NerveProofBindingRequirement[] {
  const semantic = reproduction.fixedOracle.semantic;
  return deriveNerveProofObligations(graph).map((item) => {
    const targetGraph = nerveProofGraphForObligation(graph, item);
    const direct = Boolean(semantic && sourceTargetMatches(targetGraph, item, command, key, semantic));
    const template = direct ? {
      obligationId: item.id,
      targetNodeId: item.targetNodeId,
      mode: "semantic-execution" as const,
      boundaryPath: clean(command.boundaryProvenance!.boundaryPath),
      exportName: command.boundaryProvenance!.exportName,
      argumentsJson: command.boundaryProvenance!.argumentsJson,
      fixedOracle: { semantic: targetOracle(semantic!, item) },
      templateCommandId: command.id,
    } : null;
    return {
      obligation: item,
      semanticExecution: {
        requirement: direct
          ? "Copy the template into change_impact_plan.proofBindings before editing; post-fix execution must satisfy it and receive an exact host target receipt."
          : "Run and bind an owned boundary that directly observes this exact target node and authority; no source-path-only template is available.",
        allowedBoundaryPaths: [...new Set([...item.targetEvidencePaths, ...(template ? [template.boundaryPath] : [])])].sort(),
        template,
      },
      resourceExecution: {
        available: resourceKinds.has(item.targetKind) && Boolean(targetGraph.nodes.find(({ id }) => id === item.targetNodeId)?.authority),
        target: { nodeId: item.targetNodeId, kind: item.targetKind, name: item.targetName, authority: targetGraph.nodes.find(({ id }) => id === item.targetNodeId)?.authority ?? null, adjacentEdgeIds: targetAdjacentEdges(targetGraph, item) },
        nextTool: resourceKinds.has(item.targetKind) && Boolean(targetGraph.nodes.find(({ id }) => id === item.targetNodeId)?.authority) ? "nerve_proof_binding_prepare" : null,
        requirement: resourceKinds.has(item.targetKind)
          ? "Run an owned pre-edit boundary with same-command ExecutionWorld, Boundary Fabric, RuntimeTopology and semantic correlation, then call nerve_proof_binding_prepare with this obligation and a typed fixed oracle."
          : "This is not a resource target.",
      },
      authenticatedNonEffect: { requirement: "Requires a separately authenticated independent-review receipt; target disappearance or a resolver read is insufficient.", available: false as const },
    };
  });
}

/** Prepare a source cut from an exact exported invocation or authenticated
 * same-invocation internal callable entry. Merely sharing an evidence path or
 * a static call path with another command is deliberately insufficient. */
export function prepareNerveSourceBinding(input: { graph: NerveGraph; obligation: NerveProofObligation; command: CommandEvidence; fixedOracle: { semantic: SemanticOracle }; key?: Uint8Array }): Extract<NerveProofBinding, { mode: "semantic-execution" }> {
  input = { ...input, graph: nerveProofGraphForObligation(input.graph, input.obligation) };
  const expected = deriveNerveProofObligations(input.graph).find(({ id }) => id === input.obligation.id), provenance = input.command.boundaryProvenance;
  if (!expected || canonical(expected) !== canonical(input.obligation) || !["file", "symbol"].includes(input.obligation.targetKind) || !provenance || !sourceTargetMatches(input.graph, input.obligation, input.command, input.key, input.fixedOracle.semantic) || input.command.treeBefore !== input.graph.sourceCoordinate.revision || input.command.treeBefore !== input.command.treeAfter) throw new Error("Source proof preparation requires an exact unchanged host-owned callable target boundary.");
  return { obligationId: input.obligation.id, targetNodeId: input.obligation.targetNodeId, mode: "semantic-execution", boundaryPath: clean(provenance.boundaryPath), exportName: provenance.exportName, argumentsJson: provenance.argumentsJson, fixedOracle: { semantic: targetOracle(input.fixedOracle.semantic, input.obligation) }, templateCommandId: input.command.id };
}

export function prepareNerveResourceBinding(input: { graph: NerveGraph; obligation: NerveProofObligation; command: CommandEvidence; fixedOracle: { semantic: SemanticOracle }; world: ExecutionWorldRunReceipt; topology: RuntimeTopologyReceipt; correlation: AsyncModuleBoundaryCorrelationReceiptV1; key: Uint8Array; topologyTrust: readonly { key: Uint8Array; trustedIssuers: ReadonlySet<string>; domainAuthorityTrust?: readonly RuntimeTopologyDomainAuthorityTrust[] }[]; issuedAt?: string }): { receipt: NerveResourcePreparationReceipt; binding: Extract<NerveProofBinding, { mode: "semantic-execution" }> } {
  input = { ...input, graph: nerveProofGraphForObligation(input.graph, input.obligation) };
  requireKey(input.key);
  const expected = deriveNerveProofObligations(input.graph).find(({ id }) => id === input.obligation.id), node = input.graph.nodes.find(({ id }) => id === input.obligation.targetNodeId), provenance = input.command.boundaryProvenance;
  if (!expected || canonical(expected) !== canonical(input.obligation) || !node || !resourceKinds.has(node.kind) || !node.authority?.trim()) throw new Error("Resource proof preparation requires an exact authoritative downstream graph resource.");
  if (!provenance || input.command.exitCode !== 0 || !input.command.executionWorld || !input.command.boundaryFabric || !input.command.asyncModuleBoundary || input.command.treeBefore !== input.graph.sourceCoordinate.revision || input.command.treeBefore !== input.command.treeAfter) throw new Error("Resource proof preparation requires one successful unchanged owned command with world, fabric, topology and correlation evidence.");
  if (input.command.executionIsolation) verifyExecutionIsolationReceipt(input.command, input.key);
  const worldSha256 = verifyExecutionWorldRunReceipt(input.world, input.key);
  if (input.command.executionWorld.attemptId !== input.world.attemptId || input.command.executionWorld.sha256 !== sha(JSON.stringify(input.world, null, 2)) || worldSha256 !== sha(canonical(input.world)) || !input.world.boundaryFabric || input.world.boundaryFabric.receiptSha256 !== input.command.boundaryFabric.receiptSha256) throw new Error("Resource proof ExecutionWorld/Boundary Fabric transcript does not match the exact command.");
  const correlationSha256 = verifyAsyncModuleBoundaryCorrelation(input.correlation, { commandId: input.command.id, attemptId: input.world.attemptId, treeDigest: input.command.treeBefore, boundarySha256: provenance.boundarySha256, enumeratorSha256: input.command.asyncModuleBoundary.domain.enumeratorSha256 }, input.key);
  if (input.command.asyncModuleBoundary.correlationSha256 !== sha(canonical(input.correlation)) || input.correlation.boundaryFabricReceiptSha256 !== input.world.boundaryFabric.receiptSha256) throw new Error("Resource proof correlation does not identify the same-command fabric exchange.");
  let topologySha256: string | null = null;
  const verificationNow = input.issuedAt ? new Date(input.issuedAt) : undefined;
  for (const trust of input.topologyTrust) try { topologySha256 = verifyRuntimeTopologyReceipt(input.topology, { sourceKey: input.command.treeBefore, ...trust, ...(verificationNow ? { now: verificationNow } : {}) }); break; } catch { /* exact current trust binding required */ }
  if (!topologySha256 || input.topology.gaps.length || !(input.topology.semanticCorrelations ?? []).some((item) => canonical(item) === canonical(input.correlation)) || !runtimeTopologyTargets(input.topology, input.graph, input.obligation, input.command.id)) throw new Error("Resource proof RuntimeTopology is unauthenticated, gapped, or lacks the exact same-command target edge semantics and correlation.");
  const adjacentEdges = targetAdjacentEdgeCoordinates(input.graph, input.obligation), adjacentEdgeIds = adjacentEdges.map(({ id }) => id);
  if (!adjacentEdgeIds.length) throw new Error("Resource proof target has no exact adjacent obligation edge.");
  const semantic = targetOracle(input.fixedOracle.semantic, input.obligation), issuedAt = input.issuedAt ?? new Date().toISOString();
  const body = { obligationId: input.obligation.id, obligationSha256: sha(canonical(input.obligation)), baseGraphSha256: nerveGraphDigest(input.graph), baseTreeDigest: input.graph.sourceCoordinate.revision, target: { nodeId: node.id, kind: node.kind, name: node.name, authority: node.authority, adjacentEdgeIds, adjacentEdgesSha256: sha(canonical(adjacentEdges)) }, templateCommandId: input.command.id, boundaryReceiptSha256: provenance.receiptSha256, isolationReceiptSha256: input.command.executionIsolation ? sha(canonical(input.command.executionIsolation)) : worldSha256, executionWorldSha256: worldSha256, boundaryFabricReceiptSha256: input.world.boundaryFabric.receiptSha256, topologyReceiptSha256: topologySha256, correlationSha256, semanticSha256: sha(canonical(semantic)), issuedAt };
  const id = `NRP-${sha(canonical(body)).slice(0, 20).toUpperCase()}`, unsigned = { schemaVersion: 1 as const, issuer: "resolve-nerve-resource-preparation@1" as const, id, ...body, nonce: randomUUID() };
  return { receipt: { ...unsigned, hmacSha256: sign(unsigned, input.key) }, binding: { obligationId: input.obligation.id, targetNodeId: node.id, mode: "semantic-execution", boundaryPath: provenance.boundaryPath, exportName: provenance.exportName, argumentsJson: provenance.argumentsJson, fixedOracle: { semantic }, resourcePreparationId: id, templateCommandId: input.command.id } };
}

export function verifyNerveResourcePreparationBinding(receipt: NerveResourcePreparationReceipt, binding: Extract<NerveProofBinding, { mode: "semantic-execution" }>, key: Uint8Array): void {
  requireKey(key); const { hmacSha256, ...unsigned } = receipt;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-nerve-resource-preparation@1" || binding.resourcePreparationId !== receipt.id || binding.templateCommandId !== receipt.templateCommandId || binding.obligationId !== receipt.obligationId || binding.targetNodeId !== receipt.target.nodeId || receipt.semanticSha256 !== sha(canonical(binding.fixedOracle.semantic)) || !digest(hmacSha256) || !safeEqual(hmacSha256, sign(unsigned, key))) throw new Error("Resource proof binding is not the exact host-prepared authenticated contract.");
}

export function issueNerveResourceTargetExecutionReceipt(input: { baseGraph: NerveGraph; fixedGraph: NerveGraph; obligation: NerveProofObligation; binding: Extract<NerveProofBinding, { mode: "semantic-execution" }>; preparation: NerveResourcePreparationReceipt; templateCommand: CommandEvidence; command: CommandEvidence; templateWorld: ExecutionWorldRunReceipt; templateTopology: RuntimeTopologyReceipt; templateCorrelation: AsyncModuleBoundaryCorrelationReceiptV1; world: ExecutionWorldRunReceipt; topology: RuntimeTopologyReceipt; correlation: AsyncModuleBoundaryCorrelationReceiptV1; patchSha256: string; key: Uint8Array; topologyTrust: readonly { key: Uint8Array; trustedIssuers: ReadonlySet<string>; domainAuthorityTrust?: readonly RuntimeTopologyDomainAuthorityTrust[] }[]; issuedAt?: string }): NerveTargetExecutionReceipt {
  input = { ...input, fixedGraph: correspondingProofGraph(input.baseGraph, input.fixedGraph, input.obligation), baseGraph: nerveProofGraphForObligation(input.baseGraph, input.obligation) };
  const prepared = prepareNerveResourceBinding({ graph: input.baseGraph, obligation: input.obligation, command: input.templateCommand, fixedOracle: input.binding.fixedOracle, world: input.templateWorld, topology: input.templateTopology, correlation: input.templateCorrelation, key: input.key, topologyTrust: input.topologyTrust, issuedAt: input.preparation.issuedAt });
  if (canonical(prepared.binding) !== canonical(input.binding) || input.preparation.obligationSha256 !== sha(canonical(input.obligation)) || input.preparation.baseGraphSha256 !== nerveGraphDigest(input.baseGraph) || canonical(input.preparation.target) !== canonical(prepared.receipt.target) || input.preparation.templateCommandId !== input.templateCommand.id || input.preparation.semanticSha256 !== prepared.receipt.semanticSha256) throw new Error("Resource proof preparation receipt or binding changed before final execution.");
  verifyNerveResourcePreparationBinding(input.preparation, input.binding, input.key);
  const baseNode = input.baseGraph.nodes.find(({ id }) => id === input.obligation.targetNodeId), adjacentEdges = targetAdjacentEdgeCoordinates(input.baseGraph, input.obligation), adjacent = adjacentEdges.map(({ id }) => id);
  assertNerveResourceObligationTransition(input.baseGraph, input.fixedGraph, input.obligation);
  if (!baseNode || !digest(input.patchSha256)) throw new Error("Resource proof target or adjacent graph edge changed or disappeared in the fixed graph.");
  if (!input.command.boundaryProvenance || input.command.exitCode !== 0 || input.command.treeBefore !== input.command.treeAfter || input.command.treeBefore !== input.fixedGraph.sourceCoordinate.revision || !evaluateOracle(input.command, input.binding.fixedOracle)) throw new Error("Resource proof post-fix command is unsuccessful, stale, or fails its typed semantic assertion.");
  // The post-fix artifacts must be independently authenticated below; a base
  // transcript can never stand in for the changed tree.
  if (input.command.executionIsolation) verifyExecutionIsolationReceipt(input.command, input.key);
  const worldSha = verifyExecutionWorldRunReceipt(input.world, input.key), correlationSha = verifyAsyncModuleBoundaryCorrelation(input.correlation, { commandId: input.command.id, attemptId: input.world.attemptId, treeDigest: input.command.treeBefore, boundarySha256: input.command.boundaryProvenance.boundarySha256, enumeratorSha256: input.command.asyncModuleBoundary?.domain.enumeratorSha256 ?? "" }, input.key);
  const verificationNow = input.issuedAt ? new Date(input.issuedAt) : undefined;
  let topologySha: string | null = null; for (const trust of input.topologyTrust) try { topologySha = verifyRuntimeTopologyReceipt(input.topology, { sourceKey: input.command.treeBefore, ...trust, ...(verificationNow ? { now: verificationNow } : {}) }); break; } catch { /* fail below */ }
  if (!topologySha || input.topology.gaps.length || !(input.topology.semanticCorrelations ?? []).some((item) => canonical(item) === canonical(input.correlation)) || !runtimeTopologyTargets(input.topology, input.fixedGraph, input.obligation, input.command.id) || input.command.executionWorld?.sha256 !== sha(JSON.stringify(input.world, null, 2)) || input.command.asyncModuleBoundary?.correlationSha256 !== sha(canonical(input.correlation)) || !input.world.boundaryFabric || input.world.boundaryFabric.receiptSha256 !== input.correlation.boundaryFabricReceiptSha256) throw new Error("Resource proof post-fix world/fabric/topology/correlation transcript is incomplete or mismatched.");
  const unsigned = { schemaVersion: 1 as const, issuer: "resolve-nerve-target-execution@1" as const, obligationId: input.obligation.id, obligationSha256: sha(canonical(input.obligation)), graphSha256: nerveGraphDigest(input.baseGraph), target: { nodeId: baseNode.id, kind: baseNode.kind, authority: baseNode.authority, edgeIds: adjacent, adjacentEdgesSha256: sha(canonical(adjacentEdges)) }, bindingSha256: sha(canonical(input.binding)), commandId: input.command.id, boundaryReceiptSha256: input.command.boundaryProvenance.receiptSha256, isolationReceiptSha256: input.command.executionIsolation ? sha(canonical(input.command.executionIsolation)) : worldSha, fixedTreeDigest: input.command.treeBefore, baseGraphSha256: nerveGraphDigest(input.baseGraph), fixedGraphSha256: nerveGraphDigest(input.fixedGraph), patchSha256: input.patchSha256, resourcePreparationSha256: sha(canonical(input.preparation)), executionWorldSha256: worldSha, boundaryFabricReceiptSha256: input.world.boundaryFabric.receiptSha256, topologyReceiptSha256: topologySha, correlationSha256: correlationSha, nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString() };
  return { ...unsigned, hmacSha256: sign(unsigned, input.key) };
}

export function issueNerveTargetExecutionReceipt(input: { graph: NerveGraph; fixedGraph?: NerveGraph; patchSha256?: string; obligation: NerveProofObligation; binding: Extract<NerveProofBinding, { mode: "semantic-execution" }>; command: CommandEvidence; key: Uint8Array; issuedAt?: string }): NerveTargetExecutionReceipt {
  input = { ...input, ...(input.fixedGraph ? { fixedGraph: correspondingProofGraph(input.graph, input.fixedGraph, input.obligation) } : {}), graph: nerveProofGraphForObligation(input.graph, input.obligation) };
  requireKey(input.key);
  const expected = deriveNerveProofObligations(input.graph).find(({ id }) => id === input.obligation.id);
  if (!expected || canonical(expected) !== canonical(input.obligation)) throw new Error("Target execution receipt obligation is not an exact derived graph obligation.");
  const node = input.graph.nodes.find(({ id }) => id === input.obligation.targetNodeId), fixedGraph = input.fixedGraph;
  const sourceCut = exactSourceCut(input.graph, input.obligation, input.command, input.key, fixedGraph, input.binding.fixedOracle.semantic);
  if (!node || !fixedGraph || !input.patchSha256 || !digest(input.patchSha256) || input.binding.obligationId !== input.obligation.id || input.binding.targetNodeId !== node.id || !sourceCut) throw new Error("Target execution receipt requires exact base/fixed graph, patch, symbol, edge, and executable source-cut coordinates.");
  const fixedNode = fixedGraph.nodes.find(({ id }) => id === node.id), fixedSymbol = fixedGraph.nodes.find(({ id }) => id === sourceCut.symbol.id);
  if (!fixedNode || !fixedSymbol || fixedGraph.sourceCoordinate.revision !== input.command.treeBefore || canonical(nerveLogicalNodeCoordinate(fixedNode)) !== canonical(nerveLogicalNodeCoordinate(node)) || canonical(nerveLogicalNodeCoordinate(fixedSymbol)) !== canonical(nerveLogicalNodeCoordinate(sourceCut.symbol)) || !edgesPreserved([...sourceCut.cutEdges, ...sourceCut.referenceEdges], fixedGraph)) throw new Error("Target execution receipt source cut changed or disappeared in the fixed graph.");
  if (!input.command.boundaryProvenance || !input.command.executionIsolation || input.command.exitCode !== 0 || input.command.treeBefore !== input.command.treeAfter
    || clean(input.command.boundaryProvenance.boundaryPath) !== clean(input.binding.boundaryPath) || input.command.boundaryProvenance.exportName !== input.binding.exportName
    || input.command.boundaryProvenance.argumentsJson !== input.binding.argumentsJson || !evaluateOracle(input.command, input.binding.fixedOracle)) throw new Error("Target execution receipt requires the exact successful typed post-fix command.");
  verifyExecutionIsolationReceipt(input.command, input.key);
  const unsigned = {
    schemaVersion: 1 as const, issuer: "resolve-nerve-target-execution@1" as const, obligationId: input.obligation.id,
    obligationSha256: sha(canonical(input.obligation)), graphSha256: nerveGraphDigest(input.graph),
    target: { nodeId: node.id, kind: node.kind, authority: node.authority, edgeIds: sourceCut.cutEdges.map(({ id }) => id), sourceSymbolNodeId: sourceCut.symbol.id, sourceReferenceEdgeIds: sourceCut.referenceEdges.map(({ id }) => id), ...(sourceCut.sourceExecutionSha256 ? { sourceExecutionSha256: sourceCut.sourceExecutionSha256 } : {}) },
    bindingSha256: sha(canonical(input.binding)), commandId: input.command.id, boundaryReceiptSha256: input.command.boundaryProvenance.receiptSha256,
    isolationReceiptSha256: sha(canonical(input.command.executionIsolation)), fixedTreeDigest: input.command.treeBefore, baseGraphSha256: nerveGraphDigest(input.graph), fixedGraphSha256: nerveGraphDigest(fixedGraph), patchSha256: input.patchSha256,
    nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString(),
  };
  return { ...unsigned, hmacSha256: sign(unsigned, input.key) };
}

export function verifyNerveTargetExecutionReceipt(receipt: NerveTargetExecutionReceipt, expected: { graph: NerveGraph; fixedGraph?: NerveGraph; patchSha256?: string; obligation: NerveProofObligation; binding: Extract<NerveProofBinding, { mode: "semantic-execution" }>; command: CommandEvidence }, key: Uint8Array): void {
  expected = { ...expected, ...(expected.fixedGraph ? { fixedGraph: correspondingProofGraph(expected.graph, expected.fixedGraph, expected.obligation) } : {}), graph: nerveProofGraphForObligation(expected.graph, expected.obligation) };
  requireKey(key);
  const node = expected.graph.nodes.find(({ id }) => id === expected.obligation.targetNodeId), { hmacSha256, ...unsigned } = receipt;
  const sourceCut = expected.binding.resourcePreparationId ? null : exactSourceCut(expected.graph, expected.obligation, expected.command, key, expected.fixedGraph, expected.binding.fixedOracle.semantic);
  const expectedEdgeIds = expected.binding.resourcePreparationId ? targetAdjacentEdges(expected.graph, expected.obligation) : sourceCut?.cutEdges.map(({ id }) => id) ?? [];
  const expectedTarget = expected.binding.resourcePreparationId
    ? { nodeId: node?.id, kind: node?.kind, authority: node?.authority, edgeIds: expectedEdgeIds, adjacentEdgesSha256: sha(canonical(targetAdjacentEdgeCoordinates(expected.graph, expected.obligation))) }
    : { nodeId: node?.id, kind: node?.kind, authority: node?.authority, edgeIds: expectedEdgeIds, sourceSymbolNodeId: sourceCut?.symbol.id, sourceReferenceEdgeIds: sourceCut?.referenceEdges.map(({ id }) => id), ...(sourceCut?.sourceExecutionSha256 ? { sourceExecutionSha256: sourceCut.sourceExecutionSha256 } : {}) };
  if (!node || receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-nerve-target-execution@1" || receipt.obligationId !== expected.obligation.id
    || receipt.obligationSha256 !== sha(canonical(expected.obligation)) || receipt.graphSha256 !== nerveGraphDigest(expected.graph)
    || canonical(receipt.target) !== canonical(expectedTarget)
    || receipt.bindingSha256 !== sha(canonical(expected.binding)) || receipt.commandId !== expected.command.id
    || receipt.boundaryReceiptSha256 !== expected.command.boundaryProvenance?.receiptSha256 || (!expected.binding.resourcePreparationId && receipt.isolationReceiptSha256 !== sha(canonical(expected.command.executionIsolation)))
    || receipt.fixedTreeDigest !== expected.command.treeBefore || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt))
    || !expected.fixedGraph || !expected.patchSha256 || receipt.baseGraphSha256 !== nerveGraphDigest(expected.graph) || receipt.fixedGraphSha256 !== nerveGraphDigest(expected.fixedGraph)
    || receipt.patchSha256 !== expected.patchSha256 || expected.fixedGraph.sourceCoordinate.revision !== expected.command.treeBefore
    || !digest(hmacSha256) || !safeEqual(hmacSha256, sign(unsigned, key))) throw new Error("Nerve target execution receipt is malformed, unauthenticated, or bound to different graph/target/execution coordinates.");
  if (expected.binding.resourcePreparationId) {
    if (!resourceKinds.has(node.kind) || !node.authority || ![receipt.baseGraphSha256, receipt.fixedGraphSha256, receipt.patchSha256, receipt.resourcePreparationSha256, receipt.executionWorldSha256, receipt.boundaryFabricReceiptSha256, receipt.topologyReceiptSha256, receipt.correlationSha256, receipt.target.adjacentEdgesSha256].every((value) => typeof value === "string" && digest(value))) throw new Error("Nerve resource target receipt lacks its exact graph/patch/world/fabric/topology/correlation coordinates.");
    return;
  }
  issueNerveTargetExecutionReceipt({ graph: expected.graph, ...(expected.fixedGraph ? { fixedGraph: expected.fixedGraph } : {}), ...(expected.patchSha256 ? { patchSha256: expected.patchSha256 } : {}), obligation: expected.obligation, binding: expected.binding, command: expected.command, key, issuedAt: receipt.issuedAt });
}

/** Shared release gate for resolver validation and reviewer publication. */
export function validateNerveProofPlan(graph: NerveGraph, frozen: readonly NerveProofObligation[] | undefined, bindings: readonly NerveProofBinding[] | undefined): NerveProofObligation[] {
  const derived = deriveNerveProofObligations(graph), recorded = frozen ?? [], planned = bindings ?? [];
  if (canonical(recorded) !== canonical(derived)) throw new Error("Downstream Nerve proof obligations are missing, stale, or not the exact stable derivation of the frozen graph.");
  const required = derived.map(({ id }) => id).sort(), bound = planned.map(({ obligationId }) => obligationId).sort();
  if (canonical(required) !== canonical(bound) || new Set(bound).size !== bound.length) throw new Error("Missing, duplicate, or orphan downstream Nerve proof bindings block validation and publication.");
  return derived;
}

export interface NerveNonEffectProof {
  schemaVersion: 1;
  issuer: "resolve-nerve-non-effect@1";
  obligationId: string;
  obligationSha256: string;
  baseGraphSha256: string;
  fixedGraphSha256: string;
  fixedSourceRevision: string;
  patchSha256: string;
  bindingSha256: string;
  reviewBindingSha256: string;
  review: { reviewer: string; disposition: "covered"; paths: string[]; invariant: string };
  premise: "target-absent-from-fixed-impact";
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

/** Host-only non-effect authority. Static reachability can discharge an old
 * obligation only when the exact target is absent from the independently
 * rebuilt fixed impact cone; a caller assertion or unchanged fixture cannot. */
export function issueNerveNonEffectProof(input: { obligation: NerveProofObligation; binding: Extract<NerveProofBinding, { mode: "authenticated-non-effect" }>; review: { reviewer: string; disposition: "covered"; paths: string[]; invariant: string }; baseGraph: NerveGraph; fixedGraph: NerveGraph; patchSha256: string; key: Uint8Array; issuedAt?: string }): NerveNonEffectProof {
  input = { ...input, fixedGraph: correspondingProofGraph(input.baseGraph, input.fixedGraph, input.obligation), baseGraph: nerveProofGraphForObligation(input.baseGraph, input.obligation) };
  requireKey(input.key);
  const expected = deriveNerveProofObligations(input.baseGraph).find(({ id }) => id === input.obligation.id);
  if (!expected || canonical(expected) !== canonical(input.obligation)) throw new Error("Non-effect proof obligation is not an exact derived base-graph obligation.");
  if (input.fixedGraph.impactedNodeIds.includes(input.obligation.targetNodeId)) throw new Error("Non-effect proof cannot be issued while the target remains in the fixed causal impact cone.");
  if (!closed(input.baseGraph) || !closed(input.fixedGraph)) throw new Error("Non-effect proof requires independently rebuilt, closed and certifiable base/fixed graphs.");
  if (input.binding.obligationId !== input.obligation.id || input.binding.targetNodeId !== input.obligation.targetNodeId || !input.binding.invariant.trim() || !input.binding.reason.trim()) throw new Error("Non-effect proof requires an exact predeclared invariant and reason binding.");
  const requiredReviewPaths = new Set([...input.binding.reviewPaths, ...input.obligation.targetEvidencePaths].map(clean));
  const reviewed = new Set(input.review.paths.map(clean));
  if (!input.review.reviewer.trim() || input.review.disposition !== "covered" || input.review.invariant !== input.binding.invariant || [...requiredReviewPaths].some((path) => !reviewed.has(path))) throw new Error("Non-effect proof requires an independent covered review bound to the predeclared invariant and target paths.");
  if (!digest(input.patchSha256)) throw new Error("Non-effect proof requires the exact patch digest.");
  const unsigned = {
    schemaVersion: 1 as const, issuer: "resolve-nerve-non-effect@1" as const, obligationId: input.obligation.id,
    obligationSha256: sha(canonical(input.obligation)), baseGraphSha256: nerveGraphDigest(input.baseGraph), fixedGraphSha256: nerveGraphDigest(input.fixedGraph),
    fixedSourceRevision: input.fixedGraph.sourceCoordinate.revision, patchSha256: input.patchSha256,
    bindingSha256: sha(canonical(input.binding)), reviewBindingSha256: sha(canonical(input.review)), review: structuredClone(input.review), premise: "target-absent-from-fixed-impact" as const,
    nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString(),
  };
  return { ...unsigned, hmacSha256: sign(unsigned, input.key) };
}

export function verifyNerveNonEffectProof(proof: NerveNonEffectProof, expected: { obligation: NerveProofObligation; binding: Extract<NerveProofBinding, { mode: "authenticated-non-effect" }>; baseGraph: NerveGraph; fixedGraph: NerveGraph; patchSha256: string }, key: Uint8Array): void {
  expected = { ...expected, fixedGraph: correspondingProofGraph(expected.baseGraph, expected.fixedGraph, expected.obligation), baseGraph: nerveProofGraphForObligation(expected.baseGraph, expected.obligation) };
  requireKey(key);
  const { hmacSha256, ...unsigned } = proof;
  if (proof.schemaVersion !== 1 || proof.issuer !== "resolve-nerve-non-effect@1" || proof.obligationId !== expected.obligation.id
    || proof.obligationSha256 !== sha(canonical(expected.obligation)) || proof.baseGraphSha256 !== nerveGraphDigest(expected.baseGraph)
    || proof.fixedGraphSha256 !== nerveGraphDigest(expected.fixedGraph) || proof.fixedSourceRevision !== expected.fixedGraph.sourceCoordinate.revision
    || proof.patchSha256 !== expected.patchSha256 || proof.bindingSha256 !== sha(canonical(expected.binding)) || proof.reviewBindingSha256 !== sha(canonical(proof.review))
    || proof.premise !== "target-absent-from-fixed-impact" || expected.fixedGraph.impactedNodeIds.includes(expected.obligation.targetNodeId) || !closed(expected.baseGraph) || !closed(expected.fixedGraph)
    || !proof.nonce.trim() || !Number.isFinite(Date.parse(proof.issuedAt)) || !digest(hmacSha256) || !safeEqual(hmacSha256, sign(unsigned, key))) {
    throw new Error("Nerve non-effect proof is malformed, unauthenticated, stale, or bound to different graph/patch coordinates.");
  }
  const requiredReviewPaths = new Set([...expected.binding.reviewPaths, ...expected.obligation.targetEvidencePaths].map(clean)), reviewed = new Set(proof.review.paths.map(clean));
  if (!proof.review.reviewer.trim() || proof.review.disposition !== "covered" || proof.review.invariant !== expected.binding.invariant || [...requiredReviewPaths].some((path) => !reviewed.has(path))) throw new Error("Nerve non-effect proof review is not bound to the predeclared invariant and target paths.");
}

/** Return obligation IDs with no typed authenticated post-fix execution. The
 * caller must first authenticate/reconstruct the supplied executable proof;
 * commandIds is therefore the proof's exact `after` binding, not an arbitrary
 * result list. */
export function orphanNerveProofObligations(input: { graph: NerveGraph; fixedGraph?: NerveGraph; fixedProofPlan?: NerveFixedProofPlan | null; patchSha256?: string; obligations: NerveProofObligation[]; bindings: NerveProofBinding[]; commands: CommandEvidence[]; authenticatedAfterCommandIds: readonly string[]; targetExecution: { receipts: NerveTargetExecutionReceipt[]; key: Uint8Array }; compositionExecutionReceipts?: NerveCompositionExecutionReceipt[]; finalTreeDigest?: string; nonEffect?: { proofs: NerveNonEffectProof[]; baseGraph: NerveGraph; fixedGraph: NerveGraph; patchSha256: string; key: Uint8Array } }): string[] {
  const introduced = input.fixedGraph ? deriveNerveProofTransition(input.graph, input.fixedGraph).introduced : [];
  let prepared: NerveProofObligation[] = [];
  let invalidFixedPlan = false;
  if (input.fixedGraph && (introduced.length || input.fixedProofPlan)) {
    try { prepared = validateNerveFixedProofPlan({ baseGraph: input.graph, fixedGraph: input.fixedGraph, patchSha256: input.patchSha256 ?? "", ...(input.fixedProofPlan ? { plan: input.fixedProofPlan } : {}), key: input.targetExecution.key }); }
    catch { invalidFixedPlan = true; }
  }
  const base = orphanPreparedNerveProofObligations(input);
  if (invalidFixedPlan) return [...new Set([...base, ...introduced.map(({ id }) => id), ...(input.fixedProofPlan?.bindings.map(({ obligationId }) => obligationId) ?? [])])].sort();
  if (!input.fixedProofPlan || !prepared.length) return base;
  const additions = orphanPreparedNerveProofObligations({ ...input, graph: input.fixedProofPlan.graph, obligations: prepared, bindings: input.fixedProofPlan.bindings });
  // Evidence for an introduced target cannot be borrowed from a base target.
  const executionReceipts = [...input.targetExecution.receipts, ...(input.compositionExecutionReceipts ?? [])];
  const baseCommands = new Set(executionReceipts.filter(receipt => input.obligations.some(({ id }) => id === receipt.obligationId)).map(({ commandId }) => commandId));
  const reused = executionReceipts.filter(receipt => prepared.some(({ id }) => id === receipt.obligationId) && baseCommands.has(receipt.commandId)).map(({ obligationId }) => obligationId);
  return [...new Set([...base, ...additions, ...reused])].sort();
}

function orphanPreparedNerveProofObligations(input: Parameters<typeof orphanNerveProofObligations>[0]): string[] {
  const after = new Set(input.authenticatedAfterCommandIds), byObligation = new Map<string, NerveProofBinding[]>();
  for (const binding of input.bindings) byObligation.set(binding.obligationId, [...(byObligation.get(binding.obligationId) ?? []), binding]);
  const semanticCounts = new Map<string, number>();
  for (const binding of input.bindings) if (binding.mode === "semantic-execution") {
    const key = sha(canonical(binding.fixedOracle.semantic)); semanticCounts.set(key, (semanticCounts.get(key) ?? 0) + 1);
  }
  return input.obligations.filter((item) => {
    const candidates = byObligation.get(item.id) ?? [];
    if (candidates.length !== 1) return true;
    const binding = candidates[0]!;
    if (binding.mode === "authenticated-non-effect") {
      const context = input.nonEffect;
      if (!context) return true;
      const proofs = context.proofs.filter(({ obligationId }) => obligationId === item.id);
      if (proofs.length !== 1) return true;
      try { verifyNerveNonEffectProof(proofs[0]!, { obligation: item, binding, baseGraph: context.baseGraph, fixedGraph: context.fixedGraph, patchSha256: context.patchSha256 }, context.key); return false; }
      catch { return true; }
    }
    // Composition target receipts remain distinct from single-export evidence.
    // Missing support/receipts cannot fall through into source-path matching.
    if (binding.mode === "composition-execution") {
      if (!input.fixedGraph || !input.patchSha256) return true;
      return !input.commands.some(command => {
        if (!after.has(command.id) || input.finalTreeDigest && command.treeBefore !== input.finalTreeDigest) return false;
        const receipts = (input.compositionExecutionReceipts ?? []).filter(receipt => receipt.obligationId === item.id && receipt.commandId === command.id);
        if (receipts.length !== 1) return false;
        try { verifyNerveCompositionExecutionReceipt(receipts[0]!, { baseGraph: input.graph, fixedGraph: input.fixedGraph!, obligation: item, binding, command, patchSha256: input.patchSha256!, key: input.targetExecution.key }); return true; }
        catch { return false; }
      });
    }
    const semanticPaths = new Set(binding.fixedOracle.semantic.contract.evidencePaths.map(clean)), targetPaths = new Set(item.targetEvidencePaths.map(clean));
    if (binding.targetNodeId !== item.targetNodeId || semanticCounts.get(sha(canonical(binding.fixedOracle.semantic))) !== 1 || (!targetPaths.has(clean(binding.boundaryPath)) && item.targetKind !== "symbol") || semanticPaths.size === 0 || [...semanticPaths].some((path) => !targetPaths.has(path))) return true;
    return !input.commands.some((command) => {
    if (!after.has(command.id) || command.id === binding.templateCommandId || !command.boundaryProvenance || command.exitCode !== 0 || command.treeBefore !== command.treeAfter) return false;
    if (input.finalTreeDigest && command.treeBefore !== input.finalTreeDigest) return false;
    if (!(clean(command.boundaryProvenance.boundaryPath) === clean(binding.boundaryPath)
      && command.boundaryProvenance.exportName === binding.exportName
      && command.boundaryProvenance.argumentsJson === binding.argumentsJson
      && evaluateOracle(command, binding.fixedOracle))) return false;
    const receipts = input.targetExecution.receipts.filter(({ obligationId, commandId }) => obligationId === item.id && commandId === command.id);
    if (receipts.length !== 1) return false;
    try { verifyNerveTargetExecutionReceipt(receipts[0]!, { graph: input.graph, ...(input.fixedGraph ? { fixedGraph: input.fixedGraph } : {}), ...(input.patchSha256 ? { patchSha256: input.patchSha256 } : {}), obligation: item, binding, command }, input.targetExecution.key); return true; }
    catch { return false; }
    });
  }).map(({ id }) => id).sort();
}

function targetOracle(semantic: SemanticOracle, obligation: NerveProofObligation): SemanticOracle {
  if (semantic.contract.statement.includes(`obligation ${obligation.id}.`)) return structuredClone(semantic);
  return { ...structuredClone(semantic), contract: { statement: `${semantic.contract.statement} Exact Nerve target: ${obligation.targetNodeId} (${obligation.targetName}); obligation ${obligation.id}.`, evidencePaths: [...obligation.targetEvidencePaths] } };
}

function sourceTargetMatches(graph: NerveGraph, obligation: NerveProofObligation, command: CommandEvidence, key?: Uint8Array, semantic?: SemanticOracle): boolean {
  return Boolean(exactSourceCut(graph, obligation, command, key, graph, semantic));
}

/** Select a committed view, never search a same-named node in another query.
 * The obligation identity and the final admission bind the containing graph. */
export function nerveProofGraphForObligation(graph: NerveGraph, obligation: NerveProofObligation): NerveGraph {
  if (graph.graphId === obligation.graphId) return graph;
  if (graph.invariantDomain?.graphId === obligation.graphId) return graph.invariantDomain;
  throw new Error("Nerve obligation does not belong to a committed proof graph view.");
}

function correspondingProofGraph(base: NerveGraph, fixed: NerveGraph, obligation: NerveProofObligation): NerveGraph {
  const baseView = nerveProofGraphForObligation(base, obligation);
  const fixedView = baseView === base ? fixed : fixed.invariantDomain;
  if (!fixedView || canonical(baseView.query ?? null) !== canonical(fixedView.query ?? null)) throw new Error("Nerve proof query scope changed; a causal view cannot replace a state-invariant view.");
  return fixedView;
}

function deriveSourceAxes(source: CoverageSource, output: CoverageAxisCandidate[]): void {
  const path = clean(source.path), body = source.body;
  if (/\.(?:json|jsonc)$/iu.test(path)) deriveJsonAxes(path, body, output);
  const typedSource = /\.(?:ts|tsx|mts|cts)$/iu.test(path);
  for (const match of typedSource ? body.matchAll(/\btype\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/gu) : []) {
    const parsed = closedTypeValues(match[2]!);
    addAxis(output, { source: "type", domain: `type:${match[1]}`, description: `Declared type '${match[1]}'.`, paths: [path], values: parsed.values, enumeration: parsed.closed ? "finite" : "open", closureBasis: parsed.closed ? "Every union constituent is an explicitly supported closed literal or boolean domain." : "At least one union constituent is not an explicitly supported finite literal domain." });
  }
  for (const match of typedSource ? body.matchAll(/\benum\s+([A-Za-z_$][\w$]*)\s*\{([^}]*)\}/gu) : []) {
    const members = match[2]!.split(",").map((item) => item.trim()).filter(Boolean), values: string[] = [];
    let closed = members.length > 0;
    for (const member of members) {
      const parsed = /^([A-Za-z_$][\w$]*)(?:\s*=\s*(["'][^"']*["']|-?\d+(?:\.\d+)?))?$/u.exec(member);
      if (!parsed?.[2]) { closed = false; continue; }
      values.push(literalValue(parsed[2])!);
    }
    addAxis(output, { source: "type", domain: `type:${match[1]}`, description: `Declared enum '${match[1]}'.`, paths: [path], values, enumeration: closed ? "finite" : "open", closureBasis: closed ? "Every enum member has an explicit supported literal value." : "An implicit, computed, or unsupported enum member leaves the extracted domain open." });
  }
  for (const match of typedSource ? body.matchAll(/\b([A-Za-z_$][\w$]*)(\?)?\s*:\s*([^;,\n}]+)/gu) : []) {
    const optional = Boolean(match[2]), expression = match[3]!.trim(), parsed = closedTypeValues(expression);
    const openPrimitive = /^(?:string|number|bigint)(?:\s*\||$)/u.test(expression);
    if (!parsed.closed && !openPrimitive && !/[|]/u.test(expression) && !/\b(?:boolean|null|undefined)\b/u.test(expression)) continue;
    const values = parsed.closed ? [...(optional ? ["missing"] : []), ...parsed.values] : ["missing", "boundary", "typical"];
    addAxis(output, { source: "type", domain: `type-field:${match[1]}`, description: `Typed field '${match[1]}${optional ? "?" : ""}: ${expression}'.`, paths: [path], values, enumeration: parsed.closed ? "finite" : "open", closureBasis: parsed.closed ? `Every field union constituent${optional ? " plus optional absence" : ""} is a closed declared value.` : `The '${expression}' domain is not finite; representative fixtures cannot close it.` });
  }
  for (const match of body.matchAll(/\bprocess\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[['"]([^'"]+)['"]\])/gu)) {
    const name = match[1] ?? match[2]!;
    addAxis(output, { source: "configuration", domain: `config:${name}`, description: `Environment configuration '${name}'.`, paths: [path], values: ["missing", "empty", "present"], enumeration: "open", closureBasis: "Observed environment fixtures do not enumerate the arbitrary string domain or deployment combinations." });
  }
}

function deriveJsonAxes(path: string, body: string, output: CoverageAxisCandidate[]): void {
  let value: unknown;
  try { value = JSON.parse(body); } catch { return; }
  const visit = (item: unknown, pointer: string, optional = false): void => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const record = item as Record<string, unknown>;
    if (Array.isArray(record.enum) && record.enum.length >= 1 && record.enum.every(primitive)) {
      addAxis(output, { source: "schema", domain: `schema:${pointer || "/"}`, description: `JSON Schema enum at '${pointer || "/"}'.`, paths: [path], values: [...record.enum.map(String), ...(optional ? ["missing"] : [])], enumeration: "finite", closureBasis: "The schema declares this exact finite enum, including optional absence when applicable." });
    } else if (record.type === "boolean") {
      addAxis(output, { source: "schema", domain: `schema:${pointer || "/"}`, description: `JSON Schema boolean at '${pointer || "/"}'.`, paths: [path], values: [...(optional ? ["missing"] : []), "false", "true"], enumeration: "finite", closureBasis: "Boolean and declared optional absence form a closed domain." });
    } else if (Array.isArray(record.type)) {
      const types = record.type.map(String), closedTypes = types.every((type) => ["boolean", "null"].includes(type));
      addAxis(output, { source: "schema", domain: `schema:${pointer || "/"}`, description: `JSON Schema union at '${pointer || "/"}'.`, paths: [path], values: [...(optional ? ["missing"] : []), ...types.flatMap((type) => type === "boolean" ? ["false", "true"] : type === "null" ? ["null"] : [type])], enumeration: closedTypes ? "finite" : "open", closureBasis: closedTypes ? "The schema union contains only closed primitive domains." : "A union containing string or numeric domains is not finitely enumerated." });
    } else if (["string", "number", "integer"].includes(String(record.type))) {
      addAxis(output, { source: "schema", domain: `schema:${pointer || "/"}`, description: `Open JSON Schema ${String(record.type)} at '${pointer || "/"}'.`, paths: [path], values: ["missing", "boundary", "valid"], enumeration: "open", closureBasis: `Schema type '${String(record.type)}' does not enumerate its whole value domain.` });
    }
    const required = new Set(Array.isArray(record.required) ? record.required.filter((key): key is string => typeof key === "string") : []);
    for (const [key, child] of Object.entries(record)) {
      if (["enum", "required", "type"].includes(key)) continue;
      if (key === "properties" && record.properties && typeof record.properties === "object" && !Array.isArray(record.properties)) {
        for (const [property, schema] of Object.entries(record.properties as Record<string, unknown>)) visit(schema, `${pointer}/properties/${escapePointer(property)}`, !required.has(property));
      } else visit(child, `${pointer}/${escapePointer(key)}`, optional);
    }
  };
  visit(value, "");
  // A concrete config object is an exact fixture, never a whole-domain proof.
  if (value && typeof value === "object" && !Array.isArray(value) && !looksLikeSchema(value as Record<string, unknown>)) {
    for (const key of Object.keys(value as Record<string, unknown>).sort()) addAxis(output, {
      source: "configuration", domain: `config:${key}`, description: `Concrete configuration key '${key}'.`, paths: [path], values: ["missing", "configured"], enumeration: "open",
      closureBasis: "One exact configuration fixture cannot prove every allowed deployment value or key combination.",
    });
  }
}

type DownstreamCut = Omit<NerveGraph["cuts"][number], "direction"> & { direction: "downstream" };

/** Enumerate the resource frontier linearly: one deterministic shortest
 * witness prefix for every reachable incoming target edge. This retains every
 * parallel causal entry into the resource without enumerating the exponential
 * set of all root-to-target paths. */
interface ResourceWitnessIndex {
  nodes: Map<string, NerveGraph["nodes"][number]>;
  edges: Map<string, NerveGraph["edges"][number]>;
  roots: string[];
  outgoing: Map<string, NerveGraph["edges"]>;
  incoming: Map<string, NerveGraph["edges"]>;
  evidencePaths: Map<string, string[]>;
}
/** Request-local immutable graph indexes. Target-excluded traversal remains
 * independent for every resource; only identical lookup work is shared. */
function createResourceWitnessIndex(graph: NerveGraph): ResourceWitnessIndex {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const edges = new Map(graph.edges.map(edge => [edge.id, edge]));
  const outgoing = new Map<string, NerveGraph["edges"]>(), incoming = new Map<string, NerveGraph["edges"]>();
  for (const edge of graph.edges) {
    const out = outgoing.get(edge.from) ?? []; out.push(edge); outgoing.set(edge.from, out);
    const inc = incoming.get(edge.to) ?? []; inc.push(edge); incoming.set(edge.to, inc);
  }
  for (const list of [...outgoing.values(), ...incoming.values()]) list.sort((left, right) => left.id.localeCompare(right.id));
  return { nodes, edges, outgoing, incoming, roots: [...new Set((graph.priorityRootNodeIds.length ? graph.priorityRootNodeIds : graph.rootNodeIds).filter(id => nodes.has(id)))].sort(), evidencePaths: new Map() };
}
function resourceWitnessCuts(graph: NerveGraph, target: NerveGraph["nodes"][number], primary: NerveGraph["cuts"][number], index = createResourceWitnessIndex(graph)): Array<{ cut: DownstreamCut; terminalEdgeId: string }> {
  const roots = index.roots.filter(id => id !== target.id);
  const predecessor = new Map<string, NerveGraph["edges"][number] | null>(roots.map((id) => [id, null]));
  const queue = [...roots];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    for (const edge of index.outgoing.get(queue[cursor]!) ?? []) {
      if (edge.from === target.id || edge.to === target.id || !index.nodes.has(edge.to) || predecessor.has(edge.to)) continue;
      predecessor.set(edge.to, edge);
      queue.push(edge.to);
    }
  }
  const incoming = (index.incoming.get(target.id) ?? []).filter((edge) => edge.from !== target.id && predecessor.has(edge.from)).sort((left, right) => left.id.localeCompare(right.id));
  const primaryTerminal = [...primary.edgeIds].reverse().map((id) => index.edges.get(id)).find((edge) => edge?.to === target.id);
  if (primaryTerminal && !incoming.some(({ id }) => id === primaryTerminal.id)) incoming.push(primaryTerminal);
  return incoming.sort((left, right) => left.id.localeCompare(right.id)).map((terminal) => {
    const prefixEdges: NerveGraph["edges"] = [];
    let cursor = terminal.from;
    const seen = new Set<string>();
    while (predecessor.get(cursor)) {
      if (seen.has(cursor)) throw new Error(`Resource witness predecessor cycle reached '${cursor}'.`);
      seen.add(cursor);
      const edge = predecessor.get(cursor)!;
      prefixEdges.unshift(edge);
      cursor = edge.from;
    }
    const edges = [...prefixEdges, terminal];
    const pathNodeIds = [cursor, ...edges.map(({ to }) => to)];
    const paths = [...new Set([
      ...pathNodeIds.flatMap((id) => index.nodes.get(id)?.evidencePaths ?? []),
      ...edges.flatMap(edge => {
        let paths = index.evidencePaths.get(edge.id);
        if (!paths) { paths = nerveEdgeEvidencePaths(edge); index.evidencePaths.set(edge.id, paths); }
        return paths;
      }),
    ].map(clean))].sort();
    return { terminalEdgeId: terminal.id, cut: { targetNodeId: target.id, direction: "downstream", nodeIds: [...new Set(pathNodeIds)].sort(), edgeIds: edges.map(({ id }) => id).sort(), evidencePaths: paths } };
  });
}

/** Final resource receipts must preserve the exact frozen witness and the
 * complete set of causal entries into the same target. A removed, substituted,
 * or newly introduced parallel path therefore cannot be hidden behind a
 * successful execution on another path. */
export function assertNerveResourceObligationTransition(baseGraph: NerveGraph, fixedGraph: NerveGraph, obligation: NerveProofObligation): void {
  fixedGraph = correspondingProofGraph(baseGraph, fixedGraph, obligation);
  baseGraph = nerveProofGraphForObligation(baseGraph, obligation);
  const expected = deriveNerveProofObligations(baseGraph).find(({ id }) => id === obligation.id);
  const baseTarget = baseGraph.nodes.find(({ id }) => id === obligation.targetNodeId), fixedTarget = fixedGraph.nodes.find(({ id }) => id === obligation.targetNodeId);
  if (!expected || canonical(expected) !== canonical(obligation) || !baseTarget || !fixedTarget || !resourceKinds.has(baseTarget.kind) || !obligation.resourcePathTerminalEdgeId) throw new Error("Resource proof obligation is not an exact derived resource witness.");
  const witnessEdges = obligation.edgeIds.map((id) => baseGraph.edges.find((edge) => edge.id === id));
  const witnessNodes = obligation.nodeIds.map((id) => baseGraph.nodes.find((node) => node.id === id));
  if (witnessEdges.some((edge) => !edge) || witnessNodes.some((node) => !node)
    || canonical(nerveLogicalNodeCoordinate(fixedTarget)) !== canonical(nerveLogicalNodeCoordinate(baseTarget))
    || !edgesPreserved(witnessEdges as NerveGraph["edges"], fixedGraph)
    || !(witnessNodes as NerveGraph["nodes"]).every((node) => canonical(fixedGraph.nodes.find(({ id }) => id === node.id)) === canonical(node))) {
    throw new Error("Resource proof target or frozen causal witness changed or disappeared in the fixed graph.");
  }
  const baseFrontier = resourceTargetFrontier(baseGraph, baseTarget), fixedFrontier = resourceTargetFrontier(fixedGraph, fixedTarget);
  if (canonical(baseFrontier) !== canonical(fixedFrontier)) throw new Error("Resource proof parallel target-edge frontier changed in the fixed graph.");
}

function resourceTargetFrontier(graph: NerveGraph, target: NerveGraph["nodes"][number]): NerveGraph["edges"] {
  const primary = graph.cuts.find((cut) => cut.direction === "downstream" && cut.targetNodeId === target.id)
    ?? { targetNodeId: target.id, direction: "downstream" as const, nodeIds: [target.id], edgeIds: [], evidencePaths: target.evidencePaths };
  const ids = new Set(resourceWitnessCuts(graph, target, primary).map(({ terminalEdgeId }) => terminalEdgeId));
  return graph.edges.filter(({ id }) => ids.has(id)).sort((left, right) => left.id.localeCompare(right.id)).map((edge) => structuredClone(edge));
}

function obligation(graph: NerveGraph, target: NerveGraph["nodes"][number], cut: NerveGraph["cuts"][number], resourcePathTerminalEdgeId?: string): NerveProofObligation {
  const stable = { sourceRevision: graph.sourceCoordinate.revision, targetNodeId: target.id, direction: cut.direction === "upstream" ? "upstream" as const : "downstream" as const, ...(graph.query?.kind === "state-domain" ? { scope: "state-invariant" as const } : {}), nodeIds: [...cut.nodeIds].sort(), edgeIds: [...cut.edgeIds].sort(), evidencePaths: [...new Set(cut.evidencePaths.map(clean))].sort(), targetEvidencePaths: [...new Set(target.evidencePaths.map(clean))].sort(), ...(resourcePathTerminalEdgeId ? { resourcePathTerminalEdgeId } : {}) };
  const observationDigest = boundedObservationDigest(graph, stable);
  return { id: `NPO-${sha(canonical(stable)).slice(0, 20).toUpperCase()}`, ...(observationDigest ? { observationDigest } : {}), graphId: graph.graphId, targetKind: target.kind, targetName: target.name, ...stable };
}

/** Preserve the complete witness topology and every non-observation identity.
 * A new callable, edge, resource, build or source revision remains new work. */
function boundedObservationDigest(graph: NerveGraph, item: Pick<NerveProofObligation, "sourceRevision" | "targetNodeId" | "direction" | "scope" | "nodeIds" | "edgeIds" | "evidencePaths" | "targetEvidencePaths" | "resourcePathTerminalEdgeId">): string | undefined {
  if (item.scope || item.resourcePathTerminalEdgeId) return undefined;
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const target = nodes.get(item.targetNodeId);
  if (target?.kind !== "symbol" || !target.observationTargetDigest) return undefined;
  const coordinate = (id: string): string => {
    const node = nodes.get(id);
    if (!node) throw Error("Observation obligation lacks its witness node.");
    return node.observationTargetDigest ?? id;
  };
  const witnesses = item.nodeIds.map(id => {
    const { id: _id, observationTargetDigest: _digest, ...node } = nodes.get(id)!;
    return { coordinate: coordinate(id), ...node };
  }).sort((a, b) => canonical(a).localeCompare(canonical(b)));
  const edges = item.edgeIds.map(id => {
    const edge = graph.edges.find(candidate => candidate.id === id);
    if (!edge) throw Error("Observation obligation lacks its witness edge.");
    const { id: _id, from, to, ...rest } = edge;
    return { ...rest, from: coordinate(from), to: coordinate(to) };
  }).sort((a, b) => canonical(a).localeCompare(canonical(b)));
  return `sha256:${sha(canonical({ sourceRevision: item.sourceRevision, target: coordinate(item.targetNodeId), direction: item.direction, evidencePaths: item.evidencePaths, targetEvidencePaths: item.targetEvidencePaths, witnesses, edges }))}`;
}

function addAxis(output: CoverageAxisCandidate[], raw: Omit<CoverageAxisCandidate, "id">): void {
  const normalized = { ...raw, paths: [...new Set(raw.paths.map(clean))].sort(), values: [...new Set(raw.values.map(String))].sort() };
  output.push({ id: `CAX-${sha(canonical(normalized)).slice(0, 20).toUpperCase()}`, ...normalized });
}
function domainTokens(domain: string): string[] { return domain.split(/[^a-z0-9]+/iu).map(normalize).filter((token) => token.length >= 3 && ![
  "type", "field", "schema", "config", "topology", "boundary", "lifetime", "workflow", "states", "transitions", "transition", "interruptions",
  // These names are ubiquitous plumbing words. Treating them as semantic
  // identity promoted unrelated declarations (for example `client`) merely
  // because a boundary description said "client switch".
  "client", "data", "input", "output", "result", "response", "request", "options", "props", "state", "value", "kind", "name",
].includes(token)); }
function semanticToken(value: string, token: string): boolean { return new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(token)}(?:[^a-z0-9]|$)`, "iu").test(value); }
function normalize(value: string): string { return value.trim().toLowerCase(); }
function primitive(value: unknown): value is string | number | boolean | null { return value === null || ["string", "number", "boolean"].includes(typeof value); }
function looksLikeSchema(value: Record<string, unknown>): boolean { return "$schema" in value || "type" in value || "properties" in value || "definitions" in value || "$defs" in value; }
function escapePointer(value: string): string { return value.replace(/~/gu, "~0").replace(/\//gu, "~1"); }
function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"); }
const mandatoryKinds = new Set<NerveNodeKind>(["process", "service", "filesystem", "dns", "ipc", "database", "cache", "queue", "endpoint", "schema", "external-system", "clock", "entropy", "synchronization"]);
const resourceKinds = new Set<NerveNodeKind>(["database", "cache", "queue", "endpoint", "external-system"]);
function targetAdjacentEdges(graph: NerveGraph, obligation: NerveProofObligation): string[] { return obligation.edgeIds.filter((id) => graph.edges.some((edge) => edge.id === id && (edge.from === obligation.targetNodeId || edge.to === obligation.targetNodeId))).sort(); }
function targetAdjacentEdgeCoordinates(graph: NerveGraph, obligation: NerveProofObligation): NerveGraph["edges"] {
  const ids = new Set(targetAdjacentEdges(graph, obligation));
  return graph.edges.filter(({ id }) => ids.has(id)).sort((left, right) => left.id.localeCompare(right.id)).map((edge) => structuredClone(edge));
}
function logicalTargetName(name: string, authority: string): string { return name.startsWith(`${authority}|`) ? name.slice(authority.length + 1) : name; }
function runtimeTopologyTargets(topology: RuntimeTopologyReceipt, graph: NerveGraph, obligation: NerveProofObligation, commandId: string): boolean {
  const node = graph.nodes.find(({ id }) => id === obligation.targetNodeId), expected = targetAdjacentEdgeCoordinates(graph, obligation);
  if (!node || !expected.length) return false;
  const targets = topology.entities.filter((entity) => runtimeEntityMatchesNode(entity, node, graph));
  if (targets.length !== 1) return false;
  const target = targets[0]!, eventId = `command:${commandId}`;
  const observed = topology.edges.filter((edge) => (edge.from === target.id || edge.to === target.id) && edge.eventIds.includes(eventId));
  if (observed.length !== expected.length) return false;
  const used = new Set<string>();
  for (const edge of expected) {
    const targetIsFrom = edge.from === node.id, otherNode = graph.nodes.find(({ id }) => id === (targetIsFrom ? edge.to : edge.from));
    if (!otherNode) return false;
    const matches = observed.filter((candidate) => !used.has(candidate.id) && candidate.kind === edge.kind
      && (targetIsFrom ? candidate.from === target.id : candidate.to === target.id)
      && topology.entities.some((entity) => entity.id === (targetIsFrom ? candidate.to : candidate.from) && runtimeEntityMatchesNode(entity, otherNode, graph))
      && edge.evidence === "runtime-trace" && candidate.sourceEvidence.length === 1
      && runtimeSourceEvidenceMatchesGraph(candidate.sourceEvidence[0]!, edge.evidencePath, graph));
    if (matches.length !== 1) return false;
    used.add(matches[0]!.id);
  }
  return used.size === observed.length;
}
function runtimeEntityMatchesNode(entity: RuntimeTopologyReceipt["entities"][number], node: NerveGraph["nodes"][number], graph: NerveGraph): boolean {
  return entity.kind === node.kind && entity.name === logicalTargetName(node.name, node.authority ?? "") && entity.authority === node.authority
    && node.evidencePaths.some((path) => entity.sourceEvidence.some((evidence) => runtimeSourceEvidenceMatchesGraph(evidence, path, graph)));
}
function runtimeSourceEvidenceMatchesGraph(evidence: RuntimeTopologyReceipt["entities"][number]["sourceEvidence"][number], path: string, graph: NerveGraph): boolean {
  const receipt = graph.fileReceipts.find((candidate) => clean(candidate.path) === clean(path));
  return clean(evidence.path) === clean(path) && Boolean(receipt?.sha256) && receipt!.sha256 === evidence.sourceSha256;
}
export function nerveLogicalNodeCoordinate(node: NerveGraph["nodes"][number]): unknown {
  const { id: _id, location, ...coordinate } = node;
  // Line spans are version coordinates, not logical identity. A valid patch
  // routinely moves an unchanged export by inserting or deleting lines. Keep
  // path/symbol/export identity stable across the base/fixed graphs while the
  // graph and command tree digests continue to bind the exact two versions.
  return {
    ...coordinate,
    ...(location ? { location: {
      path: location.path,
      symbol: location.symbol,
      ...(location.exportedName !== undefined ? { exportedName: location.exportedName } : {}),
    } } : {}),
  };
}
function edgesPreserved(edges: readonly NerveGraph["edges"][number][], fixedGraph: NerveGraph): boolean {
  // Sites are versioned evidence: an insertion may move every line without
  // changing the edge. Retain use kind, multiplicity and lexical grouping in
  // the logical comparison; both full graphs still bind the exact positions.
  return edges.every((edge) => {
    const fixed = fixedGraph.edges.find(({ id }) => id === edge.id);
    return fixed && canonical(logicalEdgeCoordinate(fixed)) === canonical(logicalEdgeCoordinate(edge));
  });
}
function logicalEdgeCoordinate(edge: NerveGraph["edges"][number]): unknown {
    const { referenceSites, ...rest } = edge;
    if (!referenceSites) return rest;
    const scopes = new Map<string, number>();
    return { ...rest, referenceSites: referenceSites.map(({ use, enclosingCallable }) => {
      if (!enclosingCallable) return { use, scope: null };
      const key = `${enclosingCallable.line}:${enclosingCallable.column}`;
      if (!scopes.has(key)) scopes.set(key, scopes.size);
      return { use, scope: scopes.get(key)! };
    }) };
}
interface SourceCut { symbol: NerveGraph["nodes"][number]; cutEdges: NerveGraph["edges"]; referenceEdges: NerveGraph["edges"]; sourceExecutionSha256?: string }

function exactSourceCut(graph: NerveGraph, obligation: NerveProofObligation, command: CommandEvidence, key?: Uint8Array, observedGraph: NerveGraph = graph, semantic?: SemanticOracle): SourceCut | null {
  const direct = directSourceCut(graph, obligation, command);
  if (direct) return direct;
  const returned = observedReturnSourceCut(graph, obligation, command, key, observedGraph, semantic);
  if (returned) return returned;
  if (!key || !command.sourceExecution || !command.boundaryProvenance) return null;
  const target = graph.nodes.find(node => node.id === obligation.targetNodeId);
  if (target?.kind !== "symbol" || observedGraph.sourceCoordinate.revision !== command.treeBefore) return null;
  try {
    const execution = verifySourceExecutionReceipt(command, key);
    const observed = (node: NerveGraph["nodes"][number]): boolean => {
      const current = observedGraph.nodes.find(candidate => candidate.id === node.id), location = current?.location;
      if (!location || canonical(nerveLogicalNodeCoordinate(current!)) !== canonical(nerveLogicalNodeCoordinate(node))) return false;
      const file = observedGraph.fileReceipts.find(item => clean(item.path) === clean(location.path));
      return execution.functions.some(item => item.path === location.path && item.sourceSha256 === file?.sha256
        && item.symbol === location.symbol && item.startLine === location.startLine && item.endLine === location.endLine && item.count > 0);
    };
    if (!observed(target)) return null;
    const candidates = graph.nodes.filter(node => node.kind === "symbol" && node.location?.path === clean(command.boundaryProvenance!.boundaryPath)
      && node.location.exportedName === command.boundaryProvenance!.exportName && observed(node));
    if (candidates.length !== 1) return null;
    const symbol = candidates[0]!, cutIds = new Set(obligation.edgeIds);
    const cutEdges = graph.edges.filter(edge => cutIds.has(edge.id)).sort((a, b) => a.id.localeCompare(b.id));
    if (cutEdges.length !== obligation.edgeIds.length || !cutEdges.some(edge => edge.from === target.id || edge.to === target.id)) return null;
    // These edges document a possible source carrier, NOT a measured call
    // stack or proof that every branch/site fired. The separate receipt proves
    // only that each callable was entered in this exact public invocation.
    const queue: Array<{ node: NerveGraph["nodes"][number]; edges: NerveGraph["edges"] }> = [{ node: target, edges: [] }];
    const seen = new Set([target.id]);
    const references = graph.edges.filter(edge => edge.kind === "references" && edge.referenceSites?.some(site => site.use === "direct-call")).sort((a, b) => a.id.localeCompare(b.id));
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const item = queue[cursor]!;
      if (item.node.id === symbol.id) return { symbol, cutEdges, referenceEdges: item.edges, sourceExecutionSha256: sha(canonical(execution)) };
      for (const edge of references) {
        if (edge.from !== item.node.id || seen.has(edge.to)) continue;
        const next = graph.nodes.find(node => node.id === edge.to && node.kind === "symbol");
        if (!next || !observed(next)) continue;
        if (!execution.returnCarriers.some(carrier => carrier.projection === "identity"
          && carrier.from.path === item.node.location?.path && carrier.from.symbol === item.node.location.symbol
          && carrier.to.path === next.location?.path && carrier.to.symbol === next.location.symbol)) continue;
        seen.add(next.id); queue.push({ node: next, edges: [...item.edges, edge] });
      }
    }
  } catch { return null; }
  return null;
}

/** A measured internal return can bind its own target, not a containing file,
 * resource or transitive value-flow claim. Reference-site callable coordinates
 * distinguish a parser from its resolver even when both share a graph symbol. */
function observedReturnSourceCut(graph: NerveGraph, obligation: NerveProofObligation, command: CommandEvidence, key: Uint8Array | undefined, observedGraph: NerveGraph, semantic?: SemanticOracle): SourceCut | null {
  if (!key || !semantic || !command.sourceReturnAttestation || !command.boundaryProvenance || observedGraph.sourceCoordinate.revision !== command.treeBefore) return null;
  const target = graph.nodes.find(node => node.id === obligation.targetNodeId);
  const current = observedGraph.nodes.find(node => node.id === target?.id);
  if (target?.kind !== "symbol" || !current?.location || canonical(nerveLogicalNodeCoordinate(current)) !== canonical(nerveLogicalNodeCoordinate(target))) return null;
  const location = current.location;
  if (clean(location.path) !== clean(command.boundaryProvenance.boundaryPath)) return null;
  const cutIds = new Set(obligation.edgeIds), cutEdges = graph.edges.filter(edge => cutIds.has(edge.id)).sort((a, b) => a.id.localeCompare(b.id));
  if (cutEdges.length !== obligation.edgeIds.length) return null;
  const referenceEdges = cutEdges.filter(edge => edge.kind === "references" && edge.to === target.id);
  if (!referenceEdges.length) return null;
  try {
    const values = verifySourceReturnValues(command, key);
    const file = observedGraph.fileReceipts.find(item => clean(item.path) === clean(location.path));
    const matches = Object.entries(values).filter(([id, entry]) => entry.path === location.path && entry.sourceSha256 === file?.sha256
      && entry.symbol === location.symbol && hasSourceReturnOracle(semantic, id, entry)
      && referenceEdges.every(edge => observedGraph.edges.find(candidate => candidate.id === edge.id)?.referenceSites?.some(site => site.use === "direct-call"
        && site.enclosingCallable?.line === entry.callable.startLine && site.enclosingCallable.column === entry.callable.startColumn)));
    if (matches.length !== 1) return null;
    return { symbol: target, cutEdges, referenceEdges, sourceExecutionSha256: sha(canonical(command.sourceReturnAttestation)) };
  } catch { return null; }
}

function directSourceCut(graph: NerveGraph, obligation: NerveProofObligation, command: CommandEvidence): SourceCut | null {
  const provenance = command.boundaryProvenance, target = graph.nodes.find(({ id }) => id === obligation.targetNodeId);
  if (!provenance || !target || !["file", "symbol"].includes(target.kind)) return null;
  const boundaryPath = clean(provenance.boundaryPath);
  if (!obligation.targetEvidencePaths.map(clean).includes(boundaryPath)) return null;
  const exportNames = provenance.exportName === "$scenario"
    ? scenarioRootExports(provenance.argumentsJson)
    : [provenance.exportName];
  if (!exportNames.length) return null;
  const cutIds = new Set(obligation.edgeIds), cutEdges = graph.edges.filter(({ id }) => cutIds.has(id)).sort((left, right) => left.id.localeCompare(right.id));
  if (cutEdges.length !== obligation.edgeIds.length) return null;
  const cutNodeIds = new Set(cutEdges.flatMap(({ from, to }) => [from, to]));
  const candidates = graph.nodes.filter((node) => node.kind === "symbol" && clean(node.location?.path ?? "") === boundaryPath
    && exportNames.includes(node.location?.exportedName ?? ""));
  const narrowed = candidates.filter(({ id }) => cutNodeIds.has(id));
  const selected = narrowed.length === 1 ? narrowed : candidates.length === 1 ? candidates : [];
  if (selected.length !== 1) return null;
  const symbol = selected[0]!;
  if (target.kind === "symbol") {
    if (target.id !== symbol.id || !cutEdges.some(({ from, to }) => from === target.id || to === target.id)) return null;
    return { symbol, cutEdges, referenceEdges: cutEdges.filter(({ kind, from, to }) => kind === "references" && (from === symbol.id || to === symbol.id)) };
  }
  if (!(clean(target.name) === boundaryPath || target.evidencePaths.map(clean).includes(boundaryPath))) return null;
  const adjacent = cutEdges.filter(({ from, to }) => from === target.id || to === target.id);
  if (!adjacent.length) return null;
  const references: NerveGraph["edges"] = [];
  for (const edge of adjacent) {
    const targetIsFrom = edge.from === target.id, other = graph.nodes.find(({ id }) => id === (targetIsFrom ? edge.to : edge.from));
    if (!other) return null;
    // A symbol-anchored shortest path can enter the target file through its
    // exact executed symbol (root symbol -> consumer symbol -> consumer file).
    // That is stronger than the conservative file-import envelope, but only
    // when the adjacent symbol is literally the invoked export and the cut
    // also carries its causal reference edge.
    if (other.kind === "symbol") {
      if (other.id !== symbol.id || clean(other.location?.path ?? "") !== boundaryPath) return null;
      const causalReferences = cutEdges.filter((candidate) => candidate.kind === "references" && (candidate.from === symbol.id || candidate.to === symbol.id));
      // The anchored symbol's own containing file has no preceding reference
      // edge; its exact symbol -> file edge is the complete root cut.
      const exactContainingCut = cutEdges.length === 1 && edge.kind === "contained-by" && edge.from === symbol.id && edge.to === target.id;
      if (!causalReferences.length && !exactContainingCut) return null;
      references.push(...causalReferences);
      continue;
    }
    if (other.kind !== "file") return null;
    const matches = graph.edges.filter((candidate) => candidate.kind === "references"
      && (targetIsFrom ? candidate.from === symbol.id : candidate.to === symbol.id)
      && graph.nodes.some((node) => node.id === (targetIsFrom ? candidate.to : candidate.from) && node.kind === "symbol"
        && other.evidencePaths.map(clean).includes(clean(node.location?.path ?? ""))));
    if (matches.length !== 1) return null;
    references.push(matches[0]!);
  }
  return { symbol, cutEdges, referenceEdges: [...new Map(references.map((edge) => [edge.id, edge])).values()].sort((left, right) => left.id.localeCompare(right.id)) };
}
function scenarioRootExports(argumentsJson: string): string[] {
  try {
    const plan = parseInvocationPlan(JSON.parse(argumentsJson)).plan;
    const slots = new Map<string, string>(), exports = new Set<string>();
    for (const step of plan.steps) {
      if (step.op === "construct") {
        const root = step.exportName.split(".")[0]!; slots.set(step.saveAs, root); exports.add(root);
      } else if (step.op === "call-export") exports.add(step.exportName);
      else if (step.op === "call-method") {
        const root = slots.get(step.receiver); if (root) exports.add(`${root}.${step.methodName}`);
      } else if (step.op === "dispose") {
        const root = slots.get(step.receiver); if (root) exports.add(`${root}.${step.methodName}`);
      }
    }
    return [...exports].sort();
  } catch { return []; }
}
function literalValue(value: string): string | null {
  const text = value.trim();
  if (/^["'][^"']*["']$/u.test(text)) return text.slice(1, -1);
  if (/^-?\d+(?:\.\d+)?$/u.test(text) || /^(?:true|false|null|undefined)$/u.test(text)) return text;
  return null;
}
function closedTypeValues(expression: string): { closed: boolean; values: string[] } {
  const parts = expression.split("|").map((part) => part.trim().replace(/^\((.*)\)$/u, "$1").trim()).filter(Boolean), values: string[] = [];
  if (!parts.length) return { closed: false, values };
  for (const part of parts) {
    if (part === "boolean") { values.push("false", "true"); continue; }
    const value = literalValue(part);
    if (value === null) return { closed: false, values };
    values.push(value);
  }
  return { closed: true, values: [...new Set(values)].sort() };
}
const clean = cleanEvidencePath;
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (record(value)) return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function digest(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function closed(graph: NerveGraph): boolean { return graph.certifiable && graph.universe?.status === "closed" && !graph.uncertainties.some(({ blocking }) => blocking); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Nerve non-effect proof key must contain at least 32 bytes."); }
function sign(value: unknown, key: Uint8Array): string { return createHmac("sha256", key).update(canonical(value)).digest("hex"); }
function safeEqual(left: string, right: string): boolean { const a = Buffer.from(left, "hex"), b = Buffer.from(right, "hex"); return a.length === b.length && a.length > 0 && timingSafeEqual(a, b); }
