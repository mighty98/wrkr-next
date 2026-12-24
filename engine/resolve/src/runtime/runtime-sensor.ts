import { createHash } from "node:crypto";
import { issueRuntimeTopologyReceipt, verifyRuntimeTopologyReceipt, type RuntimeSourceEvidence, type RuntimeTopologyEdge, type RuntimeTopologyEntity, type RuntimeTopologyReceipt } from "./runtime-topology.js";
import { issueNerveTopologyAttestation, type NerveAuthorityBinding, type NerveAuthorityLedgerScope, type NerveTopologyAttestation } from "./nerve-graph.js";
import { verifyOwnedProcessTraceReceipt, type OwnedProcessTraceReceiptV1, type ProcessTraceEventV1 } from "./owned-process.js";
import { verifyHostCausalProbeIdentity, type HostCausalProbeIdentityV1 } from "./host-causal-probe.js";
import type { ExecutionWorldRunReceipt } from "./execution-world-provider.js";
import { matchLinuxSocketConnections, verifyLinuxProcessRawCapture, type LinuxProcessSupervisorCapture } from "./linux-process-supervisor.js";
import { matchSealedLinuxInteractionSocket, type LinuxInteractionWorldCapture } from "./interaction-world.js";

export const HOST_RUNTIME_TOPOLOGY_ISSUER = "resolve-host-runtime-topology@1";

/** A host collector supplies the exact static access inventory it promised to
 * cover.  Runtime evidence supplies the authority; neither side may invent
 * the other's facts. */
export interface WorldsAuthorityScopeAccess {
  kind: NerveAuthorityBinding["kind"];
  name: string;
  sourcePath: string;
  access: NonNullable<NerveAuthorityBinding["access"]>;
}

/** The runtime collector must map every pre-enumerated static access to one
 * authenticated runtime entity; the entity is never part of the static scope
 * identity, so it cannot hide missing source coverage. */
export interface WorldsAuthorityObservedAccess extends WorldsAuthorityScopeAccess {
  runtimeEntityId: string;
}

export interface WorldsAuthorityLedgerCandidate {
  sourceKey: string;
  sealedTrace: { receiptSha256: string; collectorId: string };
  exhaustiveScopeSha256: string;
  scope: NerveAuthorityLedgerScope;
  authorityBindings: NerveAuthorityBinding[];
}

/**
 * An execution request, not evidence.  It freezes the complete static source
 * range inventory before Worlds starts its collector, so a worker cannot
 * shrink the scope after learning which resources are convenient to observe.
 */
export interface WorldsAuthorityCollectionPlan {
  schemaVersion: 1;
  sourceKey: string;
  collector: { id: string; implementationSha256: string };
  exhaustiveScopeSha256: string;
  requiredScope: WorldsAuthorityScopeAccess[];
  planSha256: string;
}

/** A derived receipt. Its authority is the verified host-signed runtime
 * receipt embedded by digest in the candidate; this wrapper adds the exact
 * pre-execution collection-plan commitment. */
export interface WorldsAuthorityCollectionReceipt {
  schemaVersion: 1;
  planSha256: string;
  sourceKey: string;
  exhaustiveScopeSha256: string;
  sealedTrace: { receiptSha256: string; collectorId: string };
  candidate: WorldsAuthorityLedgerCandidate;
}

export function planWorldsAuthorityCollection(input: {
  sourceKey: string;
  collector: { id: string; implementationSha256: string };
  requiredScope: readonly WorldsAuthorityScopeAccess[];
}): WorldsAuthorityCollectionPlan {
  if (!/^[a-f0-9]{64}$/iu.test(input.sourceKey) || !input.collector.id.trim() || !/^[a-f0-9]{64}$/iu.test(input.collector.implementationSha256)) {
    throw new Error("Worlds authority collection plan requires an exact source identity and collector implementation digest.");
  }
  const requiredScope = normalizeAuthorityScope(input.requiredScope);
  if (!requiredScope.length) throw new Error("Worlds authority collection plan requires a non-empty exhaustive source-access scope.");
  const exhaustiveScopeSha256 = authorityScopeDigest(requiredScope);
  const unsigned = {
    schemaVersion: 1 as const,
    sourceKey: input.sourceKey.toLowerCase(),
    collector: { id: input.collector.id.trim(), implementationSha256: input.collector.implementationSha256.toLowerCase() },
    exhaustiveScopeSha256,
    requiredScope,
  };
  return { ...unsigned, planSha256: sha256(canonical(unsigned)) };
}

/**
 * Turn one execution observation into an authority collection receipt only if
 * the collector honored the precommitted plan. Missing, duplicate, altered,
 * wrong-source, wrong-collector, or incomplete observations all throw.  No
 * partial collection artifact is returned for callers to accidentally treat
 * as a closure candidate.
 */
