import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { executeWorldLease, type WorldsPreparedWorld } from "@thewrkr/worlds";
import type { StateResetReceiptV1 } from "./owned-process.js";
import { issueStateResetReceipt, verifyStateResetReceipt } from "./owned-process.js";
import { boundaryPlanStateCommitment, validateBoundaryFabricPlan, verifyBoundaryFabricReceipt, type BoundaryFabricPlanV1, type BoundaryFabricReceiptV1 } from "./boundary-fabric.js";
import { boundarySemanticPlanStateCommitment } from "./boundary-adapter-registry.js";
import { deriveExecutionBoundaryAdapterKey, validateExecutionBoundaryAdapterRequest, verifyExecutionBoundaryAdapterObservation, type ExecutionBoundaryAdapterObservationV1, type ExecutionBoundaryAdapterRequestV1 } from "./boundary-adapter-world.js";
import {
  selectExecutionSubstrate,
  type ExecutionCapability,
  type ExecutionRequirements,
  type ExecutionSubstrateOffer,
  type SubstrateSelection,
} from "./execution-substrate.js";

export type ProcessAccessObservationKind = "exec" | "read" | "write" | "list" | "connect" | "dns" | "ipc" | "clock" | "random" | "signal" | "synchronize" | "state";
export type RawTraceAccountingCategory = "normalized" | "noncausal" | "unsupported" | "terminal-metadata";

export interface RawTraceAccountingV1 {
  schemaVersion: 1;
  algorithm: "resolve-strace-line-accounting@1";
  rawSha256: string;
  traceSetSha256: string;
  traceFiles: Array<{ name: string; sha256: string; lineCount: number }>;
  rawLineCount: number;
  categoryCounts: Record<RawTraceAccountingCategory, number>;
  records: Array<{
    sequence: number;
    traceFile: string;
    lineNumber: number;
    lineSha256: string;
    category: RawTraceAccountingCategory;
    classification: string;
    /** Exact normalized access sequences derived from this one raw line. */
    normalizedSequences: number[];
  }>;
  accountingSha256: string;
}

export interface ProcessAccessObservation {
  schemaVersion: 1;
  collector: { id: string; implementationSha256: string; conformanceSha256: string };
  rawSha256: string;
  attachedBeforeExec: boolean;
  stoppedAfterTreeQuiescence: boolean;
  lostEvents: number;
  unsupportedEvents: string[];
  rawArtifact: {
    schemaVersion: 1;
    artifactPath: string;
    artifactSha256: string;
    plaintextSha256: string;
    rawSha256: string;
    observationSha256: string;
    encryption: "aes-256-gcm@1";
  } | null;
  /** Host-produced line ledger. The enclosing ExecutionWorld receipt HMAC
   * authenticates it; its own digest makes it independently reconstructable
   * from the retained raw trace bundle without copying syscall payloads. */
  rawAccounting: RawTraceAccountingV1;
  accesses: Array<{
    sequence: number;
    /** Collector-owned process topology. Language runtimes cannot rewrite it. */
    processId: string;
    parentProcessId: string | null;
    /** Exact raw collector timestamp, retained as text to avoid nanosecond loss. */
    timestamp: string;
    kind: ProcessAccessObservationKind;
    object: { namespace: "workspace" | "rootfs" | "support" | "world"; name: string; authority: string | null; sha256: string | null };
    result: "success" | "missing" | "denied" | "error";
  }>;
}

export interface ExecutionWorldStateOwner {
  ownerId: string;
  kind: "filesystem" | "database" | "cache" | "queue" | "browser" | "process" | "clock" | "other";
  targetSha256: string;
}

/** A host-compiled Nerve → Worlds closure coordinate. An omitted binding
 * means this execution did not request one; a required binding must be
 * present and is sealed into the execution-world receipt before execution. */
export interface ExecutionWorldCausalClosureBinding {
  mode: "optional" | "required";
  /** A certifying binding is valid only for the full Nerve universe. */
  scope: "global";
  /** `NerveWorldsClosure.digest`, without the Worlds `sha256:` prefix. */
  digest: string;
}

