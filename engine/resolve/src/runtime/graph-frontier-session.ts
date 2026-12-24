import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CommandEvidence } from "../contracts.js";
import type { FailureAtlas, RuntimeExperimentReceipt } from "./types.js";
import { issueNerveGraphReceipt, nerveGraphDigest, verifyNerveGraphIntegrity, verifyNerveGraphReceipt, verifyNerveGraphReceiptAuthentication, type NerveGraph, type NerveGraphReceipt, type NerveTopologyAttestation, type RuntimeTopologyEvidence } from "./nerve-graph.js";
import { verifyExecutionWorldRunReceipt, type ExecutionWorldRunReceipt, type ProcessAccessObservation } from "./execution-world-provider.js";
import { issueRuntimeTopologyDomainAuthority, issueRuntimeTopologyReceipt, verifyRuntimeTopologyReceipt, type RuntimeSourceEvidence, type RuntimeTopologyClosureClaim, type RuntimeTopologyDomainAuthorityReceipt, type RuntimeTopologyDomainAuthorityTrust, type RuntimeTopologyEntity, type RuntimeTopologyReceipt } from "./runtime-topology.js";
import type { CoverageFrontier } from "./coverage-obligations.js";
import { ASYNC_MODULE_BOUNDARY_ENUMERATOR_CONFORMANCE_SHA256, ASYNC_MODULE_BOUNDARY_ENUMERATOR_ID, ASYNC_MODULE_BOUNDARY_ENUMERATOR_IMPLEMENTATION_SHA256, verifyAsyncModuleBoundaryCorrelation, type AsyncModuleBoundaryCorrelationReceiptV1 } from "./async-module-boundary.js";

export const GRAPH_FRONTIER_ISSUER = "resolve-owned-module-world-frontier@1";
export const GRAPH_FRONTIER_COLLECTOR_SHA256 = sha256("resolve-owned-measured-frontier:finite-domain:v2");

export interface GraphFrontierDomainReceipt {
  schemaVersion: 1;
  issuer: "resolve-host-coverage-enumerator@1";
  sourceKey: string;
  graphId: string;
  frontierSha256: string;
  /** Exact static boundary -> influencing axis/open-frontier projection. */
  boundaryAxesSha256: string;
  issuedAt: string;
  expiresAt: string;
  nonce: string;
  hmacSha256: string;
}

/** Authenticate the independently source-derived coverage frontier. The
 * receipt contains no caller-selected axes or values; it binds the exact host
 * enumerator result to this source tree and graph. */
export function issueGraphFrontierDomainReceipt(input: { sourceKey: string; graph: NerveGraph; frontier: CoverageFrontier; key: Uint8Array; issuedAt?: string; expiresAt?: string }): GraphFrontierDomainReceipt {
  requireHostKey(input.key);
  if (input.graph.sourceCoordinate.revision !== input.sourceKey) throw new Error("Coverage enumerator graph belongs to another source revision.");
  const issuedAt = input.issuedAt ?? new Date().toISOString(), expiresAt = input.expiresAt ?? new Date(Date.parse(issuedAt) + 24 * 60 * 60_000).toISOString();
  const unsigned = { schemaVersion: 1 as const, issuer: "resolve-host-coverage-enumerator@1" as const, sourceKey: input.sourceKey, graphId: input.graph.graphId, frontierSha256: sha256(canonical(input.frontier)), boundaryAxesSha256: sha256(canonical(coverageBoundaryProjection(input.graph, input.frontier))), issuedAt, expiresAt, nonce: randomUUID() };
  if (!Number.isFinite(Date.parse(issuedAt)) || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.parse(issuedAt)) throw new Error("Coverage enumerator receipt lifetime is invalid.");
  return { ...unsigned, hmacSha256: signDomain(unsigned, input.key) };
}

export interface GraphFrontierSession {
  /** v2 persists an authenticated commitment to the complete graph and an
   * independently authenticated predecessor coordinate for every runtime
   * receipt. v1 sessions are intentionally not migrated because doing so
   * would ask the current process to endorse unauthenticated historical
   * bytes. */
  schemaVersion: 2;
  sourceKey: string;
  treeDigest: string;
  rootPaths: string[];
  rootAnchors: Array<{ path: string; symbol: string }>;
  assuranceScope: "global" | "bounded-cone";
  graphId: string;
  graph: NerveGraph;
  /** Host authentication for the complete graph body, not merely graphId. */
  graphReceipt: NerveGraphReceipt;
  /** Per-tree operator topology premise, if one was applied to this graph. */
  topologyAttestation?: NerveTopologyAttestation | null;
  /** Append-only authenticated observations for this exact source tree. */
  runtimeReceipts: RuntimeTopologyReceipt[];
  /** Each runtime receipt is independently tied to the authenticated graph on
   * which its static uncertainty/domain was established. */
  runtimeReceiptBindings: GraphFrontierRuntimeReceiptBinding[];
  /** Latest receipt retained for persisted-session and server compatibility. */
  runtimeReceipt: RuntimeTopologyReceipt | null;
  refreshes: Array<{ id: string; graphIdBefore: string; graphIdAfter: string | null; addedUncertaintyIds: string[]; issuedAt: string }>;
}