export function completeWorldsAuthorityCollection(input: {
  plan: WorldsAuthorityCollectionPlan;
  receipt: RuntimeTopologyReceipt;
  trust: { key: Uint8Array; trustedIssuers: ReadonlySet<string>; now?: Date };
  observed: readonly WorldsAuthorityObservedAccess[];
}): WorldsAuthorityCollectionReceipt {
  const expected = planWorldsAuthorityCollection({ sourceKey: input.plan.sourceKey, collector: input.plan.collector, requiredScope: input.plan.requiredScope });
  if (canonical(expected) !== canonical(input.plan)) throw new Error("Worlds authority collection plan is malformed or was altered after scheduling.");
  if (input.receipt.sourceKey !== input.plan.sourceKey || input.receipt.collector.id !== input.plan.collector.id
    || input.receipt.collector.implementationSha256 !== input.plan.collector.implementationSha256) {
    throw new Error("Worlds authority collection receipt belongs to another source universe or collector implementation.");
  }
  const candidate = collectWorldsAuthorityLedgerCandidate({ receipt: input.receipt, trust: input.trust, requiredScope: input.plan.requiredScope, observed: input.observed });
  if (candidate.exhaustiveScopeSha256 !== input.plan.exhaustiveScopeSha256 || candidate.sourceKey !== input.plan.sourceKey
    || candidate.sealedTrace.collectorId !== input.plan.collector.id) throw new Error("Worlds authority collection candidate does not match its scheduled scope.");
  return {
    schemaVersion: 1,
    planSha256: input.plan.planSha256,
    sourceKey: input.plan.sourceKey,
    exhaustiveScopeSha256: input.plan.exhaustiveScopeSha256,
    sealedTrace: { ...candidate.sealedTrace },
    candidate,
  };
}

export function verifyWorldsAuthorityCollectionReceipt(receipt: WorldsAuthorityCollectionReceipt, input: {
  plan: WorldsAuthorityCollectionPlan;
  runtimeReceipt: RuntimeTopologyReceipt;
  trust: { key: Uint8Array; trustedIssuers: ReadonlySet<string>; now?: Date };
  observed: readonly WorldsAuthorityObservedAccess[];
}): WorldsAuthorityCollectionReceipt {
  const expected = completeWorldsAuthorityCollection({ plan: input.plan, receipt: input.runtimeReceipt, trust: input.trust, observed: input.observed });
  if (canonical(expected) !== canonical(receipt)) throw new Error("Worlds authority collection receipt was altered or does not exactly derive from its scheduled observation.");
  return expected;
}

interface RuntimeEventBase {
  id: string;
  processId: string;
  sourceEvidence: RuntimeSourceEvidence[];
}

export type RuntimeSensorEvent =
  | RuntimeEventBase & { kind: "process-exec"; executable: string; parentProcessId: string | null; owner: string | null }
  | RuntimeEventBase & { kind: "file-access"; path: string; access: "read" | "write" }
  | RuntimeEventBase & { kind: "network"; endpoint: string; authority: string | null; direction: "send" | "receive" }
  | RuntimeEventBase & { kind: "dns"; hostname: string }
  | RuntimeEventBase & { kind: "ipc"; channel: string; authority: string | null; direction: "produce" | "consume" }
  | RuntimeEventBase & { kind: "synchronization"; primitive: string; peerProcessId: string | null }
  | RuntimeEventBase & { kind: "clock"; clock: string; authority: string | null }
  | RuntimeEventBase & { kind: "random"; source: string; authority: string | null }
  | { kind: "causal-call"; id: string; processId: string; sourceEvidence: RuntimeSourceEvidence[]; targetProcessId: string; targetSourceEvidence: RuntimeSourceEvidence[]; endpoint: string; authority: string | null };

export interface RuntimeSensorBatch {
  issuer: string;
  sourceKey: string;
  runId: string;
  collector: { id: string; implementationSha256: string };
  fixtureSha256: string;
  artifactSha256: string;
  coverage: {
    processTreeComplete: boolean;
    filesystemObserved: boolean;
    networkObserved: boolean;
    ipcObserved: boolean;
    schedulingObserved: boolean;
    egressSealed: boolean;
  };
  events: RuntimeSensorEvent[];
  expiresAt: string;
}

/**
 * Language-neutral sensor ABI. eBPF, ptrace, OTel, CDP and runtime probes emit
 * these events; this normalizer never parses application-language syntax.
 */