export interface ExecutionWorldRunRequest {
  argv: string[];
  /** Execute a host-measured support runner instead of a repository entrypoint.
   * The support bundle is immutable and independently committed by the driver. */
  entrypointRoot?: "workspace" | "support";
  cwd: string;
  environment: Record<string, string>;
  timeoutSeconds: number;
  instrumentation?: { kind: "node-runtime-hook" | "python-runtime-hook"; entrypoint: string; operationId: string; controlValues: Record<string, string>; mode?: "causal-observation" | "runtime-api-virtualization-v1" };
  boundaryFabric?: { plan: BoundaryFabricPlanV1 };
  boundaryAdapter?: ExecutionBoundaryAdapterRequestV1;
  causalClosure?: ExecutionWorldCausalClosureBinding;
  state: {
    resetPolicySha256: string;
    parentStateRootSha256: string;
    owners: ExecutionWorldStateOwner[];
  };
}

export interface ExecutionWorldExecutionResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  processIdentity: string;
  accessObservation: ProcessAccessObservation | null;
  boundaryFabric: { receipt: BoundaryFabricReceiptV1; receiptSha256: string; frontendImplementationSha256: string; initialStateOwnerSha256: string } | null;
  boundaryAdapter: ExecutionBoundaryAdapterObservationV1 | null;
}

export interface ExecutionWorldCleanupResult {
  namespaceId: string;
  removed: boolean;
  liveResourcesAfter: Array<{ kind: "process" | "file-descriptor" | "lease" | "socket" | "transaction"; id: string }>;
}

/** Resolve adds authenticated state/observation coordinates. Worlds owns
 * the language-neutral prepare → execute → exactly-once dispose ABI. */
export interface PreparedExecutionWorld extends WorldsPreparedWorld<ExecutionWorldExecutionResult, ExecutionWorldCleanupResult> {
  namespaceId: string;
  restored: {
    parentStateRootSha256: string;
    owners: Array<ExecutionWorldStateOwner & { observedSha256: string }>;
    liveResourcesAfter: Array<{ kind: "process" | "file-descriptor" | "lease" | "socket" | "transaction"; id: string }>;
  };
}

export interface ExecutionWorldDriver {
  offer: ExecutionSubstrateOffer;
  prepare(input: ExecutionWorldRunRequest & { attemptId: string; namespaceId: string }): Promise<PreparedExecutionWorld>;
}

export interface ExecutionWorldNegotiationRequest {
  requirements: ExecutionRequirements;
  observation: "none" | "preferred" | "required";
}

export interface ExecutionWorldSelection {
  selection: SubstrateSelection;
  observation: "complete" | "unavailable";
  providerSelectionSha256: string;
  policy: "cheapest-conformant-non-docker-then-docker@1";
}

export interface ExecutionWorldRunReceipt {
  schemaVersion: 1;
  issuer: "resolve-execution-world@1";
  attemptId: string;
  fixtureSha256: string;
  scheduleSha256: string;
  selection: ExecutionWorldSelection;
  reset: StateResetReceiptV1;
  execution: { exitCode: number | null; signal: string | null; stdout: string; stderr: string; processIdentity: string };
  accessObservation: ProcessAccessObservation | null;
  boundaryFabric: { receipt: BoundaryFabricReceiptV1; receiptSha256: string; frontendImplementationSha256: string; initialStateOwnerSha256: string } | null;
  boundaryAdapter: ExecutionBoundaryAdapterObservationV1 | null;
  /** Explicit absence prevents a closure from being attributed after execution. */
  causalClosure: ExecutionWorldCausalClosureBinding | null;
  cleanup: { namespaceId: string; removed: true; liveResourcesAfter: []; sha256: string };
  claims: {
    universal: false;
    freshProcess: true;
    deterministicState: true;
    egress: "sealed-and-observed" | "sealed-unobserved";
    deterministicTime: boolean;
    deterministicRandomness: boolean;
    deterministicScheduling: boolean;
    limitations: string[];
  };
  issuedAt: string;
  hmacSha256: string;
}

export class ExecutionWorldCollectorAdmissionError extends Error {
  readonly code = "RESOLVE_EXECUTION_COLLECTOR_ADMISSION" as const;
  attemptId: string | null = null;
  constructor(readonly reasons: readonly string[]) {
    super(`Process access collector is incomplete, unconformed, lost events, or lacks persisted authenticated raw evidence (${reasons.join(", ")}).`);
    this.name = "ExecutionWorldCollectorAdmissionError";
  }
}

