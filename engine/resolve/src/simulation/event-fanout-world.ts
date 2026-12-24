import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

type JsonScalar = string | number | boolean | null;
export type EventPredicateV1 =
  | { op: "always" }
  | { op: "equals"; path: string[]; value: JsonScalar }
  | { op: "present"; path: string[]; value: boolean }
  | { op: "one-of"; path: string[]; values: JsonScalar[] }
  | { op: "all"; predicates: EventPredicateV1[] }
  | { op: "any"; predicates: EventPredicateV1[] }
  | { op: "not"; predicate: EventPredicateV1 };

export interface RecordedEventCassetteV1 {
  schemaVersion: 1;
  cassetteId: string;
  boundaryId: string;
  eventType: string;
  payload: unknown;
  payloadSha256: string;
  capture: {
    rawCaptureSha256: string;
    capturedAt: string;
    source: "authorized-live-capture";
    scrubberId: string;
    scrubberImplementationSha256: string;
    scrubReceiptSha256: string;
    schemaSha256: string;
    schemaValidationReceiptSha256: string;
  };
  hostMac: string;
}

export interface CassetteParityReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-cassette-parity@1";
  cassetteId: string;
  adapter: { id: string; version: string; implementationSha256: string; conformanceReceiptSha256: string };
  cases: Array<{
    caseId: string;
    liveRawSha256: string;
    liveNormalizedEventSha256: string;
    replayNormalizedEventSha256: string;
  }>;
  checkedAt: string;
  hostMac: string;
}

export interface EventRoutingManifestV1 {
  schemaVersion: 1;
  manifestId: string;
  source: {
    path: string;
    sourceSha256: string;
    graphReceiptSha256: string;
    extractionAdapterId: string;
    extractionAdapterVersion: string;
    extractionImplementationSha256: string;
    extractionConformanceReceiptSha256: string;
    extractionReceiptSha256: string;
    allBranchesEnumerated: true;
  };
  routes: Array<{
    branchId: string;
    predicate: EventPredicateV1;
    receipts: { minimum: number; maximum: number };
  }>;
  hostMac: string;
}

export interface DeterministicSchedulerClosureReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-deterministic-scheduler-closure@1";
  closureId: string;
  routingManifestSha256: string;
  graphReceiptSha256: string;
  scheduler: { id: string; version: string; implementationSha256: string; conformanceReceiptSha256: string };
  coverage: {
    attachedBeforeInjection: true;
    rootHandlerCompleted: true;
    activitiesObserved: true;
    messagesObserved: true;
    timersObserved: true;
    egressSealed: true;
  };
  terminal: { pendingActivities: 0; pendingMessages: 0; pendingTimers: 0; escapedWork: 0 };
  issuedAt: string;
  hostMac: string;
}

export interface EventFanoutReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-event-fanout-world@1";
  runId: string;
  cassetteId: string;
  cassetteSha256: string;
  parityReceiptSha256: string;
  routingManifestId: string;
  routingManifestSha256: string;
  eventSha256: string;
  expected: Array<{ branchId: string; minimum: number; maximum: number }>;
  observed: Array<{ sequence: number; branchId: string; receiptSha256: string; causalParentSha256: string }>;
  absentBranchIds: string[];
  quiescence: {
    mode: "owned-deterministic-scheduler";
    rootHandlerCompleted: true;
    pendingActivities: 0;
    pendingMessages: 0;
    pendingTimers: 0;
    escapedWork: 0;
    closureReceiptSha256: string;
  };
  claims: { exactExpectedSet: true; unexpectedBranchesAbsent: true; quiescenceProved: true; universal: false };
  issuedAt: string;
  hostMac: string;
}

/**
 * Host-owned event injector and fan-out court. It does not emulate a vendor.
 * It replays one reality-anchored event into the real application handler and
 * proves the exact configured branch set after a deterministic scheduler has
 * reached quiescence.
 */
export class EventFanoutWorld {
  readonly #key: Buffer;
  readonly #cassette: RecordedEventCassetteV1;
  readonly #parity: CassetteParityReceiptV1;
  readonly #routing: EventRoutingManifestV1;
  readonly #runId: string;
  readonly #expected: EventFanoutReceiptV1["expected"];
  readonly #activities = new Set<string>();
  readonly #messages = new Set<string>();
  readonly #timers = new Set<string>();
  readonly #observed: EventFanoutReceiptV1["observed"] = [];
  #rootStarted = false;
  #rootCompleted = false;
  #escapedWork = 0;
  #closed = false;