export function normalizeRuntimeSensorBatch(batch: RuntimeSensorBatch, key: Uint8Array, issuedAt?: string): RuntimeTopologyReceipt {
  if (new Set(batch.events.map(({ id }) => id)).size !== batch.events.length) throw new Error("Runtime sensor emitted duplicate event identities.");
  if (!batch.events.length && Object.values(batch.coverage).every(Boolean)) throw new Error("An empty runtime trace cannot self-assert complete collector coverage.");
  const entities = new Map<string, RuntimeTopologyEntity>(), edges = new Map<string, RuntimeTopologyEdge>();
  const gaps: Array<{ kind: "unmapped-runtime-entity" | "collector-loss" | "encrypted-protocol" | "unsupported-os-event"; reason: string; eventIds: string[] }> = [];
  const process = (processId: string, evidence: RuntimeSourceEvidence[]): string => entity(entities, "process", `process:${processId}`, `process:${processId}`, null, `run:${batch.runId}`, evidence);
  const source = (evidence: RuntimeSourceEvidence[]): string | null => {
    const first = evidence[0];
    return first ? entity(entities, "file", `source:${first.path}`, first.path, ".", null, evidence) : null;
  };
  const connect = (kind: RuntimeTopologyEdge["kind"], from: string, to: string, event: RuntimeSensorEvent, evidence = event.sourceEvidence): void => {
    const id = `runtime-edge:${sha256(`${kind}\0${from}\0${to}\0${event.id}`).slice(0, 24)}`;
    edges.set(id, { id, kind, from, to, eventIds: [event.id], sourceEvidence: evidence });
  };
  for (const event of [...batch.events].sort((left, right) => left.id.localeCompare(right.id))) {
    if (!event.id.trim() || !event.processId.trim()) throw new Error("Runtime sensor emitted an event without stable identity.");
    const proc = process(event.processId, event.sourceEvidence), sourceId = source(event.sourceEvidence);
    if (!sourceId) {
      gaps.push({ kind: "unmapped-runtime-entity", reason: `${event.kind} '${event.id}' has no exact source mapping.`, eventIds: [event.id] });
      continue;
    }
    connect("executes", sourceId, proc, event);
    if (event.kind === "process-exec") {
      const executable = entity(entities, "filesystem", `exec:${event.executable}`, event.executable, event.owner, "runtime-rootfs", event.sourceEvidence);
      connect("opens", proc, executable, event);
      if (event.parentProcessId) connect("forks", process(event.parentProcessId, event.sourceEvidence), proc, event);
    } else if (event.kind === "file-access") {
      const file = entity(entities, "filesystem", `file:${event.path}`, event.path, null, "runtime-rootfs", event.sourceEvidence);
      connect(event.access === "read" ? "reads" : "writes", event.access === "read" ? file : proc, event.access === "read" ? proc : file, event);
    } else if (event.kind === "network") {
      const endpoint = entity(entities, "endpoint", `endpoint:${event.authority ?? "unknown"}:${event.endpoint}`, event.endpoint, null, event.authority, event.sourceEvidence);
      connect(event.direction === "send" ? "connects" : "receives", event.direction === "send" ? proc : endpoint, event.direction === "send" ? endpoint : proc, event);
    } else if (event.kind === "dns") {
      const dns = entity(entities, "dns", `dns:${event.hostname}`, event.hostname, null, event.hostname, event.sourceEvidence);
      connect("resolves", proc, dns, event);
    } else if (event.kind === "ipc") {
      const ipc = entity(entities, "ipc", `ipc:${event.authority ?? "unknown"}:${event.channel}`, event.channel, null, event.authority, event.sourceEvidence);
      connect(event.direction === "produce" ? "publishes" : "subscribes", event.direction === "produce" ? proc : ipc, event.direction === "produce" ? ipc : proc, event);
    } else if (event.kind === "synchronization") {
      const primitive = entity(entities, "synchronization", `sync:${event.primitive}`, event.primitive, null, `process:${event.processId}`, event.sourceEvidence);
      connect("synchronizes", proc, primitive, event);
      if (event.peerProcessId) connect("synchronizes", primitive, process(event.peerProcessId, event.sourceEvidence), event);
    } else if (event.kind === "clock") {
      const clock = entity(entities, "clock", `clock:${event.authority ?? "unknown"}:${event.clock}`, event.clock, null, event.authority, event.sourceEvidence);
      connect("reads", clock, proc, event);
    } else if (event.kind === "random") {
      const entropy = entity(entities, "entropy", `entropy:${event.authority ?? "unknown"}:${event.source}`, event.source, null, event.authority, event.sourceEvidence);
      connect("reads", entropy, proc, event);
    } else if (event.kind === "causal-call") {
      const targetSource = source(event.targetSourceEvidence);
      if (!targetSource) { gaps.push({ kind: "unmapped-runtime-entity", reason: `causal call '${event.id}' has no target source mapping.`, eventIds: [event.id] }); continue; }
      const endpoint = entity(entities, "endpoint", `endpoint:${event.authority ?? "unknown"}:${event.endpoint}`, event.endpoint, null, event.authority, [...event.sourceEvidence, ...event.targetSourceEvidence]);
      const targetProcess = process(event.targetProcessId, event.targetSourceEvidence);
      connect("calls", sourceId, endpoint, event);
      connect("receives", endpoint, targetProcess, event, event.targetSourceEvidence);
      connect("calls", targetProcess, targetSource, event, event.targetSourceEvidence);
    }
  }
  for (const [name, covered] of Object.entries(batch.coverage)) if (!covered && name !== "schedulingObserved") gaps.push({
    kind: "collector-loss",
    reason: `Runtime collector did not establish ${name}.`,
    // An empty trace is still evidence of a coverage failure. Give that
    // failure a stable identity instead of either dropping it or issuing a
    // malformed receipt with an empty event list.
    eventIds: batch.events.length ? batch.events.map(({ id }) => id).slice(0, 100) : [`collector-coverage:${name}`],
  });
  return issueRuntimeTopologyReceipt({
    issuer: batch.issuer, sourceKey: batch.sourceKey, runId: batch.runId, collector: batch.collector,
    scope: { fixtureSha256: batch.fixtureSha256, ...batch.coverage }, artifactSha256: batch.artifactSha256,
    entities: [...entities.values()], edges: [...edges.values()], gaps, expiresAt: batch.expiresAt, ...(issuedAt ? { issuedAt } : {}),
  }, key);
}

/**
 * Convert one authenticated, complete Worlds observation into a candidate
 * v2 source-range authority ledger.  This does not itself close a Nerve gap:
 * a host must still sign the resulting candidate in a topology attestation.
 *
 * The caller's `scope` is an exhaustive source-access inventory for the
 * selected source universe.  Every item must be present exactly once, map to
 * one authenticated runtime entity, and use that entity's exact authority.
 * Missing coverage, collector loss, stale source evidence, or a tampered
 * entity/authority rejects candidate issuance rather than producing a partial
 * ledger that appears complete.
 */