export function retryableTreeQuiescenceAdmission(error: unknown): error is ExecutionWorldCollectorAdmissionError {
  return error instanceof ExecutionWorldCollectorAdmissionError && error.reasons.length === 1 && error.reasons[0] === "tree-quiescence";
}

const OBSERVATION_CAPABILITIES: ExecutionCapability[] = ["syscall-observation"];
const POLICY = "cheapest-conformant-non-docker-then-docker@1" as const;

/** Capability negotiation is correctness-first. Among equally conformant
 * providers Resolve selects the measured cheapest non-Docker implementation;
 * Docker is considered only when that tier is empty. Preferred observation is
 * attempted first, but absence is disclosed rather than promoted to support. */
export function selectExecutionWorld(input: ExecutionWorldNegotiationRequest, offers: readonly ExecutionSubstrateOffer[]): ExecutionWorldSelection {
  const attempts: Array<{ requirements: ExecutionRequirements; observation: ExecutionWorldSelection["observation"] }> = [];
  if (input.observation !== "none") attempts.push({ requirements: withCapabilities(input.requirements, OBSERVATION_CAPABILITIES), observation: "complete" });
  if (input.observation !== "required") attempts.push({ requirements: input.requirements, observation: "unavailable" });
  const failures: string[] = [];
  for (const attempt of attempts) {
    for (const tier of [offers.filter(({ kind }) => kind !== "docker"), offers.filter(({ kind }) => kind === "docker")]) {
      if (!tier.length) continue;
      try {
        const selection = selectExecutionSubstrate(attempt.requirements, tier);
        const body = { policy: POLICY, observationRequest: input.observation, observation: attempt.observation, substrateSelectionSha256: selection.selectionSha256 };
        return { selection, observation: attempt.observation, providerSelectionSha256: sha(canonical(body)), policy: POLICY };
      } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
    }
  }
  throw new Error(`No execution-world provider satisfies the negotiated capabilities: ${[...new Set(failures)].join("; ")}`);
}

/** Host-owned lifecycle around one language-neutral process. State is restored
 * and authenticated before exec, and the namespace must be removed and
 * quiescent afterward even when execution throws. */
export class ExecutionWorldProvider {
  readonly #drivers: Map<string, ExecutionWorldDriver>;
  readonly #key: Uint8Array;
  readonly #processIdentities = new Set<string>();

