import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CommandEvidence } from "../contracts.js";
import { validateOwnedProcessBoundaryReceipt } from "../evidence/boundary.js";
import { verifyExecutionIsolationReceipt } from "../evidence/execution-isolation.js";

export type ProcessAccessKind = "exec" | "read" | "write" | "list" | "connect" | "dns" | "ipc-send" | "ipc-receive" | "clock" | "random" | "signal" | "synchronize";
export type ProcessObjectNamespace = "workspace" | "rootfs" | "support" | "world";

export interface ProcessTraceEventV1 {
  sequence: number;
  id: string;
  kind: "collector-start" | "collector-stop" | ProcessAccessKind;
  processId: string;
  parentProcessId: string | null;
  object: null | { namespace: ProcessObjectNamespace; name: string; authority: string | null; sha256: string | null };
  result: "success" | "missing" | "denied" | "error";
  sourceEvidence: Array<{ path: string; sourceSha256: string; symbol?: string; line?: number }>;
}

/** Raw collector artifact. It is parsed and hashed by the host; callers cannot
 * provide a digest separately from the bytes that the receipt authenticates. */
export interface ProcessTraceArtifactV1 {
  schemaVersion: 1;
  mode: "discover" | "deny-replay";
  collector: { id: string; implementationSha256: string; conformanceSha256: string };
  context: {
    commandId: string;
    invocationSha256: string;
    effectiveExecutionSha256: string;
    observationSha256: string;
    fixtureSha256: string;
    resetPolicySha256: string;
    scheduleSha256: string;
    phase: "before" | "after" | "counterfactual" | "experiment";
    attemptId: string;
    policySha256: string | null;
  };
  rootProcessId: string;
  attachedBeforeExec: boolean;
  stoppedAfterTreeQuiescence: boolean;
  rootExited: boolean;
  descendantProcessIds: string[];
  reapedProcessIds: string[];
  lostEvents: number;
  unsupportedEvents: string[];
  deniedAccesses: string[];
  events: ProcessTraceEventV1[];
}

export interface OwnedProcessTraceReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-process-supervisor@1";
  rawTraceSha256: string;
  normalizedTraceSha256: string;
  artifact: ProcessTraceArtifactV1;
  gaps: Array<{ kind: "collector-loss" | "unsupported-event" | "unresolved-object" | "process-lifecycle" | "denied-access"; detail: string }>;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export interface StateResetReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-state-reset@1";
  resetPolicySha256: string;
  attemptId: string;
  nextExecutionId: string;
  namespaceId: string;
  parentStateRootSha256: string;
  owners: Array<{ ownerId: string; kind: "filesystem" | "database" | "cache" | "queue" | "browser" | "process" | "clock" | "other"; targetSha256: string; observedSha256: string }>;
  liveResourcesAfter: Array<{ kind: "process" | "file-descriptor" | "lease" | "socket" | "transaction"; id: string }>;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export interface OwnedProcessCaseReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-owned-process-case@1";
  caseId: string;
  commandId: string;
  phase: ProcessTraceArtifactV1["context"]["phase"];
  attemptId: string;
  entryPath: string;
  invocationSha256: string;
  observationSha256: string;
  effectiveExecutionSha256: string;
  isolationReceiptSha256: string;
  traceReceiptSha256: string;
  resetReceiptSha256: string;
  resetNamespaceId: string;
  fixtureSha256: string;
  resetPolicySha256: string;
  scheduleSha256: string;
  processIdentity: string;
  oracleDisposition: "confirmed" | "rejected" | "inconclusive";
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export interface ExecutionSlicePolicyV1 {
  schemaVersion: 1;
  completeExecutionSha256: string;
  invocationSha256: string;
  fixtureSha256: string;
  resetPolicySha256: string;
  scheduleSha256: string;
  collectorImplementationSha256: string;
  collectorConformanceSha256: string;
  allowedAccesses: Array<{ kind: ProcessAccessKind; namespace: ProcessObjectNamespace; name: string; authority: string | null; result: "success" | "missing" | "error"; sha256: string | null }>;
  policySha256: string;
}

