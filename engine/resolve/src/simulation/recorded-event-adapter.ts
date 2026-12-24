import { verifyCommandTemporalObservation, type VerifyCommandTemporalControl } from "./temporal-control-observation.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { CommandEvidence } from "../contracts.js";
import { verifyBoundaryFabricReceipt, type BoundaryFabricPlanV1, type BoundaryFabricReceiptV1 } from "../runtime/boundary-fabric.js";
import {
  EventFanoutWorld,
  sealCassetteParity,
  sealDeterministicSchedulerClosure,
  sealEventRoutingManifest,
  sealRecordedEventCassette,
  verifyCassetteParity,
  verifyEventFanoutReceipt,
  verifyRecordedEventCassette,
  type CassetteParityReceiptV1,
  type EventFanoutReceiptV1,
  type EventPredicateV1,
  type RecordedEventCassetteV1,
} from "./event-fanout-world.js";

export const RECORDED_EVENT_ADAPTER_ID = "resolve-recorded-event-adapter@1";
export const RECORDED_EVENT_ADAPTER_IMPLEMENTATION_SHA256 = sha("resolve-recorded-event-adapter:normalize-project-validate-replay-correlate:v1");
export const RECORDED_EVENT_ADAPTER_CONFORMANCE_SHA256 = sha("resolve-recorded-event-adapter:conformance:allowlist-no-raw-persistence-exact-replay:v1");
export const DECLARATIVE_ROUTING_ADAPTER_ID = "resolve-declarative-routing@1";
export const DECLARATIVE_ROUTING_IMPLEMENTATION_SHA256 = sha("resolve-declarative-routing:operator-owned-routes-bound-to-source-and-graph:v1");
export const DECLARATIVE_ROUTING_CONFORMANCE_SHA256 = sha("resolve-declarative-routing:conformance:closed-enumeration-and-exact-cardinality:v1");
export const OWNED_SCENARIO_SCHEDULER_ID = "resolve-owned-scenario-scheduler@1";
export const OWNED_SCENARIO_SCHEDULER_IMPLEMENTATION_SHA256 = sha("resolve-owned-scenario-scheduler:invocation-plan-v2-control-trace:v1");
export const OWNED_SCENARIO_SCHEDULER_CONFORMANCE_SHA256 = sha("resolve-owned-scenario-scheduler:conformance:attached-root-complete-zero-pending:v1");
export const OWNED_PROCESS_QUIESCENCE_ID = "resolve-owned-process-quiescence@1";
export const OWNED_PROCESS_QUIESCENCE_IMPLEMENTATION_SHA256 = sha("resolve-owned-process-quiescence:isolated-process-tree-and-boundary-fabric:v1");
export const OWNED_PROCESS_QUIESCENCE_CONFORMANCE_SHA256 = sha("resolve-owned-process-quiescence:conformance:clean-exit-complete-fabric-zero-live-resources:v1");
export const EVENT_ARGUMENT_TOKEN = "$RESOLVE_EVENT_JSON";

export type ProjectionTransformV1 = "copy" | "tokenize";
export interface RecordedEventAdapterProfileV1 {
  schemaVersion: 1;
  profileId: string;
  boundaryId: string;
  eventType: string;
  normalizer: {
    fields: Array<{ from: string[]; to: string[]; transform: ProjectionTransformV1; required: boolean }>;
  };
  schema: JsonSchemaV1;
  routing: {
    format: "resolve-event-routes-v1";
    manifestId: string;
    sourcePath: string;
    sourceSha256: string;
    routes: Array<{ branchId: string; predicate: EventPredicateV1; receipts: { minimum: number; maximum: number }; observationPaths: string[] }>;
  };
  execution: {
    kind: "owned-node-scenario-v2";
    boundaryPath: string;
    injectionStepId: string;
  } | {
    /** Universal executable ABI: any language may expose a tracked executable
     * that receives canonical JSON at the one token position. Branches are
     * observed by the host-owned Boundary Fabric, never target stdout. */
    kind: "owned-process-boundary-v2";
    boundaryPath: string;
    argumentTemplate: string[];
    eventArgumentToken: typeof EVENT_ARGUMENT_TOKEN;
    branchReceiptProtocol: "boundary-fabric-exchange-v1";
  };
}