export function collectWorldsAuthorityLedgerCandidate(input: {
  receipt: RuntimeTopologyReceipt;
  trust: { key: Uint8Array; trustedIssuers: ReadonlySet<string>; now?: Date };
  requiredScope: readonly WorldsAuthorityScopeAccess[];
  observed: readonly WorldsAuthorityObservedAccess[];
}): WorldsAuthorityLedgerCandidate {
  const receiptSha256 = verifyRuntimeTopologyReceipt(input.receipt, {
    sourceKey: input.receipt.sourceKey,
    key: input.trust.key,
    trustedIssuers: input.trust.trustedIssuers,
    ...(input.trust.now ? { now: input.trust.now } : {}),
  });
  const coverage = input.receipt.scope;
  if (!coverage.processTreeComplete || !coverage.filesystemObserved || !coverage.networkObserved || !coverage.ipcObserved
    || !coverage.schedulingObserved || !coverage.egressSealed || input.receipt.gaps.length) {
    throw new Error("Worlds authority ledger requires a complete sealed collector without reported gaps.");
  }
  if (!input.requiredScope.length) throw new Error("Worlds authority ledger requires a non-empty exhaustive source-access scope.");

  const required = [...input.requiredScope].map((item) => {
    if (!validAuthorityScopeAccess(item)) throw new Error("Worlds authority ledger has an invalid source-range access.");
    const identity = authorityScopeIdentity(item);
    return { item, identity };
  }).sort((left, right) => left.identity.localeCompare(right.identity));
  if (new Set(required.map(({ identity }) => identity)).size !== required.length) throw new Error("Worlds authority ledger repeats a required source-range access.");
  const observed = [...input.observed].map((item) => {
    if (!validObservedAuthorityScopeAccess(item)) throw new Error("Worlds authority ledger has an invalid observed source-range access.");
    return { item, identity: authorityScopeIdentity(item) };
  }).sort((left, right) => left.identity.localeCompare(right.identity));
  if (new Set(observed.map(({ identity }) => identity)).size !== observed.length
    || required.length !== observed.length
    || required.some(({ identity }, index) => identity !== observed[index]?.identity)) {
    throw new Error("Worlds authority ledger observation does not exhaustively cover the required source-access scope.");
  }
  const exhaustiveScopeSha256 = sha256(canonical(required.map(({ item }) => ({
    kind: item.kind, name: item.name, sourcePath: item.sourcePath, access: item.access,
  }))));
  const entities = new Map(input.receipt.entities.map((entity) => [entity.id, entity]));
  const authorityBindings: NerveAuthorityBinding[] = observed.map(({ item }) => {
    const entity = entities.get(item.runtimeEntityId);
    if (!entity || entity.kind !== item.kind || !entity.authority?.trim()) {
      throw new Error(`Worlds authority ledger cannot authenticate runtime entity '${item.runtimeEntityId}'.`);
    }
    if (entity.name !== item.name && entity.name !== `${entity.authority}|${item.name}`) {
      throw new Error(`Worlds authority ledger entity '${item.runtimeEntityId}' does not match static resource '${item.name}'.`);
    }
    if (!entity.sourceEvidence.some((evidence) => evidence.path === item.sourcePath && evidence.sourceSha256 === item.access.sourceSha256)) {
      throw new Error(`Worlds authority ledger entity '${item.runtimeEntityId}' lacks exact source-byte evidence for '${item.sourcePath}'.`);
    }
    return {
      schemaVersion: 2,
      kind: item.kind,
      name: item.name,
      sourcePath: item.sourcePath,
      authority: entity.authority,
      canonicalName: entity.name,
      access: { ...item.access },
      sealedTrace: { receiptSha256, collectorId: input.receipt.collector.id },
      exhaustiveScopeSha256,
    };
  });
  return {
    sourceKey: input.receipt.sourceKey,
    sealedTrace: { receiptSha256, collectorId: input.receipt.collector.id },
    exhaustiveScopeSha256,
    scope: { sealedTrace: { receiptSha256, collectorId: input.receipt.collector.id }, exhaustiveScopeSha256, accesses: required.map(({ item }) => ({ kind: item.kind, name: item.name, sourcePath: item.sourcePath, access: { ...item.access } })) },
    authorityBindings,
  };
}

/** Host-sign the candidate only after preserving its source universe.  The
 * issuer/key are intentionally separate from Worlds's trace key: a
 * collector can observe, but only the configured host can authorize closure. */
export function issueWorldsAuthorityLedgerAttestation(input: {
  candidate: WorldsAuthorityLedgerCandidate;
  registrySha256: string;
  closedWorldResources?: readonly string[];
  issuedBy: string;
  expiresAt: string;
  key: Uint8Array;
  issuedAt?: string;
}): NerveTopologyAttestation {
  if (!/^[a-f0-9]{64}$/iu.test(input.candidate.sourceKey) || !/^[a-f0-9]{64}$/iu.test(input.registrySha256)
    || !input.issuedBy.trim() || !input.candidate.authorityBindings.length) {
    throw new Error("Worlds authority ledger candidate cannot be host-attested without exact source, registry, issuer, and bindings.");
  }
  return issueNerveTopologyAttestation({
    sourceKey: input.candidate.sourceKey,
    registrySha256: input.registrySha256,
    closedWorldResources: [...(input.closedWorldResources ?? [])],
    authorityBindings: input.candidate.authorityBindings,
    authorityLedgerScopes: [input.candidate.scope],
    issuedBy: input.issuedBy,
    expiresAt: input.expiresAt,
    ...(input.issuedAt ? { issuedAt: input.issuedAt } : {}),
  }, input.key);
}

/** Turn a complete Worlds execution observation into topology evidence.
 * The host probe authenticates the collector and the binding is deliberately
 * at executable-entrypoint granularity: it proves an observed effect belongs
 * to this invocation, without inventing a language-level callsite. */
