import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export type BoundaryAdapterCapability = "byte-stream" | "tcp" | "exact-frame-boundaries" | "exact-state" | "explicit-lifecycle" | "schedule-control" | "disconnect-fault";
export type BoundaryDisconnectPhase = "before-ingress" | "before-egress";

export interface BoundaryAdapterManifestV1 {
  schemaVersion: 1;
  id: string;
  protocol: string;
  version: string;
  implementationSha256: string;
  conformance: { suiteId: string; receiptSha256: string; testedImplementationSha256: string; testedAt: string; expiresAt: string };
  capabilities: BoundaryAdapterCapability[];
  lifecycle: { connectionScope: "single-run"; open: "explicit"; close: "explicit"; reuse: "forbidden" };
  transport: { kind: "byte-stream"; network: "tcp"; framing: "uint32be-length-prefix" };
  frameNormalization: { id: "resolve-byte-frame@1"; maxFrameBytes: number; segmentationIndependent: true; preservesPayloadBytes: true };
  controls: { scheduling: "exact-frame-order"; faults: Array<`disconnect-${BoundaryDisconnectPhase}`> };
}

export interface BoundaryAdapterTrustedIdentityV1 { id: string; implementationSha256: string; conformanceSha256: string }

/** The kernel sees semantic channels, frame types and opaque bytes. HTTP
 * methods, TCP sockets, protobuf and database verbs belong only in adapters. */
export interface BoundarySemanticPlanV1 {
  schemaVersion: 1;
  adapter: { id: string; protocol: string; version: string; implementationSha256: string; conformanceSha256: string };
  transport: { kind: string; framing: string };
  stateOwnerId: string;
  initialState: unknown;
  exchanges: Array<{
    id: string;
    operationId: string;
    transactionId: string | null;
    ingress: { channel: string; frameType: string; payloadSha256: string; payloadBytes: number };
    egress: { channel: string; frameType: string; payloadBase64: string };
    stateBefore: unknown;
    stateAfter: unknown;
  }>;
}

export interface BoundarySemanticEventV1 {
  sequence: number;
  exchangeId: string;
  operationId: string;
  transactionId: string | null;
  ingressChannel: string;
  ingressFrameType: string;
  egressChannel: string;
  egressFrameType: string;
  ingressBytes: number;
  egressBytes: number;
  ingressCommitment: string;
  egressCommitment: string;
  stateBeforeSha256: string;
  stateAfterSha256: string;
}