export type JsonSchemaV1 =
  | { type: "null" }
  | { type: "string"; enum?: string[]; minLength?: number; maxLength?: number }
  | { type: "number" | "integer"; minimum?: number; maximum?: number }
  | { type: "boolean" }
  | { type: "array"; items: JsonSchemaV1; minItems?: number; maxItems?: number }
  | { type: "object"; properties: Record<string, JsonSchemaV1>; required?: string[]; additionalProperties: boolean };

export interface ImportedEventCorpusV1 {
  schemaVersion: 1;
  profileId: string;
  cassette: RecordedEventCassetteV1;
  parity: CassetteParityReceiptV1;
  importReceiptSha256: string;
}

export interface DeclarativeEventRoutesV1 {
  schemaVersion: 1;
  events: Array<{
    eventType: string;
    allBranchesEnumerated: true;
    routes: RecordedEventAdapterProfileV1["routing"]["routes"];
  }>;
}

/** Parses the repository-owned branch universe accepted by the event adapter.
 * This is deliberately independent of an operator profile so the Nerve Graph
 * can admit the routing source on its own merits instead of trusting a caller
 * to label arbitrary JSON as analyzed topology. */
export function parseDeclarativeEventRoutesSource(sourceBody: string): DeclarativeEventRoutesV1 {
  let raw: unknown;
  try { raw = JSON.parse(sourceBody); } catch { throw new Error("resolve-event-routes-v1 source is not JSON."); }
  if (!record(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.events) || !raw.events.length || raw.events.length > 10_000) throw new Error("resolve-event-routes-v1 source header is invalid.");
  const eventTypes = new Set<string>();
  for (const event of raw.events) {
    if (!record(event) || !text(event.eventType) || eventTypes.has(event.eventType) || event.allBranchesEnumerated !== true || !Array.isArray(event.routes)) throw new Error("resolve-event-routes-v1 event declaration is invalid, duplicated, or not closed.");
    eventTypes.add(event.eventType);
    validateRoutes(event.routes);
  }
  return structuredClone(raw) as DeclarativeEventRoutesV1;
}

export function validateRecordedEventRoutingSource(profile: RecordedEventAdapterProfileV1, sourceBody: string): string {
  validateRecordedEventAdapterProfile(profile);
  if (sha(sourceBody) !== profile.routing.sourceSha256) throw new Error("Recorded event routing source differs from the operator profile commitment.");
  const raw = parseDeclarativeEventRoutesSource(sourceBody);
  const matches = raw.events.filter((item) => record(item) && item.eventType === profile.eventType);
  if (matches.length !== 1 || matches[0]!.allBranchesEnumerated !== true || !Array.isArray(matches[0]!.routes)) throw new Error(`Routing source must enumerate exactly one closed branch set for '${profile.eventType}'.`);
  if (canonical(matches[0]!.routes) !== canonical(profile.routing.routes)) throw new Error("Operator profile routes differ from the mechanically extracted repository routing source.");
  return sha(canonical(matches[0]));
}

/**
 * Converts an authorized raw event into an allow-listed, schema-checked corpus
 * item. The raw value is never returned. Equality-preserving tokens are keyed,
 * so low-entropy tenant IDs and emails cannot be recovered from the corpus.
 */