export interface GraphFrontierRuntimeReceiptBinding {
  schemaVersion: 1;
  sourceKey: string;
  receiptSha256: string;
  predecessorGraphReceipt: NerveGraphReceipt;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export function createGraphFrontierSession(input: { sourceKey: string; treeDigest: string; graph: NerveGraph; rootPaths: string[]; rootAnchors: Array<{ path: string; symbol: string }>; assuranceScope: "global" | "bounded-cone"; key: Uint8Array; topologyAttestation?: NerveTopologyAttestation | null }): GraphFrontierSession {
  if (!input.sourceKey || input.sourceKey !== input.treeDigest || input.graph.sourceCoordinate?.revision !== input.treeDigest) throw new Error("Graph frontier session must use a graph bound to the exact worktree digest as its source key.");
  verifyNerveGraphIntegrity(input.graph);
  const graphReceipt = issueNerveGraphReceipt(input.graph, input.key);
  return { schemaVersion: 2, sourceKey: input.sourceKey, treeDigest: input.treeDigest, rootPaths: [...input.rootPaths].sort(), rootAnchors: [...input.rootAnchors].sort(anchorOrder), assuranceScope: input.assuranceScope, graphId: input.graph.graphId, graph: input.graph, graphReceipt, ...(input.topologyAttestation !== undefined ? { topologyAttestation: input.topologyAttestation } : {}), runtimeReceipts: [], runtimeReceiptBindings: [], runtimeReceipt: null, refreshes: [] };
}

export function verifyGraphFrontierSession(session: GraphFrontierSession, key: Uint8Array, currentTreeDigest?: string): void {
  if (session.schemaVersion !== 2 || session.sourceKey !== session.treeDigest || session.graphId !== session.graph.graphId || session.graph.sourceCoordinate?.revision !== session.treeDigest || currentTreeDigest !== undefined && currentTreeDigest !== session.treeDigest) throw new Error("Graph frontier session is stale for its source tree or graph coordinate.");
  verifyNerveGraphIntegrity(session.graph);
  verifyNerveGraphReceipt(session.graphReceipt, session.graph, key);
  const receipts = sessionRuntimeReceipts(session), bindings = session.runtimeReceiptBindings ?? [];
  if (bindings.length !== receipts.length || new Set(bindings.map(({ receiptSha256 }) => receiptSha256)).size !== bindings.length) throw new Error("Graph frontier runtime receipts lack exact predecessor graph bindings.");
  for (const receipt of receipts) {
    const digest = sha256(canonical(receipt)), matches = bindings.filter(({ receiptSha256 }) => receiptSha256 === digest);
    if (matches.length !== 1) throw new Error(`Graph frontier runtime receipt '${receipt.runId}' lacks one predecessor graph binding.`);
    verifyRuntimeBinding(matches[0]!, session.sourceKey, key);
    const authorityGraphIds = new Set(receipt.domainAuthorities?.map(({ graphId }) => graphId) ?? []);
    if (authorityGraphIds.size && (authorityGraphIds.size !== 1 || !authorityGraphIds.has(matches[0]!.predecessorGraphReceipt.graphId))) throw new Error(`Graph frontier runtime receipt '${receipt.runId}' selected a different predecessor graph than its host binding.`);
  }
}

/**
 * Preserve source-bound host observations as topology presence evidence. The
 * current coverage scanner is not a completeness authority and independently
 * observed semantic/OS ports are not causally correlated, so this collector
 * deliberately issues no closure claims.
 */
export function issueOwnedGraphFrontierReceipt(input: {
  session: GraphFrontierSession;
  graph: NerveGraph;
  currentTreeDigest: string;
  atlas?: FailureAtlas;
  experiments?: RuntimeExperimentReceipt[];
  commands: CommandEvidence[];
  measuredRuns?: GraphFrontierMeasuredRun[];
  coverageAuthority?: { frontier: CoverageFrontier; receipt: GraphFrontierDomainReceipt };
  key: Uint8Array;
  now?: Date;
}): { receipt: RuntimeTopologyReceipt; additionalReceipts: RuntimeTopologyReceipt[]; addedUncertaintyIds: string[] } | null {
  assertCurrent(input.session, input.graph, input.currentTreeDigest);
  verifyGraphFrontierSession(input.session, input.key, input.currentTreeDigest);
  const now = input.now ?? new Date(), trusted = new Set([GRAPH_FRONTIER_ISSUER]);
  const ownReceipts = sessionRuntimeReceipts(input.session).filter(({ issuer }) => issuer === GRAPH_FRONTIER_ISSUER);
  for (const receipt of ownReceipts) verifyRuntimeTopologyReceipt(receipt, { sourceKey: input.session.sourceKey, key: input.key, trustedIssuers: trusted, domainAuthorityTrust: [exactAsyncDomainTrust(input.key)], now });
  const commands = new Map(input.commands.map((command) => [command.id, command]));
  const measuredRuns = measuredRunIndex(input.measuredRuns ?? [], commands, input.key, input.session.treeDigest);
  // The current source scanner is a planning-candidate extractor, not a
  // conformant completeness enumerator. Authenticate its projection so it can
  // be displayed and audited, but never convert it into finite-domain closure.
  // A future production path must supply the independently authenticated
  // nested authority and one-to-one semantic/runtime correlation required by
  // RuntimeTopology before this path may issue closure.
  if (input.coverageAuthority) verifyGraphFrontierDomainReceipt(input.coverageAuthority.receipt, input.session, input.graph, input.coverageAuthority.frontier, input.key, now);
  const promoted = exactAsyncModuleClosures(input.graph, commands, measuredRuns, input.key, now);
  const proofCommandIds = new Set(promoted.correlations.map(item => item.commandId));
  const empty = { authorities: [], correlations: [], claims: [] };
  const groups = promoted.claims.length ? [
    { runs: new Map([...measuredRuns].filter(([id]) => proofCommandIds.has(id))), promoted },
    { runs: new Map([...measuredRuns].filter(([id]) => !proofCommandIds.has(id))), promoted: empty },
  ] : [{ runs: measuredRuns, promoted: empty }];
  const issued: RuntimeTopologyReceipt[] = [];
  for (const { runs, promoted } of groups) {
  const presenceEntities: RuntimeTopologyEntity[] = [], presenceEdges = new Map<string, RuntimeTopologyReceipt["edges"][number]>(), gaps: RuntimeTopologyReceipt["gaps"] = [];
  for (const [commandId, measured] of runs) {
      const command = commands.get(commandId)!, evidencePath = command.boundaryProvenance?.boundaryPath;
      const sourceSha256 = evidencePath ? input.graph.fileReceipts.find(({ path, disposition }) => path === evidencePath && disposition === "analyzed")?.sha256 : undefined;
      if (!evidencePath || !sourceSha256) {
        gaps.push({ kind: "unmapped-runtime-entity", reason: `Measured command '${commandId}' has no exact analyzed source coordinate in the current graph.`, eventIds: [`command:${commandId}`] });
        continue;
      }
      const exactAsyncSemantic = Boolean(command.asyncModuleBoundary && measured.correlation);
      if (exactAsyncSemantic) addCorrelatedSemanticTopology(presenceEntities, presenceEdges, command, evidencePath, { path: evidencePath, sourceSha256 });
      else addMeasuredTopology(presenceEntities, presenceEdges, command, measured.receipt, evidencePath, { path: evidencePath, sourceSha256 });
      gaps.push(...measuredScopeGaps(commandId, measured.receipt, exactAsyncSemantic));
  }
  if (!presenceEntities.length) continue;
  // Prior closure remains in its immutable, independently scoped receipt in
  // runtimeReceipts. Never copy it into a new aggregate with weaker collectors
  // or borrow its authority for unrelated observations. Newly closed domains
  // likewise get a separate receipt from unrelated presence-only measurements.
  const presenceScope = measuredReceiptScope([...runs.values()].map(({ receipt }) => receipt));
  const artifactSha256 = sha256(canonical({ sourceKey: input.session.sourceKey, worlds: [...runs].map(([commandId, { sha256: worldSha256, correlation }]) => ({ commandId, sha256: worldSha256, correlation: correlation ? sha256(canonical(correlation)) : null })).sort((left, right) => left.commandId.localeCompare(right.commandId)), entities: uniqueBy(presenceEntities, ({ id }) => id).map(({ id }) => id), edges: [...presenceEdges.keys()].sort(), gaps, closureClaims: promoted.claims }));
  if (ownReceipts.some(item => item.artifactSha256 === artifactSha256)) continue;
  const receipt = issueRuntimeTopologyReceipt({
    issuer: GRAPH_FRONTIER_ISSUER, sourceKey: input.session.sourceKey, runId: `frontier-${randomUUID()}`,
    collector: { id: "resolve-owned-measured-frontier@2", implementationSha256: GRAPH_FRONTIER_COLLECTOR_SHA256 },
    scope: { fixtureSha256: sha256(canonical([...runs.keys()].sort())), ...presenceScope }, artifactSha256,
    entities: uniqueBy(presenceEntities, ({ id }) => id), edges: [...presenceEdges.values()], gaps,
    ...(promoted.authorities.length ? { domainAuthorities: promoted.authorities, semanticCorrelations: promoted.correlations, closureClaims: promoted.claims } : {}),
    expiresAt: "2099-01-01T00:00:00.000Z",
  }, input.key);
  issued.push(receipt);
  }
  return issued.length ? { receipt: issued[0]!, additionalReceipts: issued.slice(1), addedUncertaintyIds: issued.flatMap(item => item.closureClaims?.map(({ uncertaintyId }) => uncertaintyId) ?? []) } : null;
}

export function advanceGraphFrontierSession(session: GraphFrontierSession, graph: NerveGraph, receipt: RuntimeTopologyReceipt, addedUncertaintyIds: string[], key: Uint8Array): GraphFrontierSession {
  verifyGraphFrontierSession(session, key, session.treeDigest);
  const binding = predecessorBinding(session, receipt, key);
  return { ...session, graphId: graph.graphId, graph, graphReceipt: issueNerveGraphReceipt(graph, key), runtimeReceipts: appendReceipt(sessionRuntimeReceipts(session), receipt), runtimeReceiptBindings: appendRuntimeBinding(session.runtimeReceiptBindings ?? [], binding), runtimeReceipt: receipt, refreshes: [...session.refreshes, { id: randomUUID(), graphIdBefore: session.graphId, graphIdAfter: graph.graphId, addedUncertaintyIds: [...addedUncertaintyIds].sort(), issuedAt: new Date().toISOString() }] };
}

/** A static refinement is not a runtime observation. Preserve authenticated
 * predecessor bindings without inventing a runtime receipt or closure claim. */
export function refineGraphFrontierSession(session: GraphFrontierSession, graph: NerveGraph, key: Uint8Array): GraphFrontierSession {
  verifyGraphFrontierSession(session, key, session.treeDigest);
  if (graph.sourceCoordinate.revision !== session.treeDigest) throw new Error("Static graph refinement cannot carry observations across source revisions.");
  const next = { ...session, graphId: graph.graphId, graph, graphReceipt: issueNerveGraphReceipt(graph, key), refreshes: [...session.refreshes, {
    id: randomUUID(), graphIdBefore: session.graphId, graphIdAfter: graph.graphId,
    addedUncertaintyIds: graph.uncertainties.filter(item => !session.graph.uncertainties.some(prior => prior.id === item.id)).map(item => item.id).sort(),
    issuedAt: new Date().toISOString(),
  }] };
  verifyGraphFrontierSession(next, key, session.treeDigest);
  return next;
}

export interface GraphFrontierRuntimeTrustBinding {
  key: Uint8Array;
  trustedIssuers: ReadonlySet<string>;
  domainAuthorityTrust?: readonly RuntimeTopologyDomainAuthorityTrust[];
}

/** A host-owned process observation associated with the exact command which
 * exercised one Failure Atlas assignment. The model cannot supply source
 * mappings or claim coverage: both are derived from CommandEvidence and the
 * authenticated execution-world receipt. */
export interface GraphFrontierMeasuredRun {
  commandId: string;
  receipt: ExecutionWorldRunReceipt;
  correlation?: AsyncModuleBoundaryCorrelationReceiptV1;
}

/** Authenticate and stage one host-owned observation before rebuilding Nerve.
 * No claim is synthesized here: observed edges and explicit receipt claims
 * retain exactly the authority carried by the supplied receipt. */
export function stageGraphFrontierRuntimeReceipt(input: {
  session: GraphFrontierSession;
  graph: NerveGraph;
  currentTreeDigest: string;
  receipt: RuntimeTopologyReceipt;
  trust: GraphFrontierRuntimeTrustBinding;
  graphKey: Uint8Array;
  now?: Date;
}): GraphFrontierSession {
  assertCurrent(input.session, input.graph, input.currentTreeDigest);
  verifyGraphFrontierSession(input.session, input.graphKey, input.currentTreeDigest);
  verifyRuntimeTopologyReceipt(input.receipt, { sourceKey: input.session.sourceKey, key: input.trust.key, trustedIssuers: input.trust.trustedIssuers, ...(input.trust.domainAuthorityTrust ? { domainAuthorityTrust: input.trust.domainAuthorityTrust } : {}), ...(input.now ? { now: input.now } : {}) });
  const receipts = appendReceipt(sessionRuntimeReceipts(input.session), input.receipt);
  const binding = predecessorBinding(input.session, input.receipt, input.graphKey);
  return { ...input.session, runtimeReceipts: receipts, runtimeReceiptBindings: appendRuntimeBinding(input.session.runtimeReceiptBindings ?? [], binding), runtimeReceipt: input.receipt };
}

/** Resolve persisted receipts to host trust bindings. The legacy Uint8Array
 * form intentionally trusts only Resolve's own frontier issuer. */
export function runtimeEvidenceForSession(session: GraphFrontierSession, trust: Uint8Array | readonly GraphFrontierRuntimeTrustBinding[], now = new Date(), graphKey?: Uint8Array): RuntimeTopologyEvidence | RuntimeTopologyEvidence[] | undefined {
  const receipts = sessionRuntimeReceipts(session);
  if (!receipts.length) return undefined;
  const sessionKey = graphKey ?? (trust instanceof Uint8Array ? trust : undefined);
  if (!sessionKey) throw new Error("Graph Frontier evidence resolution requires the independent host graph key.");
  verifyGraphFrontierSession(session, sessionKey, session.treeDigest);
  const bindings: readonly GraphFrontierRuntimeTrustBinding[] = trust instanceof Uint8Array
    ? [{ key: trust, trustedIssuers: new Set([GRAPH_FRONTIER_ISSUER]) }]
    : trust;
  const evidence = receipts.map((receipt): RuntimeTopologyEvidence => {
    const candidates = bindings.filter(({ trustedIssuers }) => trustedIssuers.has(receipt.issuer));
    let selected: GraphFrontierRuntimeTrustBinding | undefined;
    for (const candidate of candidates) {
      try {
        verifyRuntimeTopologyReceipt(receipt, { sourceKey: session.sourceKey, key: candidate.key, trustedIssuers: candidate.trustedIssuers, ...(candidate.domainAuthorityTrust ? { domainAuthorityTrust: candidate.domainAuthorityTrust } : {}), now });
        selected = candidate;
        break;
      } catch { /* a rotated or unrelated host key */ }
    }
    if (!selected) throw new Error(`Graph frontier runtime receipt '${receipt.runId}' has no valid host trust binding.`);
    const receiptSha256 = sha256(canonical(receipt)), receiptBindings = (session.runtimeReceiptBindings ?? []).filter((item) => item.receiptSha256 === receiptSha256);
    if (receiptBindings.length !== 1) throw new Error(`Graph frontier runtime receipt '${receipt.runId}' lacks one independently stored predecessor graph coordinate.`);
    verifyRuntimeBinding(receiptBindings[0]!, session.sourceKey, sessionKey);
    const authorityGraphIds = new Set(receipt.domainAuthorities?.map(({ graphId }) => graphId) ?? []);
    if (authorityGraphIds.size && (authorityGraphIds.size !== 1 || !authorityGraphIds.has(receiptBindings[0]!.predecessorGraphReceipt.graphId))) throw new Error(`Graph frontier runtime receipt '${receipt.runId}' does not match its authenticated predecessor graph.`);
    return { receipt, key: selected.key, trustedIssuers: selected.trustedIssuers, ...(selected.domainAuthorityTrust ? { domainAuthorityTrust: selected.domainAuthorityTrust } : {}), expectedBaseGraphId: receiptBindings[0]!.predecessorGraphReceipt.graphId, expectedBaseGraphSha256: receiptBindings[0]!.predecessorGraphReceipt.graphSha256, now };
  });
  return evidence.length === 1 ? evidence[0] : evidence;
}

function assertCurrent(session: GraphFrontierSession, graph: NerveGraph, currentTreeDigest: string): void {
  if (session.schemaVersion !== 2 || session.sourceKey !== session.treeDigest || currentTreeDigest !== session.treeDigest || graph.graphId !== session.graphId || graph.sourceCoordinate?.revision !== session.treeDigest) throw new Error("Graph frontier session is stale for the current source tree, graph coordinate, or graph version.");
}
function predecessorBinding(session: GraphFrontierSession, receipt: RuntimeTopologyReceipt, key: Uint8Array): GraphFrontierRuntimeReceiptBinding {
  const receiptSha256 = sha256(canonical(receipt));
  const existing = (session.runtimeReceiptBindings ?? []).filter((binding) => binding.receiptSha256 === receiptSha256);
  if (existing.length > 1) throw new Error(`Runtime topology receipt '${receipt.runId}' has conflicting predecessor graph bindings.`);
  if (existing.length === 1) {
    verifyRuntimeBinding(existing[0]!, session.sourceKey, key);
    return existing[0]!;
  }
  const authorityGraphIds = new Set(receipt.domainAuthorities?.map(({ graphId }) => graphId) ?? []);
  let predecessor = session.graphReceipt;
  if (authorityGraphIds.size) {
    if (authorityGraphIds.size !== 1) throw new Error("One runtime topology receipt cannot select multiple predecessor graphs.");
    const graphId = [...authorityGraphIds][0]!;
    if (graphId !== session.graphId) {
      const prior = (session.runtimeReceiptBindings ?? []).find(({ predecessorGraphReceipt }) => predecessorGraphReceipt.graphId === graphId);
      if (!prior) throw new Error(`Runtime topology authority graph '${graphId}' has no independently authenticated session predecessor.`);
      predecessor = prior.predecessorGraphReceipt;
    }
  }
  verifyNerveGraphReceiptAuthentication(predecessor, key);
  const unsigned = { schemaVersion: 1 as const, sourceKey: session.sourceKey, receiptSha256, predecessorGraphReceipt: predecessor, nonce: randomUUID(), issuedAt: new Date().toISOString() };
  return { ...unsigned, hmacSha256: signRuntimeBinding(unsigned, key) };
}
function verifyRuntimeBinding(binding: GraphFrontierRuntimeReceiptBinding, sourceKey: string, key: Uint8Array): void {
  requireHostKey(key);
  const { hmacSha256, ...unsigned } = binding;
  if (binding.schemaVersion !== 1 || binding.sourceKey !== sourceKey || !hex64(binding.receiptSha256) || !binding.nonce.trim() || !Number.isFinite(Date.parse(binding.issuedAt)) || !hex64(hmacSha256) || !safeEqual(hmacSha256, signRuntimeBinding(unsigned, key))) throw new Error("Graph frontier runtime predecessor binding failed host authentication.");
  verifyNerveGraphReceiptAuthentication(binding.predecessorGraphReceipt, key);
}
function appendRuntimeBinding(values: GraphFrontierSession["runtimeReceiptBindings"], value: GraphFrontierSession["runtimeReceiptBindings"][number]): GraphFrontierSession["runtimeReceiptBindings"] {
  const existing = values.find(({ receiptSha256 }) => receiptSha256 === value.receiptSha256);
  if (existing) {
    if (canonical(existing) !== canonical(value)) throw new Error("Runtime topology receipt has conflicting predecessor graph bindings.");
    return [...values];
  }
  return [...values, value];
}
function sessionRuntimeReceipts(session: GraphFrontierSession): RuntimeTopologyReceipt[] {
  return appendReceipt(session.runtimeReceipts ?? [], session.runtimeReceipt);
}
function appendReceipt(receipts: RuntimeTopologyReceipt[], receipt: RuntimeTopologyReceipt | null): RuntimeTopologyReceipt[] {
  if (!receipt) return [...receipts];
  const key = receiptKey(receipt);
  if (receipts.some((candidate) => receiptKey(candidate) === key)) return [...receipts];
  return [...receipts, receipt];
}
function receiptKey(receipt: RuntimeTopologyReceipt): string { return `${receipt.issuer}\0${receipt.sourceKey}\0${receipt.runId}\0${receipt.hmacSha256}`; }

function verifyGraphFrontierDomainReceipt(receipt: GraphFrontierDomainReceipt, session: GraphFrontierSession, graph: NerveGraph, frontier: CoverageFrontier, key: Uint8Array, now: Date): string {
  requireHostKey(key);
  const { hmacSha256, ...unsigned } = receipt, issued = Date.parse(receipt.issuedAt), expires = Date.parse(receipt.expiresAt);
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-host-coverage-enumerator@1" || receipt.sourceKey !== session.sourceKey
    || receipt.graphId !== graph.graphId || graph.sourceCoordinate.revision !== session.treeDigest
    || receipt.frontierSha256 !== sha256(canonical(frontier)) || receipt.boundaryAxesSha256 !== sha256(canonical(coverageBoundaryProjection(graph, frontier))) || !receipt.nonce.trim()
    || !Number.isFinite(issued) || !Number.isFinite(expires) || issued > now.getTime() + 5 * 60_000 || expires <= now.getTime()
    || !hex64(hmacSha256) || !safeEqual(hmacSha256, signDomain(unsigned, key))) throw new Error("Coverage enumerator receipt is unauthenticated, stale, or bound to another source graph/frontier.");
  return sha256(canonical(receipt));
}

