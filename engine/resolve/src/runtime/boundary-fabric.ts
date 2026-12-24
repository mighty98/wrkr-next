import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

export interface BoundaryFabricPlanV1 {
  schemaVersion: 1;
  adapter: { id: string; protocol: string; version: string; features: string[]; implementationSha256: string; conformanceSha256: string };
  transport: { kind: "http"; clientEnvironment: string[] };
  stateOwnerId: string;
  initialState: unknown;
  exchanges: Array<{
    id: string;
    operationId: string;
    transactionId: string | null;
    request: { method: string; path: string; bodySha256: string; bodyBytes: number; headers?: Record<string, string>; forbiddenHeaders?: string[] };
    response: { status: number; headers: Record<string, string>; bodyBase64: string };
    stateBefore: unknown;
    stateAfter: unknown;
  }>;
}

export interface BoundaryFabricEventV1 {
  sequence: number;
  exchangeId: string;
  operationId: string;
  transactionId: string | null;
  method: string;
  path: string;
  requestBytes: number;
  responseBytes: number;
  requestCommitment: string;
  requestHeadersCommitment: string;
  responseCommitment: string;
  stateBeforeSha256: string;
  stateAfterSha256: string;
}

export interface BoundaryFabricReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-boundary-fabric@1";
  runId: string;
  planSha256: string;
  adapterImplementationSha256: string;
  adapterConformanceSha256: string;
  stateOwnerId: string;
  initialStateSha256: string;
  finalStateSha256: string;
  events: BoundaryFabricEventV1[];
  completed: true;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

/**
 * Host-owned semantic kernel shared by protocol frontends. It is intentionally
 * transport-free: HTTP, Redis, Postgres, message and ABI adapters translate
 * native frames into this one deterministic exchange contract. Product code
 * receives response bytes, never the commitment key or mutable state object.
 */
export class BoundaryFabricKernel {
  readonly #plan: BoundaryFabricPlanV1;
  readonly #key: Buffer;
  readonly #planSha256: string;
  readonly #runId: string;
  #state: unknown;
  #events: BoundaryFabricEventV1[] = [];
  #closed = false;

  constructor(plan: BoundaryFabricPlanV1, key: Uint8Array, runId = `FABRIC-${randomUUID()}`) {
    validateBoundaryFabricPlan(plan); requireKey(key);
    this.#plan = structuredClone(plan); this.#key = Buffer.from(key); this.#state = structuredClone(plan.initialState); this.#planSha256 = sha(canonical(plan)); this.#runId = runId;
  }