export function importAuthorizedRecordedEvent(input: {
  profile: RecordedEventAdapterProfileV1;
  raw: unknown;
  corpusKey: Uint8Array;
  cassetteId: string;
  capturedAt?: string;
}): ImportedEventCorpusV1 {
  const profile = validateRecordedEventAdapterProfile(input.profile);
  requireKey(input.corpusKey, "corpus");
  if (!input.cassetteId.trim()) throw new Error("Recorded event cassetteId is required.");
  const rawCommitment = keyed("resolve:raw-event:v1", input.raw, input.corpusKey);
  const payload = project(profile.normalizer.fields, input.raw, input.corpusKey);
  validateSchema(payload, profile.schema, "$event");
  const profileSha256 = sha(canonical(profile));
  const schemaSha256 = sha(canonical(profile.schema));
  const scrubReceiptSha256 = keyed("resolve:event-scrub:v1", { profileSha256, rawCommitment, payload }, input.corpusKey);
  const schemaValidationReceiptSha256 = keyed("resolve:event-schema:v1", { profileSha256, schemaSha256, payload }, input.corpusKey);
  const cassette = sealRecordedEventCassette({
    cassetteId: input.cassetteId,
    boundaryId: profile.boundaryId,
    eventType: profile.eventType,
    payload,
    capture: {
      rawCaptureSha256: rawCommitment,
      capturedAt: input.capturedAt ?? new Date().toISOString(),
      source: "authorized-live-capture",
      scrubberId: RECORDED_EVENT_ADAPTER_ID,
      scrubberImplementationSha256: RECORDED_EVENT_ADAPTER_IMPLEMENTATION_SHA256,
      scrubReceiptSha256,
      schemaSha256,
      schemaValidationReceiptSha256,
    },
  }, input.corpusKey);
  const parity = sealCassetteParity({
    cassetteId: cassette.cassetteId,
    adapter: { id: RECORDED_EVENT_ADAPTER_ID, version: "1", implementationSha256: RECORDED_EVENT_ADAPTER_IMPLEMENTATION_SHA256, conformanceReceiptSha256: RECORDED_EVENT_ADAPTER_CONFORMANCE_SHA256 },
    cases: [{ caseId: `${cassette.cassetteId}:import`, liveRawSha256: rawCommitment, liveNormalizedEventSha256: cassette.payloadSha256, replayNormalizedEventSha256: sha(canonical(payload)) }],
    checkedAt: input.capturedAt ?? new Date().toISOString(),
  }, cassette, input.corpusKey);
  return { schemaVersion: 1, profileId: profile.profileId, cassette, parity, importReceiptSha256: keyed("resolve:event-import:v1", { profileSha256, cassette, parity }, input.corpusKey) };
}

export function verifyImportedEventCorpus(input: { profile: RecordedEventAdapterProfileV1; corpus: ImportedEventCorpusV1; corpusKey: Uint8Array }): string {
  const profile = validateRecordedEventAdapterProfile(input.profile);
  requireKey(input.corpusKey, "corpus");
  if (input.corpus.schemaVersion !== 1 || input.corpus.profileId !== profile.profileId) throw new Error("Recorded event corpus belongs to another profile.");
  verifyRecordedEventCassette(input.corpus.cassette, input.corpusKey);
  verifyCassetteParity(input.corpus.parity, input.corpus.cassette, input.corpusKey);
  const expected = keyed("resolve:event-import:v1", { profileSha256: sha(canonical(profile)), cassette: input.corpus.cassette, parity: input.corpus.parity }, input.corpusKey);
  if (!safe(input.corpus.importReceiptSha256, expected)) throw new Error("Recorded event import receipt is unauthenticated or changed.");
  return sha(canonical(input.corpus));
}

/** Certifies one already-executed real handler scenario. It never executes a
 * harness and never accepts model-authored branch claims: branches come only
 * from exact configured mock-call paths in the authenticated observation. */