export interface ExecutionSliceReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-discover-deny-replay@1";
  policy: ExecutionSlicePolicyV1;
  discoveryCaseId: string;
  replayCaseId: string;
  discoveryTraceSha256: string;
  replayTraceSha256: string;
  observationSha256: string;
  gaps: [];
  deniedAccesses: [];
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export function issueOwnedProcessTraceReceipt(rawArtifact: Uint8Array | string, key: Uint8Array, issuedAt = new Date().toISOString()): OwnedProcessTraceReceiptV1 {
  requireKey(key);
  const bytes = typeof rawArtifact === "string" ? Buffer.from(rawArtifact) : Buffer.from(rawArtifact);
  let artifact: ProcessTraceArtifactV1;
  try { artifact = JSON.parse(bytes.toString("utf8")) as ProcessTraceArtifactV1; }
  catch { throw new Error("Owned process trace artifact is invalid JSON."); }
  const gaps = validateTraceArtifact(artifact);
  const unsigned = {
    schemaVersion: 1 as const, issuer: "resolve-process-supervisor@1" as const,
    rawTraceSha256: sha256(bytes), normalizedTraceSha256: sha256(canonical(artifact)), artifact,
    gaps, nonce: randomUUID(), issuedAt,
  };
  return { ...unsigned, hmacSha256: sign("resolve:owned-process-trace:v1", unsigned, key) };
}

export function verifyOwnedProcessTraceReceipt(receipt: OwnedProcessTraceReceiptV1, rawArtifact: Uint8Array | string, key: Uint8Array): { receiptSha256: string; certifiable: boolean } {
  requireKey(key);
  const bytes = typeof rawArtifact === "string" ? Buffer.from(rawArtifact) : Buffer.from(rawArtifact), parsed = JSON.parse(bytes.toString("utf8")) as ProcessTraceArtifactV1;
  const gaps = validateTraceArtifact(parsed), { hmacSha256, ...unsigned } = receipt;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-process-supervisor@1" || !safeEqual(hmacSha256, sign("resolve:owned-process-trace:v1", unsigned, key))
    || receipt.rawTraceSha256 !== sha256(bytes) || receipt.normalizedTraceSha256 !== sha256(canonical(parsed)) || canonical(receipt.artifact) !== canonical(parsed) || canonical(receipt.gaps) !== canonical(gaps)) throw new Error("Owned process trace receipt is unauthenticated, truncated, substituted, or malformed.");
  return { receiptSha256: sha256(canonical(receipt)), certifiable: gaps.length === 0 };
}