export function normalizeHostExecutionObservation(input: {
  receipt: ExecutionWorldRunReceipt;
  hostProbeIdentity: HostCausalProbeIdentityV1;
  hostProbeKey: Uint8Array;
  sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string };
  entrypoint: RuntimeSourceEvidence;
  sourceKey: string;
  runId: string;
  expiresAt: string;
  issuedAt?: string;
}): RuntimeTopologyReceipt {
  verifyHostCausalProbeIdentity(input.hostProbeIdentity, input.receipt, input.hostProbeKey, input.sourceCoordinate);
  if (input.sourceCoordinate.revision !== input.sourceKey) throw new Error("Host execution topology belongs to a different frozen source universe.");
  const observation = input.receipt.accessObservation;
  if (!observation || input.receipt.selection.observation !== "complete" || !observation.attachedBeforeExec || !observation.stoppedAfterTreeQuiescence || observation.lostEvents !== 0 || observation.unsupportedEvents.length) {
    throw new Error("Host execution topology requires a complete, quiescent Worlds observation.");
  }
  const sourceEvidence = [input.entrypoint];
  const events = observation.accesses.map((access): RuntimeSensorEvent => {
    const base = { id: `host-access:${input.receipt.attemptId}:${access.sequence}`, processId: access.processId, sourceEvidence };
    if (access.kind === "exec") return { ...base, kind: "process-exec", executable: access.object.name, parentProcessId: access.parentProcessId, owner: access.object.authority };
    if (access.kind === "read" || access.kind === "list") return { ...base, kind: "file-access", path: `${access.object.namespace}:${access.object.name}`, access: "read" };
    if (access.kind === "write" || access.kind === "state") return { ...base, kind: "file-access", path: `${access.object.namespace}:${access.object.name}`, access: "write" };
    if (access.kind === "connect") return { ...base, kind: "network", endpoint: access.object.name, authority: access.object.authority, direction: "send" };
    if (access.kind === "dns") return { ...base, kind: "dns", hostname: access.object.name };
    if (access.kind === "ipc") return { ...base, kind: "ipc", channel: access.object.name, authority: access.object.authority, direction: "produce" };
    if (access.kind === "clock") return { ...base, kind: "clock", clock: access.object.name, authority: access.object.authority };
    if (access.kind === "random") return { ...base, kind: "random", source: access.object.name, authority: access.object.authority };
    return { ...base, kind: "synchronization", primitive: access.object.name, peerProcessId: null };
  });
  return normalizeRuntimeSensorBatch({
    issuer: HOST_RUNTIME_TOPOLOGY_ISSUER, sourceKey: input.sourceKey, runId: input.runId,
    collector: { id: observation.collector.id, implementationSha256: observation.collector.implementationSha256 },
    fixtureSha256: input.receipt.fixtureSha256, artifactSha256: observation.rawSha256,
    coverage: { processTreeComplete: true, filesystemObserved: true, networkObserved: true, ipcObserved: true, schedulingObserved: true, egressSealed: input.receipt.claims.egress === "sealed-and-observed" },
    events, expiresAt: input.expiresAt,
  }, input.hostProbeKey, input.issuedAt);
}

/**
 * Merge the two sides of one transport connection only when the host collected
 * both process observations and binds each side to immutable source bytes.
 * This is the generic cross-stack bridge for HTTP, RPC, queues and sockets;
 * an endpoint string, application log, or client-side connect syscall alone is
 * deliberately insufficient to create a server causal edge.
 */
export function normalizeHostConnectionCorrelation(input: {
  client: { receipt: ExecutionWorldRunReceipt; probe: HostCausalProbeIdentityV1; sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; processId: string; sourceEvidence: RuntimeSourceEvidence[] };
  server: { receipt: ExecutionWorldRunReceipt; probe: HostCausalProbeIdentityV1; sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; processId: string; sourceEvidence: RuntimeSourceEvidence[] };
  hostProbeKey: Uint8Array;
  sourceKey: string;
  runId: string;
  endpoint: string;
  authority: string | null;
  /** Digest of raw collector bytes containing the matched socket tuple. */
  correlationArtifactSha256: string;
  collector: { id: string; implementationSha256: string };
  fixtureSha256: string;
  expiresAt: string;
  issuedAt?: string;
}): RuntimeTopologyReceipt {
  verifyHostCausalProbeIdentity(input.client.probe, input.client.receipt, input.hostProbeKey, input.client.sourceCoordinate);
  verifyHostCausalProbeIdentity(input.server.probe, input.server.receipt, input.hostProbeKey, input.server.sourceCoordinate);
  if (input.client.sourceCoordinate.revision !== input.sourceKey || input.server.sourceCoordinate.revision !== input.sourceKey) throw new Error("Host connection correlation belongs to a different frozen source universe.");
  if (!/^[a-f0-9]{64}$/iu.test(input.correlationArtifactSha256) || !input.endpoint.trim() || !input.client.processId.trim() || !input.server.processId.trim()
    || !input.client.sourceEvidence.length || !input.server.sourceEvidence.length) throw new Error("Host connection correlation is missing an authenticated socket or source binding.");
  for (const world of [input.client.receipt, input.server.receipt]) {
    const observation = world.accessObservation;
    if (!observation || world.selection.observation !== "complete" || !observation.attachedBeforeExec || !observation.stoppedAfterTreeQuiescence || observation.lostEvents !== 0 || observation.unsupportedEvents.length) throw new Error("Host connection correlation requires complete observations on both sides.");
  }
  return normalizeRuntimeSensorBatch({
    issuer: HOST_RUNTIME_TOPOLOGY_ISSUER, sourceKey: input.sourceKey, runId: input.runId, collector: input.collector,
    fixtureSha256: input.fixtureSha256, artifactSha256: input.correlationArtifactSha256,
    coverage: { processTreeComplete: true, filesystemObserved: true, networkObserved: true, ipcObserved: true, schedulingObserved: false, egressSealed: input.client.receipt.claims.egress === "sealed-and-observed" && input.server.receipt.claims.egress === "sealed-and-observed" },
    events: [{ kind: "causal-call", id: `host-connection:${sha256(`${input.client.probe.probeId}\0${input.server.probe.probeId}\0${input.correlationArtifactSha256}`).slice(0, 48)}`,
      processId: input.client.processId, sourceEvidence: input.client.sourceEvidence, targetProcessId: input.server.processId,
      targetSourceEvidence: input.server.sourceEvidence, endpoint: input.endpoint, authority: input.authority }],
    expiresAt: input.expiresAt,
  }, input.hostProbeKey, input.issuedAt);
}