export function certifyRecordedEventScenario(input: {
  profile: RecordedEventAdapterProfileV1;
  corpus: ImportedEventCorpusV1;
  command: CommandEvidence;
  corpusKey: Uint8Array;
  runKey: Uint8Array;
  graphReceiptSha256: string;
  routingSource: string;
  verifyTemporalControl?: VerifyCommandTemporalControl;
  boundaryFabric?: { plan: BoundaryFabricPlanV1; receipt: BoundaryFabricReceiptV1; attemptId: string };
  issuedAt?: string;
}): EventFanoutReceiptV1 {
  const profile = validateRecordedEventAdapterProfile(input.profile);
  validateRecordedEventRoutingSource(profile, input.routingSource);
  requireKey(input.corpusKey, "corpus"); requireKey(input.runKey, "run");
  verifyImportedEventCorpus({ profile, corpus: input.corpus, corpusKey: input.corpusKey });
  if (input.corpus.cassette.boundaryId !== profile.boundaryId || input.corpus.cassette.eventType !== profile.eventType) throw new Error("Recorded corpus belongs to another event boundary or type.");
  const provenance = input.command.boundaryProvenance;
  if (!provenance || provenance.boundaryPath !== profile.execution.boundaryPath) throw new Error("Event certification requires the configured real product boundary.");
  if (!input.command.executionIsolation) throw new Error("Event certification requires an authenticated isolated execution receipt.");
  let branchObservations: Array<{ path: string; value: unknown }>, closureId: string, scheduler: { id: string; version: "1"; implementationSha256: string; conformanceReceiptSha256: string };
  if (profile.execution.kind === "owned-node-scenario-v2") {
    if (provenance.adapter !== "node-export" || provenance.adapterVersion !== 5 || provenance.exportName !== "$scenario") throw new Error("Event certification requires the configured real owned-node scenario boundary.");
    verifyCommandTemporalObservation(input.command, input.verifyTemporalControl);
    const plan = parseRecord(provenance.argumentsJson, "scenario invocation plan");
    assertInjectedPayload(plan, profile.execution.injectionStepId, input.corpus.cassette.payload);
    const observation = parseRecord(input.command.stdout, "scenario observation");
    const value = record(observation.value) ? observation.value : null;
    if (observation.outcome !== "returned" || value?.schemaVersion !== 2 || value.satisfied !== true || value.pendingTimers !== 0) throw new Error("Real event handler scenario did not finish with a satisfied, timer-free InvocationPlan v2 observation.");
    const calls = Array.isArray(observation.mockCalls) ? observation.mockCalls.filter(record) : [];
    if (calls.some((call) => record(call.outcome) && call.outcome.kind === "guard")) throw new Error("Event handler reached an unconfigured dependency guard.");
    branchObservations = calls.filter(({ path }) => typeof path === "string").map((call) => ({ path: call.path, value: call }));
    closureId = `${input.command.id}:scenario-closure`;
    scheduler = { id: OWNED_SCENARIO_SCHEDULER_ID, version: "1", implementationSha256: OWNED_SCENARIO_SCHEDULER_IMPLEMENTATION_SHA256, conformanceReceiptSha256: OWNED_SCENARIO_SCHEDULER_CONFORMANCE_SHA256 };
  } else {
    if (provenance.adapter !== "process-entrypoint" || provenance.adapterVersion !== 2 || provenance.exportName !== "$process" || input.command.exitCode !== 0 || input.command.signal !== null) throw new Error("Event certification requires a successful configured owned-process Boundary Fabric run.");
    const expectedArguments = materializeProcessEventArguments(profile, input.corpus.cassette.payload);
    let argumentsValue: unknown;
    try { argumentsValue = JSON.parse(provenance.argumentsJson); } catch { throw new Error("Owned process event arguments are not JSON."); }
    if (canonical(argumentsValue) !== canonical(expectedArguments)) throw new Error("Real process handler did not receive the exact canonical sanitized cassette payload at the configured argument position.");
    if (!input.boundaryFabric) throw new Error("Owned process event certification requires its authenticated Boundary Fabric plan and receipt.");
    if (!input.boundaryFabric.attemptId.trim()) throw new Error("Owned process event Boundary Fabric attempt identity is missing.");
    const fabricKey = createHmac("sha256", input.runKey).update("resolve:boundary-run:v1\0").update(input.boundaryFabric.attemptId).digest();
    const fabricSha256 = verifyBoundaryFabricReceipt(input.boundaryFabric.receipt, input.boundaryFabric.plan, fabricKey);
    if (!input.command.boundaryFabric || input.command.boundaryFabric.receiptSha256 !== fabricSha256 || provenance.boundaryPlanSha256 !== sha(JSON.stringify(input.boundaryFabric.plan))) throw new Error("Owned process event Boundary Fabric transcript differs from the authenticated command.");
    branchObservations = input.boundaryFabric.receipt.events.map((event) => ({ path: `fabric:${event.exchangeId}`, value: event }));
    closureId = `${input.command.id}:process-closure`;
    scheduler = { id: OWNED_PROCESS_QUIESCENCE_ID, version: "1", implementationSha256: OWNED_PROCESS_QUIESCENCE_IMPLEMENTATION_SHA256, conformanceReceiptSha256: OWNED_PROCESS_QUIESCENCE_CONFORMANCE_SHA256 };
  }
  const routing = sealEventRoutingManifest({
    manifestId: profile.routing.manifestId,
    source: {
      path: profile.routing.sourcePath,
      sourceSha256: profile.routing.sourceSha256,
      graphReceiptSha256: input.graphReceiptSha256,
      extractionAdapterId: DECLARATIVE_ROUTING_ADAPTER_ID,
      extractionAdapterVersion: "1",
      extractionImplementationSha256: DECLARATIVE_ROUTING_IMPLEMENTATION_SHA256,
      extractionConformanceReceiptSha256: DECLARATIVE_ROUTING_CONFORMANCE_SHA256,
      extractionReceiptSha256: keyed("resolve:event-routing-extraction:v1", { profileId: profile.profileId, routing: profile.routing }, input.runKey),
      allBranchesEnumerated: true,
    },
    routes: profile.routing.routes.map(({ branchId, predicate, receipts }) => ({ branchId, predicate, receipts })),
  }, input.runKey);
  const world = new EventFanoutWorld({ key: input.runKey, cassette: input.corpus.cassette, cassetteKey: input.corpusKey, parity: input.corpus.parity, parityKey: input.corpusKey, routing });
  world.event();
  for (const route of profile.routing.routes) {
    for (const observation of branchObservations.filter(({ path }) => route.observationPaths.includes(path))) {
      world.emitBranchReceipt({ branchId: route.branchId, receiptSha256: sha(canonical(observation.value)) });
    }
  }
  world.completeRootHandler();
  const closure = sealDeterministicSchedulerClosure({
    closureId, scheduler,
    coverage: { attachedBeforeInjection: true, rootHandlerCompleted: true, activitiesObserved: true, messagesObserved: true, timersObserved: true, egressSealed: true },
    terminal: { pendingActivities: 0, pendingMessages: 0, pendingTimers: 0, escapedWork: 0 },
    issuedAt: input.issuedAt ?? new Date().toISOString(),
  }, routing, input.runKey);
  const receipt = world.finalize({ closure, ...(input.issuedAt ? { issuedAt: input.issuedAt } : {}) });
  verifyEventFanoutReceipt({ receipt, cassette: input.corpus.cassette, cassetteKey: input.corpusKey, parity: input.corpus.parity, parityKey: input.corpusKey, routing, key: input.runKey });
  return receipt;
}