  get planSha256(): string { return this.#planSha256; }
  get pendingExchangeIds(): string[] { return this.#plan.exchanges.slice(this.#events.length).map(({ id }) => id); }

  exchange(input: { method: string; path: string; body: Uint8Array | string; headers?: Record<string, string> }): { status: number; headers: Record<string, string>; body: Buffer; event: BoundaryFabricEventV1 } {
    if (this.#closed) throw new Error("Boundary Fabric run is already closed.");
    const expected = this.#plan.exchanges[this.#events.length];
    if (!expected) throw new Error("Boundary Fabric observed an undeclared extra exchange.");
    const request = Buffer.from(input.body), method = input.method.toUpperCase();
    const headers = normalizeHeaders(input.headers ?? {}), expectedHeaders = normalizeHeaders(expected.request.headers ?? {}), forbiddenHeaders = expected.request.forbiddenHeaders ?? [];
    if (method !== expected.request.method || input.path !== expected.request.path || request.byteLength !== expected.request.bodyBytes || sha(request) !== expected.request.bodySha256 || Object.entries(expectedHeaders).some(([name, value]) => headers[name] !== value) || forbiddenHeaders.some((name) => headers[name] !== undefined)) throw new Error(`Boundary Fabric exchange '${expected.id}' did not match its exact method, path, body, or header contract.`);
    const before = boundaryRunStateCommitment(this.#state, this.#key, this.#runId);
    if (before !== boundaryRunStateCommitment(expected.stateBefore, this.#key, this.#runId)) throw new Error(`Boundary Fabric state before '${expected.id}' is discontinuous.`);
    this.#state = structuredClone(expected.stateAfter);
    const response = Buffer.from(expected.response.bodyBase64, "base64"), sequence = this.#events.length;
    const event: BoundaryFabricEventV1 = {
      sequence, exchangeId: expected.id, operationId: expected.operationId, transactionId: expected.transactionId,
      method, path: input.path, requestBytes: request.byteLength, responseBytes: response.byteLength,
      requestCommitment: commitment(this.#key, this.#runId, sequence, "request", request), requestHeadersCommitment: commitment(this.#key, this.#runId, sequence, "request-headers", Buffer.from(canonical(expectedHeaders))), responseCommitment: commitment(this.#key, this.#runId, sequence, "response", response),
      stateBeforeSha256: before, stateAfterSha256: boundaryRunStateCommitment(this.#state, this.#key, this.#runId),
    };
    this.#events.push(event);
    return { status: expected.response.status, headers: { ...expected.response.headers }, body: response, event: structuredClone(event) };
  }

  finalize(issuedAt = new Date().toISOString()): BoundaryFabricReceiptV1 {
    if (this.#closed) throw new Error("Boundary Fabric run is already closed.");
    if (this.#events.length !== this.#plan.exchanges.length) throw new Error(`Boundary Fabric cannot close with pending exchanges: ${this.pendingExchangeIds.join(", ")}.`);
    this.#closed = true;
    const unsigned = {
      schemaVersion: 1 as const, issuer: "resolve-boundary-fabric@1" as const, runId: this.#runId, planSha256: this.#planSha256,
      adapterImplementationSha256: this.#plan.adapter.implementationSha256, adapterConformanceSha256: this.#plan.adapter.conformanceSha256,
      stateOwnerId: this.#plan.stateOwnerId, initialStateSha256: boundaryRunStateCommitment(this.#plan.initialState, this.#key, this.#runId), finalStateSha256: boundaryRunStateCommitment(this.#state, this.#key, this.#runId),
      events: structuredClone(this.#events), completed: true as const, nonce: randomUUID(), issuedAt,
    };
    return { ...unsigned, hmacSha256: sign(this.#key, unsigned) };
  }
}

export function verifyBoundaryFabricReceipt(receipt: BoundaryFabricReceiptV1, plan: BoundaryFabricPlanV1, key: Uint8Array): string {
  validateBoundaryFabricPlan(plan); requireKey(key);
  const { hmacSha256, ...unsigned } = receipt;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-boundary-fabric@1" || receipt.completed !== true || !hex(hmacSha256) || !Number.isFinite(Date.parse(receipt.issuedAt)) || receipt.planSha256 !== sha(canonical(plan)) || receipt.adapterImplementationSha256 !== plan.adapter.implementationSha256 || receipt.adapterConformanceSha256 !== plan.adapter.conformanceSha256 || receipt.stateOwnerId !== plan.stateOwnerId || receipt.initialStateSha256 !== boundaryRunStateCommitment(plan.initialState, key, receipt.runId) || receipt.events.length !== plan.exchanges.length || receipt.events.some((event, index) => {
    const expected = plan.exchanges[index]!;
    return event.sequence !== index || event.exchangeId !== expected.id || event.operationId !== expected.operationId || event.transactionId !== expected.transactionId || event.method !== expected.request.method || event.path !== expected.request.path || event.requestBytes !== expected.request.bodyBytes || event.responseBytes !== Buffer.from(expected.response.bodyBase64, "base64").byteLength || event.requestHeadersCommitment !== commitment(Buffer.from(key), receipt.runId, index, "request-headers", Buffer.from(canonical(normalizeHeaders(expected.request.headers ?? {})))) || event.stateBeforeSha256 !== boundaryRunStateCommitment(expected.stateBefore, key, receipt.runId) || event.stateAfterSha256 !== boundaryRunStateCommitment(expected.stateAfter, key, receipt.runId) || ![event.requestCommitment, event.requestHeadersCommitment, event.responseCommitment, event.stateBeforeSha256, event.stateAfterSha256].every(hex);
  }) || !safeEqual(hmacSha256, sign(Buffer.from(key), unsigned))) throw new Error("Boundary Fabric receipt is malformed, incomplete, unauthenticated, or belongs to another plan.");
  for (let index = 1; index < receipt.events.length; index += 1) if (receipt.events[index - 1]!.stateAfterSha256 !== receipt.events[index]!.stateBeforeSha256) throw new Error("Boundary Fabric receipt contains a discontinuous state history.");
  if (receipt.finalStateSha256 !== (receipt.events.at(-1)?.stateAfterSha256 ?? receipt.initialStateSha256)) throw new Error("Boundary Fabric receipt final state is inconsistent.");
  return sha(canonical(receipt));
}

export function validateBoundaryFabricPlan(plan: BoundaryFabricPlanV1): void {
  const planBytes = Buffer.byteLength(canonical(plan));
  if (plan.schemaVersion !== 1 || planBytes > 16_000_000 || !plan.adapter.id.trim() || !plan.adapter.protocol.trim() || !plan.adapter.version.trim() || !plan.adapter.features.length || ![plan.adapter.implementationSha256, plan.adapter.conformanceSha256].every(hex) || plan.transport.kind !== "http" || new Set(plan.transport.clientEnvironment).size !== plan.transport.clientEnvironment.length || plan.transport.clientEnvironment.some((name) => !/^[A-Z][A-Z0-9_]{0,127}$/u.test(name) || name.startsWith("RESOLVE_")) || !plan.stateOwnerId.trim() || !plan.exchanges.length || plan.exchanges.length > 10_000 || new Set(plan.exchanges.map(({ id }) => id)).size !== plan.exchanges.length) throw new Error("Boundary Fabric plan identity or bounded size is invalid.");
  let responseBytes = 0;
  let expectedState = sha(canonical(plan.initialState));
  for (const exchange of plan.exchanges) {
    const requestHeaders = exchange.request.headers ?? {}, forbiddenHeaders = exchange.request.forbiddenHeaders ?? [];
    const encodedResponseBytes = canonicalBase64(exchange.response.bodyBase64) ? Buffer.from(exchange.response.bodyBase64, "base64").byteLength : Number.MAX_SAFE_INTEGER; responseBytes += encodedResponseBytes;
    if (!exchange.id.trim() || !exchange.operationId.trim() || !/^[A-Z][A-Z0-9_-]{0,31}$/u.test(exchange.request.method) || !exchange.request.path.startsWith("/") || !hex(exchange.request.bodySha256) || !Number.isSafeInteger(exchange.request.bodyBytes) || exchange.request.bodyBytes < 0 || Object.keys(requestHeaders).length > 128 || Object.entries(requestHeaders).some(([name, value]) => !/^[a-z0-9-]+$/u.test(name) || name !== name.toLowerCase() || value.length > 8192 || /[\r\n]/u.test(value)) || new Set(forbiddenHeaders).size !== forbiddenHeaders.length || forbiddenHeaders.some((name) => !/^[a-z0-9-]+$/u.test(name) || requestHeaders[name] !== undefined) || !Number.isInteger(exchange.response.status) || exchange.response.status < 100 || exchange.response.status > 599 || Object.entries(exchange.response.headers).some(([name, value]) => !/^[a-z0-9-]+$/u.test(name) || /[\r\n]/u.test(value)) || encodedResponseBytes > 4_000_000 || responseBytes > 64_000_000 || Buffer.byteLength(canonical(exchange.stateBefore)) > 4_000_000 || Buffer.byteLength(canonical(exchange.stateAfter)) > 4_000_000 || sha(canonical(exchange.stateBefore)) !== expectedState) throw new Error(`Boundary Fabric exchange '${exchange.id}' is invalid, oversized, or state-discontinuous.`);
    expectedState = sha(canonical(exchange.stateAfter));
  }
}
function canonicalBase64(value: string): boolean { try { return Buffer.from(value, "base64").toString("base64") === value; } catch { return false; } }
function normalizeHeaders(value: Record<string, string>): Record<string, string> { return Object.fromEntries(Object.entries(value).map(([name, item]): [string, string] => [name.toLowerCase(), String(item)]).sort(([a], [b]) => a.localeCompare(b))); }
function commitment(key: Buffer, runId: string, sequence: number, direction: string, bytes: Buffer): string { return createHmac("sha256", key).update("resolve:boundary-payload:v1\0").update(runId).update("\0").update(String(sequence)).update("\0").update(direction).update("\0").update(bytes).digest("hex"); }
export function boundaryPlanStateCommitment(plan: BoundaryFabricPlanV1, key: Uint8Array): string { requireKey(key); return createHmac("sha256", key).update("resolve:boundary-plan-state:v1\0").update(sha(canonical(plan))).update("\0").update(canonical(plan.initialState)).digest("hex"); }
function boundaryRunStateCommitment(value: unknown, key: Uint8Array, runId: string): string { return createHmac("sha256", key).update("resolve:boundary-run-state:v1\0").update(runId).update("\0").update(canonical(value)).digest("hex"); }
function sign(key: Buffer, value: object): string { return createHmac("sha256", key).update("resolve:boundary-fabric:v1\0").update(canonical(value)).digest("hex"); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Boundary Fabric key must contain at least 32 bytes."); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown, seen = new WeakSet<object>()): unknown { if (Array.isArray(value)) { if (seen.has(value)) throw new Error("Boundary Fabric values must be acyclic."); seen.add(value); const result = value.map((item) => stable(item, seen)); seen.delete(value); return result; } if (value && typeof value === "object") { if (seen.has(value)) throw new Error("Boundary Fabric values must be acyclic."); seen.add(value); const result = Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item, seen)])); seen.delete(value); return result; } return value; }