/** Build a cross-process topology receipt directly from two Linux raw bundles.
 * The selected pair must be unique for the requested trace PIDs; retries or
 * multiplexed traffic remain an explicit correlation frontier for a higher
 * level protocol collector. */
export function normalizeMatchedLinuxSocketConnection(input: {
  client: { receipt: ExecutionWorldRunReceipt; probe: HostCausalProbeIdentityV1; sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; capture: LinuxProcessSupervisorCapture; processId: string; sourceEvidence: RuntimeSourceEvidence[] };
  server: { receipt: ExecutionWorldRunReceipt; probe: HostCausalProbeIdentityV1; sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; capture: LinuxProcessSupervisorCapture; processId: string; sourceEvidence: RuntimeSourceEvidence[] };
  hostProbeKey: Uint8Array;
  sourceKey: string;
  runId: string;
  authority: string | null;
  collector: { id: string; implementationSha256: string };
  fixtureSha256: string;
  expiresAt: string;
  issuedAt?: string;
}): RuntimeTopologyReceipt {
  if (input.client.capture.processIdentity !== input.client.receipt.execution.processIdentity || input.server.capture.processIdentity !== input.server.receipt.execution.processIdentity || input.client.receipt.accessObservation?.rawSha256 !== input.client.capture.raw.sha256 || input.server.receipt.accessObservation?.rawSha256 !== input.server.capture.raw.sha256) throw new Error("Linux socket capture does not belong to its authenticated execution world.");
  const matches = matchLinuxSocketConnections(input.client.capture, input.server.capture).filter(({ client, server }) => client.processId === input.client.processId && server.processId === input.server.processId);
  if (matches.length !== 1) throw new Error(matches.length ? "Linux socket correlation is ambiguous for the selected process pair." : "Linux socket correlation found no exact client/server tuple pair.");
  const match = matches[0]!;
  return normalizeHostConnectionCorrelation({
    client: { receipt: input.client.receipt, probe: input.client.probe, sourceCoordinate: input.client.sourceCoordinate, processId: input.client.processId, sourceEvidence: input.client.sourceEvidence },
    server: { receipt: input.server.receipt, probe: input.server.probe, sourceCoordinate: input.server.sourceCoordinate, processId: input.server.processId, sourceEvidence: input.server.sourceEvidence },
    hostProbeKey: input.hostProbeKey, sourceKey: input.sourceKey, runId: input.runId,
    endpoint: match.client.remoteEndpoint, authority: input.authority, correlationArtifactSha256: match.correlationSha256,
    collector: input.collector, fixtureSha256: input.fixtureSha256, expiresAt: input.expiresAt, ...(input.issuedAt ? { issuedAt: input.issuedAt } : {}),
  });
}

/**
 * Admit the sealed two-process interaction world where a server intentionally
 * calls accept4 with NULL peer storage.  The interaction collector already
 * proved the host-owned bridge has exactly the client and service namespaces;
 * its correlation still requires each side's independently authenticated
 * Worlds observation and immutable source binding before graph admission.
 */
export function normalizeSealedLinuxInteractionSocketConnection(input: {
  interaction: LinuxInteractionWorldCapture;
  client: { receipt: ExecutionWorldRunReceipt; probe: HostCausalProbeIdentityV1; sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; processId: string; sourceEvidence: RuntimeSourceEvidence[] };
  server: { receipt: ExecutionWorldRunReceipt; probe: HostCausalProbeIdentityV1; sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; processId: string; sourceEvidence: RuntimeSourceEvidence[] };
  hostProbeKey: Uint8Array;
  sourceKey: string;
  runId: string;
  authority: string | null;
  collector: { id: string; implementationSha256: string };
  fixtureSha256: string;
  expiresAt: string;
  issuedAt?: string;
}): RuntimeTopologyReceipt {
  if (input.interaction.client.processIdentity !== input.client.receipt.execution.processIdentity || input.interaction.service.processIdentity !== input.server.receipt.execution.processIdentity || input.client.receipt.accessObservation?.rawSha256 !== input.interaction.client.raw.sha256 || input.server.receipt.accessObservation?.rawSha256 !== input.interaction.service.raw.sha256) {
    throw new Error("Sealed interaction capture does not belong to its authenticated execution world.");
  }
  const match = matchSealedLinuxInteractionSocket(input.interaction);
  if (match.clientConnect.processId !== input.client.processId || match.serviceAccept.processId !== input.server.processId) {
    throw new Error("Sealed interaction correlation belongs to another selected process pair.");
  }
  return normalizeHostConnectionCorrelation({
    client: { receipt: input.client.receipt, probe: input.client.probe, sourceCoordinate: input.client.sourceCoordinate, processId: input.client.processId, sourceEvidence: input.client.sourceEvidence },
    server: { receipt: input.server.receipt, probe: input.server.probe, sourceCoordinate: input.server.sourceCoordinate, processId: input.server.processId, sourceEvidence: input.server.sourceEvidence },
    hostProbeKey: input.hostProbeKey, sourceKey: input.sourceKey, runId: input.runId,
    endpoint: match.clientConnect.remoteEndpoint, authority: input.authority, correlationArtifactSha256: match.correlationSha256,
    collector: input.collector, fixtureSha256: input.fixtureSha256, expiresAt: input.expiresAt, ...(input.issuedAt ? { issuedAt: input.issuedAt } : {}),
  });
}