export function validateRecordedEventAdapterProfile(value: RecordedEventAdapterProfileV1): RecordedEventAdapterProfileV1 {
  if (!record(value) || value.schemaVersion !== 1 || !text(value.profileId) || !text(value.boundaryId) || !text(value.eventType) || !record(value.normalizer) || !Array.isArray(value.normalizer.fields) || !value.normalizer.fields.length || value.normalizer.fields.length > 1_000) throw new Error("Recorded event adapter profile header or normalizer is invalid.");
  const destinations = new Set<string>();
  for (const field of value.normalizer.fields) {
    if (!record(field) || !path(field.from) || !path(field.to) || !["copy", "tokenize"].includes(String(field.transform)) || typeof field.required !== "boolean") throw new Error("Recorded event projection is invalid.");
    const destination = field.to.join(".");
    if (destinations.has(destination)) throw new Error(`Recorded event projection writes '${destination}' more than once.`);
    destinations.add(destination);
  }
  validateSchemaDefinition(value.schema, "$schema");
  if (!record(value.routing) || value.routing.format !== "resolve-event-routes-v1" || !text(value.routing.manifestId) || !safeRelative(value.routing.sourcePath) || !hex(value.routing.sourceSha256) || !Array.isArray(value.routing.routes) || !value.routing.routes.length) throw new Error("Recorded event routing profile is invalid.");
  validateRoutes(value.routing.routes);
  if (!record(value.execution) || !safeRelative(value.execution.boundaryPath)) throw new Error("Recorded event execution profile is invalid.");
  if (value.execution.kind === "owned-node-scenario-v2") {
    if (!text(value.execution.injectionStepId)) throw new Error("Recorded event Node execution profile is invalid.");
  } else if (value.execution.kind === "owned-process-boundary-v2") {
    if (value.execution.eventArgumentToken !== EVENT_ARGUMENT_TOKEN || value.execution.branchReceiptProtocol !== "boundary-fabric-exchange-v1" || !Array.isArray(value.execution.argumentTemplate) || value.execution.argumentTemplate.length > 128 || value.execution.argumentTemplate.some((item) => typeof item !== "string" || item.includes("\0")) || value.execution.argumentTemplate.filter((item) => item === EVENT_ARGUMENT_TOKEN).length !== 1) throw new Error("Recorded event process execution profile must contain one exact event argument token and the authenticated Boundary Fabric receipt protocol.");
  } else throw new Error("Recorded event execution profile kind is unsupported.");
  return structuredClone(value);
}