  constructor(input: { key: Uint8Array; cassette: RecordedEventCassetteV1; cassetteKey?: Uint8Array; parity: CassetteParityReceiptV1; parityKey?: Uint8Array; routing: EventRoutingManifestV1; runId?: string }) {
    requireKey(input.key);
    verifyRecordedEventCassette(input.cassette, input.cassetteKey ?? input.key);
    verifyCassetteParity(input.parity, input.cassette, input.parityKey ?? input.cassetteKey ?? input.key);
    verifyEventRoutingManifest(input.routing, input.key);
    this.#key = Buffer.from(input.key);
    this.#cassette = structuredClone(input.cassette);
    this.#parity = structuredClone(input.parity);
    this.#routing = structuredClone(input.routing);
    this.#runId = input.runId ?? `EVENT-${randomUUID()}`;
    this.#expected = deriveExpectedFanout(input.routing, input.cassette.payload);
  }

  event(): unknown {
    this.#requireOpen();
    if (this.#rootStarted) throw new Error("Recorded event can be injected exactly once per world.");
    this.#rootStarted = true;
    return structuredClone(this.#cassette.payload);
  }

  completeRootHandler(): void {
    this.#requireOpen();
    if (!this.#rootStarted || this.#rootCompleted) throw new Error("Root handler lifecycle is invalid.");
    this.#rootCompleted = true;
  }

  beginActivity(id: string): void { this.#begin(this.#activities, id, "activity"); }
  endActivity(id: string): void { this.#end(this.#activities, id, "activity"); }
  enqueueMessage(id: string): void { this.#begin(this.#messages, id, "message"); }
  settleMessage(id: string): void { this.#end(this.#messages, id, "message"); }
  scheduleTimer(id: string): void { this.#begin(this.#timers, id, "timer"); }
  settleTimer(id: string): void { this.#end(this.#timers, id, "timer"); }

  noteEscapedWork(): void {
    this.#requireOpen();
    this.#escapedWork += 1;
  }

  emitBranchReceipt(input: { branchId: string; receiptSha256: string; causalParentSha256?: string }): void {
    this.#requireOpen();
    if (!this.#rootStarted) throw new Error("A branch cannot fire before event injection.");
    if (!hex(input.receiptSha256)) throw new Error("Branch receipt must be a SHA-256 commitment.");
    const known = this.#routing.routes.some(({ branchId }) => branchId === input.branchId);
    if (!known) throw new Error(`Observed branch '${input.branchId}' is absent from the attested routing manifest.`);
    const eventSha256 = sha(canonical(this.#cassette.payload));
    this.#observed.push({ sequence: this.#observed.length, branchId: input.branchId, receiptSha256: input.receiptSha256, causalParentSha256: input.causalParentSha256 ?? eventSha256 });
  }

  finalize(input: { closure: DeterministicSchedulerClosureReceiptV1; issuedAt?: string }): EventFanoutReceiptV1 {
    this.#requireOpen();
    const closureReceiptSha256 = verifyDeterministicSchedulerClosure(input.closure, this.#routing, this.#key);
    if (!this.#rootStarted || !this.#rootCompleted) throw new Error("Fan-out world cannot close before the real root handler completes.");
    if (this.#activities.size || this.#messages.size || this.#timers.size || this.#escapedWork) {
      throw new Error(`Fan-out world is not quiescent: activities=${this.#activities.size}, messages=${this.#messages.size}, timers=${this.#timers.size}, escaped=${this.#escapedWork}.`);
    }
    for (const expected of this.#expected) {
      const count = this.#observed.filter(({ branchId }) => branchId === expected.branchId).length;
      if (count < expected.minimum || count > expected.maximum) throw new Error(`Branch '${expected.branchId}' emitted ${count} receipt(s); routing requires ${expected.minimum}..${expected.maximum}.`);
    }
    const expectedIds = new Set(this.#expected.map(({ branchId }) => branchId));
    const unexpected = this.#observed.find(({ branchId }) => !expectedIds.has(branchId));
    if (unexpected) throw new Error(`Branch '${unexpected.branchId}' fired even though routing configuration excludes it.`);
    const eventSha256 = sha(canonical(this.#cassette.payload));
    if (this.#observed.some(({ causalParentSha256 }) => causalParentSha256 !== eventSha256)) throw new Error("A branch receipt is not causally parented by the injected event.");
    this.#closed = true;
    const observed = structuredClone(this.#observed), present = new Set(observed.map(({ branchId }) => branchId));
    const unsigned = {
      schemaVersion: 1 as const, issuer: "resolve-event-fanout-world@1" as const, runId: this.#runId,
      cassetteId: this.#cassette.cassetteId, cassetteSha256: cassetteDigest(this.#cassette), parityReceiptSha256: signedDigest(this.#parity),
      routingManifestId: this.#routing.manifestId, routingManifestSha256: signedDigest(this.#routing), eventSha256,
      expected: structuredClone(this.#expected), observed,
      absentBranchIds: this.#routing.routes.map(({ branchId }) => branchId).filter((id) => !present.has(id)).sort(),
      quiescence: { mode: "owned-deterministic-scheduler" as const, rootHandlerCompleted: true as const, pendingActivities: 0 as const, pendingMessages: 0 as const, pendingTimers: 0 as const, escapedWork: 0 as const, closureReceiptSha256 },
      claims: { exactExpectedSet: true as const, unexpectedBranchesAbsent: true as const, quiescenceProved: true as const, universal: false as const },
      issuedAt: input.issuedAt ?? new Date().toISOString(),
    };
    return { ...unsigned, hostMac: sign("resolve:event-fanout-receipt:v1", unsigned, this.#key) };
  }

  #begin(set: Set<string>, id: string, kind: string): void {
    this.#requireOpen();
    if (!this.#rootStarted || !id.trim() || set.has(id)) throw new Error(`Owned ${kind} lifecycle is invalid.`);
    set.add(id);
  }
  #end(set: Set<string>, id: string, kind: string): void {
    this.#requireOpen();
    if (!set.delete(id)) throw new Error(`Owned ${kind} '${id}' was not pending.`);
  }
  #requireOpen(): void { if (this.#closed) throw new Error("Event fan-out world is already closed."); }
}

export function sealRecordedEventCassette(input: Omit<RecordedEventCassetteV1, "schemaVersion" | "payloadSha256" | "hostMac">, key: Uint8Array): RecordedEventCassetteV1 {
  requireKey(key);
  const unsigned = { schemaVersion: 1 as const, ...structuredClone(input), payloadSha256: sha(canonical(input.payload)) };
  validateCassette(unsigned);
  return { ...unsigned, hostMac: sign("resolve:recorded-event-cassette:v1", unsigned, key) };
}

export function verifyRecordedEventCassette(value: RecordedEventCassetteV1, key: Uint8Array): string {
  requireKey(key); validateCassette(value);
  const { hostMac, ...unsigned } = value;
  if (!safe(hostMac, sign("resolve:recorded-event-cassette:v1", unsigned, key))) throw new Error("Recorded event cassette is unauthenticated or changed.");
  return cassetteDigest(value);
}

export function sealCassetteParity(input: Omit<CassetteParityReceiptV1, "schemaVersion" | "issuer" | "hostMac">, cassette: RecordedEventCassetteV1, key: Uint8Array): CassetteParityReceiptV1 {
  requireKey(key); verifyRecordedEventCassette(cassette, key);
  const unsigned = { schemaVersion: 1 as const, issuer: "resolve-cassette-parity@1" as const, ...structuredClone(input) };
  validateParity(unsigned, cassette);
  return { ...unsigned, hostMac: sign("resolve:cassette-parity:v1", unsigned, key) };
}

export function verifyCassetteParity(value: CassetteParityReceiptV1, cassette: RecordedEventCassetteV1, key: Uint8Array): string {
  requireKey(key); verifyRecordedEventCassette(cassette, key); validateParity(value, cassette);
  const { hostMac, ...unsigned } = value;
  if (!safe(hostMac, sign("resolve:cassette-parity:v1", unsigned, key))) throw new Error("Cassette parity receipt is unauthenticated or changed.");
  return signedDigest(value);
}

export function sealEventRoutingManifest(input: Omit<EventRoutingManifestV1, "schemaVersion" | "hostMac">, key: Uint8Array): EventRoutingManifestV1 {
  requireKey(key);
  const unsigned = { schemaVersion: 1 as const, ...structuredClone(input) };
  validateRouting(unsigned);
  return { ...unsigned, hostMac: sign("resolve:event-routing-manifest:v1", unsigned, key) };
}

export function verifyEventRoutingManifest(value: EventRoutingManifestV1, key: Uint8Array): string {
  requireKey(key); validateRouting(value);
  const { hostMac, ...unsigned } = value;
  if (!safe(hostMac, sign("resolve:event-routing-manifest:v1", unsigned, key))) throw new Error("Event routing manifest is unauthenticated or changed.");
  return signedDigest(value);
}

export function sealDeterministicSchedulerClosure(input: Omit<DeterministicSchedulerClosureReceiptV1, "schemaVersion" | "issuer" | "routingManifestSha256" | "graphReceiptSha256" | "hostMac">, routing: EventRoutingManifestV1, key: Uint8Array): DeterministicSchedulerClosureReceiptV1 {
  requireKey(key); verifyEventRoutingManifest(routing, key);
  const unsigned = { schemaVersion: 1 as const, issuer: "resolve-deterministic-scheduler-closure@1" as const, ...structuredClone(input), routingManifestSha256: signedDigest(routing), graphReceiptSha256: routing.source.graphReceiptSha256 };
  validateSchedulerClosure(unsigned, routing);
  return { ...unsigned, hostMac: sign("resolve:deterministic-scheduler-closure:v1", unsigned, key) };
}

export function verifyDeterministicSchedulerClosure(value: DeterministicSchedulerClosureReceiptV1, routing: EventRoutingManifestV1, key: Uint8Array): string {
  requireKey(key); verifyEventRoutingManifest(routing, key); validateSchedulerClosure(value, routing);
  const { hostMac, ...unsigned } = value;
  if (!safe(hostMac, sign("resolve:deterministic-scheduler-closure:v1", unsigned, key))) throw new Error("Deterministic scheduler closure is unauthenticated or changed.");
  return signedDigest(value);
}

export function deriveExpectedFanout(manifest: EventRoutingManifestV1, event: unknown): EventFanoutReceiptV1["expected"] {
  return manifest.routes.filter(({ predicate }) => evaluate(predicate, event)).map(({ branchId, receipts }) => ({ branchId, ...receipts })).sort((left, right) => left.branchId.localeCompare(right.branchId));
}

export function verifyEventFanoutReceipt(input: { receipt: EventFanoutReceiptV1; cassette: RecordedEventCassetteV1; cassetteKey?: Uint8Array; parity: CassetteParityReceiptV1; parityKey?: Uint8Array; routing: EventRoutingManifestV1; key: Uint8Array }): string {
  const { receipt, cassette, parity, routing, key } = input;
  requireKey(key); verifyRecordedEventCassette(cassette, input.cassetteKey ?? key); verifyCassetteParity(parity, cassette, input.parityKey ?? input.cassetteKey ?? key); verifyEventRoutingManifest(routing, key);
  const { hostMac, ...unsigned } = receipt, expected = deriveExpectedFanout(routing, cassette.payload), eventSha256 = sha(canonical(cassette.payload));
  const present = new Set(receipt.observed.map(({ branchId }) => branchId));
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-event-fanout-world@1" || !receipt.runId.trim() || receipt.cassetteId !== cassette.cassetteId || receipt.cassetteSha256 !== cassetteDigest(cassette)
    || receipt.parityReceiptSha256 !== signedDigest(parity) || receipt.routingManifestId !== routing.manifestId || receipt.routingManifestSha256 !== signedDigest(routing) || receipt.eventSha256 !== eventSha256
    || canonical(receipt.expected) !== canonical(expected) || canonical(receipt.absentBranchIds) !== canonical(routing.routes.map(({ branchId }) => branchId).filter((id) => !present.has(id)).sort())
    || canonical(receipt.quiescence) !== canonical({ mode: "owned-deterministic-scheduler", rootHandlerCompleted: true, pendingActivities: 0, pendingMessages: 0, pendingTimers: 0, escapedWork: 0, closureReceiptSha256: receipt.quiescence.closureReceiptSha256 })
    || !hex(receipt.quiescence.closureReceiptSha256) || canonical(receipt.claims) !== canonical({ exactExpectedSet: true, unexpectedBranchesAbsent: true, quiescenceProved: true, universal: false })
    || !Number.isFinite(Date.parse(receipt.issuedAt)) || receipt.observed.some((item, index) => item.sequence !== index || !routing.routes.some(({ branchId }) => branchId === item.branchId) || !hex(item.receiptSha256) || item.causalParentSha256 !== eventSha256)
    || !countsMatch(expected, receipt.observed) || !safe(hostMac, sign("resolve:event-fanout-receipt:v1", unsigned, key))) throw new Error("Event fan-out receipt is incomplete, over-scoped, unauthenticated, or belongs to another world.");
  return signedDigest(receipt);
}

/** Re-authenticate a persisted run receipt when its private corpus is not
 * deliberately copied into publication state. Full semantic verification is
 * performed at issuance; this check proves the exact admitted bytes came from
 * that host authority and still carry closed-world/quiescence claims. */
export function verifyEventFanoutReceiptAuthentication(receipt: EventFanoutReceiptV1, key: Uint8Array): string {
  requireKey(key);
  const { hostMac, ...unsigned } = receipt;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-event-fanout-world@1" || !receipt.runId.trim() || !receipt.cassetteId.trim() || !receipt.routingManifestId.trim()
    || ![receipt.cassetteSha256, receipt.parityReceiptSha256, receipt.routingManifestSha256, receipt.eventSha256, receipt.quiescence.closureReceiptSha256].every(hex)
    || canonical(receipt.quiescence) !== canonical({ mode: "owned-deterministic-scheduler", rootHandlerCompleted: true, pendingActivities: 0, pendingMessages: 0, pendingTimers: 0, escapedWork: 0, closureReceiptSha256: receipt.quiescence.closureReceiptSha256 })
    || canonical(receipt.claims) !== canonical({ exactExpectedSet: true, unexpectedBranchesAbsent: true, quiescenceProved: true, universal: false })
    || !Number.isFinite(Date.parse(receipt.issuedAt)) || receipt.observed.some((item, index) => item.sequence !== index || !item.branchId.trim() || !hex(item.receiptSha256) || !hex(item.causalParentSha256))
    || !safe(hostMac, sign("resolve:event-fanout-receipt:v1", unsigned, key))) throw new Error("Persisted event fan-out receipt failed host authentication or closure validation.");
  return signedDigest(receipt);
}

function evaluate(predicate: EventPredicateV1, event: unknown): boolean {
  if (predicate.op === "always") return true;
  if (predicate.op === "all") return predicate.predicates.every((item) => evaluate(item, event));
  if (predicate.op === "any") return predicate.predicates.some((item) => evaluate(item, event));
  if (predicate.op === "not") return !evaluate(predicate.predicate, event);
  const found = lookup(event, predicate.path);
  if (predicate.op === "present") return found.present === predicate.value;
  if (!found.present || !scalar(found.value)) return false;
  if (predicate.op === "equals") return Object.is(found.value, predicate.value);
  return predicate.values.some((value) => Object.is(found.value, value));
}

function lookup(value: unknown, path: string[]): { present: boolean; value?: unknown } {
  let current = value;
  for (const part of path) {
    if (!current || typeof current !== "object" || Array.isArray(current) || !Object.prototype.hasOwnProperty.call(current, part)) return { present: false };
    current = (current as Record<string, unknown>)[part];
  }
  return { present: true, value: current };
}

function validateCassette(value: Omit<RecordedEventCassetteV1, "hostMac"> | RecordedEventCassetteV1): void {
  const capture = value.capture;
  if (value.schemaVersion !== 1 || !value.cassetteId.trim() || !value.boundaryId.trim() || !value.eventType.trim() || value.payloadSha256 !== sha(canonical(value.payload)) || Buffer.byteLength(canonical(value.payload)) > 16_000_000
    || capture.source !== "authorized-live-capture" || !Number.isFinite(Date.parse(capture.capturedAt)) || !capture.scrubberId.trim()
    || ![capture.rawCaptureSha256, capture.scrubberImplementationSha256, capture.scrubReceiptSha256, capture.schemaSha256, capture.schemaValidationReceiptSha256].every(hex)) throw new Error("Recorded event cassette lacks valid live, scrub, schema, or payload provenance.");
}

function validateParity(value: Omit<CassetteParityReceiptV1, "hostMac"> | CassetteParityReceiptV1, cassette: RecordedEventCassetteV1): void {
  if (value.schemaVersion !== 1 || value.issuer !== "resolve-cassette-parity@1" || value.cassetteId !== cassette.cassetteId || !Number.isFinite(Date.parse(value.checkedAt)) || !value.adapter.id.trim() || !value.adapter.version.trim()
    || ![value.adapter.implementationSha256, value.adapter.conformanceReceiptSha256].every(hex) || !value.cases.length || new Set(value.cases.map(({ caseId }) => caseId)).size !== value.cases.length
    || value.cases.some(({ caseId, liveRawSha256, liveNormalizedEventSha256, replayNormalizedEventSha256 }) => !caseId.trim() || ![liveRawSha256, liveNormalizedEventSha256, replayNormalizedEventSha256].every(hex) || liveNormalizedEventSha256 !== replayNormalizedEventSha256)
    || !value.cases.some(({ liveRawSha256, liveNormalizedEventSha256 }) => liveRawSha256 === cassette.capture.rawCaptureSha256 && liveNormalizedEventSha256 === cassette.payloadSha256)) throw new Error("Cassette lacks passing live-to-replay differential parity for its exact recording.");
}

function validateRouting(value: Omit<EventRoutingManifestV1, "hostMac"> | EventRoutingManifestV1): void {
  const source = value.source;
  if (value.schemaVersion !== 1 || !value.manifestId.trim() || !source.path.trim() || source.allBranchesEnumerated !== true || !source.extractionAdapterId.trim() || !source.extractionAdapterVersion.trim()
    || ![source.sourceSha256, source.graphReceiptSha256, source.extractionImplementationSha256, source.extractionConformanceReceiptSha256, source.extractionReceiptSha256].every(hex)
    || !value.routes.length || new Set(value.routes.map(({ branchId }) => branchId)).size !== value.routes.length
    || value.routes.some(({ branchId, predicate, receipts }) => !branchId.trim() || !validPredicate(predicate) || !Number.isSafeInteger(receipts.minimum) || !Number.isSafeInteger(receipts.maximum) || receipts.minimum < 0 || receipts.maximum < receipts.minimum || receipts.maximum > 10_000)) throw new Error("Event routing manifest is incomplete, unbounded, or lacks attested config extraction.");
}

function validateSchedulerClosure(value: Omit<DeterministicSchedulerClosureReceiptV1, "hostMac"> | DeterministicSchedulerClosureReceiptV1, routing: EventRoutingManifestV1): void {
  const coverage = value.coverage, terminal = value.terminal;
  if (value.schemaVersion !== 1 || value.issuer !== "resolve-deterministic-scheduler-closure@1" || !value.closureId.trim() || value.routingManifestSha256 !== signedDigest(routing) || value.graphReceiptSha256 !== routing.source.graphReceiptSha256
    || !value.scheduler.id.trim() || !value.scheduler.version.trim() || ![value.scheduler.implementationSha256, value.scheduler.conformanceReceiptSha256].every(hex)
    || coverage.attachedBeforeInjection !== true || coverage.rootHandlerCompleted !== true || coverage.activitiesObserved !== true || coverage.messagesObserved !== true || coverage.timersObserved !== true || coverage.egressSealed !== true
    || terminal.pendingActivities !== 0 || terminal.pendingMessages !== 0 || terminal.pendingTimers !== 0 || terminal.escapedWork !== 0 || !Number.isFinite(Date.parse(value.issuedAt))) throw new Error("Deterministic scheduler closure is incomplete, non-quiescent, or belongs to another graph/routing world.");
}

function validPredicate(value: EventPredicateV1, depth = 0): boolean {
  if (!value || depth > 20) return false;
  if (value.op === "always") return true;
  if (value.op === "not") return validPredicate(value.predicate, depth + 1);
  if (value.op === "all" || value.op === "any") return value.predicates.length > 0 && value.predicates.length <= 100 && value.predicates.every((item) => validPredicate(item, depth + 1));
  if (!value.path.length || value.path.some((part) => !part.trim() || part === "__proto__" || part === "prototype" || part === "constructor")) return false;
  if (value.op === "present") return typeof value.value === "boolean";
  if (value.op === "equals") return scalar(value.value);
  return value.values.length > 0 && value.values.length <= 1_000 && value.values.every(scalar);
}

function countsMatch(expected: EventFanoutReceiptV1["expected"], observed: EventFanoutReceiptV1["observed"]): boolean {
  const expectedIds = new Set(expected.map(({ branchId }) => branchId));
  if (observed.some(({ branchId }) => !expectedIds.has(branchId))) return false;
  return expected.every(({ branchId, minimum, maximum }) => { const count = observed.filter((item) => item.branchId === branchId).length; return count >= minimum && count <= maximum; });
}

function cassetteDigest(value: RecordedEventCassetteV1): string { return signedDigest(value); }
function signedDigest(value: unknown): string { return sha(canonical(value)); }
function scalar(value: unknown): value is JsonScalar { return value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Event fan-out world key must contain at least 32 bytes."); }
function hex(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(sort(value)); }
function sort(value: unknown): unknown { if (Array.isArray(value)) return value.map(sort); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sort(item)])); return value; }
function sign(domain: string, value: unknown, key: Uint8Array): string { return createHmac("sha256", key).update(`${domain}\0${canonical(value)}`).digest("hex"); }
function safe(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