/**
 * Admit one interaction collected by the dedicated, host-owned interaction
 * world.  This is deliberately separate from the generic ExecutionWorld
 * adapter: an interaction has two concurrently-held namespaces and one
 * worker-owned Worlds dependency bridge, so representing either side as a
 * standalone execution receipt would lose the exact relation we need to
 * prove.  The resulting topology receipt is the host-signed admission
 * artifact.  It binds both raw bundles, the exact bridge membership and the
 * single sealed socket correlation before creating a Nerve edge.
 */
export function normalizeHostSealedLinuxInteraction(input: {
  interaction: LinuxInteractionWorldCapture;
  client: { sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; sourceEvidence: RuntimeSourceEvidence[] };
  server: { sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string }; sourceEvidence: RuntimeSourceEvidence[] };
  hostKey: Uint8Array;
  sourceKey: string;
  runId: string;
  authority: string | null;
  expiresAt: string;
  issuedAt?: string;
}): RuntimeTopologyReceipt {
  if (input.hostKey.byteLength < 32 || !input.sourceKey.trim() || !input.runId.trim()
    || input.client.sourceCoordinate.revision !== input.sourceKey || input.server.sourceCoordinate.revision !== input.sourceKey
    || !validSourceCoordinate(input.client.sourceCoordinate) || !validSourceCoordinate(input.server.sourceCoordinate)
    || !validRuntimeSourceEvidence(input.client.sourceEvidence) || !validRuntimeSourceEvidence(input.server.sourceEvidence)) {
    throw new Error("Host sealed interaction admission has an invalid source or host-authentication binding.");
  }
  const { interaction } = input;
  verifyLinuxProcessRawCapture(interaction.client); verifyLinuxProcessRawCapture(interaction.service);
  if (interaction.client.exitCode !== 0 || interaction.service.exitCode !== 0 || interaction.client.signal !== null || interaction.service.signal !== null
    || interaction.client.executionTiming?.deadlineExceeded !== false || interaction.service.executionTiming?.deadlineExceeded !== false
    || interaction.client.collector.id !== interaction.service.collector.id
    || interaction.client.collector.implementationSha256 !== interaction.service.collector.implementationSha256) {
    throw new Error("Host sealed interaction requires successful, complete traces from one measured collector implementation.");
  }
  const match = matchSealedLinuxInteractionSocket(interaction);
  const artifactSha256 = sha256(canonical({
    clientRawSha256: interaction.client.raw.sha256, serverRawSha256: interaction.service.raw.sha256,
    networkMembershipSha256: interaction.networkMembership.observedSha256, correlationSha256: match.correlationSha256,
  }));
  const fixtureSha256 = sha256(canonical({
    network: interaction.network, port: interaction.readiness.port,
    support: interaction.networkMembership.support ?? null,
  }));
  const event: RuntimeSensorEvent = {
    kind: "causal-call", id: `sealed-socket:${match.correlationSha256}`, processId: match.clientConnect.processId,
    sourceEvidence: input.client.sourceEvidence, targetProcessId: match.serviceAccept.processId,
    targetSourceEvidence: input.server.sourceEvidence, endpoint: match.clientConnect.remoteEndpoint, authority: input.authority,
  };
  return normalizeRuntimeSensorBatch({
    issuer: "resolve-host-sealed-interaction@1", sourceKey: input.sourceKey, runId: input.runId,
    collector: { id: interaction.client.collector.id, implementationSha256: interaction.client.collector.implementationSha256 },
    fixtureSha256, artifactSha256,
    coverage: { processTreeComplete: true, filesystemObserved: true, networkObserved: true, ipcObserved: true, schedulingObserved: true, egressSealed: true },
    events: [event], expiresAt: input.expiresAt,
  }, input.hostKey, input.issuedAt);
}

/** Build graph evidence only after re-hashing and authenticating the exact raw
 * host-owned process trace. Caller-asserted sensor batches remain diagnostic. */
export function normalizeOwnedProcessTrace(input: {
  receipt: OwnedProcessTraceReceiptV1;
  rawArtifact: Uint8Array | string;
  traceKey: Uint8Array;
  topologyKey: Uint8Array;
  sourceKey: string;
  runId: string;
  expiresAt: string;
  issuedAt?: string;
}): RuntimeTopologyReceipt {
  const verified = verifyOwnedProcessTraceReceipt(input.receipt, input.rawArtifact, input.traceKey);
  if (!verified.certifiable) throw new Error("A process trace with collection gaps cannot close runtime graph topology.");
  const artifact = input.receipt.artifact;
  const events = artifact.events.flatMap((event): RuntimeSensorEvent[] => processEvent(event));
  return normalizeRuntimeSensorBatch({
    issuer: input.receipt.issuer, sourceKey: input.sourceKey, runId: input.runId,
    collector: { id: artifact.collector.id, implementationSha256: artifact.collector.implementationSha256 },
    fixtureSha256: artifact.context.fixtureSha256, artifactSha256: input.receipt.rawTraceSha256,
    coverage: { processTreeComplete: true, filesystemObserved: true, networkObserved: true, ipcObserved: true, schedulingObserved: true, egressSealed: true },
    events, expiresAt: input.expiresAt,
  }, input.topologyKey, input.issuedAt);
}