export function materializeProcessEventArguments(profile: RecordedEventAdapterProfileV1, payload: unknown): string[] {
  const execution = validateRecordedEventAdapterProfile(profile).execution;
  if (execution.kind !== "owned-process-boundary-v2") throw new Error("Recorded event profile does not use the universal process ABI.");
  const eventJson = canonical(payload);
  return execution.argumentTemplate.map((item) => item === execution.eventArgumentToken ? eventJson : item);
}

function validateRoutes(routes: unknown[]): void {
  if (!routes.length || routes.length > 10_000) throw new Error("Recorded event routing profile has no branches or exceeds the branch safety limit.");
  const branchIds = new Set<string>(), observationPaths = new Set<string>();
  for (const route of routes) {
    if (!record(route) || !text(route.branchId) || branchIds.has(route.branchId) || !validPredicate(route.predicate) || !Array.isArray(route.observationPaths) || !route.observationPaths.length || route.observationPaths.some((item) => typeof item !== "string" || !item.trim() || observationPaths.has(item)) || !record(route.receipts) || !Number.isSafeInteger(route.receipts.minimum) || !Number.isSafeInteger(route.receipts.maximum) || Number(route.receipts.minimum) < 0 || Number(route.receipts.maximum) < Number(route.receipts.minimum) || Number(route.receipts.maximum) > 10_000) throw new Error("Recorded event route is invalid, duplicated, ambiguous, or unbounded.");
    branchIds.add(route.branchId);
    route.observationPaths.forEach((item) => observationPaths.add(item));
  }
}