  constructor(drivers: readonly ExecutionWorldDriver[], receiptKey: Uint8Array) {
    if (receiptKey.byteLength < 32) throw new Error("Execution-world receipt key must contain at least 32 bytes.");
    this.#drivers = new Map(); this.#key = Buffer.from(receiptKey);
    for (const driver of drivers) {
      if (this.#drivers.has(driver.offer.id)) throw new Error(`Duplicate execution-world driver '${driver.offer.id}'.`);
      this.#drivers.set(driver.offer.id, driver);
    }
    if (!this.#drivers.size) throw new Error("Execution-world provider needs at least one driver.");
  }

  negotiate(request: ExecutionWorldNegotiationRequest): ExecutionWorldSelection {
    return selectExecutionWorld(request, [...this.#drivers.values()].map(({ offer }) => offer));
  }

  async run(negotiation: ExecutionWorldNegotiationRequest, request: ExecutionWorldRunRequest): Promise<ExecutionWorldRunReceipt> {
    validateRunRequest(request);
    const effectiveNegotiation = request.boundaryFabric || request.boundaryAdapter ? { ...negotiation, requirements: withCapabilities(negotiation.requirements, ["host-owned-boundary-fabric"]) } : negotiation;
    const selection = this.negotiate(effectiveNegotiation), driver = this.#drivers.get(selection.selection.selected.id)!;
    let reset: StateResetReceiptV1 | null = null;
    const lease = await executeWorldLease<Awaited<ReturnType<PreparedExecutionWorld["execute"]>>, Awaited<ReturnType<PreparedExecutionWorld["dispose"]>>>({
      prepare: async ({ attemptId, worldId }) => {
      const prepared = await driver.prepare({ ...request, attemptId, namespaceId: worldId });
      validateRestoredState(prepared, request, worldId);
      reset = issueStateResetReceipt({
        resetPolicySha256: request.state.resetPolicySha256,
        attemptId: `restore:${worldId}`,
        nextExecutionId: attemptId,
        namespaceId: worldId,
        parentStateRootSha256: request.state.parentStateRootSha256,
        owners: prepared.restored.owners,
        liveResourcesAfter: prepared.restored.liveResourcesAfter,
      }, this.#key);
      verifyStateResetReceipt(reset, this.#key);
      return prepared;
    },
    });
    const { attemptId, worldId: namespaceId, result: execution, cleanup: disposed } = lease;
    validateDisposedState(disposed, namespaceId);
    if (!execution || !reset) throw new Error("Execution-world driver returned no process observation or reset receipt.");
    try { validateExecution(execution, selection, driver.offer); }
    catch (error) { if (error instanceof ExecutionWorldCollectorAdmissionError) error.attemptId = attemptId; throw error; }
    if (request.boundaryFabric) {
      if (!execution.boundaryFabric) throw new Error("Execution-world driver omitted the requested Boundary Fabric receipt.");
      const fabricKey = createHmac("sha256", this.#key).update("resolve:boundary-run:v1\0").update(attemptId).digest();
      const receiptSha256 = verifyBoundaryFabricReceipt(execution.boundaryFabric.receipt, request.boundaryFabric.plan, fabricKey);
      if (receiptSha256 !== execution.boundaryFabric.receiptSha256) throw new Error("Execution-world driver changed the Boundary Fabric receipt digest.");
      const stateOwner = request.state.owners.find(({ ownerId }) => ownerId === request.boundaryFabric!.plan.stateOwnerId), expectedStateOwner = boundaryPlanStateCommitment(request.boundaryFabric.plan, this.#key);
      if (!stateOwner || stateOwner.targetSha256 !== expectedStateOwner || execution.boundaryFabric.initialStateOwnerSha256 !== expectedStateOwner) throw new Error("Execution-world reset does not bind the exact Boundary Fabric initial state owner.");
    } else if (execution.boundaryFabric) throw new Error("Execution-world driver injected an undeclared Boundary Fabric receipt.");
    if (request.boundaryAdapter) {
      if (!execution.boundaryAdapter) throw new Error("Execution-world driver omitted the requested Boundary Adapter receipt.");
      const runKey = deriveExecutionBoundaryAdapterKey(this.#key, attemptId), expectedConnectionId = `connection:${attemptId}`;
      verifyExecutionBoundaryAdapterObservation({ request: request.boundaryAdapter, observation: execution.boundaryAdapter, runKey, expectedRunId: attemptId, expectedConnectionId });
      const stateOwner = request.state.owners.find(({ ownerId }) => ownerId === request.boundaryAdapter!.plan.stateOwnerId), expectedStateOwner = boundarySemanticPlanStateCommitment(request.boundaryAdapter.plan, this.#key);
      if (!stateOwner || stateOwner.targetSha256 !== expectedStateOwner || execution.boundaryAdapter.initialStateOwnerSha256 !== expectedStateOwner) throw new Error("Execution-world reset does not bind the exact Boundary Adapter initial state owner.");
    } else if (execution.boundaryAdapter) throw new Error("Execution-world driver injected an undeclared Boundary Adapter receipt.");
    if (this.#processIdentities.has(execution.processIdentity)) throw new Error("Execution-world driver reused a process identity across fresh attempts.");
    this.#processIdentities.add(execution.processIdentity);
    const fixtureSha256 = sha(canonical({ argv: request.argv, entrypointRoot: request.entrypointRoot ?? "workspace", cwd: request.cwd, environment: request.environment, instrumentation: request.instrumentation ?? null, boundaryFabric: request.boundaryFabric?.plan ?? null, boundaryAdapter: request.boundaryAdapter ?? null, causalClosure: request.causalClosure ?? null }));
    const scheduleSha256 = sha("resolve:language-neutral:fresh-process-sequential@1");
    const cleanupBody = { namespaceId, removed: true as const, liveResourcesAfter: [] as [] };
    const limitations = limitationsFor(driver.offer, selection), egress: ExecutionWorldRunReceipt["claims"]["egress"] = selection.observation === "complete" ? "sealed-and-observed" : "sealed-unobserved";
    const unsigned = {
      schemaVersion: 1 as const, attemptId, fixtureSha256, scheduleSha256, selection, reset,
      execution: { exitCode: execution.exitCode, signal: execution.signal, stdout: execution.stdout, stderr: execution.stderr, processIdentity: execution.processIdentity },
      accessObservation: execution.accessObservation,
      boundaryFabric: execution.boundaryFabric ?? null,
      boundaryAdapter: execution.boundaryAdapter ?? null,
      causalClosure: request.causalClosure ?? null,
      cleanup: { ...cleanupBody, sha256: sha(canonical(cleanupBody)) },
      claims: {
        universal: false as const, freshProcess: true as const, deterministicState: true as const,
        egress,
        deterministicTime: driver.offer.capabilities.includes("deterministic-time"),
        deterministicRandomness: driver.offer.capabilities.includes("deterministic-randomness"),
        deterministicScheduling: driver.offer.capabilities.includes("deterministic-scheduling"),
        limitations,
      },
    };
    return { ...unsigned, issuer: "resolve-execution-world@1", issuedAt: new Date().toISOString(), hmacSha256: sign(unsigned, this.#key) };
  }
}

export function verifyExecutionWorldRunReceipt(receipt: ExecutionWorldRunReceipt, key: Uint8Array, expectedCausalClosure?: ExecutionWorldCausalClosureBinding | null): string {
  if (key.byteLength < 32 || receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-execution-world@1" || !hex(receipt.hmacSha256) || !receipt.attemptId.trim() || !hex(receipt.fixtureSha256) || !hex(receipt.scheduleSha256) || !Number.isFinite(Date.parse(receipt.issuedAt))) throw new Error("Execution-world receipt is malformed.");
  validateCausalClosureBinding(receipt.causalClosure);
  const { issuer: _issuer, issuedAt: _issuedAt, hmacSha256, ...unsigned } = receipt;
  if (!safeEqual(hmacSha256, sign(unsigned, key))) throw new Error("Execution-world receipt failed host authentication.");
  if (expectedCausalClosure !== undefined) {
    validateCausalClosureBinding(expectedCausalClosure);
    if (canonical(receipt.causalClosure) !== canonical(expectedCausalClosure)) throw new Error("Execution-world receipt does not bind the expected causal closure.");
  }
  return sha(canonical(receipt));
}

/** Effects remain in the raw observation; this only identifies which classes
 * are still uncontrolled after a measured provider claim. File/network/IPC
 * semantics are closed separately by causal state/boundary admission. Signals
 * are never erased by deterministic clock/random/scheduler capabilities. */
export function executionWorldOpenRuntimeEffectKinds(receipt: Pick<ExecutionWorldRunReceipt, "claims" | "accessObservation">): Array<"state" | "clock" | "random" | "synchronize" | "signal"> {
  const controlled = new Set<string>();
  if (receipt.claims.deterministicState) controlled.add("state");
  if (receipt.claims.deterministicTime) controlled.add("clock");
  if (receipt.claims.deterministicRandomness) controlled.add("random");
  if (receipt.claims.deterministicScheduling) controlled.add("synchronize");
  return [...new Set((receipt.accessObservation?.accesses ?? []).flatMap(({ kind }) => ["state", "clock", "random", "synchronize", "signal"].includes(kind) && !controlled.has(kind) ? [kind as "state" | "clock" | "random" | "synchronize" | "signal"] : []))].sort();
}

function validateRunRequest(value: ExecutionWorldRunRequest): void {
  if (!value.argv.length || !value.argv[0]?.trim() || value.argv.some((item) => typeof item !== "string" || item.includes("\0")) || value.entrypointRoot !== undefined && !["workspace", "support"].includes(value.entrypointRoot) || !relative(value.cwd) || !Number.isInteger(value.timeoutSeconds) || value.timeoutSeconds < 1 || value.timeoutSeconds > 3600) throw new Error("Execution-world request is malformed.");
  if (!hex(value.state.resetPolicySha256) || !hex(value.state.parentStateRootSha256) || !value.state.owners.length || new Set(value.state.owners.map(({ ownerId }) => ownerId)).size !== value.state.owners.length || value.state.owners.some(({ ownerId, targetSha256 }) => !ownerId.trim() || !hex(targetSha256))) throw new Error("Execution-world state contract is malformed.");
  validateCausalClosureBinding(value.causalClosure ?? null);
  for (const [key, item] of Object.entries(value.environment)) if (!/^RESOLVE_[A-Z0-9_]+$/u.test(key) || typeof item !== "string" || item.includes("\0")) throw new Error(`Execution-world environment '${key}' is unsafe.`);
  if (value.instrumentation && (!['node-runtime-hook', 'python-runtime-hook'].includes(value.instrumentation.kind) || !relative(value.instrumentation.entrypoint) || !value.instrumentation.operationId.trim() || value.instrumentation.mode !== undefined && !["causal-observation", "runtime-api-virtualization-v1"].includes(value.instrumentation.mode) || Object.entries(value.instrumentation.controlValues).some(([key, item]) => !key.trim() || !item.trim()))) throw new Error("Execution-world instrumentation request is malformed.");
  if (value.boundaryFabric && value.boundaryAdapter) throw new Error("Execution-world request cannot activate two Boundary Fabric frontends in one process.");
  if (value.boundaryFabric) validateBoundaryFabricPlan(value.boundaryFabric.plan);
  if (value.boundaryAdapter) validateExecutionBoundaryAdapterRequest(value.boundaryAdapter);
}

function validateRestoredState(prepared: PreparedExecutionWorld, request: ExecutionWorldRunRequest, namespaceId: string): void {
  if (prepared.namespaceId !== namespaceId || prepared.restored.parentStateRootSha256 !== request.state.parentStateRootSha256 || prepared.restored.liveResourcesAfter.length) throw new Error("Execution-world driver did not restore a fresh quiescent namespace.");
  const expected = [...request.state.owners].sort((left, right) => left.ownerId.localeCompare(right.ownerId));
  const observed = [...prepared.restored.owners].sort((left, right) => left.ownerId.localeCompare(right.ownerId));
  if (canonical(observed.map(({ ownerId, kind, targetSha256 }) => ({ ownerId, kind, targetSha256 }))) !== canonical(expected) || observed.some(({ targetSha256, observedSha256 }) => targetSha256 !== observedSha256)) throw new Error("Execution-world restored state does not match every declared owner.");
}

function validateDisposedState(value: Awaited<ReturnType<PreparedExecutionWorld["dispose"]>>, namespaceId: string): void {
  if (value.namespaceId !== namespaceId || value.removed !== true || value.liveResourcesAfter.length) throw new Error("Execution-world namespace cleanup is incomplete or still owns live resources.");
}

function validateExecution(value: Awaited<ReturnType<PreparedExecutionWorld["execute"]>>, selection: ExecutionWorldSelection, offer: ExecutionSubstrateOffer): void {
  if (!value.processIdentity.trim() || typeof value.stdout !== "string" || typeof value.stderr !== "string" || Buffer.byteLength(value.stdout) > 4 * 1024 * 1024 || Buffer.byteLength(value.stderr) > 4 * 1024 * 1024 || (value.exitCode === null) === (value.signal === null) || value.exitCode !== null && !Number.isInteger(value.exitCode) || value.signal !== null && !value.signal.trim() || value.boundaryFabric != null && (![value.boundaryFabric.receiptSha256, value.boundaryFabric.frontendImplementationSha256, value.boundaryFabric.initialStateOwnerSha256].every(hex)) || value.boundaryAdapter != null && (![value.boundaryAdapter.receiptSha256, value.boundaryAdapter.frontendImplementationSha256, value.boundaryAdapter.initialStateOwnerSha256].every(hex))) throw new Error("Execution-world process observation is malformed.");
  if (selection.observation === "complete") {
    if (!offer.capabilities.includes("syscall-observation") || !value.accessObservation) throw new Error("Selected execution-world provider omitted its required syscall observation.");
    validateAccessObservation(value.accessObservation, offer);
  } else if (value.accessObservation) validateAccessObservation(value.accessObservation, offer);
}

function validateAccessObservation(value: ProcessAccessObservation, offer: ExecutionSubstrateOffer): void {
  const failures = [
    value.schemaVersion !== 1 && "schema", !value.collector.id.trim() && "collector-id", ![value.collector.implementationSha256, value.collector.conformanceSha256, value.rawSha256].every(hex) && "collector-digest",
    value.collector.implementationSha256 !== offer.implementationSha256 && "implementation", value.collector.conformanceSha256 !== offer.conformance?.conformanceSha256 && "conformance",
    !value.attachedBeforeExec && "pre-exec-attachment", !value.stoppedAfterTreeQuiescence && "tree-quiescence", value.lostEvents !== 0 && "lost-events", value.unsupportedEvents.length > 0 && `unsupported-events:${unsupportedClassificationSummary(value.rawAccounting)}`,
    !value.rawArtifact && "raw-artifact", value.rawArtifact?.schemaVersion !== 1 && "raw-schema", value.rawArtifact?.encryption !== "aes-256-gcm@1" && "raw-encryption", value.rawArtifact?.rawSha256 !== value.rawSha256 && "raw-binding",
    !value.rawArtifact || !/^raw-trace-[a-f0-9]{64}\.json$/u.test(value.rawArtifact.artifactPath) ? "raw-path" : false,
    !value.rawArtifact || value.rawArtifact.artifactPath !== `raw-trace-${value.rawArtifact.artifactSha256}.json` ? "raw-address" : false,
    !value.rawArtifact || ![value.rawArtifact.artifactSha256, value.rawArtifact.plaintextSha256, value.rawArtifact.observationSha256].every(hex) ? "raw-digest" : false,
  ].filter((reason): reason is string => typeof reason === "string");
  if (failures.length) throw new ExecutionWorldCollectorAdmissionError(failures);
  validateRawTraceAccounting(value);
  if (value.accesses.some((item, index) => item.sequence !== index || !item.processId.trim() || item.parentProcessId !== null && !item.parentProcessId.trim() || !/^\d+\.\d+$/u.test(item.timestamp) || !item.object.name.trim() || !["workspace", "rootfs", "support", "world"].includes(item.object.namespace) || !["success", "missing", "denied", "error"].includes(item.result) || item.object.sha256 !== null && !hex(item.object.sha256) || item.object.authority !== null && !item.object.authority.trim() || item.result === "success" && item.object.namespace === "workspace" && (item.kind === "read" || item.kind === "exec") && !hex(item.object.sha256 ?? ""))) throw new Error("Process access observation is malformed, reordered, or lacks process topology, timestamp, or a successful workspace object digest.");
  if (value.accesses.some(({ kind, object }) => kind === "state" && (object.authority === "kernel-process" || object.name.startsWith("kernel-syscall:")))) throw new Error("Process access observation contains a generic kernel-state record instead of a precise normalization.");
  const processIds = new Set(value.accesses.map(({ processId }) => processId));
  if (value.accesses.some(({ parentProcessId }) => parentProcessId !== null && !processIds.has(parentProcessId))) throw new Error("Process access observation references a parent outside the captured process tree.");
  const escaped = value.accesses.filter(({ kind, result, object }) => (kind === "connect" || kind === "dns") && result === "success" && !isLoopbackObject(object.name));
  if (offer.capabilities.includes("sealed-egress") && escaped.length) throw new Error(`A provider claiming sealed egress observed a successful external network access: ${escaped.map(({ kind, object }) => `${kind}:${object.name}`).join(", ")}`);
}

function unsupportedClassificationSummary(accounting: RawTraceAccountingV1): string {
  const counts = new Map<string, number>();
  for (const record of accounting?.records ?? []) if (record.category === "unsupported") counts.set(record.classification, (counts.get(record.classification) ?? 0) + 1);
  return [...counts].sort(([left], [right]) => left.localeCompare(right)).map(([name, count]) => `${name}=${count}`).join("+").slice(0, 800) || "unclassified";
}

function validateRawTraceAccounting(value: ProcessAccessObservation): void {
  const accounting = value.rawAccounting;
  if (!accounting || accounting.schemaVersion !== 1 || accounting.algorithm !== "resolve-strace-line-accounting@1" || accounting.rawSha256 !== value.rawSha256 || !hex(accounting.traceSetSha256) || !hex(accounting.accountingSha256) || !Array.isArray(accounting.traceFiles) || !accounting.traceFiles.length || !Array.isArray(accounting.records) || !accounting.categoryCounts || !Number.isInteger(accounting.rawLineCount) || accounting.rawLineCount < 1 || accounting.records.length !== accounting.rawLineCount) throw new Error("Process access raw trace accounting is missing, malformed, or does not bind the raw bundle.");
  const { accountingSha256: _accountingSha256, ...unsigned } = accounting;
  if (accounting.accountingSha256 !== sha(canonical(unsigned)) || accounting.traceSetSha256 !== sha(canonical(accounting.traceFiles))) throw new Error("Process access raw trace accounting digest is invalid.");
  const categories: RawTraceAccountingCategory[] = ["normalized", "noncausal", "unsupported", "terminal-metadata"];
  if (Object.keys(accounting.categoryCounts).sort().join("\0") !== [...categories].sort().join("\0") || categories.some((category) => !Number.isInteger(accounting.categoryCounts[category]) || accounting.categoryCounts[category] < 0 || accounting.categoryCounts[category] !== accounting.records.filter((record) => record.category === category).length)) throw new Error("Process access raw trace accounting category totals are invalid.");
  const files = new Map<string, { sha256: string; lineCount: number }>();
  for (const file of accounting.traceFiles) {
    if (!/^trace\.\d+$/u.test(file.name) || !hex(file.sha256) || !Number.isInteger(file.lineCount) || file.lineCount < 1 || files.has(file.name)) throw new Error("Process access raw trace accounting file inventory is invalid.");
    files.set(file.name, file);
  }
  const coordinates = new Set<string>(), normalized: number[] = [];
  for (const [index, record] of accounting.records.entries()) {
    const file = files.get(record.traceFile), coordinate = `${record.traceFile}:${record.lineNumber}`;
    if (record.sequence !== index || !file || !Number.isInteger(record.lineNumber) || record.lineNumber < 1 || record.lineNumber > file.lineCount || coordinates.has(coordinate) || !hex(record.lineSha256) || !categories.includes(record.category) || !/^[a-z0-9][a-z0-9:._-]{0,159}$/u.test(record.classification) || record.normalizedSequences.some((sequence) => !Number.isInteger(sequence) || sequence < 0)) throw new Error("Process access raw trace accounting record is malformed, duplicated, or reordered.");
    if (record.category === "normalized" && !record.normalizedSequences.length || record.category !== "normalized" && record.normalizedSequences.length) throw new Error("Process access raw trace accounting assigns normalized accesses to the wrong category.");
    coordinates.add(coordinate); normalized.push(...record.normalizedSequences);
  }
  if (coordinates.size !== accounting.traceFiles.reduce((sum, file) => sum + file.lineCount, 0)) throw new Error("Process access raw trace accounting omits one or more raw lines.");
  if (normalized.length !== value.accesses.length || normalized.some((sequence, index) => sequence !== index)) throw new Error("Process access raw trace accounting does not bind every normalized access exactly once.");
  if (accounting.categoryCounts.unsupported !== value.unsupportedEvents.length || accounting.categoryCounts.unsupported !== 0) throw new Error("Process access raw trace accounting contains unsupported raw records.");
}

function isLoopbackObject(name: string): boolean {
  return /^(?:127(?:\.\d{1,3}){3}:|\[?::1\]?:|localhost:)/iu.test(name);
}

function limitationsFor(offer: ExecutionSubstrateOffer, selection: ExecutionWorldSelection): string[] {
  const limitations: string[] = [];
  if (selection.observation === "unavailable") limitations.push("Host has no selected conformant syscall/access collector; the process transcript is not a complete dynamic slice.");
  if (!offer.capabilities.includes("deterministic-time")) limitations.push("Process observed the substrate clock; time-dependent behavior requires a controlled adapter or repetition.");
  if (!offer.capabilities.includes("deterministic-randomness")) limitations.push("Process entropy is not virtualized; randomness-dependent behavior requires a controlled adapter or seeded product hook.");
  if (!offer.capabilities.includes("deterministic-scheduling")) limitations.push("OS thread scheduling is not deterministic; concurrency claims require a scheduler-capable provider.");
  return limitations;
}

function withCapabilities(requirements: ExecutionRequirements, additions: ExecutionCapability[]): ExecutionRequirements {
  return { ...requirements, requiredCapabilities: [...new Set([...requirements.requiredCapabilities, ...additions])] };
}
function validateCausalClosureBinding(value: ExecutionWorldCausalClosureBinding | null): void {
  if (value !== null && (!value || (value.mode !== "optional" && value.mode !== "required") || value.scope !== "global" || !hex(value.digest))) throw new Error("Execution-world causal closure binding is malformed.");
}

function relative(value: string): boolean { return value === "." || Boolean(value) && !value.startsWith("/") && !value.startsWith("./") && !value.includes("\\") && !value.split("/").some((item) => !item || item === "." || item === ".."); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:execution-world:v1\0").update(canonical(value)).digest("hex"); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