function processEvent(event: ProcessTraceEventV1): RuntimeSensorEvent[] {
  if (!event.object) return [];
  const base = { id: event.id, processId: event.processId, sourceEvidence: event.sourceEvidence };
  if (event.kind === "exec") return [{ ...base, kind: "process-exec", executable: event.object.name, parentProcessId: event.parentProcessId, owner: event.object.authority }];
  if (event.kind === "read" || event.kind === "write" || event.kind === "list") return [{ ...base, kind: "file-access", path: `${event.object.namespace}:${event.object.name}`, access: event.kind === "write" ? "write" : "read" }];
  if (event.kind === "connect") return [{ ...base, kind: "network", endpoint: event.object.name, authority: event.object.authority, direction: "send" }];
  if (event.kind === "dns") return [{ ...base, kind: "dns", hostname: event.object.name }];
  if (event.kind === "ipc-send" || event.kind === "ipc-receive") return [{ ...base, kind: "ipc", channel: event.object.name, authority: event.object.authority, direction: event.kind === "ipc-send" ? "produce" : "consume" }];
  if (event.kind === "clock") return [{ ...base, kind: "clock", clock: event.object.name, authority: event.object.authority }];
  if (event.kind === "random") return [{ ...base, kind: "random", source: event.object.name, authority: event.object.authority }];
  return [{ ...base, kind: "synchronization", primitive: event.object.name, peerProcessId: null }];
}

function entity(map: Map<string, RuntimeTopologyEntity>, kind: RuntimeTopologyEntity["kind"], key: string, name: string, owner: string | null, authority: string | null, evidence: RuntimeSourceEvidence[]): string {
  const id = `runtime:${kind}:${sha256(key).slice(0, 24)}`, current = map.get(id);
  if (current) current.sourceEvidence = uniqueEvidence([...current.sourceEvidence, ...evidence]);
  else map.set(id, { id, kind, name, owner, authority, sourceEvidence: uniqueEvidence(evidence) });
  return id;
}
function uniqueEvidence(values: RuntimeSourceEvidence[]): RuntimeSourceEvidence[] {
  return [...new Map(values.map((value) => [`${value.path}:${value.symbol ?? ""}:${value.line ?? 0}`, value])).values()];
}
function validSourceCoordinate(value: { revision: string; inventorySha256: string; analyzerSetSha256: string }): boolean {
  return value.revision.trim().length > 0 && /^[a-f0-9]{64}$/iu.test(value.inventorySha256) && /^[a-f0-9]{64}$/iu.test(value.analyzerSetSha256);
}
function validRuntimeSourceEvidence(values: RuntimeSourceEvidence[]): boolean {
  return values.length > 0 && values.every((value) => value.path.trim().length > 0 && /^[a-f0-9]{64}$/iu.test(value.sourceSha256)
    && (value.symbol === undefined || value.symbol.trim().length > 0) && (value.line === undefined || Number.isSafeInteger(value.line) && value.line > 0));
}
function validAuthorityScopeAccess(value: WorldsAuthorityScopeAccess): boolean {
  const access = value.access;
  return ["database", "cache", "queue", "endpoint", "schema", "external-system"].includes(value.kind)
    && Boolean(value.name.trim()) && cleanSourcePath(value.sourcePath) === value.sourcePath
    && !value.sourcePath.split("/").includes("..") && /^[a-f0-9]{64}$/iu.test(access.sourceSha256)
    && Number.isSafeInteger(access.startOffset) && access.startOffset >= 0
    && Number.isSafeInteger(access.endOffset) && access.endOffset > access.startOffset
    && Boolean(access.operation.trim());
}
function validObservedAuthorityScopeAccess(value: WorldsAuthorityObservedAccess): boolean {
  return validAuthorityScopeAccess(value) && Boolean(value.runtimeEntityId.trim());
}
function normalizeAuthorityScope(values: readonly WorldsAuthorityScopeAccess[]): WorldsAuthorityScopeAccess[] {
  const normalized = values.map((value) => {
    if (!validAuthorityScopeAccess(value)) throw new Error("Worlds authority collection plan has an invalid source-range access.");
    return {
      kind: value.kind,
      name: value.name.trim(),
      sourcePath: value.sourcePath,
      access: { ...value.access, sourceSha256: value.access.sourceSha256.toLowerCase(), operation: value.access.operation.trim() },
    };
  }).sort((left, right) => authorityScopeIdentity(left).localeCompare(authorityScopeIdentity(right)));
  if (new Set(normalized.map(authorityScopeIdentity)).size !== normalized.length) throw new Error("Worlds authority collection plan repeats a source-range access.");
  return normalized;
}
function authorityScopeDigest(values: readonly WorldsAuthorityScopeAccess[]): string {
  return sha256(canonical([...values].map((value) => ({ kind: value.kind, name: value.name, sourcePath: value.sourcePath, access: value.access })).sort((left, right) => canonical(left).localeCompare(canonical(right)))));
}
function cleanSourcePath(path: string): string { return path.replace(/\\/gu, "/").replace(/^\.\//u, "") || "."; }
function authorityScopeIdentity(value: WorldsAuthorityScopeAccess): string {
  return canonical({ kind: value.kind, name: value.name, sourcePath: value.sourcePath, access: value.access });
}
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)]));
  return value;
}
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