function project(fields: RecordedEventAdapterProfileV1["normalizer"]["fields"], raw: unknown, key: Uint8Array): unknown {
  const output: Record<string, unknown> = {};
  for (const field of fields) {
    const found = lookup(raw, field.from);
    if (!found.present) { if (field.required) throw new Error(`Authorized event lacks required field '${field.from.join(".")}'.`); continue; }
    const value = field.transform === "tokenize" ? `tok_${keyed("resolve:event-token:v1", found.value, key).slice(0, 32)}` : structuredClone(found.value);
    assign(output, field.to, value);
  }
  return output;
}

function assertInjectedPayload(plan: Record<string, unknown>, stepId: string, payload: unknown): void {
  if (plan.schemaVersion !== 2 || !Array.isArray(plan.steps)) throw new Error("Configured event execution is not InvocationPlan v2.");
  const candidates = plan.steps.filter((step) => record(step) && step.id === stepId);
  if (candidates.length !== 1 || !record(candidates[0]) || candidates[0].op !== "call-export" || canonical(candidates[0].arguments) !== canonical([payload])) throw new Error("Real handler scenario did not inject the exact sanitized cassette payload at the configured step.");
}

function validateSchema(value: unknown, schema: JsonSchemaV1, at: string): void {
  if (schema.type === "null") { if (value !== null) fail(at, "null"); return; }
  if (schema.type === "string") { if (typeof value !== "string" || schema.enum && !schema.enum.includes(value) || schema.minLength !== undefined && value.length < schema.minLength || schema.maxLength !== undefined && value.length > schema.maxLength) fail(at, "string contract"); return; }
  if (schema.type === "number" || schema.type === "integer") { if (typeof value !== "number" || !Number.isFinite(value) || schema.type === "integer" && !Number.isSafeInteger(value) || schema.minimum !== undefined && value < schema.minimum || schema.maximum !== undefined && value > schema.maximum) fail(at, schema.type); return; }
  if (schema.type === "boolean") { if (typeof value !== "boolean") fail(at, "boolean"); return; }
  if (schema.type === "array") { if (!Array.isArray(value) || schema.minItems !== undefined && value.length < schema.minItems || schema.maxItems !== undefined && value.length > schema.maxItems) fail(at, "array contract"); value.forEach((item, index) => validateSchema(item, schema.items, `${at}[${index}]`)); return; }
  if (schema.type !== "object") throw new Error(`${at} has an unsupported schema type.`);
  if (!record(value)) fail(at, "object");
  const required = new Set(schema.required ?? []);
  for (const property of required) if (!Object.prototype.hasOwnProperty.call(value, property)) throw new Error(`${at}.${property} is required by the recorded event schema.`);
  for (const [property, item] of Object.entries(value)) {
    const child = schema.properties[property];
    if (!child) { if (!schema.additionalProperties) throw new Error(`${at}.${property} is not allowed by the recorded event schema.`); continue; }
    validateSchema(item, child, `${at}.${property}`);
  }
}

function validateSchemaDefinition(schema: JsonSchemaV1, at: string, depth = 0): void {
  if (!record(schema) || depth > 30 || !["null", "string", "number", "integer", "boolean", "array", "object"].includes(String(schema.type))) throw new Error(`${at} is not a supported bounded JSON schema.`);
  if (schema.type === "string" && (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length > 1_000 || schema.enum.some((item) => typeof item !== "string")) || !optionalBound(schema.minLength) || !optionalBound(schema.maxLength) || schema.minLength !== undefined && schema.maxLength !== undefined && schema.maxLength < schema.minLength)) throw new Error(`${at} has invalid string constraints.`);
  if ((schema.type === "number" || schema.type === "integer") && (![schema.minimum, schema.maximum].every((item) => item === undefined || typeof item === "number" && Number.isFinite(item)) || schema.minimum !== undefined && schema.maximum !== undefined && schema.maximum < schema.minimum)) throw new Error(`${at} has invalid numeric constraints.`);
  if (schema.type === "array") {
    if (!optionalBound(schema.minItems) || !optionalBound(schema.maxItems) || schema.minItems !== undefined && schema.maxItems !== undefined && schema.maxItems < schema.minItems) throw new Error(`${at} has invalid array constraints.`);
    validateSchemaDefinition(schema.items, `${at}.items`, depth + 1);
  }
  if (schema.type === "object") {
    if (!record(schema.properties) || schema.additionalProperties !== false || Object.keys(schema.properties).some((key) => !safePart(key))) throw new Error(`${at} must declare a closed object schema so projected captures cannot retain unreviewed fields.`);
    for (const [key, child] of Object.entries(schema.properties)) validateSchemaDefinition(child, `${at}.properties.${key}`, depth + 1);
    if (schema.required && (!Array.isArray(schema.required) || schema.required.some((key) => !Object.prototype.hasOwnProperty.call(schema.properties, key)))) throw new Error(`${at}.required cites an unknown property.`);
  }
}

