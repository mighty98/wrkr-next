import { createHash } from "node:crypto";
import type { ExecutionWorldRunReceipt, ProcessAccessObservationKind } from "./execution-world-provider.js";
import { finalizeCausalSession, type CausalEventKind, type CausalEventV1, type CausalFrontierV1, type CausalParentBasis } from "./causal-session.js";
import { verifyHostCausalProbeIdentity, type HostCausalProbeIdentityV1 } from "./host-causal-probe.js";

/**
 * Authorities minted by the host-owned Linux collector itself.  This list is
 * part of the process ABI, not an adapter- or model-selected permission set:
 * widening it changes admission semantics and therefore requires a new ABI
 * version.  Product authorities never enter this list and remain frontiers.
 */
export const PROCESS_HOST_CAUSAL_AUTHORITIES_V1 = Object.freeze([
  "ephemeral-namespace", "kernel-control", "kernel-filesystem-context", "kernel-ipc", "kernel-memory", "kernel-object",
  "kernel-process-control", "kernel-process-topology", "kernel-resource-control", "kernel-scheduler", "kernel-signal",
  "kernel-signal-delivery", "read-only-rootfs", "read-only-source", "read-only-support", "sealed-network", "supervisor-output",
] as const);

export function processHostCausalAuthorities(): string[] {
  return [...PROCESS_HOST_CAUSAL_AUTHORITIES_V1];
}

/**
 * Convert a language-neutral OS observation into Resolve's causal protocol.
 *
 * Syscalls establish process order, process ancestry and concrete objects. They
 * do not establish a source-level callsite or a business-state transition.
 * Those missing translations are represented as active frontiers; they are
 * never silently promoted into a bounded-completeness certificate.
 */