function coverageBoundaryProjection(graph: NerveGraph, frontier: CoverageFrontier): Array<{ uncertaintyId: string; evidencePath: string; axisIds: string[]; unresolvedAxisIds: string[] }> {
  return graph.uncertainties.filter(({ blocking, kind }) => blocking && ["dynamic-resource", "unresolved-import", "resource-authority"].includes(kind)).map(({ id: uncertaintyId, evidencePath }) => {
    const influencePaths = new Set([evidencePath, ...graph.nodes.filter(({ id }) => graph.impactedNodeIds.includes(id)).flatMap(({ evidencePaths }) => evidencePaths)]);
    return {
      uncertaintyId, evidencePath,
      axisIds: frontier.candidates.filter(({ paths }) => paths.some((path) => influencePaths.has(path))).map(({ id }) => id).sort(),
      unresolvedAxisIds: frontier.unresolved.filter(({ paths }) => paths.some((path) => influencePaths.has(path))).map(({ axisId }) => axisId).sort(),
    };
  }).sort((left, right) => left.uncertaintyId.localeCompare(right.uncertaintyId));
}

function requireHostKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Coverage enumerator key must contain at least 32 bytes."); }
function signDomain(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:graph-frontier-domain:v1\0").update(canonical(value)).digest("hex"); }
function signRuntimeBinding(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:graph-frontier-runtime-binding:v1\0").update(canonical(value)).digest("hex"); }
function safeEqual(left: string, right: string): boolean { return hex64(left) && hex64(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function hex64(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }

function measuredRunIndex(values: GraphFrontierMeasuredRun[], commands: ReadonlyMap<string, CommandEvidence>, key: Uint8Array, treeDigest: string): Map<string, { receipt: ExecutionWorldRunReceipt; sha256: string; correlation?: AsyncModuleBoundaryCorrelationReceiptV1 }> {
  const indexed = new Map<string, { receipt: ExecutionWorldRunReceipt; sha256: string; correlation?: AsyncModuleBoundaryCorrelationReceiptV1 }>();
  for (const value of values) {
    if (indexed.has(value.commandId)) throw new Error(`Measured Graph Frontier has duplicate execution evidence for command '${value.commandId}'.`);
    const command = commands.get(value.commandId);
    // Runtime evidence is phase-local. Historical base observations remain in
    // the audit ledger, but can never be relabelled as fixed-tree presence or
    // contribute a control value to the fixed finite domain.
    if (!command || command.treeBefore !== treeDigest || command.treeAfter !== treeDigest || command.boundaryProvenance?.treeDigest !== treeDigest) continue;
    let sha: string;
    try { sha = verifyExecutionWorldRunReceipt(value.receipt, key); }
    catch (error) {
      if (value.correlation || command.asyncModuleBoundary) throw error;
      // An unrelated presence-only process observation must not make the
      // public product command fail. It contributes neither presence nor
      // closure until its exact host artifact is available.
      continue;
    }
    if (!command?.executionWorld || command.executionWorld.attemptId !== value.receipt.attemptId
      || command.executionWorld.providerId !== value.receipt.selection.selection.selected.id
      || command.executionWorld.sha256 !== sha256(JSON.stringify(value.receipt, null, 2))
      || command.exitCode !== value.receipt.execution.exitCode || command.signal !== value.receipt.execution.signal
      || !measuredExecutionOutputMatches(command, value.receipt) || command.stderr !== value.receipt.execution.stderr
      || command.executionWorld.proofCoordinate.resetPolicySha256 !== value.receipt.reset.resetPolicySha256
      || command.executionWorld.proofCoordinate.schedulePolicySha256 !== value.receipt.scheduleSha256
      || canonical(command.executionWorld.proofCoordinate.claims) !== canonical({ deterministicState: value.receipt.claims.deterministicState, deterministicTime: value.receipt.claims.deterministicTime, deterministicRandomness: value.receipt.claims.deterministicRandomness, deterministicScheduling: value.receipt.claims.deterministicScheduling })) {
      if (value.correlation || command.asyncModuleBoundary) throw new Error(`Measured Graph Frontier execution '${value.commandId}' is not the exact host artifact bound by its command evidence.`);
      continue;
    }
    if (value.correlation) {
      if (!command.asyncModuleBoundary || command.asyncModuleBoundary.correlationSha256 !== sha256(canonical(value.correlation))) throw new Error(`Measured Graph Frontier semantic correlation '${value.commandId}' is not bound by command evidence.`);
      verifyAsyncModuleBoundaryCorrelation(value.correlation, { commandId: value.commandId, attemptId: value.receipt.attemptId, treeDigest: command.treeBefore, boundarySha256: command.boundaryProvenance!.boundarySha256, enumeratorSha256: command.asyncModuleBoundary.domain.enumeratorSha256 }, key);
      if (!value.receipt.boundaryFabric || value.correlation.boundaryFabricReceiptSha256 !== value.receipt.boundaryFabric.receiptSha256) throw new Error(`Measured Graph Frontier semantic correlation '${value.commandId}' is not bound to this execution world's authenticated Boundary Fabric exchange.`);
      let observation: unknown; try { observation = JSON.parse(command.stdout); } catch { throw new Error(`Measured Graph Frontier command '${value.commandId}' has no parseable semantic transcript.`); }
      const calls = record(observation) && Array.isArray(observation.mockCalls) ? observation.mockCalls.filter(record).filter((call) => call.path === value.correlation!.mockPath && call.index === value.correlation!.callIndex) : [];
      const call = calls[0], adapter = record(call?.adapterCorrelation) ? call.adapterCorrelation : null;
      if (calls.length !== 1 || !call || !Array.isArray(call.args) || sha256(canonical(call.args)) !== value.correlation.argumentsSha256 || sha256(canonical(call.outcome)) !== value.correlation.outcomeSha256 || !adapter || adapter.commandId !== value.commandId || adapter.callIndex !== 0 || adapter.mockPath !== value.correlation.mockPath || adapter.correlationNonce !== value.correlation.correlationNonce) throw new Error(`Measured Graph Frontier command '${value.commandId}' transcript does not contain the exact correlated async mock call.`);
    }
    indexed.set(value.commandId, { receipt: value.receipt, sha256: sha, ...(value.correlation ? { correlation: value.correlation } : {}) });
  }
  return indexed;
}

function measuredExecutionOutputMatches(command: CommandEvidence, receipt: ExecutionWorldRunReceipt): boolean {
  if (command.stdout === receipt.execution.stdout) return true;
  if (!command.asyncModuleBoundary || !command.boundaryProvenance) return false;
  const lines = receipt.execution.stdout.split(/\r?\n/u), marker = /^RESOLVE_OWNED_BOUNDARY:[0-9a-f-]+:([A-Za-z0-9+/]+={0,2})$/u;
  const observations = lines.map((line) => line.match(marker)).filter((match): match is RegExpMatchArray => match !== null);
  if (observations.length !== 1 || lines.some((line) => line.length > 0 && !marker.test(line))) return false;
  try {
    const decoded = Buffer.from(observations[0]![1]!, "base64").toString("utf8");
    const normalized = JSON.stringify(JSON.parse(decoded));
    return normalized === command.stdout
      && command.boundaryProvenance.observationSha256 === sha256(command.stdout);
  } catch { return false; }
}

function measuredReceiptScope(receipts: ExecutionWorldRunReceipt[]): Omit<RuntimeTopologyReceipt["scope"], "fixtureSha256"> {
  const observations = receipts.map(({ accessObservation }) => accessObservation), observed = receipts.length > 0 && receipts.every(({ selection }, index) => selection.observation === "complete" && observations[index] !== null
    && observations[index]!.rawArtifact !== null && observations[index]!.attachedBeforeExec && observations[index]!.stoppedAfterTreeQuiescence
    && observations[index]!.lostEvents === 0 && observations[index]!.unsupportedEvents.length === 0);
  return { processTreeComplete: observed, filesystemObserved: observed, networkObserved: observed, ipcObserved: observed, schedulingObserved: receipts.length > 0 && receipts.every(({ claims }) => claims.deterministicScheduling), egressSealed: receipts.length > 0 && receipts.every(({ claims }) => claims.egress === "sealed-and-observed") };
}

function measuredScopeGaps(commandId: string, receipt: ExecutionWorldRunReceipt, exactAsyncSemantic = false): RuntimeTopologyReceipt["gaps"] {
  const gaps: RuntimeTopologyReceipt["gaps"] = [], observation = receipt.accessObservation, eventIds = [`command:${commandId}`];
  if (receipt.selection.observation !== "complete" || !observation || !observation.rawArtifact || !observation.attachedBeforeExec || !observation.stoppedAfterTreeQuiescence || observation.lostEvents || observation.unsupportedEvents.length) gaps.push({ kind: "collector-loss", reason: `Measured command '${commandId}' does not have a complete, persisted, lossless process-tree observation.`, eventIds });
  if (receipt.claims.egress !== "sealed-and-observed") gaps.push({ kind: "collector-loss", reason: `Measured command '${commandId}' did not establish sealed and observed egress.`, eventIds });
  if (!exactAsyncSemantic) {
    if (!receipt.claims.deterministicScheduling) gaps.push({ kind: "collector-loss", reason: `Measured command '${commandId}' did not establish deterministic scheduling.`, eventIds });
    if (!receipt.claims.deterministicTime) gaps.push({ kind: "collector-loss", reason: `Measured command '${commandId}' did not establish deterministic time.`, eventIds });
    if (!receipt.claims.deterministicRandomness) gaps.push({ kind: "collector-loss", reason: `Measured command '${commandId}' did not establish deterministic randomness.`, eventIds });
    for (const [index, limitation] of receipt.claims.limitations.entries()) gaps.push({ kind: "collector-loss", reason: `Measured command '${commandId}' limitation: ${limitation}`, eventIds: [`command:${commandId}:limitation:${index}`] });
  }
  return gaps;
}

function exactAsyncModuleClosures(graph: NerveGraph, commands: ReadonlyMap<string, CommandEvidence>, measured: ReadonlyMap<string, { receipt: ExecutionWorldRunReceipt; sha256: string; correlation?: AsyncModuleBoundaryCorrelationReceiptV1 }>, key: Uint8Array, now: Date): { authorities: RuntimeTopologyDomainAuthorityReceipt[]; correlations: AsyncModuleBoundaryCorrelationReceiptV1[]; claims: RuntimeTopologyClosureClaim[] } {
  const authorities: RuntimeTopologyDomainAuthorityReceipt[] = [], correlations: AsyncModuleBoundaryCorrelationReceiptV1[] = [], claims: RuntimeTopologyClosureClaim[] = [];
  // A typed external call is an upstream premise, so its open semantic domain
  // need not block downstream regression impact. It is still an exact frontier
  // that the same-command finite-domain adapter can close and bind.
  const candidates = graph.uncertainties.filter(({ kind }) => ["unresolved-import", "analysis-incomplete"].includes(kind));
  for (const uncertainty of candidates) {
    const runs = [...measured].flatMap(([commandId, item]) => { const command = commands.get(commandId), binding = command?.asyncModuleBoundary; return command?.boundaryProvenance?.boundaryPath === uncertainty.evidencePath && binding && item.correlation ? [{ command, binding, correlation: item.correlation }] : []; });
    if (!runs.length) continue;
    const first = runs[0]!, domain = first.binding.domain;
    if (uncertainty.kind === "analysis-incomplete" && !uncertainty.reason.includes(`External package '${domain.mock.specifier}'`)) continue;
    if (runs.some(({ binding }) => binding.domain.enumeratorSha256 !== domain.enumeratorSha256 || canonical(binding.domain.selectorDomain) !== canonical(domain.selectorDomain))) continue;
    const byValue = new Map(runs.map((run) => [canonical(run.binding.domain.selectedValue), run]));
    if (byValue.size !== domain.selectorDomain.length || domain.selectorDomain.some((value) => !byValue.has(canonical(value)))) continue;
    const evidence = { path: uncertainty.evidencePath, sourceSha256: domain.sourceSha256 }, reasonSha256 = sha256(uncertainty.reason), domainSha256 = sha256(canonical(domain.selectorDomain));
    const selectedRuns = domain.selectorDomain.map((value) => byValue.get(canonical(value))!);
    const authority = issueRuntimeTopologyDomainAuthority({ issuer: GRAPH_FRONTIER_ISSUER, sourceKey: graph.sourceCoordinate.revision, graphId: graph.graphId, uncertaintyId: uncertainty.id, uncertaintyKind: uncertainty.kind as "unresolved-import" | "analysis-incomplete", evidence, reasonSha256, enumerator: { id: ASYNC_MODULE_BOUNDARY_ENUMERATOR_ID, implementationSha256: ASYNC_MODULE_BOUNDARY_ENUMERATOR_IMPLEMENTATION_SHA256, conformanceSha256: ASYNC_MODULE_BOUNDARY_ENUMERATOR_CONFORMANCE_SHA256 }, domainInstanceSha256: domain.enumeratorSha256, axes: [{ id: domain.selectorParameter, origin: "closed-type-system", values: domain.selectorDomain.map(canonical), evidence: [evidence], enforcementEvidenceSha256: sha256(canonical(selectedRuns.map(({ correlation }) => correlation.selectedValueSha256))) }], unsupportedConstructs: [], openAxes: [], completeness: "complete", controlDomainSha256: domainSha256, expectedControlCount: domain.selectorDomain.length, expiresAt: new Date(now.getTime() + 24 * 60 * 60_000).toISOString(), issuedAt: now.toISOString() }, key);
    const selectedCorrelations = selectedRuns.map(({ correlation }) => correlation), authoritySha256 = sha256(canonical(authority));
    authorities.push(authority);
    // The closure claim names exactly one correlation per finite control value,
    // while the enclosing topology receipt retains every independently measured
    // same-tree attempt. MicroWorld can therefore re-authenticate F/F and B0/B1
    // repetitions without weakening the one-value/one-branch closure premise.
    correlations.push(...runs.map(({ correlation }) => correlation));
    claims.push({ uncertaintyId: uncertainty.id, uncertaintyKind: uncertainty.kind as "unresolved-import" | "analysis-incomplete", evidence, reasonSha256, criterion: "exhaustive-finite-domain", domainAuthoritySha256: authoritySha256, semanticCorrelationSha256s: selectedCorrelations.map((value) => sha256(canonical(value))), controlDomainSha256: domainSha256, branchMapSha256: sha256(canonical(selectedCorrelations.map(({ selectedValueSha256, outcomeSha256 }) => ({ selectedValueSha256, outcomeSha256 })))), observedControlCount: selectedRuns.length, expectedControlCount: domain.selectorDomain.length });
  }
  return { authorities, correlations: uniqueBy(correlations, (value) => `${value.commandId}:${value.callIndex}`), claims };
}
function exactAsyncDomainTrust(key: Uint8Array): RuntimeTopologyDomainAuthorityTrust { return { key, trustedIssuers: new Set([GRAPH_FRONTIER_ISSUER]), conformantEnumerators: new Map([[ASYNC_MODULE_BOUNDARY_ENUMERATOR_ID, { implementationSha256: ASYNC_MODULE_BOUNDARY_ENUMERATOR_IMPLEMENTATION_SHA256, conformanceSha256: ASYNC_MODULE_BOUNDARY_ENUMERATOR_CONFORMANCE_SHA256 }]]) }; }

function measuredRuntimePorts(observation: ProcessAccessObservation): Array<{ identity: string; kind: RuntimeTopologyEntity["kind"]; name: string; authority: string; edgeKind: RuntimeTopologyReceipt["edges"][number]["kind"] }> {
  const ports: Array<{ identity: string; kind: RuntimeTopologyEntity["kind"]; name: string; authority: string; edgeKind: RuntimeTopologyReceipt["edges"][number]["kind"] }> = [];
  for (const access of observation.accesses) {
    if (access.result !== "success" || !access.object.authority?.trim()) continue;
    const coordinate = `${access.object.namespace}:${access.object.name}`;
    if (["read", "write", "list"].includes(access.kind) && access.object.namespace === "workspace") ports.push({ identity: `filesystem:${access.object.authority}:${coordinate}:${access.object.sha256 ?? "unhashed"}`, kind: "filesystem", name: coordinate, authority: access.object.authority, edgeKind: access.kind === "write" ? "writes" : "reads" });
    else if (access.kind === "connect") ports.push({ identity: `endpoint:${access.object.authority}:${coordinate}`, kind: "endpoint", name: coordinate, authority: access.object.authority, edgeKind: "connects" });
    else if (access.kind === "dns") ports.push({ identity: `dns:${access.object.authority}:${coordinate}`, kind: "dns", name: coordinate, authority: access.object.authority, edgeKind: "resolves" });
    else if (access.kind === "ipc") ports.push({ identity: `ipc:${access.object.authority}:${coordinate}`, kind: "ipc", name: coordinate, authority: access.object.authority, edgeKind: "calls" });
  }
  return uniqueBy(ports, ({ identity }) => identity);
}

function addMeasuredTopology(entities: RuntimeTopologyEntity[], edges: Map<string, RuntimeTopologyReceipt["edges"][number]>, command: CommandEvidence, receipt: ExecutionWorldRunReceipt, evidencePath: string, evidence: RuntimeSourceEvidence): void {
  const owner = evidencePath.includes("/") ? evidencePath.slice(0, evidencePath.lastIndexOf("/")) : ".";
  const sourceId = `runtime:file:${sha256(evidencePath).slice(0, 24)}`, processId = `runtime:process:${sha256(`${receipt.attemptId}\0${receipt.execution.processIdentity}`).slice(0, 24)}`;
  entities.push({ id: sourceId, kind: "file", name: evidencePath, owner, authority: null, sourceEvidence: [evidence] });
  entities.push({ id: processId, kind: "process", name: receipt.execution.processIdentity, owner, authority: `execution-world:${receipt.attemptId}`, sourceEvidence: [evidence] });
  addMeasuredEdge(edges, "executes", sourceId, processId, command.id, evidence);
  for (const port of measuredRuntimePorts(receipt.accessObservation!)) {
    const resourceId = `runtime:${port.kind}:${sha256(port.identity).slice(0, 24)}`;
    entities.push({ id: resourceId, kind: port.kind, name: port.name, owner: null, authority: port.authority, sourceEvidence: [evidence] });
    addMeasuredEdge(edges, port.edgeKind, port.edgeKind === "reads" ? resourceId : processId, port.edgeKind === "reads" ? processId : resourceId, command.id, evidence);
  }
}

/** Project only the product-semantic resource proven by the exact adapter
 * correlation. The process, stdio, epoll, eventfd, and loader accesses in the
 * underlying OS trace remain available in the ExecutionWorld artifact, but
 * are execution-substrate observations—not product producer/consumer cuts.
 * Promoting them into Nerve would create impossible proof obligations and a
 * false blast radius. */
function addCorrelatedSemanticTopology(entities: RuntimeTopologyEntity[], edges: Map<string, RuntimeTopologyReceipt["edges"][number]>, command: CommandEvidence, evidencePath: string, evidence: RuntimeSourceEvidence): void {
  const binding = command.asyncModuleBoundary;
  if (!binding) throw new Error("Correlated semantic topology requires an exact async module binding.");
  const owner = evidencePath.includes("/") ? evidencePath.slice(0, evidencePath.lastIndexOf("/")) : ".";
  const sourceId = `runtime:file:${sha256(evidencePath).slice(0, 24)}`;
  const authority = `boundary-fabric:${binding.domain.mock.specifier}`;
  const resourceName = binding.domain.mock.path;
  const resourceId = `runtime:external-system:${sha256(`${authority}\0${resourceName}`).slice(0, 24)}`;
  entities.push({ id: sourceId, kind: "file", name: evidencePath, owner, authority: null, sourceEvidence: [evidence] });
  entities.push({ id: resourceId, kind: "external-system", name: resourceName, owner: null, authority, sourceEvidence: [evidence] });
  addMeasuredEdge(edges, "calls", sourceId, resourceId, command.id, evidence);
}

function addMeasuredEdge(edges: Map<string, RuntimeTopologyReceipt["edges"][number]>, kind: RuntimeTopologyReceipt["edges"][number]["kind"], from: string, to: string, commandId: string, evidence: RuntimeSourceEvidence): void {
  const id = `runtime-edge:${sha256(`${kind}\0${from}\0${to}`).slice(0, 24)}`, current = edges.get(id), eventId = `command:${commandId}`;
  edges.set(id, current ? { ...current, eventIds: [...new Set([...current.eventIds, eventId])].sort() } : { id, kind, from, to, eventIds: [eventId], sourceEvidence: [evidence] });
}

function anchorOrder(left: { path: string; symbol: string }, right: { path: string; symbol: string }): number { return `${left.path}\0${left.symbol}`.localeCompare(`${right.path}\0${right.symbol}`); }
function uniqueBy<T>(values: T[], key: (value: T) => string): T[] { return [...new Map(values.map((value) => [key(value), value])).values()].sort((left, right) => key(left).localeCompare(key(right))); }
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (record(value)) return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