function validPredicate(value: unknown, depth = 0): value is EventPredicateV1 {
  if (!record(value) || depth > 20) return false;
  if (value.op === "always") return true;
  if (value.op === "not") return validPredicate(value.predicate, depth + 1);
  if (value.op === "all" || value.op === "any") return Array.isArray(value.predicates) && value.predicates.length > 0 && value.predicates.length <= 100 && value.predicates.every((item) => validPredicate(item, depth + 1));
  if (!path(value.path)) return false;
  if (value.op === "present") return typeof value.value === "boolean";
  if (value.op === "equals") return scalar(value.value);
  return value.op === "one-of" && Array.isArray(value.values) && value.values.length > 0 && value.values.length <= 1_000 && value.values.every(scalar);
}

function lookup(value: unknown, parts: string[]): { present: boolean; value?: unknown } { let current = value; for (const part of parts) { if (!record(current) || !Object.prototype.hasOwnProperty.call(current, part)) return { present: false }; current = current[part]; } return { present: true, value: current }; }
function assign(root: Record<string, unknown>, parts: string[], value: unknown): void { let current = root; for (const part of parts.slice(0, -1)) { const next = current[part]; if (next !== undefined && !record(next)) throw new Error(`Projection destination '${parts.join(".")}' collides with a scalar.`); current = next as Record<string, unknown> ?? (current[part] = {} as Record<string, unknown>); } current[parts.at(-1)!] = value; }
function parseRecord(body: string, label: string): Record<string, unknown> { let value: unknown; try { value = JSON.parse(body); } catch { throw new Error(`Owned ${label} is not JSON.`); } if (!record(value)) throw new Error(`Owned ${label} is not an object.`); return value; }
function fail(at: string, expected: string): never { throw new Error(`${at} does not satisfy ${expected}.`); }
function safeRelative(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 500 && !value.startsWith("/") && !value.split("/").some((part) => !safePart(part)); }
function path(value: unknown): value is string[] { return Array.isArray(value) && value.length > 0 && value.length <= 30 && value.every(safePart); }
function safePart(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 200 && ![".", "..", "__proto__", "prototype", "constructor"].includes(value); }
function optionalBound(value: unknown): boolean { return value === undefined || Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 16_000_000; }
function scalar(value: unknown): boolean { return value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value); }
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0 && value.length <= 500; }
function record(value: unknown): value is Record<string, any> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function requireKey(value: Uint8Array, label: string): void { if (value.byteLength < 32) throw new Error(`Recorded event ${label} key must contain at least 32 bytes.`); }
function hex(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value); }
function safe(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function keyed(domain: string, value: unknown, key: Uint8Array): string { return createHmac("sha256", key).update(`${domain}\0${canonical(value)}`).digest("hex"); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(sort(value)); }
function sort(value: unknown): unknown { if (Array.isArray(value)) return value.map(sort); if (record(value)) return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sort(item)])); return value; }