export function issueStateResetReceipt(input: Omit<StateResetReceiptV1, "schemaVersion" | "issuer" | "nonce" | "issuedAt" | "hmacSha256"> & { issuedAt?: string }, key: Uint8Array): StateResetReceiptV1 {
  requireKey(key);
  const unsigned = {
    schemaVersion: 1 as const, issuer: "resolve-state-reset@1" as const,
    resetPolicySha256: input.resetPolicySha256, attemptId: required(input.attemptId, "attempt"), nextExecutionId: required(input.nextExecutionId, "next execution"), namespaceId: required(input.namespaceId, "namespace"),
    parentStateRootSha256: input.parentStateRootSha256, owners: [...input.owners].sort((a, b) => a.ownerId.localeCompare(b.ownerId)), liveResourcesAfter: [...input.liveResourcesAfter].sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`)),
    nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString(),
  };
  validateReset(unsigned);
  return { ...unsigned, hmacSha256: sign("resolve:state-reset:v1", unsigned, key) };
}

export function verifyStateResetReceipt(receipt: StateResetReceiptV1, key: Uint8Array): string {
  requireKey(key); validateReset(receipt); const { hmacSha256, ...unsigned } = receipt;
  if (!safeEqual(hmacSha256, sign("resolve:state-reset:v1", unsigned, key))) throw new Error("State reset receipt failed host authentication.");
  if (receipt.owners.some(({ targetSha256, observedSha256 }) => targetSha256 !== observedSha256) || receipt.liveResourcesAfter.length) throw new Error("State reset did not restore every declared owner or leave a quiescent namespace.");
  return sha256(canonical(receipt));
}

export function deriveExecutionSlicePolicy(receipt: OwnedProcessTraceReceiptV1, rawArtifact: Uint8Array | string, key: Uint8Array): ExecutionSlicePolicyV1 {
  const verified = verifyOwnedProcessTraceReceipt(receipt, rawArtifact, key), artifact = receipt.artifact;
  if (!verified.certifiable || artifact.mode !== "discover" || artifact.context.policySha256 !== null) throw new Error("A slice policy requires one complete, gap-free discovery trace.");
  const allowedAccesses = uniqueAccesses(artifact.events);
  const body = {
    schemaVersion: 1 as const, completeExecutionSha256: artifact.context.effectiveExecutionSha256, invocationSha256: artifact.context.invocationSha256,
    fixtureSha256: artifact.context.fixtureSha256, resetPolicySha256: artifact.context.resetPolicySha256, scheduleSha256: artifact.context.scheduleSha256,
    collectorImplementationSha256: artifact.collector.implementationSha256, collectorConformanceSha256: artifact.collector.conformanceSha256, allowedAccesses,
  };
  return { ...body, policySha256: sha256(canonical(body)) };
}

export function issueOwnedProcessCaseReceipt(input: {
  command: CommandEvidence;
  trace: OwnedProcessTraceReceiptV1;
  rawTrace: Uint8Array | string;
  reset: StateResetReceiptV1;
  isolationKey: Uint8Array;
  receiptKey: Uint8Array;
  oracleDisposition: OwnedProcessCaseReceiptV1["oracleDisposition"];
  issuedAt?: string;
}): OwnedProcessCaseReceiptV1 {
  requireKey(input.receiptKey);
  const provenance = validateOwnedProcessBoundaryReceipt(input.command), isolation = verifyExecutionIsolationReceipt(input.command, input.isolationKey), trace = verifyOwnedProcessTraceReceipt(input.trace, input.rawTrace, input.receiptKey), resetSha256 = verifyStateResetReceipt(input.reset, input.receiptKey), context = input.trace.artifact.context;
  if (isolation.provenance.adapter !== "process-entrypoint" || !isolation.effectiveExecutionSha256 || context.commandId !== input.command.id || context.invocationSha256 !== provenance.invocationSha256 || context.observationSha256 !== provenance.observationSha256 || context.effectiveExecutionSha256 !== isolation.effectiveExecutionSha256 || context.attemptId !== input.reset.nextExecutionId || context.resetPolicySha256 !== input.reset.resetPolicySha256) throw new Error("Owned process command, isolation, trace, and reset do not describe one execution coordinate.");
  const unsigned = {
    schemaVersion: 1 as const, issuer: "resolve-owned-process-case@1" as const, caseId: `CASE-${randomUUID()}`, commandId: input.command.id, phase: context.phase, attemptId: context.attemptId,
    entryPath: provenance.boundaryPath, invocationSha256: provenance.invocationSha256, observationSha256: provenance.observationSha256, effectiveExecutionSha256: isolation.effectiveExecutionSha256,
    isolationReceiptSha256: isolation.isolationReceiptSha256, traceReceiptSha256: trace.receiptSha256, resetReceiptSha256: resetSha256,
    fixtureSha256: context.fixtureSha256, resetPolicySha256: context.resetPolicySha256, resetNamespaceId: input.reset.namespaceId, scheduleSha256: context.scheduleSha256, processIdentity: isolation.processIdentity,
    oracleDisposition: trace.certifiable ? input.oracleDisposition : "inconclusive" as const, nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString(),
  };
  return { ...unsigned, hmacSha256: sign("resolve:owned-process-case:v1", unsigned, input.receiptKey) };
}

export function verifyOwnedProcessCaseReceipt(receipt: OwnedProcessCaseReceiptV1, key: Uint8Array): string {
  requireKey(key); const { hmacSha256, ...unsigned } = receipt;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-owned-process-case@1" || !receipt.caseId.startsWith("CASE-") || !receipt.commandId.trim() || !receipt.entryPath.trim() || !receipt.attemptId.trim() || !receipt.resetNamespaceId.trim() || !receipt.processIdentity.trim() || !Number.isFinite(Date.parse(receipt.issuedAt))
    || ![receipt.invocationSha256, receipt.observationSha256, receipt.effectiveExecutionSha256, receipt.isolationReceiptSha256, receipt.traceReceiptSha256, receipt.resetReceiptSha256, receipt.fixtureSha256, receipt.resetPolicySha256, receipt.scheduleSha256, receipt.hmacSha256].every(hex)
    || !safeEqual(hmacSha256, sign("resolve:owned-process-case:v1", unsigned, key))) throw new Error("Owned process case receipt is malformed or unauthenticated.");
  return sha256(canonical(receipt));
}

export function certifyDiscoverDenyReplay(input: {
  discoveryCase: OwnedProcessCaseReceiptV1; discoveryTrace: OwnedProcessTraceReceiptV1; discoveryRawTrace: Uint8Array | string;
  replayCase: OwnedProcessCaseReceiptV1; replayTrace: OwnedProcessTraceReceiptV1; replayRawTrace: Uint8Array | string;
  key: Uint8Array; issuedAt?: string;
}): ExecutionSliceReceiptV1 {
  verifyOwnedProcessCaseReceipt(input.discoveryCase, input.key); verifyOwnedProcessCaseReceipt(input.replayCase, input.key);
  const discovery = verifyOwnedProcessTraceReceipt(input.discoveryTrace, input.discoveryRawTrace, input.key), replay = verifyOwnedProcessTraceReceipt(input.replayTrace, input.replayRawTrace, input.key);
  const policy = deriveExecutionSlicePolicy(input.discoveryTrace, input.discoveryRawTrace, input.key), left = input.discoveryCase, right = input.replayCase, replayArtifact = input.replayTrace.artifact;
  if (left.traceReceiptSha256 !== discovery.receiptSha256 || right.traceReceiptSha256 !== replay.receiptSha256
    || left.commandId !== input.discoveryTrace.artifact.context.commandId || right.commandId !== replayArtifact.context.commandId
    || left.attemptId !== input.discoveryTrace.artifact.context.attemptId || right.attemptId !== replayArtifact.context.attemptId) throw new Error("A process case was paired with a substituted command or trace receipt.");
  if (!discovery.certifiable || !replay.certifiable || input.discoveryTrace.artifact.mode !== "discover" || replayArtifact.mode !== "deny-replay" || replayArtifact.context.policySha256 !== policy.policySha256) throw new Error("Discover/deny replay requires complete traces and the exact host-derived policy.");
  for (const field of ["entryPath", "invocationSha256", "observationSha256", "effectiveExecutionSha256", "fixtureSha256", "resetPolicySha256", "scheduleSha256"] as const) if (left[field] !== right[field]) throw new Error(`Discover/deny replay changed '${field}' between matched cases.`);
  if (left.caseId === right.caseId || left.attemptId === right.attemptId || left.resetNamespaceId === right.resetNamespaceId || left.processIdentity === right.processIdentity) throw new Error("Discover and deny replay require independent fresh process cases and reset namespaces.");
  if (input.discoveryTrace.artifact.collector.implementationSha256 !== replayArtifact.collector.implementationSha256
    || input.discoveryTrace.artifact.collector.conformanceSha256 !== replayArtifact.collector.conformanceSha256
    || canonical(accessTranscript(input.discoveryTrace.artifact.events)) !== canonical(accessTranscript(replayArtifact.events)) || replayArtifact.deniedAccesses.length) throw new Error("Deny replay did not preserve the exact collector and access transcript with zero denied accesses.");
  const unsigned = {
    schemaVersion: 1 as const, issuer: "resolve-discover-deny-replay@1" as const, policy, discoveryCaseId: left.caseId, replayCaseId: right.caseId,
    discoveryTraceSha256: discovery.receiptSha256, replayTraceSha256: replay.receiptSha256, observationSha256: left.observationSha256,
    gaps: [] as [], deniedAccesses: [] as [], nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString(),
  };
  return { ...unsigned, hmacSha256: sign("resolve:discover-deny-replay:v1", unsigned, input.key) };
}

export function verifyExecutionSliceReceipt(receipt: ExecutionSliceReceiptV1, key: Uint8Array): string {
  requireKey(key); const { hmacSha256, ...unsigned } = receipt, { policySha256, ...policyBody } = receipt.policy;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-discover-deny-replay@1" || receipt.gaps.length || receipt.deniedAccesses.length || policySha256 !== sha256(canonical(policyBody)) || !safeEqual(hmacSha256, sign("resolve:discover-deny-replay:v1", unsigned, key))) throw new Error("Execution slice receipt is malformed or unauthenticated.");
  return sha256(canonical(receipt));
}

function validateTraceArtifact(artifact: ProcessTraceArtifactV1): OwnedProcessTraceReceiptV1["gaps"] {
  if (artifact.schemaVersion !== 1 || !["discover", "deny-replay"].includes(artifact.mode) || !artifact.collector.id.trim() || ![artifact.collector.implementationSha256, artifact.collector.conformanceSha256].every(hex)
    || !artifact.rootProcessId.trim() || !Number.isSafeInteger(artifact.lostEvents) || artifact.lostEvents < 0 || !Array.isArray(artifact.events) || artifact.events.length < 2 || !Array.isArray(artifact.deniedAccesses)) throw new Error("Owned process trace artifact has an invalid identity or envelope.");
  const ids = new Set<string>(), processIds = new Set([artifact.rootProcessId, ...artifact.descendantProcessIds]), gaps: OwnedProcessTraceReceiptV1["gaps"] = [];
  for (let index = 0; index < artifact.events.length; index += 1) {
    const event = artifact.events[index]!;
    if (event.sequence !== index || !event.id.trim() || ids.has(event.id) || !processIds.has(event.processId) || event.parentProcessId !== null && !processIds.has(event.parentProcessId)) throw new Error("Owned process trace has a duplicate, missing, reordered, or out-of-tree event identity.");
    ids.add(event.id);
    if (!Number.isInteger(event.sequence) || !["collector-start", "collector-stop", "exec", "read", "write", "list", "connect", "dns", "ipc-send", "ipc-receive", "clock", "random", "signal", "synchronize"].includes(event.kind) || !["success", "missing", "denied", "error"].includes(event.result)) throw new Error("Owned process trace contains an invalid event.");
    const lifecycle = event.kind === "collector-start" || event.kind === "collector-stop";
    if (lifecycle !== (event.object === null)) throw new Error("Owned process trace lifecycle/object framing is invalid.");
    if (!Array.isArray(event.sourceEvidence) || (!lifecycle && !event.sourceEvidence.length) || event.sourceEvidence.some(({ path, sourceSha256, symbol, line }) => !relative(path) || !hex(sourceSha256) || symbol !== undefined && !symbol.trim() || line !== undefined && (!Number.isSafeInteger(line) || line < 1))) throw new Error("Owned process trace contains missing or invalid source evidence.");
    if (event.object) {
      if (!["workspace", "rootfs", "support", "world"].includes(event.object.namespace) || !event.object.name.trim() || event.object.authority !== null && !event.object.authority.trim() || event.object.sha256 !== null && !hex(event.object.sha256)) throw new Error("Owned process trace contains an invalid object identity.");
      if (event.result === "success" && ["exec", "read", "write"].includes(event.kind) && !hex(event.object.sha256 ?? "")) gaps.push({ kind: "unresolved-object", detail: `${event.id} lacks the exact successful object digest.` });
      if (event.kind === "connect" && event.result === "success") gaps.push({ kind: "unsupported-event", detail: `${event.id} made a successful network connection inside a sealed proof world.` });
      if (event.kind === "clock" && event.result === "success" && event.object.authority !== "resolve-virtual-clock@1") gaps.push({ kind: "unsupported-event", detail: `${event.id} observed an uncontrolled clock.` });
      if (event.kind === "random" && event.result === "success" && event.object.authority !== "resolve-deterministic-random@1") gaps.push({ kind: "unsupported-event", detail: `${event.id} observed uncontrolled entropy.` });
      if (event.kind === "synchronize" && event.result === "success" && event.object.authority !== "resolve-deterministic-scheduler@1") gaps.push({ kind: "unsupported-event", detail: `${event.id} used uncontrolled synchronization.` });
    }
  }
  if (artifact.events[0]!.kind !== "collector-start" || artifact.events.at(-1)!.kind !== "collector-stop" || !artifact.attachedBeforeExec || !artifact.stoppedAfterTreeQuiescence || !artifact.rootExited) gaps.push({ kind: "process-lifecycle", detail: "Collector did not bracket the complete process tree from pre-exec through quiescence." });
  const expectedReaped = [...new Set([artifact.rootProcessId, ...artifact.descendantProcessIds])].sort(), actualReaped = [...new Set(artifact.reapedProcessIds)].sort();
  if (new Set(artifact.descendantProcessIds).size !== artifact.descendantProcessIds.length || new Set(artifact.reapedProcessIds).size !== artifact.reapedProcessIds.length) throw new Error("Owned process trace repeats a process identity.");
  if (canonical(expectedReaped) !== canonical(actualReaped)) gaps.push({ kind: "process-lifecycle", detail: "Not every process in the observed tree was reaped." });
  if (artifact.lostEvents) gaps.push({ kind: "collector-loss", detail: `Collector reported ${artifact.lostEvents} lost event(s).` });
  for (const event of artifact.unsupportedEvents) gaps.push({ kind: "unsupported-event", detail: event });
  for (const access of artifact.deniedAccesses) gaps.push({ kind: "denied-access", detail: access });
  if (artifact.mode === "discover" && artifact.context.policySha256 !== null || artifact.mode === "deny-replay" && !hex(artifact.context.policySha256 ?? "")) throw new Error("Owned process trace mode and deny policy identity disagree.");
  for (const value of [artifact.context.invocationSha256, artifact.context.effectiveExecutionSha256, artifact.context.observationSha256, artifact.context.fixtureSha256, artifact.context.resetPolicySha256, artifact.context.scheduleSha256]) if (!hex(value)) throw new Error("Owned process trace context contains an invalid digest.");
  return gaps;
}

function validateReset(receipt: Omit<StateResetReceiptV1, "hmacSha256"> | StateResetReceiptV1): void {
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-state-reset@1" || !receipt.attemptId.trim() || !receipt.nextExecutionId.trim() || !receipt.namespaceId.trim() || !receipt.owners.length || !Number.isFinite(Date.parse(receipt.issuedAt))
    || ![receipt.resetPolicySha256, receipt.parentStateRootSha256].every(hex) || new Set(receipt.owners.map(({ ownerId }) => ownerId)).size !== receipt.owners.length
    || receipt.owners.some(({ ownerId, kind, targetSha256, observedSha256 }) => !ownerId.trim() || !["filesystem", "database", "cache", "queue", "browser", "process", "clock", "other"].includes(kind) || !hex(targetSha256) || !hex(observedSha256))
    || ("hmacSha256" in receipt && !hex(receipt.hmacSha256))) throw new Error("State reset receipt is malformed.");
}

function uniqueAccesses(events: ProcessTraceEventV1[]): ExecutionSlicePolicyV1["allowedAccesses"] {
  const values = events.filter((event): event is ProcessTraceEventV1 & { kind: ProcessAccessKind; object: NonNullable<ProcessTraceEventV1["object"]> } => event.object !== null && event.kind !== "collector-start" && event.kind !== "collector-stop" && event.result !== "denied")
    .map(({ kind, object, result }) => ({ kind, namespace: object.namespace, name: object.name, authority: object.authority, result: result as "success" | "missing" | "error", sha256: object.sha256 }));
  return [...new Map(values.map((value) => [canonical(value), value])).values()].sort((a, b) => canonical(a).localeCompare(canonical(b)));
}

function accessTranscript(events: ProcessTraceEventV1[]): Array<Pick<ProcessTraceEventV1, "kind" | "object" | "result" | "sourceEvidence">> {
  return events.filter(({ object }) => object !== null).map(({ kind, object, result, sourceEvidence }) => ({ kind, object, result, sourceEvidence }));
}

function required(value: string, name: string): string { if (!value.trim()) throw new Error(`State reset ${name} is empty.`); return value; }
function relative(value: string): boolean { return Boolean(value) && !value.startsWith("/") && !value.startsWith("./") && !value.includes("\\") && !value.split("/").some((part) => !part || part === "." || part === ".."); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Owned process proof key must contain at least 32 bytes."); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha256(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function sign(domain: string, value: object, key: Uint8Array): string { return createHmac("sha256", key).update(`${domain}\0`).update(canonical(value)).digest("hex"); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