export function buildProcessCausalSession(input: {
  receipt: ExecutionWorldRunReceipt;
  hostProbeIdentity: HostCausalProbeIdentityV1;
  hostProbeKey: Uint8Array;
  sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string };
  entrypoint: { path: string; sha256: string };
  controlValues: Record<string, string>;
  controlDomain?: Record<string, string[]>;
}): ReturnType<typeof finalizeCausalSession> {
  verifyHostCausalProbeIdentity(input.hostProbeIdentity, input.receipt, input.hostProbeKey, input.sourceCoordinate);
  const observation = input.receipt.accessObservation;
  if (!observation) throw new Error("A process causal session requires a complete process-access observation.");
  const entryProcess = observation.accesses.find(({ parentProcessId }) => parentProcessId === null)?.processId ?? input.receipt.execution.processIdentity;
  const events: CausalEventV1[] = [];
  const entryId = `event:${sha(canonical({ attempt: input.receipt.attemptId, kind: "entry" }))}`;
  events.push({
    id: entryId, sequence: 0, causalParentIds: [], causalParentBasis: {}, processId: entryProcess,
    threadOrTaskId: null, operationId: input.receipt.attemptId, transactionId: null, kind: "entry",
    objectIdentity: null, authority: null, sourceEvidence: [{ path: input.entrypoint.path, sourceSha256: input.entrypoint.sha256 }],
    sourceMapping: "host-probe", inputSha256: input.receipt.fixtureSha256, outputSha256: null,
    stateBeforeSha256: null, stateAfterSha256: null, stateObservation: "none", controlValues: stableRecord(input.controlValues),
  });
  const lastByProcess = new Map<string, string>([[entryProcess, entryId]]);
  for (const access of observation.accesses) {
    const sameProcess = lastByProcess.get(access.processId), parentProcess = access.parentProcessId ? lastByProcess.get(access.parentProcessId) : undefined;
    const parentId = sameProcess ?? parentProcess ?? entryId;
    const parentBasis: CausalParentBasis = sameProcess ? "program-order" : parentProcess ? "fork" : access.processId === entryProcess ? "program-order" : "temporal-only";
    const eventId = `event:${sha(canonical({ attempt: input.receipt.attemptId, sequence: access.sequence, processId: access.processId, timestamp: access.timestamp, kind: access.kind, object: access.object }))}`;
    events.push({
      id: eventId, sequence: events.length, causalParentIds: [parentId], causalParentBasis: { [parentId]: parentBasis },
      processId: access.processId, threadOrTaskId: null, operationId: input.receipt.attemptId, transactionId: null,
      kind: causalKind(access.kind), objectIdentity: `${access.object.namespace}:${access.object.name}`, authority: access.object.authority,
      sourceEvidence: [{ path: input.entrypoint.path, sourceSha256: input.entrypoint.sha256 }],
      // This is deliberately process-boundary source mapping, not a fabricated
      // callsite. The authenticated host probe derives every OS effect from the
      // exact executable invocation; finer symbol/callsite claims need another
      // adapter, but are not required for an exact owned-process proof.
      sourceMapping: "host-probe",
      inputSha256: null, outputSha256: null, stateBeforeSha256: null, stateAfterSha256: null, stateObservation: "none",
      controlValues: stableRecord(input.controlValues),
    });
    lastByProcess.set(access.processId, eventId);
  }
  const previousId = lastByProcess.get(entryProcess) ?? entryId, observableId = `event:${sha(canonical({ attempt: input.receipt.attemptId, kind: "observable", stdout: sha(input.receipt.execution.stdout) }))}`;
  events.push({ id: observableId, sequence: events.length, causalParentIds: [previousId], causalParentBasis: { [previousId]: "program-order" }, processId: entryProcess, threadOrTaskId: null, operationId: input.receipt.attemptId, transactionId: null, kind: "observable", objectIdentity: null, authority: null, sourceEvidence: [{ path: input.entrypoint.path, sourceSha256: input.entrypoint.sha256 }], sourceMapping: "host-probe", inputSha256: null, outputSha256: sha(input.receipt.execution.stdout), stateBeforeSha256: null, stateAfterSha256: null, stateObservation: "none", controlValues: stableRecord(input.controlValues) });
  const exitId = `event:${sha(canonical({ attempt: input.receipt.attemptId, kind: "exit", exitCode: input.receipt.execution.exitCode, signal: input.receipt.execution.signal }))}`;
  events.push({ id: exitId, sequence: events.length, causalParentIds: [observableId], causalParentBasis: { [observableId]: "program-order" }, processId: entryProcess, threadOrTaskId: null, operationId: input.receipt.attemptId, transactionId: null, kind: "exit", objectIdentity: null, authority: null, sourceEvidence: [{ path: input.entrypoint.path, sourceSha256: input.entrypoint.sha256 }], sourceMapping: "host-probe", inputSha256: null, outputSha256: sha(canonical({ exitCode: input.receipt.execution.exitCode, signal: input.receipt.execution.signal })), stateBeforeSha256: null, stateAfterSha256: null, stateObservation: "none", controlValues: stableRecord(input.controlValues) });
  const frontiers: CausalFrontierV1[] = [];
  const executionActors = new Set(observation.accesses.map(({ processId }) => processId));
  const semanticWrites = observation.accesses.filter(({ kind, result, object }) => result === "success" && (kind === "write" || kind === "ipc") && object.authority !== "supervisor-output" && object.namespace !== "rootfs" && object.namespace !== "support");
  if (semanticWrites.length) frontiers.push(escalated("state-values", "state-owner", input.entrypoint.path, "A mutable file or IPC owner lacks an authenticated semantic pre/post-state adapter."));
  if (semanticWrites.some(({ kind }) => kind === "ipc")) frontiers.push(escalated("ipc-payload", "transport", input.entrypoint.path, "Kernel pipe/socket access proves neither message pairing nor payload identity; a transport adapter must correlate send and receive digests."));
  // A single execution actor cannot race itself merely because its runtime
  // initializes a futex or polls an internal descriptor. Once a child/thread
  // exists, the same observations become a real schedule frontier.
  if (!input.receipt.claims.deterministicScheduling && executionActors.size > 1 && observation.accesses.some(({ kind }) => kind === "synchronize")) frontiers.push(escalated("schedule", "schedule", input.entrypoint.path, "Observed multi-actor synchronization does not prove all relevant schedules; a deterministic scheduler or bounded schedule campaign is required."));
  // Handler registration/mask management is not signal delivery. The Linux
  // normalizer gives actual deliveries a distinct host-owned object identity.
  if (observation.accesses.some(({ kind, object }) => kind === "signal" && object.name.startsWith("delivery:"))) frontiers.push(escalated("signal", "schedule", input.entrypoint.path, "A delivered signal can alter control flow and requires an explicit signal schedule campaign."));
  return finalizeCausalSession({
    sourceCoordinate: input.sourceCoordinate, entrypoints: [input.entrypoint.path],
    controlDomain: input.controlDomain ?? Object.fromEntries(Object.entries(input.controlValues).map(([key, value]) => [key, [value]])),
    // `read-only-source` is not target policy: it is assigned by the
    // host-private collector only for the immutable /work mount and is bound
    // by the authenticated execution-world observation. Other authorities
    // remain open until an independently authenticated boundary adapter acts.
    events, frontiers, permittedAuthorities: processHostCausalAuthorities(),
    resetPolicySha256: input.receipt.reset.resetPolicySha256, schedulePolicySha256: input.receipt.scheduleSha256,
    sealedEgress: input.receipt.claims.egress === "sealed-and-observed",
  });
}

function escalated(id: string, kind: CausalFrontierV1["kind"], path: string, reason: string): CausalFrontierV1 {
  const at = new Date(0).toISOString();
  return { id: `process:${id}`, kind, evidencePaths: [path], requiredCapabilities: [], status: "escalated", providerId: null, transitionLog: [{ status: "discovered", at, evidenceSha256: null }, { status: "escalated", at, evidenceSha256: null }], reason };
}

function causalKind(kind: ProcessAccessObservationKind): CausalEventKind {
  if (kind === "list") return "read";
  if (kind === "dns") return "connect";
  if (kind === "ipc") return "ipc";
  if (kind === "signal") return "synchronize";
  return kind;
}
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stableRecord(value: Record<string, string>): Record<string, string> { return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