export interface BoundarySemanticReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-boundary-semantic-kernel@1";
  runId: string;
  planSha256: string;
  stateOwnerId: string;
  initialStateSha256: string;
  finalStateSha256: string;
  events: BoundarySemanticEventV1[];
  completed: true;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export class BoundarySemanticKernel {
  readonly #plan: BoundarySemanticPlanV1;
  readonly #key: Buffer;
  readonly #runId: string;
  readonly #planSha256: string;
  #state: unknown;
  #events: BoundarySemanticEventV1[] = [];
  #closed = false;

  constructor(plan: BoundarySemanticPlanV1, key: Uint8Array, runId = `SEMANTIC-${randomUUID()}`) {
    validateBoundarySemanticPlan(plan); requireKey(key);
    this.#plan = structuredClone(plan); this.#key = Buffer.from(key); this.#runId = runId;
    this.#planSha256 = sha(canonical(plan)); this.#state = structuredClone(plan.initialState);
  }
  get runId(): string { return this.#runId; }
  get pendingExchangeIds(): string[] { return this.#plan.exchanges.slice(this.#events.length).map(({ id }) => id); }

  exchange(input: { channel: string; frameType: string; payload: Uint8Array }): { channel: string; frameType: string; payload: Buffer; event: BoundarySemanticEventV1 } {
    if (this.#closed) throw new Error("Boundary semantic kernel is already closed.");
    const expected = this.#plan.exchanges[this.#events.length];
    if (!expected) throw new Error("Boundary semantic kernel observed an undeclared extra exchange.");
    const payload = Buffer.from(input.payload);
    if (input.channel !== expected.ingress.channel || input.frameType !== expected.ingress.frameType || payload.byteLength !== expected.ingress.payloadBytes || sha(payload) !== expected.ingress.payloadSha256) throw new Error(`Boundary semantic exchange '${expected.id}' did not match its exact normalized channel, frame type, or payload.`);
    const before = stateCommitment(this.#state, this.#key, this.#runId);
    if (before !== stateCommitment(expected.stateBefore, this.#key, this.#runId)) throw new Error(`Boundary semantic state before '${expected.id}' is discontinuous.`);
    this.#state = structuredClone(expected.stateAfter);
    const response = Buffer.from(expected.egress.payloadBase64, "base64"), sequence = this.#events.length;
    const event: BoundarySemanticEventV1 = {
      sequence, exchangeId: expected.id, operationId: expected.operationId, transactionId: expected.transactionId,
      ingressChannel: input.channel, ingressFrameType: input.frameType, egressChannel: expected.egress.channel, egressFrameType: expected.egress.frameType,
      ingressBytes: payload.byteLength, egressBytes: response.byteLength,
      ingressCommitment: payloadCommitment(this.#key, this.#runId, sequence, "ingress", payload),
      egressCommitment: payloadCommitment(this.#key, this.#runId, sequence, "egress", response),
      stateBeforeSha256: before, stateAfterSha256: stateCommitment(this.#state, this.#key, this.#runId),
    };
    this.#events.push(event);
    return { channel: expected.egress.channel, frameType: expected.egress.frameType, payload: response, event: structuredClone(event) };
  }

  finalize(issuedAt = new Date().toISOString()): BoundarySemanticReceiptV1 {
    if (this.#closed) throw new Error("Boundary semantic kernel is already closed.");
    if (this.#events.length !== this.#plan.exchanges.length) throw new Error(`Boundary semantic kernel cannot close with pending exchanges: ${this.pendingExchangeIds.join(", ")}.`);
    this.#closed = true;
    const unsigned = {
      schemaVersion: 1 as const, issuer: "resolve-boundary-semantic-kernel@1" as const, runId: this.#runId, planSha256: this.#planSha256,
      stateOwnerId: this.#plan.stateOwnerId, initialStateSha256: stateCommitment(this.#plan.initialState, this.#key, this.#runId), finalStateSha256: stateCommitment(this.#state, this.#key, this.#runId),
      events: structuredClone(this.#events), completed: true as const, nonce: randomUUID(), issuedAt,
    };
    return { ...unsigned, hmacSha256: semanticSign(unsigned, this.#key) };
  }
}

export function verifyBoundarySemanticReceipt(receipt: BoundarySemanticReceiptV1, plan: BoundarySemanticPlanV1, key: Uint8Array): string {
  validateBoundarySemanticPlan(plan); requireKey(key);
  const { hmacSha256, ...unsigned } = receipt;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-boundary-semantic-kernel@1" || receipt.completed !== true || !hex(hmacSha256) || !Number.isFinite(Date.parse(receipt.issuedAt))
    || receipt.planSha256 !== sha(canonical(plan)) || receipt.stateOwnerId !== plan.stateOwnerId || receipt.initialStateSha256 !== stateCommitment(plan.initialState, key, receipt.runId)
    || receipt.events.length !== plan.exchanges.length || receipt.events.some((event, index) => {
      const expected = plan.exchanges[index]!, response = Buffer.from(expected.egress.payloadBase64, "base64");
      return event.sequence !== index || event.exchangeId !== expected.id || event.operationId !== expected.operationId || event.transactionId !== expected.transactionId
        || event.ingressChannel !== expected.ingress.channel || event.ingressFrameType !== expected.ingress.frameType || event.egressChannel !== expected.egress.channel || event.egressFrameType !== expected.egress.frameType
        || event.ingressBytes !== expected.ingress.payloadBytes || event.egressBytes !== response.byteLength || event.egressCommitment !== payloadCommitment(key, receipt.runId, index, "egress", response)
        || event.stateBeforeSha256 !== stateCommitment(expected.stateBefore, key, receipt.runId) || event.stateAfterSha256 !== stateCommitment(expected.stateAfter, key, receipt.runId)
        || ![event.ingressCommitment, event.egressCommitment, event.stateBeforeSha256, event.stateAfterSha256].every(hex);
    }) || !safeEqual(hmacSha256, semanticSign(unsigned, key))) throw new Error("Boundary semantic receipt is malformed, incomplete, unauthenticated, or belongs to another plan.");
  for (let index = 1; index < receipt.events.length; index += 1) if (receipt.events[index - 1]!.stateAfterSha256 !== receipt.events[index]!.stateBeforeSha256) throw new Error("Boundary semantic receipt contains discontinuous state history.");
  if (receipt.finalStateSha256 !== (receipt.events.at(-1)?.stateAfterSha256 ?? receipt.initialStateSha256)) throw new Error("Boundary semantic receipt final state is inconsistent.");
  return sha(canonical(receipt));
}

export interface BoundaryAdapterControlsV1 {
  schedule: { exchangeIds: string[]; egressChunkBytes: number | null };
  faults: Array<{ exchangeId: string; phase: BoundaryDisconnectPhase; action: "disconnect" }>;
}
export interface BoundaryAdapterLifecycleEventV1 { sequence: number; kind: "connect" | "ingress-frame" | "egress-frame" | "disconnect"; exchangeId: string | null; bytes: number; commitment: string }
export interface BoundaryAdapterRunReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-boundary-adapter-host@1";
  runId: string;
  connectionId: string;
  adapter: { id: string; protocol: string; version: string; implementationSha256: string; conformanceSha256: string };
  transport: BoundaryAdapterManifestV1["transport"];
  controlsSha256: string;
  lifecycle: BoundaryAdapterLifecycleEventV1[];
  semantic: BoundarySemanticReceiptV1;
  scope: { connectionCount: 1; exchangeCount: number; lifecycleComplete: true; exactFrameOrder: true; exactState: true };
  claims: { universal: false; absenceProved: false; alternateSchedulesCovered: false; transportOnly: true };
  limitations: string[];
  issuedAt: string;
  hmacSha256: string;
}
export interface BoundaryAdapterSessionV1 {
  readonly adapter: BoundaryAdapterManifestV1;
  readonly state: "created" | "connected" | "disconnected" | "faulted" | "finalized";
  connect(): void;
  receive(chunk: Uint8Array): Buffer[];
  disconnect(graceful?: boolean): void;
  finalize(issuedAt?: string): BoundaryAdapterRunReceiptV1;
}
export interface BoundaryFabricAdapterModuleV1 {
  manifest: BoundaryAdapterManifestV1;
  create(input: { plan: BoundarySemanticPlanV1; key: Uint8Array; runId: string; connectionId: string; controls: BoundaryAdapterControlsV1 }): BoundaryAdapterSessionV1;
}

export class BoundaryFabricAdapterRegistry {
  readonly #modules = new Map<string, BoundaryFabricAdapterModuleV1>();
  load(module: BoundaryFabricAdapterModuleV1, trusted: BoundaryAdapterTrustedIdentityV1, now = new Date()): void {
    validateManifest(module.manifest, now);
    if (module.manifest.id !== trusted.id || module.manifest.implementationSha256 !== trusted.implementationSha256 || module.manifest.conformance.receiptSha256 !== trusted.conformanceSha256) throw new Error("Boundary adapter does not match its host-trusted implementation and conformance identity.");
    if (this.#modules.has(module.manifest.id)) throw new Error(`Boundary adapter '${module.manifest.id}' is already loaded.`);
    this.#modules.set(module.manifest.id, module);
  }
  manifests(): BoundaryAdapterManifestV1[] { return [...this.#modules.values()].map(({ manifest }) => structuredClone(manifest)).sort((left, right) => left.id.localeCompare(right.id)); }
  open(input: { adapterId: string; requiredCapabilities: BoundaryAdapterCapability[]; plan: BoundarySemanticPlanV1; key: Uint8Array; runId?: string; connectionId: string; controls?: BoundaryAdapterControlsV1; now?: Date }): BoundaryAdapterSessionV1 {
    const module = this.#modules.get(input.adapterId);
    if (!module) throw new Error(`Boundary adapter '${input.adapterId}' is not loaded.`);
    const manifest = module.manifest;
    if (unique(input.requiredCapabilities).some((capability) => !manifest.capabilities.includes(capability))) throw new Error("Loaded boundary adapter lacks a required executable capability.");
    if (!input.connectionId.trim()) throw new Error("Boundary adapter requires an exact connection identity.");
    const controls = input.controls ?? { schedule: { exchangeIds: input.plan.exchanges.map(({ id }) => id), egressChunkBytes: null }, faults: [] };
    validateBoundaryAdapterContract(input.plan, manifest, controls, input.now ?? new Date());
    return module.create({ plan: input.plan, key: input.key, runId: input.runId ?? `ADAPTER-${randomUUID()}`, connectionId: input.connectionId, controls });
  }
}

/** Genuine non-HTTP frontend: arbitrary TCP segmentation is normalized into
 * unsigned-32-bit-length-prefixed byte frames before entering the kernel. */
export function createLengthPrefixedTcpBoundaryAdapter(input: { id: string; version: string; implementationSha256: string; conformance: BoundaryAdapterManifestV1["conformance"]; maxFrameBytes?: number }): BoundaryFabricAdapterModuleV1 {
  const manifest: BoundaryAdapterManifestV1 = {
    schemaVersion: 1, id: input.id, protocol: "opaque-byte-stream/tcp", version: input.version, implementationSha256: input.implementationSha256, conformance: structuredClone(input.conformance),
    capabilities: ["byte-stream", "tcp", "exact-frame-boundaries", "exact-state", "explicit-lifecycle", "schedule-control", "disconnect-fault"],
    lifecycle: { connectionScope: "single-run", open: "explicit", close: "explicit", reuse: "forbidden" }, transport: { kind: "byte-stream", network: "tcp", framing: "uint32be-length-prefix" },
    frameNormalization: { id: "resolve-byte-frame@1", maxFrameBytes: input.maxFrameBytes ?? 4_000_000, segmentationIndependent: true, preservesPayloadBytes: true },
    controls: { scheduling: "exact-frame-order", faults: ["disconnect-before-ingress", "disconnect-before-egress"] },
  };
  return { manifest, create: (request) => new LengthPrefixedTcpSession(manifest, request) };
}

class LengthPrefixedTcpSession implements BoundaryAdapterSessionV1 {
  readonly adapter: BoundaryAdapterManifestV1;
  readonly #kernel: BoundarySemanticKernel;
  readonly #plan: BoundarySemanticPlanV1;
  readonly #key: Buffer;
  readonly #runId: string;
  readonly #connectionId: string;
  readonly #controls: BoundaryAdapterControlsV1;
  #state: BoundaryAdapterSessionV1["state"] = "created";
  #buffer = Buffer.alloc(0);
  #lifecycle: BoundaryAdapterLifecycleEventV1[] = [];
  #exchangeIndex = 0;
  #failure: string | null = null;
  constructor(manifest: BoundaryAdapterManifestV1, input: { plan: BoundarySemanticPlanV1; key: Uint8Array; runId: string; connectionId: string; controls: BoundaryAdapterControlsV1 }) {
    requireKey(input.key); this.adapter = structuredClone(manifest); this.#plan = structuredClone(input.plan); this.#key = Buffer.from(input.key); this.#runId = input.runId; this.#connectionId = input.connectionId; this.#controls = structuredClone(input.controls); this.#kernel = new BoundarySemanticKernel(input.plan, input.key, input.runId);
  }
  get state(): BoundaryAdapterSessionV1["state"] { return this.#state; }
  connect(): void { if (this.#state !== "created") throw new Error("TCP boundary connection can be opened exactly once."); this.#state = "connected"; this.#record("connect", null, Buffer.alloc(0)); }
  receive(chunk: Uint8Array): Buffer[] {
    if (this.#state !== "connected") throw new Error("TCP boundary cannot receive bytes outside an open connection.");
    if (!chunk.byteLength) return [];
    const outputs: Buffer[] = [];
    try {
      this.#buffer = Buffer.concat([this.#buffer, Buffer.from(chunk)]);
      const bound = Math.min(64_000_000, (this.#plan.exchanges.length + 1) * (this.adapter.frameNormalization.maxFrameBytes + 4));
      if (this.#buffer.byteLength > bound) throw new Error("TCP boundary buffered bytes exceed the bounded run capacity.");
      while (this.#buffer.byteLength >= 4) {
        const length = this.#buffer.readUInt32BE(0);
        if (length > this.adapter.frameNormalization.maxFrameBytes) throw new Error("TCP boundary frame exceeds the adapter's conformance bound.");
        if (this.#buffer.byteLength < length + 4) break;
        const frame = this.#buffer.subarray(4, length + 4); this.#buffer = this.#buffer.subarray(length + 4);
        const expectedId = this.#controls.schedule.exchangeIds[this.#exchangeIndex]; this.#tripFault(expectedId, "before-ingress");
        const expected = this.#plan.exchanges[this.#exchangeIndex];
        if (!expected) throw new Error("TCP boundary observed an undeclared extra frame.");
        if (expected.id !== expectedId) throw new Error("TCP boundary schedule diverged from the semantic plan.");
        const result = this.#kernel.exchange({ channel: expected.ingress.channel, frameType: expected.ingress.frameType, payload: frame });
        this.#record("ingress-frame", expected.id, frame); this.#tripFault(expected.id, "before-egress");
        const encoded = encodeFrame(result.payload); this.#record("egress-frame", expected.id, encoded);
        outputs.push(...fragment(encoded, this.#controls.schedule.egressChunkBytes)); this.#exchangeIndex += 1;
      }
      return outputs;
    } catch (error) { this.#failure = error instanceof Error ? error.message : String(error); this.#state = "faulted"; throw error; }
  }
  disconnect(graceful = true): void {
    if (this.#state !== "connected") throw new Error("TCP boundary disconnect requires an open healthy connection.");
    this.#record("disconnect", null, Buffer.alloc(0)); this.#state = "disconnected";
    if (!graceful || this.#buffer.byteLength || this.#kernel.pendingExchangeIds.length) this.#failure = "TCP boundary disconnected before its exact frame/state plan completed.";
  }
  finalize(issuedAt = new Date().toISOString()): BoundaryAdapterRunReceiptV1 {
    if (this.#state === "finalized") throw new Error("TCP boundary session is already finalized.");
    if (this.#state !== "disconnected" || this.#failure) throw new Error(`TCP boundary session cannot certify an incomplete or faulted lifecycle${this.#failure ? `: ${this.#failure}` : "."}`);
    const semantic = this.#kernel.finalize(issuedAt);
    const unsigned = {
      schemaVersion: 1 as const, issuer: "resolve-boundary-adapter-host@1" as const, runId: this.#runId, connectionId: this.#connectionId,
      adapter: { id: this.adapter.id, protocol: this.adapter.protocol, version: this.adapter.version, implementationSha256: this.adapter.implementationSha256, conformanceSha256: this.adapter.conformance.receiptSha256 },
      transport: this.adapter.transport, controlsSha256: sha(canonical(this.#controls)), lifecycle: structuredClone(this.#lifecycle), semantic,
      scope: { connectionCount: 1 as const, exchangeCount: semantic.events.length, lifecycleComplete: true as const, exactFrameOrder: true as const, exactState: true as const },
      claims: { universal: false as const, absenceProved: false as const, alternateSchedulesCovered: false as const, transportOnly: true as const },
      limitations: ["Receipt covers one scripted connection and its exact normalized frames only.", "Unobserved peers, alternate schedules, kernel behavior and global absence remain outside this receipt."], issuedAt,
    };
    this.#state = "finalized"; return { ...unsigned, hmacSha256: adapterSign(unsigned, this.#key) };
  }
  #tripFault(exchangeId: string | undefined, phase: BoundaryDisconnectPhase): void {
    const fault = this.#controls.faults.find((candidate) => candidate.exchangeId === exchangeId && candidate.phase === phase);
    if (!fault) return; this.#failure = `Controlled ${fault.action} at ${phase} for '${exchangeId}'.`; this.#state = "faulted"; throw new Error(this.#failure);
  }
  #record(kind: BoundaryAdapterLifecycleEventV1["kind"], exchangeId: string | null, bytes: Uint8Array): void {
    const sequence = this.#lifecycle.length, value = Buffer.from(bytes);
    this.#lifecycle.push({ sequence, kind, exchangeId, bytes: value.byteLength, commitment: lifecycleCommitment(this.#key, this.#runId, this.#connectionId, sequence, kind, value) });
  }
}

export function verifyBoundaryAdapterRunReceipt(receipt: BoundaryAdapterRunReceiptV1, plan: BoundarySemanticPlanV1, manifest: BoundaryAdapterManifestV1, controls: BoundaryAdapterControlsV1, key: Uint8Array): string {
  requireKey(key); validateBoundarySemanticPlan(plan); validateManifest(manifest, new Date(receipt.issuedAt)); validateControls(controls, plan, manifest);
  const { hmacSha256, ...unsigned } = receipt, expectedAdapter = { id: manifest.id, protocol: manifest.protocol, version: manifest.version, implementationSha256: manifest.implementationSha256, conformanceSha256: manifest.conformance.receiptSha256 };
  const expectedLifecycle = [{ kind: "connect", exchangeId: null, bytes: 0 }, ...plan.exchanges.flatMap((exchange) => [
    { kind: "ingress-frame", exchangeId: exchange.id, bytes: exchange.ingress.payloadBytes },
    { kind: "egress-frame", exchangeId: exchange.id, bytes: Buffer.from(exchange.egress.payloadBase64, "base64").byteLength + 4 },
  ]), { kind: "disconnect", exchangeId: null, bytes: 0 }];
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-boundary-adapter-host@1" || !hex(hmacSha256) || !Number.isFinite(Date.parse(receipt.issuedAt))
    || !receipt.runId.trim() || !receipt.connectionId.trim() || receipt.semantic.runId !== receipt.runId || receipt.semantic.issuedAt !== receipt.issuedAt
    || canonical(receipt.adapter) !== canonical(expectedAdapter) || canonical(receipt.transport) !== canonical(manifest.transport) || receipt.controlsSha256 !== sha(canonical(controls))
    || receipt.scope.connectionCount !== 1 || receipt.scope.exchangeCount !== plan.exchanges.length || !receipt.scope.lifecycleComplete || !receipt.scope.exactFrameOrder || !receipt.scope.exactState
    || receipt.claims.universal !== false || receipt.claims.absenceProved !== false || receipt.claims.alternateSchedulesCovered !== false || receipt.claims.transportOnly !== true
    || !receipt.limitations.length || receipt.lifecycle.length !== expectedLifecycle.length || receipt.lifecycle.some((event, index) => {
      const expected = expectedLifecycle[index];
      return event.sequence !== index || !hex(event.commitment) || !expected || event.kind !== expected.kind || event.exchangeId !== expected.exchangeId || event.bytes !== expected.bytes;
    })
    || !safeEqual(hmacSha256, adapterSign(unsigned, key))) throw new Error("Boundary adapter receipt is malformed, over-scoped, incomplete, or unauthenticated.");
  verifyBoundarySemanticReceipt(receipt.semantic, plan, key); return sha(canonical(receipt));
}

export function validateBoundarySemanticPlan(plan: BoundarySemanticPlanV1): void {
  if (plan.schemaVersion !== 1 || !plan.adapter.id.trim() || !plan.adapter.protocol.trim() || !plan.adapter.version.trim() || !hex(plan.adapter.implementationSha256) || !hex(plan.adapter.conformanceSha256)
    || !plan.transport.kind.trim() || !plan.transport.framing.trim() || !plan.stateOwnerId.trim() || !plan.exchanges.length || plan.exchanges.length > 10_000
    || new Set(plan.exchanges.map(({ id }) => id)).size !== plan.exchanges.length || Buffer.byteLength(canonical(plan)) > 16_000_000) throw new Error("Boundary semantic plan identity or bounded size is invalid.");
  let expectedState = sha(canonical(plan.initialState)), totalResponseBytes = 0;
  for (const exchange of plan.exchanges) {
    const responseBytes = canonicalBase64(exchange.egress.payloadBase64) ? Buffer.from(exchange.egress.payloadBase64, "base64").byteLength : Number.MAX_SAFE_INTEGER; totalResponseBytes += responseBytes;
    if (!exchange.id.trim() || !exchange.operationId.trim() || !exchange.ingress.channel.trim() || !exchange.ingress.frameType.trim() || !exchange.egress.channel.trim() || !exchange.egress.frameType.trim()
      || !hex(exchange.ingress.payloadSha256) || !Number.isSafeInteger(exchange.ingress.payloadBytes) || exchange.ingress.payloadBytes < 0 || exchange.ingress.payloadBytes > 4_000_000
      || responseBytes > 4_000_000 || totalResponseBytes > 64_000_000 || Buffer.byteLength(canonical(exchange.stateBefore)) > 4_000_000 || Buffer.byteLength(canonical(exchange.stateAfter)) > 4_000_000
      || sha(canonical(exchange.stateBefore)) !== expectedState) throw new Error(`Boundary semantic exchange '${exchange.id}' is invalid, oversized, or state-discontinuous.`);
    expectedState = sha(canonical(exchange.stateAfter));
  }
}

/** Stable reset-owner commitment for a semantic boundary fixture. This uses
 * the provider's host key (not the per-attempt adapter key), so reset can be
 * certified before the target is released while neither plan state nor key is
 * exposed to that target. */
export function boundarySemanticPlanStateCommitment(plan: BoundarySemanticPlanV1, key: Uint8Array): string {
  validateBoundarySemanticPlan(plan); requireKey(key);
  return createHmac("sha256", key).update("resolve:boundary-semantic-plan-state:v1\0").update(sha(canonical(plan))).update("\0").update(canonical(plan.initialState)).digest("hex");
}

/** Fail-closed host admission for an adapter fixture. Adapters may normalize
 * different protocols, but the kernel admits only a live measured identity,
 * its exact transport, bounded frames and an executable finite schedule. */
export function validateBoundaryAdapterContract(plan: BoundarySemanticPlanV1, manifest: BoundaryAdapterManifestV1, controls: BoundaryAdapterControlsV1, now = new Date()): void {
  validateManifest(manifest, now); validateBoundarySemanticPlan(plan);
  const identity = plan.adapter;
  if (identity.id !== manifest.id || identity.protocol !== manifest.protocol || identity.version !== manifest.version || identity.implementationSha256 !== manifest.implementationSha256 || identity.conformanceSha256 !== manifest.conformance.receiptSha256) throw new Error("Boundary plan is bound to a different adapter identity.");
  if (plan.transport.kind !== manifest.transport.kind || plan.transport.framing !== manifest.transport.framing) throw new Error("Boundary plan transport is incompatible with the loaded adapter.");
  if (plan.exchanges.some(({ ingress, egress }) => ingress.payloadBytes > manifest.frameNormalization.maxFrameBytes || Buffer.from(egress.payloadBase64, "base64").byteLength > manifest.frameNormalization.maxFrameBytes)) throw new Error("Boundary plan contains a frame beyond the loaded adapter's conformance bound.");
  validateControls(controls, plan, manifest);
}

function validateManifest(value: BoundaryAdapterManifestV1, now: Date): void {
  const testedAt = Date.parse(value.conformance.testedAt), expiresAt = Date.parse(value.conformance.expiresAt);
  if (value.schemaVersion !== 1 || !value.id.trim() || !value.protocol.trim() || !value.version.trim() || !hex(value.implementationSha256) || !value.conformance.suiteId.trim() || !hex(value.conformance.receiptSha256)
    || value.conformance.testedImplementationSha256 !== value.implementationSha256 || !Number.isFinite(testedAt) || !Number.isFinite(expiresAt) || testedAt > now.getTime() || expiresAt <= testedAt || expiresAt <= now.getTime()
    || new Set(value.capabilities).size !== value.capabilities.length || value.capabilities.some((capability) => !ADAPTER_CAPABILITIES.has(capability))
    || value.lifecycle.connectionScope !== "single-run" || value.lifecycle.open !== "explicit" || value.lifecycle.close !== "explicit" || value.lifecycle.reuse !== "forbidden"
    || value.transport.kind !== "byte-stream" || value.transport.network !== "tcp" || value.transport.framing !== "uint32be-length-prefix" || value.frameNormalization.id !== "resolve-byte-frame@1"
    || !value.frameNormalization.segmentationIndependent || !value.frameNormalization.preservesPayloadBytes || !Number.isInteger(value.frameNormalization.maxFrameBytes) || value.frameNormalization.maxFrameBytes < 1 || value.frameNormalization.maxFrameBytes > 4_000_000
    || value.controls.scheduling !== "exact-frame-order" || !value.controls.faults.includes("disconnect-before-ingress") || !value.controls.faults.includes("disconnect-before-egress")) throw new Error("Boundary adapter manifest is malformed, expired, unconformed, or unsupported.");
}
function validateControls(controls: BoundaryAdapterControlsV1, plan: BoundarySemanticPlanV1, manifest: BoundaryAdapterManifestV1): void {
  const expected = plan.exchanges.map(({ id }) => id), ids = new Set(expected);
  if (canonical(controls.schedule.exchangeIds) !== canonical(expected) || controls.schedule.egressChunkBytes !== null && (!Number.isInteger(controls.schedule.egressChunkBytes) || controls.schedule.egressChunkBytes < 1 || controls.schedule.egressChunkBytes > manifest.frameNormalization.maxFrameBytes + 4)
    || new Set(controls.faults.map(({ exchangeId, phase }) => `${exchangeId}\0${phase}`)).size !== controls.faults.length
    || controls.faults.some(({ exchangeId, phase, action }) => !ids.has(exchangeId) || action !== "disconnect" || !manifest.controls.faults.includes(`disconnect-${phase}`))) throw new Error("Boundary adapter fault or schedule controls are invalid or exceed conformance.");
}
function encodeFrame(payload: Uint8Array): Buffer { const result = Buffer.allocUnsafe(payload.byteLength + 4); result.writeUInt32BE(payload.byteLength, 0); Buffer.from(payload).copy(result, 4); return result; }
function fragment(value: Buffer, size: number | null): Buffer[] { if (size === null || size >= value.byteLength) return [value]; const result: Buffer[] = []; for (let offset = 0; offset < value.byteLength; offset += size) result.push(value.subarray(offset, Math.min(value.byteLength, offset + size))); return result; }
function canonicalBase64(value: string): boolean { try { return Buffer.from(value, "base64").toString("base64") === value; } catch { return false; } }
function payloadCommitment(key: Uint8Array, runId: string, sequence: number, direction: string, value: Uint8Array): string { return createHmac("sha256", key).update("resolve:boundary-semantic-payload:v1\0").update(runId).update("\0").update(String(sequence)).update("\0").update(direction).update("\0").update(value).digest("hex"); }
function stateCommitment(value: unknown, key: Uint8Array, runId: string): string { return createHmac("sha256", key).update("resolve:boundary-semantic-state:v1\0").update(runId).update("\0").update(canonical(value)).digest("hex"); }
function lifecycleCommitment(key: Uint8Array, runId: string, connectionId: string, sequence: number, kind: string, bytes: Uint8Array): string { return createHmac("sha256", key).update("resolve:boundary-adapter-lifecycle:v1\0").update(runId).update("\0").update(connectionId).update("\0").update(String(sequence)).update("\0").update(kind).update("\0").update(bytes).digest("hex"); }
function semanticSign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:boundary-semantic-receipt:v1\0").update(canonical(value)).digest("hex"); }
function adapterSign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:boundary-adapter-run:v1\0").update(canonical(value)).digest("hex"); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Boundary adapter key must contain at least 32 bytes."); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function unique<T extends string>(values: readonly T[]): T[] { return [...new Set(values)].sort() as T[]; }
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown, seen = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) { if (seen.has(value)) throw new Error("Boundary adapter values must be acyclic."); seen.add(value); const result = value.map((item) => stable(item, seen)); seen.delete(value); return result; }
  if (value && typeof value === "object") { if (seen.has(value)) throw new Error("Boundary adapter values must be acyclic."); seen.add(value); const result = Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item, seen)])); seen.delete(value); return result; }
  return value;
}
const ADAPTER_CAPABILITIES = new Set<BoundaryAdapterCapability>(["byte-stream", "tcp", "exact-frame-boundaries", "exact-state", "explicit-lifecycle", "schedule-control", "disconnect-fault"]);
