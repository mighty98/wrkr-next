import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import type { WorldsOwnedPrivateDockerNetworkLease } from "@thewrkr/worlds";
import type { ProcessAccessObservation, ProcessAccessObservationKind, RawTraceAccountingCategory, RawTraceAccountingV1 } from "./execution-world-provider.js";
import { verifyBoundaryFabricReceipt, type BoundaryFabricPlanV1, type BoundaryFabricReceiptV1 } from "./boundary-fabric.js";
import { verifyBoundaryAdapterRunReceipt, type BoundaryAdapterRunReceiptV1 } from "./boundary-adapter-registry.js";
import { validateExecutionBoundaryAdapterRequest, type ExecutionBoundaryAdapterRequestV1 } from "./boundary-adapter-world.js";
import { decodeLinuxCaptureTransfer, LINUX_CAPTURE_TRANSFER_SCRIPT } from "./linux-capture-transfer.js";
import { validateGuestExecutionTiming, guestExecutionElapsedMs, type GuestExecutionTiming } from "./guest-execution-timing.js";
import { GUEST_SQLITE_OBSERVER_IMPLEMENTATION_SHA256, GUEST_SQLITE_OBSERVER_SCRIPT, parseGuestSqliteSnapshot } from "./guest-sqlite-observer.js";
import type { SqliteSnapshot } from "./sqlite-state-observation.js";

const exec = promisify(execFile);
const SUPERVISOR_PATH = "/usr/local/lib/resolve/process-trace-supervisor";
const MAX_OUTPUT_BYTES = 1_000_000;
const MAX_TRACE_BYTES = 64_000_000;
const RELEASE_AND_WAIT = `import os,sys,time
allowance=int(sys.argv[1])
if not 1 <= allowance <= 900000: raise RuntimeError('Invalid execution allowance')
with open('/resolve-private/release.tmp','x') as stream: stream.write(str(allowance))
os.replace('/resolve-private/release.tmp','/resolve-private/release')
while not os.path.isfile('/resolve-private/collector-complete'): time.sleep(0.01)
with open('/resolve-private/execution-timing.json') as stream: sys.stdout.write(stream.read())
`;
// Interaction worlds release a bounded service before their bounded client.
// Splitting the existing atomic release/wait is safe only because both sides
// are host-owned controls in the same root-only private directory. The target
// cannot create or replace this release gate.
const RELEASE_ONLY = `import os,sys
allowance=int(sys.argv[1])
if not 1 <= allowance <= 900000: raise RuntimeError('Invalid execution allowance')
with open('/resolve-private/release.tmp','x') as stream: stream.write(str(allowance))
os.replace('/resolve-private/release.tmp','/resolve-private/release')
`;
const WAIT_FOR_COMPLETION = `import os,sys,time
while not os.path.isfile('/resolve-private/collector-complete'): time.sleep(0.01)
with open('/resolve-private/execution-timing.json') as stream: sys.stdout.write(stream.read())
`;
interface ActiveLinuxProcessSupervisor { privateDirectory: string | null; cleanup: Promise<void> | null; launchSettled: Promise<void> }
const activeLinuxProcessSupervisors = new Map<string, ActiveLinuxProcessSupervisor>();
/** Interaction worlds may admit a Worlds bridge only after its opaque
 * Compose lease has been host-observed. This registry is deliberately module
 * local: a string-shaped network name is never sufficient authority. */
const admittedWorldsInteractionNetworks = new Map<string, { kind: "compose" } | { kind: "private"; scope: string }>();
export function admitWorldsInteractionNetwork(network: string): void {
  if (!/^pwcw-[a-f0-9]{12}-[a-f0-9]{12}$/u.test(network)) throw new Error("Worlds interaction network identity is invalid.");
  admittedWorldsInteractionNetworks.set(network, { kind: "compose" });
}
export function admitWorldsPrivateInteractionNetwork(lease: WorldsOwnedPrivateDockerNetworkLease): void {
  if (lease.kind !== "WorldsOwnedPrivateDockerNetworkLease" || lease.version !== 1 || lease.internal !== true || lease.noMasquerade !== true || lease.label.key !== "dev.worlds.private-network" || lease.label.value !== lease.scope) throw new Error("Worlds private interaction network lease is invalid.");
  admittedWorldsInteractionNetworks.set(lease.name, { kind: "private", scope: lease.scope });
}
export function releaseWorldsInteractionNetwork(network: string): void { admittedWorldsInteractionNetworks.delete(network); }
const collectorInspections = new Map<string, Omit<LinuxProcessSupervisorCapture["collector"], "imageDigest">>();
type ParsedAccess = Omit<ProcessAccessObservation["accesses"][number], "sequence" | "processId" | "parentProcessId" | "timestamp">;
interface MemoryMapping { start: bigint; end: bigint; path: string | null; shared: boolean; writable: boolean }
type ParsedLine = ParsedAccess | ParsedAccess[] | "unsupported" | null;

export interface DockerControlBudget { deadlineMs: number; signal?: AbortSignal; now: () => number }
export function createDockerControlBudget(timeoutMs: number, signal?: AbortSignal, now: () => number = () => performance.now()): DockerControlBudget {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("Docker control budget timeout is invalid.");
  return { deadlineMs: now() + timeoutMs, now, ...(signal ? { signal } : {}) };
}
export function dockerControlTimeoutMs(budget: DockerControlBudget, capMs: number): number {
  if (budget.signal?.aborted) throw cancelledControl();
  const remaining = Math.floor(budget.deadlineMs - budget.now());
  if (remaining < 1) throw new Error("Linux process supervisor exhausted its cumulative Docker control deadline.");
  return Math.max(1, Math.min(Math.floor(capMs), remaining));
}

export interface DockerContainerCleanupResult { exitCode: number; stdout: string; stderr: string }
export type DockerContainerCleanupExec = (argv: string[], timeoutMs: number) => Promise<DockerContainerCleanupResult>;
export interface LinuxSupervisorContainerCleanupPolicy { stableAbsenceMs?: number; pollMs?: number; wait?: (milliseconds: number) => Promise<void> }

/** Remove one exact supervisor-owned container and prove its stable absence.
 * A failed Docker client is not absence: only Docker's explicit not-found
 * response for the exact name is admissible. */
export async function reapExactOwnedDockerContainer(container: string, budget: DockerControlBudget, execute: DockerContainerCleanupExec, policy: LinuxSupervisorContainerCleanupPolicy = {}): Promise<void> {
  if (!validContainerName(container)) throw new Error("Linux process supervisor cleanup container identity is invalid.");
  const stableAbsenceMs = boundedCleanupValue(policy.stableAbsenceMs, 150), pollMs = boundedCleanupValue(policy.pollMs, 50);
  const wait = policy.wait ?? (async (milliseconds: number) => await waitForDockerBudget(milliseconds, budget));
  let absentSince: number | null = null, lastRemoval = "not attempted", lastInspection = "not attempted";
  try {
    while (dockerControlRemaining(budget)) {
      try {
        const removed = await execute(["rm", "--force", container], dockerControlTimeoutMs(budget, 10_000));
        lastRemoval = dockerCleanupDescription(removed);
      } catch (error) { lastRemoval = `threw ${errorMessage(error)}`; }
      let absent = false;
      try {
        const inspected = await execute(["inspect", "--format", "{{.State.Status}}", container], dockerControlTimeoutMs(budget, 10_000));
        lastInspection = dockerCleanupDescription(inspected);
        absent = inspected.exitCode !== 0 && explicitContainerNotFound(inspected, container);
      } catch (error) { lastInspection = `threw ${errorMessage(error)}`; }
      const observedAt = budget.now();
      if (absent) {
        absentSince ??= observedAt;
        if (observedAt - absentSince >= stableAbsenceMs) return;
      } else absentSince = null;
      await wait(dockerControlTimeoutMs(budget, pollMs));
    }
  } catch (error) {
    if (!/cumulative Docker control deadline/u.test(errorMessage(error))) lastInspection = `${lastInspection}; verifier=${errorMessage(error)}`;
  }
  throw new Error(`Linux process supervisor cleanup could not prove exact-name absence for '${container}' (remove: ${lastRemoval}; inspect: ${lastInspection}).`);
}

export interface LinuxProcessSupervisorCapture {
  schemaVersion: 1;
  collector: { id: "resolve-linux-strace@1"; implementationSha256: string; imageDigest: string; supervisorSha256: string; straceVersionSha256: string; boundaryFabricSha256: string; boundaryTcpSha256: string };
  processIdentity: string;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  raw: { sha256: string; bytes: number; files: Array<{ name: string; sha256: string; body: string }> };
  boundaryFabric: { receipt: BoundaryFabricReceiptV1; receiptSha256: string; frontendImplementationSha256: string } | null;
  boundaryAdapter: { receipt: BoundaryAdapterRunReceiptV1; receiptSha256: string; frontendImplementationSha256: string } | null;
  /** Historical raw bundles may predate guest timing; new collection requires it. */
  executionTiming?: GuestExecutionTiming;
}

export class LinuxProcessDeadlineError extends Error {
  constructor(readonly capture: LinuxProcessSupervisorCapture, readonly diagnostic?: { artifactPath: string; artifactSha256: string }) {
    super(`Guest execution exceeded its ${capture.executionTiming!.allowanceMs}ms allowance. Timeout capture is diagnostic, not proof.${diagnostic ? ` Retained ${diagnostic.artifactPath}.` : ""}`);
    this.name = "LinuxProcessDeadlineError";
  }
}

/** Convert the complete raw strace bundle into the language-neutral access
 * vocabulary used by ExecutionWorldProvider. Raw bytes remain independently
 * hashed; successful workspace reads/execs are content-bound to the host's
 * read-only snapshot. Unknown access syscalls fail the normalized collector
 * instead of disappearing from its claim. */
export async function normalizeLinuxProcessAccessObservation(capture: LinuxProcessSupervisorCapture, input: {
  workspace: string;
  implementationSha256: string;
  conformanceSha256: string;
}): Promise<ProcessAccessObservation> {
  return normalizeLinuxProcessAccessObservationSync(capture, input);
}

/** Synchronous replay uses an authenticated immutable path→digest inventory at
 * admission, avoiding access to a mutable checkout while running exactly the
 * same stateful descriptor/process/mmap normalizer as collection. */
export function normalizeLinuxProcessAccessObservationSync(capture: LinuxProcessSupervisorCapture, input: {
  workspace: string;
  implementationSha256: string;
  conformanceSha256: string;
  workspaceSha256ByPath?: Readonly<Record<string, string>>;
}): ProcessAccessObservation {
  if (!input.workspace.startsWith("/") || !hex(input.implementationSha256) || !hex(input.conformanceSha256)) throw new Error("Linux process access normalization identity is invalid.");
  validateRawCapture(capture.raw);
  const rawTiming = capture.raw.files.find(file => file.name === "execution-timing.json");
  if (capture.executionTiming || rawTiming) {
    validateGuestExecutionTiming(capture.executionTiming);
    if (capture.executionTiming!.deadlineExceeded) throw new Error("Timed-out guest capture cannot certify process access completeness.");
    if (!rawTiming || canonical(JSON.parse(rawTiming.body)) !== canonical(capture.executionTiming)) throw new Error("Guest timing differs from its raw collector artifact.");
  }
  const accesses: ProcessAccessObservation["accesses"] = [], unsupportedEvents: string[] = [];
  const traceFiles = capture.raw.files.filter(({ name }) => /^trace\.\d+$/u.test(name)).sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
  if (!traceFiles.length) throw new Error("Linux process access normalization has no trace files.");
  const traces = new Map(traceFiles.map((file) => [file.name.slice("trace.".length), rawTraceLines(file.body)]));
  const ambiguousTimestamps = crossProcessTimestampCollisions(traces);
  const children = new Set([...traces.values()].flatMap((lines) => lines.map(createdProcess).filter((value): value is CreatedProcess => value !== null).map(({ pid }) => pid)));
  const active = new Set([...traces.keys()].filter((pid) => !children.has(pid)));
  const cursors = new Map<string, number>(), descriptors = new Map<string, Map<number, string>>(), mappings = new Map<string, MemoryMapping[]>(), parents = new Map<string, string>();
  const records: RawTraceAccountingV1["records"] = [];
  for (const pid of active) { descriptors.set(pid, standardDescriptors()); mappings.set(pid, []); }
  while ([...cursors.entries()].some(([pid, cursor]) => cursor < (traces.get(pid)?.length ?? 0)) || [...active].some((pid) => !cursors.has(pid))) {
    const candidates = [...active].flatMap((pid) => {
      const cursor = cursors.get(pid) ?? 0, line = traces.get(pid)?.[cursor];
      return line === undefined ? [] : [{ pid, cursor, line, timestamp: traceTimestampText(line) }];
    }).sort((left, right) => compareTraceTimestamps(left.timestamp, right.timestamp) || left.pid.localeCompare(right.pid, undefined, { numeric: true }) || left.cursor - right.cursor);
    const next = candidates[0];
    if (!next) break;
    cursors.set(next.pid, next.cursor + 1);
    const table = descriptors.get(next.pid) ?? new Map<number, string>();
    descriptors.set(next.pid, table);
    const processMappings = mappings.get(next.pid) ?? [];
    mappings.set(next.pid, processMappings);
    const metadata = traceMetadataClassification(next.line), ambiguousOrder = !metadata && ambiguousTimestamps.has(next.timestamp);
    const parsed = metadata ? null : ambiguousOrder ? "unsupported" : normalizeStraceLine(next.line, input.workspace, table, processMappings, input.workspaceSha256ByPath);
    const normalizedSequences: number[] = [];
    let category: RawTraceAccountingCategory, classification: string;
    if (metadata) { category = "terminal-metadata"; classification = metadata; }
    else if (parsed === "unsupported") { category = "unsupported"; classification = ambiguousOrder ? "ambiguous-cross-process-time" : unsupportedClassification(next.line); unsupportedEvents.push(`trace.${next.pid}:${sha(next.line).slice(0, 16)}`); }
    else if (parsed === null) {
      const allowed = explicitNoncausalClassification(next.line);
      if (!allowed) { category = "unsupported"; classification = unsupportedClassification(next.line); unsupportedEvents.push(`trace.${next.pid}:${sha(next.line).slice(0, 16)}`); }
      else { category = "noncausal"; classification = allowed; }
    } else {
      category = "normalized"; classification = deliveredSignalClassification(next.line) ?? `syscall:${completedSyscall(next.line) ?? "unknown"}`;
      for (const access of Array.isArray(parsed) ? parsed : [parsed]) { normalizedSequences.push(accesses.length); accesses.push({ sequence: accesses.length, processId: next.pid, parentProcessId: parents.get(next.pid) ?? null, timestamp: traceTimestampText(next.line), ...access }); }
    }
    records.push({ sequence: records.length, traceFile: `trace.${next.pid}`, lineNumber: next.cursor + 1, lineSha256: sha(next.line), category, classification, normalizedSequences });
    const created = createdProcess(next.line);
    if (created && traces.has(created.pid)) {
      descriptors.set(created.pid, created.sharedDescriptors ? table : new Map(table));
      mappings.set(created.pid, created.sharedMemory ? processMappings : processMappings.map((mapping) => ({ ...mapping })));
      parents.set(created.pid, next.pid);
      active.add(created.pid);
    }
  }
  const unreachable = [...traces.keys()].filter((pid) => !active.has(pid));
  for (const pid of unreachable.sort((left, right) => Number(left) - Number(right))) {
    for (const [lineIndex, line] of (traces.get(pid) ?? []).entries()) {
      unsupportedEvents.push(`trace.${pid}:${sha(line).slice(0, 16)}`);
      records.push({ sequence: records.length, traceFile: `trace.${pid}`, lineNumber: lineIndex + 1, lineSha256: sha(line), category: "unsupported", classification: "unreachable-process", normalizedSequences: [] });
    }
  }
  const traceInventory = traceFiles.map((file) => ({ name: file.name, sha256: file.sha256, lineCount: rawTraceLines(file.body).length }));
  const accountingBody = {
    schemaVersion: 1 as const, algorithm: "resolve-strace-line-accounting@1" as const, rawSha256: capture.raw.sha256,
    traceSetSha256: sha(canonical(traceInventory)), traceFiles: traceInventory, rawLineCount: records.length,
    categoryCounts: categoryCounts(records), records,
  };
  const rawAccounting: RawTraceAccountingV1 = { ...accountingBody, accountingSha256: sha(canonical(accountingBody)) };
  const observation: ProcessAccessObservation = {
    schemaVersion: 1,
    collector: { id: capture.collector.id, implementationSha256: input.implementationSha256, conformanceSha256: input.conformanceSha256 },
    rawSha256: capture.raw.sha256,
    attachedBeforeExec: traceFiles.some(({ body }) => /\bexecve\(/u.test(body)),
    stoppedAfterTreeQuiescence: traceFiles.every(({ body }) => /\+\+\+ (?:exited with|killed by)/u.test(body)),
    lostEvents: 0,
    unsupportedEvents,
    rawArtifact: null,
    rawAccounting,
    accesses,
  };
  verifyLinuxRawTraceAccounting(capture, observation);
  return observation;
}

/** One socket direction reconstructed from `strace -yy` descriptor data.
 * These are raw collector facts only; source attribution and topology admission
 * are separate host responsibilities. */
export interface LinuxSocketConnectionCandidate {
  processId: string;
  direction: "connect" | "accept";
  localEndpoint: string;
  remoteEndpoint: string;
  lineSha256: string;
  rawSha256: string;
}

/** Extract socket tuples from the exact retained raw bundle. A trace without
 * `-yy` tuple annotations yields no candidate rather than an inferred port. */
export function extractLinuxSocketConnectionCandidates(capture: LinuxProcessSupervisorCapture): LinuxSocketConnectionCandidate[] {
  validateRawCapture(capture.raw);
  const candidates: LinuxSocketConnectionCandidate[] = [];
  for (const file of capture.raw.files.filter(({ name }) => /^trace\.\d+$/u.test(name))) {
    const processId = file.name.slice("trace.".length);
    for (const line of rawTraceLines(file.body)) {
      const syscall = completedSyscall(line);
      if (syscall !== "connect" && syscall !== "accept" && syscall !== "accept4" || !/\) = [0-9]+(?:<|\s|$)/u.test(line)) continue;
      const tuple = socketTuple(line);
      if (!tuple) continue;
      candidates.push({ processId, direction: syscall === "connect" ? "connect" : "accept", localEndpoint: tuple.local, remoteEndpoint: tuple.remote, lineSha256: sha(line), rawSha256: capture.raw.sha256 });
    }
  }
  return candidates.sort((left, right) => `${left.direction}\0${left.processId}\0${left.localEndpoint}\0${left.remoteEndpoint}\0${left.lineSha256}`.localeCompare(`${right.direction}\0${right.processId}\0${right.localEndpoint}\0${right.remoteEndpoint}\0${right.lineSha256}`));
}

/** Join only exact opposite tuple halves from independently retained traces.
 * A shared destination address is not enough: the client ephemeral port and
 * server accept peer must agree exactly. */
export function matchLinuxSocketConnections(client: LinuxProcessSupervisorCapture, server: LinuxProcessSupervisorCapture): Array<{ client: LinuxSocketConnectionCandidate; server: LinuxSocketConnectionCandidate; correlationSha256: string }> {
  const clients = extractLinuxSocketConnectionCandidates(client).filter(({ direction }) => direction === "connect");
  const servers = extractLinuxSocketConnectionCandidates(server).filter(({ direction }) => direction === "accept");
  const matches = clients.flatMap(clientCandidate => servers.filter(serverCandidate => clientCandidate.localEndpoint === serverCandidate.remoteEndpoint && clientCandidate.remoteEndpoint === serverCandidate.localEndpoint).map(serverCandidate => ({ client: clientCandidate, server: serverCandidate, correlationSha256: sha(canonical({ client: clientCandidate, server: serverCandidate })) })));
  return matches.sort((left, right) => left.correlationSha256.localeCompare(right.correlationSha256));
}

function socketTuple(line: string): { local: string; remote: string } | null {
  // accept4() has both a listening-FD annotation and a returned connected-FD
  // annotation. Only the latter carries the peer tuple, so inspect all of
  // them instead of trusting the first descriptor rendered by strace.
  const annotations = [...line.matchAll(/<(?:TCP|UDP)(?:v6)?:\[([^\]]+)\]>/gu)].map((match) => match[1] ?? "");
  const annotation = annotations.find((value) => value.includes("->"));
  if (!annotation || annotation.includes("...")) return null;
  const separator = annotation.indexOf("->");
  if (separator < 1 || separator === annotation.length - 2) return null;
  const local = annotation.slice(0, separator), remote = annotation.slice(separator + 2);
  return local.trim() && remote.trim() ? { local, remote } : null;
}

/** Reconstruct the payload-free line ledger from retained raw evidence. This
 * is deliberately separate from receipt verification: auditors with the raw
 * bundle can prove there is exactly one accounting record for every line. */
export function verifyLinuxRawTraceAccounting(capture: LinuxProcessSupervisorCapture, observation: ProcessAccessObservation): string {
  validateRawCapture(capture.raw);
  const accounting = observation.rawAccounting;
  if (!accounting || accounting.rawSha256 !== capture.raw.sha256 || observation.rawSha256 !== capture.raw.sha256) throw new Error("Linux raw trace accounting does not bind the captured bundle.");
  const traceFiles = capture.raw.files.filter(({ name }) => /^trace\.\d+$/u.test(name)).sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
  const inventory = traceFiles.map((file) => ({ name: file.name, sha256: file.sha256, lineCount: rawTraceLines(file.body).length }));
  if (canonical(inventory) !== canonical(accounting.traceFiles) || accounting.traceSetSha256 !== sha(canonical(inventory))) throw new Error("Linux raw trace accounting changed its trace-file inventory.");
  const verifierTraces = new Map(traceFiles.map((file) => [file.name.slice("trace.".length), rawTraceLines(file.body)])), ambiguousTimestamps = crossProcessTimestampCollisions(verifierTraces);
  const expected = new Map<string, string>();
  for (const file of traceFiles) for (const [index, line] of rawTraceLines(file.body).entries()) expected.set(`${file.name}:${index + 1}`, sha(line));
  if (accounting.records.length !== expected.size) throw new Error("Linux raw trace accounting omitted or invented a raw line.");
  const seen = new Set<string>();
  for (const record of accounting.records) {
    const coordinate = `${record.traceFile}:${record.lineNumber}`;
    if (seen.has(coordinate) || expected.get(coordinate) !== record.lineSha256) throw new Error("Linux raw trace accounting changed a line coordinate or digest.");
    const line = rawTraceLines(traceFiles.find(({ name }) => name === record.traceFile)?.body ?? "")[record.lineNumber - 1] ?? "";
    const metadata = traceMetadataClassification(line), deliveredSignal = deliveredSignalClassification(line), noncausal = explicitNoncausalClassification(line), split = /unfinished \.\.\.>|<\.\.\. [A-Za-z0-9_]+ resumed>/u.test(line), completed = completedSyscall(line);
    const truncatedIdentity = completed ? identityBearingStringSyscall(completed) && /"(?:\\.|[^"\\])*"\.\.\./u.test(line) : false;
    if (metadata && (record.category !== "terminal-metadata" || record.classification !== metadata)
      || noncausal && (record.category !== "noncausal" || record.classification !== noncausal)
      || split && (record.category !== "unsupported" || record.classification !== unsupportedClassification(line))
      || !metadata && ambiguousTimestamps.has(traceTimestampText(line)) && (record.category !== "unsupported" || record.classification !== "ambiguous-cross-process-time")
      || truncatedIdentity && record.category !== "unsupported"
      || !metadata && !deliveredSignal && !noncausal && !split && !completed && record.category !== "unsupported") throw new Error("Linux raw trace accounting misclassified a statically decidable raw record.");
    const staticSemantics = staticallyReconstructableSemantics(line);
    if (record.category === "normalized" && staticSemantics) {
      const actual = record.normalizedSequences.map((sequence) => observation.accesses[sequence]).filter((access): access is ProcessAccessObservation["accesses"][number] => access !== undefined).map(semanticCoordinate);
      if (canonical(actual) !== canonical(staticSemantics.map(semanticCoordinate))) throw new Error("Linux raw trace accounting normalized a syscall to different semantic effects.");
    }
    seen.add(coordinate);
  }
  const { accountingSha256, ...unsigned } = accounting;
  if (accountingSha256 !== sha(canonical(unsigned))) throw new Error("Linux raw trace accounting digest is invalid.");
  return accountingSha256;
}

/** Verify only this runtime's API virtualization boundary. It is not a
 * deterministic-world proof: native instructions, vDSO, descendants and
 * arbitrary I/O require a real OS record/replay substrate. */
export function verifyRuntimeApiVirtualizationCapture(capture: LinuxProcessSupervisorCapture, runtime: "node" | "python", entrypoint: string): string {
  const causal = capture.raw.files.find(({ name }) => name === "causal-events")?.body ?? "";
  const markers = causal.split(/\r?\n/u).filter((line) => line.startsWith("@@RESOLVE_RUNTIME_V1@@ "));
  if (markers.length !== 1) throw new Error("Runtime API virtualization hook emitted no unique host-selected readiness marker.");
  let marker: { runtime?: unknown; mode?: unknown; entrypoint?: unknown };
  try { marker = JSON.parse(markers[0]!.slice("@@RESOLVE_RUNTIME_V1@@ ".length)) as typeof marker; } catch { throw new Error("Runtime API virtualization readiness marker is malformed."); }
  if (marker.runtime !== runtime || marker.mode !== "runtime-api-virtualization-v1" || marker.entrypoint !== entrypoint) throw new Error("Runtime API virtualization readiness marker belongs to a different adapter or entrypoint.");
  const traces = capture.raw.files.filter(({ name }) => /^trace\.\d+$/u.test(name));
  const carrier = traces.flatMap((file) => rawTraceLines(file.body).map((line) => ({ file: file.name, line }))).find(({ line }) => line.includes("@@RESOLVE_RUNTIME_V1@@"));
  if (!carrier) throw new Error("Runtime API virtualization marker has no kernel-observed write.");
  const markerTimestamp = traceTimestampText(carrier.line), carrierPid = carrier.file.slice("trace.".length);
  const forbidden: string[] = [];
  for (const file of traces) for (const line of rawTraceLines(file.body)) {
    if (compareTraceTimestamps(traceTimestampText(line), markerTimestamp) <= 0) continue;
    const syscall = completedSyscall(line);
    if (!syscall) continue;
    if (["clone", "clone3", "fork", "vfork", "execve", "execveat", "getrandom", "clock_gettime", "clock_gettime64", "gettimeofday", "time"].includes(syscall)
      || /(?:^|[<\/"])(?:dev\/)?(?:u?random)(?:[>"]|$)/u.test(line)
      || /(?:^|[<\/"])\S+\.node(?:[>"]|$)/u.test(line)) forbidden.push(`${file.name}:${syscall}:${sha(line).slice(0, 16)}`);
  }
  if (forbidden.length) throw new Error(`Runtime API virtualization observed a post-hook native/concurrent bypass: ${forbidden.slice(0, 20).join(", ")}.`);
  return sha(canonical({ runtime, entrypoint, markerTimestamp, carrierPid, rawSha256: capture.raw.sha256 }));
}

/** Independently re-derive semantics for syscall families whose identity does
 * not depend on descriptor or mmap history. Stateful families are still
 * checked by the streaming normalizer; this second pass prevents a signed
 * ledger from relabeling a simple raw process/control record as an exec, file,
 * network, clock, or random effect during later admission. */
function staticallyReconstructableSemantics(line: string): ParsedAccess[] | null {
  const delivered = deliveredSignalAccess(line);
  if (delivered) return [delivered];
  const call = /^\d+\.\d+\s+([A-Za-z0-9_]+)\((.*)\)\s+=\s+(.+)$/u.exec(line);
  if (!call) return null;
  const [, syscall = "", argumentsText = "", resultText = ""] = call, result = syscallResult(resultText);
  if (syscall === "execve") return [objectAccess("exec", traceObject(firstQuoted(argumentsText)), result)];
  if (["exit", "exit_group"].includes(syscall)) return [objectAccess("state", { namespace: "world", name: `process-lifecycle:${syscall}`, authority: "kernel-process-topology", sha256: null }, result)];
  if (["wait4", "waitid", "waitpid"].includes(syscall)) return [objectAccess("synchronize", { namespace: "world", name: `process-wait:${syscall}`, authority: "kernel-process-topology", sha256: null }, result)];
  if (["brk", "madvise", "mremap", "mlock", "munlock", "mlockall", "munlockall"].includes(syscall)) return [objectAccess("state", { namespace: "world", name: `virtual-memory:${syscall}`, authority: "kernel-memory", sha256: null }, result)];
  if (["getpid", "getppid", "gettid", "getuid", "geteuid", "getgid", "getegid", "set_tid_address", "set_robust_list", "rseq", "prctl", "capget", "capset", "uname", "sysinfo"].includes(syscall)) return [objectAccess("state", { namespace: "world", name: `process-control:${syscall}`, authority: "kernel-process-control", sha256: null }, result)];
  if (["prlimit64", "getrlimit", "setrlimit", "getrusage", "times"].includes(syscall)) return [objectAccess("state", { namespace: "world", name: `resource-control:${syscall}`, authority: "kernel-resource-control", sha256: null }, result)];
  if (["sched_getaffinity", "sched_setaffinity", "sched_getparam", "sched_setparam", "sched_getscheduler", "sched_setscheduler", "sched_yield", "nanosleep", "clock_nanosleep"].includes(syscall)) return [objectAccess("synchronize", { namespace: "world", name: `scheduler:${syscall}`, authority: "kernel-scheduler", sha256: null }, result)];
  if (["rt_sigaction", "rt_sigprocmask", "rt_sigreturn", "sigaltstack"].includes(syscall)) return [objectAccess("signal", { namespace: "world", name: `signal-control:${syscall}`, authority: "kernel-signal", sha256: null }, result)];
  if (["clock_gettime", "clock_gettime64", "gettimeofday", "time"].includes(syscall)) return [objectAccess("clock", { namespace: "world", name: syscall, authority: null, sha256: null }, result)];
  if (syscall === "getrandom") return [objectAccess("random", { namespace: "world", name: "kernel-entropy", authority: null, sha256: null }, result)];
  const diagnostic = causalDiagnosticWrite(argumentsText, result);
  if (syscall === "write" && diagnostic) return [diagnostic];
  if (["futex", "futex_time64", "epoll_wait", "epoll_pwait", "poll", "ppoll", "select", "pselect6"].includes(syscall)) return [objectAccess("synchronize", { namespace: "world", name: syscall, authority: null, sha256: null }, result)];
  if (["kill", "tgkill", "tkill"].includes(syscall)) return [objectAccess("signal", { namespace: "world", name: firstQuoted(argumentsText) || argumentsText.slice(0, 160), authority: null, sha256: null }, result)];
  return null;
}

function semanticCoordinate(access: ParsedAccess | ProcessAccessObservation["accesses"][number]): unknown {
  return { kind: access.kind, object: { ...access.object, sha256: null }, result: access.result };
}

function normalizeStraceLine(line: string, workspace: string, descriptors: Map<number, string>, mappings: MemoryMapping[], workspaceSha256ByPath?: Readonly<Record<string, string>>): ParsedLine {
  if (/unfinished \.\.\.>|<\.\.\. [A-Za-z0-9_]+ resumed>/u.test(line)) return "unsupported";
  const delivered = deliveredSignalAccess(line);
  if (delivered) return delivered;
  const call = /^\d+\.\d+\s+([A-Za-z0-9_]+)\((.*)\)\s+=\s+(.+)$/u.exec(line);
  if (!call) return "unsupported";
  const [, syscall = "", argumentsText = "", resultText = ""] = call;
  const result = syscallResult(resultText);
  if (identityBearingStringSyscall(syscall) && /"(?:\\.|[^"\\])*"\.\.\./u.test(argumentsText)) return "unsupported";
  // These interfaces can perform I/O without a later read/write/open syscall
  // that strace can bind to an object. A successful use therefore makes this
  // collector incomplete; retaining only an opaque `state` event would be a
  // false completeness claim. Failed attempts remain exact observed controls.
  if (["io_uring_setup", "io_uring_register", "io_uring_enter", "io_setup", "io_submit", "io_getevents", "io_pgetevents", "sendfile", "sendfile64", "splice", "tee", "vmsplice", "copy_file_range", "process_vm_readv", "process_vm_writev", "open_by_handle_at", "pidfd_getfd"].includes(syscall) && result === "success") return "unsupported";
  if (["io_uring_setup", "io_uring_register", "io_uring_enter", "io_setup", "io_submit", "io_getevents", "io_pgetevents", "sendfile", "sendfile64", "splice", "tee", "vmsplice", "copy_file_range", "process_vm_readv", "process_vm_writev", "open_by_handle_at", "pidfd_getfd"].includes(syscall)) return objectAccess("state", { namespace: "world", name: `hidden-io-attempt:${syscall}`, authority: "kernel-control", sha256: null }, result);
  // Successful namespace/collector escape primitives invalidate path and
  // process interpretation after this point. They are expected to be denied
  // by the substrate but must fail closed if a carrier is misconfigured.
  if (["ptrace", "bpf", "userfaultfd", "perf_event_open", "mount", "umount", "umount2", "pivot_root", "chroot", "setns", "unshare", "open_tree", "move_mount", "fsopen", "fsmount", "fspick", "mount_setattr"].includes(syscall) && result === "success") return "unsupported";
  if (["ptrace", "bpf", "userfaultfd", "perf_event_open", "mount", "umount", "umount2", "pivot_root", "chroot", "setns", "unshare", "open_tree", "move_mount", "fsopen", "fsmount", "fspick", "mount_setattr"].includes(syscall)) return objectAccess("state", { namespace: "world", name: `namespace-escape-attempt:${syscall}`, authority: "kernel-control", sha256: null }, result);
  if (["clone", "clone3", "fork", "vfork"].includes(syscall)) return objectAccess("state", { namespace: "world", name: `process-create:${createdProcess(line)?.pid ?? "error"}`, authority: "kernel-process-topology", sha256: null }, result);
  if (["exit", "exit_group"].includes(syscall)) return objectAccess("state", { namespace: "world", name: `process-lifecycle:${syscall}`, authority: "kernel-process-topology", sha256: null }, result);
  if (["wait4", "waitid", "waitpid"].includes(syscall)) return objectAccess("synchronize", { namespace: "world", name: `process-wait:${syscall}`, authority: "kernel-process-topology", sha256: null }, result);
  if (["brk", "madvise", "mremap", "mlock", "munlock", "mlockall", "munlockall"].includes(syscall)) return objectAccess("state", { namespace: "world", name: `virtual-memory:${syscall}`, authority: "kernel-memory", sha256: null }, result);
  if (["getpid", "getppid", "gettid", "getuid", "geteuid", "getgid", "getegid", "set_tid_address", "set_robust_list", "rseq", "prctl", "capget", "capset", "uname", "sysinfo"].includes(syscall)) return objectAccess("state", { namespace: "world", name: `process-control:${syscall}`, authority: "kernel-process-control", sha256: null }, result);
  if (["prlimit64", "getrlimit", "setrlimit", "getrusage", "times"].includes(syscall)) return objectAccess("state", { namespace: "world", name: `resource-control:${syscall}`, authority: "kernel-resource-control", sha256: null }, result);
  if (["sched_getaffinity", "sched_setaffinity", "sched_getparam", "sched_setparam", "sched_getscheduler", "sched_setscheduler", "sched_yield", "nanosleep", "clock_nanosleep"].includes(syscall)) return objectAccess("synchronize", { namespace: "world", name: `scheduler:${syscall}`, authority: "kernel-scheduler", sha256: null }, result);
  if (["rt_sigaction", "rt_sigprocmask", "rt_sigreturn", "sigaltstack"].includes(syscall)) return objectAccess("signal", { namespace: "world", name: `signal-control:${syscall}`, authority: "kernel-signal", sha256: null }, result);
  if (syscall === "getcwd" || syscall === "chdir" || syscall === "fchdir") return objectAccess("state", { namespace: "world", name: `working-directory:${firstQuoted(`${argumentsText} ${resultText}`) || "descriptor"}`, authority: "kernel-filesystem-context", sha256: null }, result);
  if (syscall === "close") { const descriptor = leadingDescriptor(argumentsText); if (result === "success" && descriptor !== null) descriptors.delete(descriptor); return null; }
  if (syscall === "close_range" && result === "success") {
    const [first = "", last = ""] = argumentsText.split(",", 2).map((item) => item.trim());
    const lower = Number(first), upper = last === "~0U" ? Number.MAX_SAFE_INTEGER : Number(last);
    if (!Number.isInteger(lower) || !Number.isInteger(upper)) return "unsupported";
    for (const descriptor of descriptors.keys()) if (descriptor >= lower && descriptor <= upper) descriptors.delete(descriptor);
    return null;
  }
  if (["dup", "dup2", "dup3"].includes(syscall)) {
    const source = leadingDescriptor(argumentsText), target = returnedDescriptor(resultText); if (source !== null && target !== null && descriptors.has(source)) descriptors.set(target, descriptors.get(source)!); return null;
  }
  if (syscall === "fcntl" && /F_DUPFD(?:_CLOEXEC)?/u.test(argumentsText)) {
    const source = leadingDescriptor(argumentsText), target = returnedDescriptor(resultText); if (source !== null && target !== null && descriptors.has(source)) descriptors.set(target, descriptors.get(source)!); return null;
  }
  if ((syscall === "fcntl" && /\bF_(?:SETLK|SETLKW|OFD_SETLK|OFD_SETLKW)\b/u.test(argumentsText)) || syscall === "flock") return descriptorControl("synchronize", syscall, argumentsText, result, descriptors);
  if (syscall === "fcntl") return descriptorControl("state", `fcntl:${argumentsText.split(",", 3)[1]?.trim().slice(0, 80) || "unknown"}`, argumentsText, result, descriptors);
  // strace cannot resolve anonymous pipe paths through --decode-fds=path.
  // Bind the two returned descriptors to a trace-derived kernel object before
  // fork/dup propagation so reads and writes in descendants remain connected.
  if (["pipe", "pipe2", "socketpair"].includes(syscall)) {
    const pair = returnedDescriptorPair(argumentsText);
    if (result === "success" && pair) {
      const object = `${syscall === "socketpair" ? "socket" : "pipe"}:[resolve:${sha(line).slice(0, 24)}]`;
      descriptors.set(pair[0], object); descriptors.set(pair[1], object);
    }
    if (result === "success" && !pair) return "unsupported";
    return objectAccess("ipc", { namespace: "world", name: `${syscall}:${pair ? pair.join(":") : "error"}`, authority: "kernel-object", sha256: null }, result);
  }
  if (syscall === "socket") {
    const descriptor = returnedDescriptor(resultText);
    if (result === "success" && descriptor !== null) descriptors.set(descriptor, /\bAF_UNIX\b/u.test(argumentsText) ? `unix-socket:[fd:${descriptor}]` : /\bAF_INET6?\b/u.test(argumentsText) ? `network-socket:[fd:${descriptor}]` : `socket:[fd:${descriptor}]`);
    return objectAccess("state", { namespace: "world", name: `kernel-socket:${sha(argumentsText).slice(0, 24)}`, authority: "kernel-object", sha256: null }, result);
  }
  // accept()/accept4() is server-side evidence only. The trace proves that
  // this process accepted a peer socket, but its network namespace cannot
  // establish which separately traced client originated it. Keep the accepted
  // descriptor for later host correlation without manufacturing a causal edge.
  if (["accept", "accept4"].includes(syscall)) {
    const accepted = returnedDescriptor(resultText), peer = networkEndpoint(argumentsText);
    if (result === "success" && (accepted === null || !peer)) return "unsupported";
    if (result === "success") descriptors.set(accepted!, `incoming-network:${peer}`);
    return objectAccess("state", {
      namespace: "world",
      name: `accepted-socket:${peer ?? "unavailable"}`,
      authority: "kernel-network-accept",
      sha256: null,
    }, result);
  }
  if (["eventfd", "eventfd2", "signalfd", "signalfd4", "timerfd_create", "epoll_create", "epoll_create1", "inotify_init", "inotify_init1", "memfd_create"].includes(syscall)) {
    const descriptor = returnedDescriptor(resultText), name = `${syscall}:[fd:${descriptor ?? "error"}]`;
    if (result === "success" && descriptor !== null) descriptors.set(descriptor, name);
    return objectAccess(syscall === "memfd_create" ? "state" : "ipc", { namespace: "world", name, authority: "kernel-object", sha256: null }, result);
  }
  if (syscall === "execve") return fileAccess("exec", firstQuoted(argumentsText), result, workspace, workspaceSha256ByPath);
  if (["open", "openat", "openat2", "access", "faccessat", "faccessat2", "stat", "lstat", "statx", "newfstatat", "readlink", "readlinkat"].includes(syscall)) {
    const quoted = quotedArguments(argumentsText), rawPath = quoted[0] ?? "";
    const descriptorPath = !rawPath && /AT_EMPTY_PATH/u.test(argumentsText) ? descriptors.get(leadingDescriptor(argumentsText) ?? -1) ?? "" : "";
    const resolvedPath = rawPath ? resolveTracePath(rawPath, argumentsText) : descriptorPath;
    if (!resolvedPath && /AT_EMPTY_PATH/u.test(argumentsText)) return "unsupported";
    const kind: ProcessAccessObservationKind = /S_IFDIR|O_DIRECTORY/u.test(`${argumentsText} ${resultText}`) ? "list" : /O_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)/u.test(argumentsText) ? "write" : "read";
    const returned = returnedDescriptor(resultText); if (result === "success" && returned !== null && resolvedPath) descriptors.set(returned, resolvedPath);
    return fileAccess(kind, resolvedPath, result, workspace, workspaceSha256ByPath);
  }
  if (["mmap", "mmap2"].includes(syscall)) return mappedAccess(argumentsText, resultText, result, workspace, mappings, workspaceSha256ByPath);
  if (syscall === "msync") return synchronizedMappings(argumentsText, result, workspace, mappings, workspaceSha256ByPath);
  if (syscall === "munmap") { if (result === "success") removeMappings(argumentsText, mappings); return objectAccess("state", { namespace: "world", name: "virtual-memory:unmap", authority: "kernel-memory", sha256: null }, result); }
  if (["mprotect", "pkey_mprotect"].includes(syscall)) {
    const affected = overlappingMappings(argumentsText, mappings);
    if (result === "success" && /\bPROT_WRITE\b/u.test(argumentsText) && affected.some(({ shared }) => shared)) return "unsupported";
    return objectAccess("state", { namespace: "world", name: `virtual-memory:${syscall}`, authority: "kernel-memory", sha256: null }, result);
  }
  if (["rename", "renameat", "renameat2"].includes(syscall)) {
    const [from = "", to = ""] = quotedArguments(argumentsText);
    return multipleFileAccesses([["write", from], ["write", to]], result, workspace, argumentsText, workspaceSha256ByPath);
  }
  if (["link", "linkat"].includes(syscall)) {
    const [from = "", to = ""] = quotedArguments(argumentsText);
    return multipleFileAccesses([["read", from], ["write", to]], result, workspace, argumentsText, workspaceSha256ByPath);
  }
  if (["symlink", "symlinkat"].includes(syscall)) {
    const quoted = quotedArguments(argumentsText), destination = quoted.at(-1) ?? "";
    return fileAccess("write", resolveTracePath(destination, argumentsText), result, workspace, workspaceSha256ByPath);
  }
  if (["unlink", "unlinkat", "mkdir", "mkdirat", "rmdir", "truncate", "chmod", "fchmodat", "chown", "lchown", "fchownat", "mknod", "mknodat", "utime", "utimes", "utimensat", "setxattr", "lsetxattr", "removexattr", "lremovexattr"].includes(syscall)) return fileAccess("write", resolveTracePath(firstQuoted(argumentsText), argumentsText), result, workspace, workspaceSha256ByPath);
  if (["getxattr", "lgetxattr", "listxattr", "llistxattr"].includes(syscall)) return fileAccess("read", resolveTracePath(firstQuoted(argumentsText), argumentsText), result, workspace, workspaceSha256ByPath);
  if (["ftruncate", "fallocate", "fsync", "fdatasync", "sync_file_range"].includes(syscall)) return descriptorFileAccess("write", argumentsText, result, workspace, descriptors, workspaceSha256ByPath);
  if (["fstat", "fstat64", "fstatat64"].includes(syscall)) {
    // fstat observes descriptor metadata; it cannot read payload bytes or
    // mutate the referenced object. Some runtimes create internal descriptors
    // before the collector can associate a pathname (Python does this during
    // startup). Preserve that observation as an explicit unknown-authority
    // state frontier instead of either dropping it or declaring raw collection
    // incomplete. A known descriptor still resolves to its exact file/object.
    const object = descriptorObject(argumentsText, descriptors);
    if (!object) return objectAccess("state", { namespace: "world", name: `descriptor-metadata:fd:${leadingDescriptor(argumentsText) ?? "unknown"}`, authority: null, sha256: null }, result);
    if (object.startsWith("/")) return objectAccess("state", { ...traceObject(object), sha256: null }, result);
    return objectAccess("state", { namespace: "world", name: `descriptor-metadata:${object}`, authority: "kernel-object", sha256: null }, result);
  }
  if (["lseek", "_llseek"].includes(syscall)) return descriptorControl("state", syscall, argumentsText, result, descriptors);
  if (["read", "pread64", "readv", "preadv", "preadv2", "write", "pwrite64", "writev", "pwritev", "pwritev2"].includes(syscall)) {
    const diagnostic = syscall === "write" ? causalDiagnosticWrite(argumentsText, result) : null;
    if (diagnostic) return diagnostic;
    const descriptor = leadingDescriptor(argumentsText), decoded = descriptorObject(argumentsText, descriptors);
    if (!decoded) return "unsupported";
    if (decoded.startsWith("network:")) return objectAccess("connect", { namespace: "world", name: decoded.slice("network:".length), authority: null, sha256: null }, result);
    // Inbound peer traffic must never be relabeled as an outbound client
    // connection. It stays a host-side accepted-socket observation until a
    // separate cross-namespace collector correlates both ends.
    if (decoded.startsWith("incoming-network:")) return objectAccess("state", { namespace: "world", name: `accepted-socket-traffic:${decoded.slice("incoming-network:".length)}`, authority: "kernel-network-accept", sha256: null }, result);
    if (/^(?:TCP|UDP|network-socket):?/u.test(decoded)) return objectAccess("connect", { namespace: "world", name: decoded, authority: null, sha256: null }, result);
    if (/^(?:pipe|socket|unix-socket|anon_inode|eventfd|signalfd|timerfd|epoll|inotify|stdio):?/u.test(decoded)) return objectAccess("ipc", { namespace: "world", name: decoded, authority: decoded.startsWith("stdio:") ? "supervisor-output" : "kernel-object", sha256: null }, result);
    return fileAccess(syscall.startsWith("r") || syscall.startsWith("pread") ? "read" : "write", decoded, result, workspace, workspaceSha256ByPath);
  }
  if (syscall === "getdents" || syscall === "getdents64") {
    const descriptor = leadingDescriptor(argumentsText), decoded = descriptorObject(argumentsText, descriptors); return decoded ? fileAccess("list", decoded, result, workspace, workspaceSha256ByPath) : "unsupported";
  }
  if (["connect", "bind", "sendto", "recvfrom"].includes(syscall)) {
    const endpoint = networkEndpoint(argumentsText);
    const descriptor = leadingDescriptor(argumentsText);
    // Non-blocking clients normally receive EINPROGRESS from connect() and
    // complete through poll/epoll before their first successful read/write.
    // The attempted sockaddr is still the authoritative endpoint identity.
    if (syscall === "connect" && descriptor !== null && endpoint) descriptors.set(descriptor, `network:${endpoint}`);
    if (!endpoint) {
      const known = descriptorObject(argumentsText, descriptors);
      if (known?.startsWith("network:")) return objectAccess("connect", { namespace: "world", name: known.slice("network:".length), authority: null, sha256: null }, result);
      return /AF_UNIX/u.test(argumentsText) || known && /^(?:pipe|socket|unix-socket|anon_inode)/u.test(known) ? objectAccess("ipc", { namespace: "world", name: `unix:${firstQuoted(argumentsText) || known || "anonymous"}`, authority: "kernel-object", sha256: null }, result) : "unsupported";
    }
    const kind: ProcessAccessObservationKind = endpoint.endsWith(":53") ? "dns" : "connect";
    return objectAccess(kind, { namespace: "world", name: endpoint, authority: result === "denied" ? "sealed-network" : null, sha256: null }, result);
  }
  if (["sendmsg", "recvmsg", "sendmmsg", "recvmmsg"].includes(syscall)) {
    if (result === "success" && /\bSCM_RIGHTS\b/u.test(argumentsText)) return "unsupported";
    const descriptor = leadingDescriptor(argumentsText), object = descriptorObject(argumentsText, descriptors);
    if (!object) return result === "success" ? "unsupported" : objectAccess("ipc", { namespace: "world", name: `${syscall}:unknown-fd`, authority: "kernel-object", sha256: null }, result);
    const endpoint = object.startsWith("network:") ? object.slice("network:".length) : null;
    if (object.startsWith("incoming-network:")) return objectAccess("state", { namespace: "world", name: `accepted-socket-traffic:${object.slice("incoming-network:".length)}`, authority: "kernel-network-accept", sha256: null }, result);
    return endpoint ? objectAccess(endpoint.endsWith(":53") ? "dns" : "connect", { namespace: "world", name: endpoint, authority: null, sha256: null }, result) : objectAccess("ipc", { namespace: "world", name: object, authority: "kernel-object", sha256: null }, result);
  }
  if (["setsockopt", "getsockopt", "shutdown", "listen", "getsockname", "getpeername"].includes(syscall)) return descriptorControl("state", `socket-control:${syscall}`, argumentsText, result, descriptors);
  if (syscall === "epoll_ctl") return descriptorControl("synchronize", syscall, argumentsText, result, descriptors);
  if (["shmget", "shmat", "shmdt", "shmctl", "semget", "semop", "semtimedop", "semctl", "msgget", "msgsnd", "msgrcv", "msgctl", "mq_open", "mq_unlink", "mq_timedsend", "mq_timedreceive", "mq_notify", "mq_getsetattr"].includes(syscall)) return objectAccess("ipc", { namespace: "world", name: `${syscall}:${sha(argumentsText).slice(0, 24)}`, authority: "kernel-ipc", sha256: null }, result);
  if (syscall === "ioctl") return descriptorControl("state", `ioctl:${ioctlRequest(argumentsText)}`, argumentsText, result, descriptors);
  if (syscall === "getrandom") return objectAccess("random", { namespace: "world", name: "kernel-entropy", authority: null, sha256: null }, result);
  if (["clock_gettime", "clock_gettime64", "gettimeofday", "time"].includes(syscall)) return objectAccess("clock", { namespace: "world", name: syscall, authority: null, sha256: null }, result);
  if (["futex", "futex_time64", "epoll_wait", "epoll_pwait", "poll", "ppoll", "select", "pselect6"].includes(syscall)) return objectAccess("synchronize", { namespace: "world", name: syscall, authority: null, sha256: null }, result);
  if (syscall === "kill" || syscall === "tgkill" || syscall === "tkill") return objectAccess("signal", { namespace: "world", name: firstQuoted(argumentsText) || argumentsText.slice(0, 160), authority: null, sha256: null }, result);
  // An opaque generic state record is not a semantic normalization. Unknown
  // completed syscalls therefore remain explicit blockers until a precise
  // handler or reviewed noncausal allowlist entry exists.
  return "unsupported";
}

function fileAccess(kind: ProcessAccessObservationKind, rawPath: string, result: ProcessAccessObservation["accesses"][number]["result"], workspace: string, workspaceSha256ByPath?: Readonly<Record<string, string>>): ParsedAccess | "unsupported" | null {
  if (!rawPath) return "unsupported";
  const object = traceObject(rawPath); let digest: string | null = null;
  if (result === "success" && (kind === "read" || kind === "exec") && object.namespace === "workspace") {
    const path = join(workspace, object.name);
    digest = workspaceSha256ByPath ? workspaceSha256ByPath[object.name] ?? null : (() => { try { return sha(readFileSync(path)); } catch { return null; } })();
    if (!digest) return "unsupported";
  }
  return objectAccess(kind, { ...object, sha256: digest }, result);
}

function multipleFileAccesses(values: Array<[ProcessAccessObservationKind, string]>, result: ProcessAccessObservation["accesses"][number]["result"], workspace: string, argumentsText: string, workspaceSha256ByPath?: Readonly<Record<string, string>>): ParsedLine {
  const output: ParsedAccess[] = [];
  for (const [kind, path] of values) {
    const access = fileAccess(kind, resolveTracePath(path, argumentsText), result, workspace, workspaceSha256ByPath);
    if (access === "unsupported") return "unsupported";
    if (access) output.push(access);
  }
  return output.length ? output : "unsupported";
}

function descriptorFileAccess(kind: ProcessAccessObservationKind, argumentsText: string, result: ProcessAccessObservation["accesses"][number]["result"], workspace: string, descriptors: Map<number, string>, workspaceSha256ByPath?: Readonly<Record<string, string>>): ParsedLine {
  const object = descriptorObject(argumentsText, descriptors);
  if (!object) return result === "success" ? "unsupported" : objectAccess("state", { namespace: "world", name: "unknown-descriptor", authority: "kernel-object", sha256: null }, result);
  if (object.startsWith("stdio:")) return objectAccess("ipc", { namespace: "world", name: object, authority: "supervisor-output", sha256: null }, result);
  if (/^(?:pipe|socket|unix-socket|eventfd|signalfd|timerfd|epoll|inotify)/u.test(object)) return objectAccess("ipc", { namespace: "world", name: object, authority: "kernel-object", sha256: null }, result);
  if (object.startsWith("network:")) return objectAccess("connect", { namespace: "world", name: object.slice("network:".length), authority: null, sha256: null }, result);
  return fileAccess(kind, object, result, workspace, workspaceSha256ByPath);
}

function mappedAccess(argumentsText: string, resultText: string, result: ProcessAccessObservation["accesses"][number]["result"], workspace: string, mappings: MemoryMapping[], workspaceSha256ByPath?: Readonly<Record<string, string>>): ParsedLine {
  const reference = [...argumentsText.matchAll(/-?\d+<([^>]+)>/gu)].at(-1)?.[1] ?? null;
  const shared = /\bMAP_SHARED(?:_VALIDATE)?\b/u.test(argumentsText), writable = /\bPROT_WRITE\b/u.test(argumentsText);
  if (result === "success") {
    const start = address(resultText), length = mappingLength(argumentsText);
    if (start !== null && length !== null) mappings.push({ start, end: start + length, path: reference, shared, writable });
  }
  if (!reference) return objectAccess("state", { namespace: "world", name: "virtual-memory:anonymous", authority: "kernel-memory", sha256: null }, result);
  return fileAccess(shared && writable ? "write" : "read", reference, result, workspace, workspaceSha256ByPath);
}

function synchronizedMappings(argumentsText: string, result: ProcessAccessObservation["accesses"][number]["result"], workspace: string, mappings: MemoryMapping[], workspaceSha256ByPath?: Readonly<Record<string, string>>): ParsedLine {
  const affected = overlappingMappings(argumentsText, mappings).filter(({ path, shared, writable }) => path && shared && writable);
  if (!affected.length) return objectAccess("state", { namespace: "world", name: "virtual-memory:sync", authority: "kernel-memory", sha256: null }, result);
  const output: ParsedAccess[] = [];
  for (const mapping of affected) {
    const access = fileAccess("write", mapping.path!, result, workspace, workspaceSha256ByPath);
    if (access === "unsupported") return "unsupported";
    if (access) output.push(access);
  }
  return output;
}

function overlappingMappings(argumentsText: string, mappings: MemoryMapping[]): MemoryMapping[] {
  const [rawStart = "", rawLength = ""] = argumentsText.split(",", 3).map((value) => value.trim());
  const start = address(rawStart), length = integerLiteral(rawLength);
  if (start === null || length === null) return [];
  const end = start + length;
  return mappings.filter((mapping) => mapping.start < end && mapping.end > start);
}

function removeMappings(argumentsText: string, mappings: MemoryMapping[]): void {
  const affected = new Set(overlappingMappings(argumentsText, mappings));
  for (let index = mappings.length - 1; index >= 0; index -= 1) if (affected.has(mappings[index]!)) mappings.splice(index, 1);
}

function descriptorControl(kind: ProcessAccessObservationKind, label: string, argumentsText: string, result: ProcessAccessObservation["accesses"][number]["result"], descriptors: Map<number, string>): ParsedAccess {
  const object = descriptorObject(argumentsText, descriptors) ?? `fd:${leadingDescriptor(argumentsText) ?? "unknown"}`;
  return objectAccess(kind, { namespace: "world", name: `${label}:${object}`, authority: "kernel-object", sha256: null }, result);
}

function descriptorObject(argumentsText: string, descriptors: Map<number, string>): string | null {
  const descriptor = leadingDescriptor(argumentsText);
  const tracked = descriptors.get(descriptor ?? -1), decoded = /^\d+<([^>]+)>/u.exec(argumentsText)?.[1] ?? null;
  // Once connect() resolves a socket, retain the endpoint across strace's
  // lower-level inode annotation. For other descriptors the kernel-decoded
  // object is more exact than our synthetic inheritance label.
  return tracked?.startsWith("network:") ? tracked : decoded ?? tracked ?? null;
}

function standardDescriptors(): Map<number, string> {
  return new Map([[0, "stdio:stdin"], [1, "stdio:stdout"], [2, "stdio:stderr"]]);
}

function mappingLength(argumentsText: string): bigint | null { return integerLiteral(argumentsText.split(",", 3)[1]?.trim() ?? ""); }
function integerLiteral(value: string): bigint | null { try { return /^\d+$/u.test(value) ? BigInt(value) : null; } catch { return null; } }
function address(value: string): bigint | null { try { const raw = /^(?:0x[a-f0-9]+|\d+)/iu.exec(value.trim())?.[0]; return raw ? BigInt(raw) : null; } catch { return null; } }
function ioctlRequest(argumentsText: string): string { return argumentsText.split(",", 3)[1]?.trim().slice(0, 80) || "unknown"; }

function objectAccess(kind: ProcessAccessObservationKind, object: ProcessAccessObservation["accesses"][number]["object"], result: ProcessAccessObservation["accesses"][number]["result"]): ParsedAccess { return { kind, object, result }; }
function causalDiagnosticWrite(argumentsText: string, result: ProcessAccessObservation["accesses"][number]["result"]): ParsedAccess | null {
  if (!/^3,\s+"@@RESOLVE_(?:CAUSAL_V1|RUNTIME_V1)@@ /u.test(argumentsText)) return null;
  return objectAccess("ipc", { namespace: "world", name: `causal-diagnostic:${sha(argumentsText)}`, authority: "target-diagnostic", sha256: null }, result);
}
function syscallResult(value: string): ProcessAccessObservation["accesses"][number]["result"] { if (!value.startsWith("-1")) return "success"; if (/\bENOENT\b/u.test(value)) return "missing"; if (/\b(?:EACCES|EPERM|EROFS|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED)\b/u.test(value)) return "denied"; return "error"; }
function firstQuoted(value: string): string { return quotedArguments(value)[0] ?? ""; }
function quotedArguments(value: string): string[] { return [...value.matchAll(/"((?:\\.|[^"\\])*)"/gu)].map((match) => { try { return JSON.parse(`"${match[1]}"`) as string; } catch { return ""; } }).filter(Boolean); }
function resolveTracePath(path: string, argumentsText: string): string {
  if (path.startsWith("/")) return path;
  const base = /(?:AT_FDCWD|\d+)<([^>]+)>/u.exec(argumentsText)?.[1]; return base ? posix.join(base, path) : path;
}
function traceObject(rawPath: string): ProcessAccessObservation["accesses"][number]["object"] {
  const path = rawPath.startsWith("/") ? posix.normalize(rawPath) : rawPath;
  if (path === "/work" || path.startsWith("/work/")) return { namespace: "workspace", name: path.slice("/work/".length) || ".", authority: "read-only-source", sha256: null };
  if (path === "/resolve-support" || path.startsWith("/resolve-support/")) return { namespace: "support", name: path.slice("/resolve-support/".length) || ".", authority: "read-only-support", sha256: null };
  if (path === "/tmp" || path.startsWith("/tmp/") || path === "/home/resolve" || path.startsWith("/home/resolve/")) return { namespace: "world", name: path, authority: "ephemeral-namespace", sha256: null };
  return { namespace: "rootfs", name: path, authority: "read-only-rootfs", sha256: null };
}
function networkEndpoint(value: string): string | null {
  const port = /sin6?_port=htons\((\d+)\)/u.exec(value)?.[1];
  const host = /inet_addr\("([^"\n]+)"\)/u.exec(value)?.[1] ?? /inet_pton\(AF_INET6, "([^"\n]+)"/u.exec(value)?.[1];
  return host && port ? `${host.includes(":") ? `[${host}]` : host}:${port}` : null;
}
function leadingDescriptor(value: string): number | null { const match = /^(\d+)/u.exec(value)?.[1]; return match === undefined ? null : Number(match); }
function returnedDescriptor(value: string): number | null { const match = /^(\d+)/u.exec(value.trim())?.[1]; return match === undefined ? null : Number(match); }
function returnedDescriptorPair(value: string): [number, number] | null {
  const pairs = [...value.matchAll(/\[(\d+),\s*(\d+)\]/gu)];
  const match = pairs.at(-1); if (!match?.[1] || !match[2]) return null;
  return [Number(match[1]), Number(match[2])];
}
interface CreatedProcess { pid: string; sharedDescriptors: boolean; sharedMemory: boolean }
function createdProcess(line: string): CreatedProcess | null {
  const match = /^\d+\.\d+\s+(?:clone|clone3|fork|vfork)\((.*)\)\s+=\s+(\d+)(?:\D|$)/u.exec(line);
  return match?.[2] ? { pid: match[2], sharedDescriptors: /\bCLONE_FILES\b/u.test(match[1] ?? ""), sharedMemory: /\bCLONE_VM\b/u.test(match[1] ?? "") } : null;
}
function traceTimestampText(line: string): string { return /^(\d+\.\d+)/u.exec(line)?.[1] ?? "0.0"; }

function compareTraceTimestamps(left: string, right: string): number {
  const [leftSeconds = "0", leftFraction = "",] = left.split("."), [rightSeconds = "0", rightFraction = ""] = right.split(".");
  const seconds = BigInt(leftSeconds) - BigInt(rightSeconds);
  if (seconds !== 0n) return seconds < 0n ? -1 : 1;
  return leftFraction.padEnd(18, "0").localeCompare(rightFraction.padEnd(18, "0"));
}
function crossProcessTimestampCollisions(traces: Map<string, string[]>): Set<string> {
  const owners = new Map<string, Set<string>>();
  for (const [pid, lines] of traces) for (const line of lines) {
    const timestamp = traceTimestampText(line); (owners.get(timestamp) ?? (owners.set(timestamp, new Set()), owners.get(timestamp)!)).add(pid);
  }
  return new Set([...owners].filter(([, pids]) => pids.size > 1).map(([timestamp]) => timestamp));
}
function identityBearingStringSyscall(syscall: string): boolean {
  return ["execve", "execveat", "open", "openat", "openat2", "access", "faccessat", "faccessat2", "stat", "lstat", "statx", "newfstatat", "readlink", "readlinkat", "rename", "renameat", "renameat2", "link", "linkat", "symlink", "symlinkat", "unlink", "unlinkat", "mkdir", "mkdirat", "rmdir", "truncate", "chmod", "fchmodat", "chown", "lchown", "fchownat", "mknod", "mknodat", "utime", "utimes", "utimensat", "setxattr", "lsetxattr", "removexattr", "lremovexattr", "getxattr", "lgetxattr", "listxattr", "llistxattr", "connect", "bind", "sendto", "recvfrom", "sendmsg", "recvmsg", "sendmmsg", "recvmmsg", "accept", "accept4", "kill", "tgkill", "tkill"].includes(syscall);
}

/** Verify that a captured raw bundle is self-consistent before a higher-level
 * correlator uses individual syscall lines as evidence. This deliberately
 * proves bundle integrity only; it does not infer an application topology. */
export function verifyLinuxProcessRawCapture(capture: Pick<LinuxProcessSupervisorCapture, "raw">): void {
  validateRawCapture(capture.raw);
}

function validateRawCapture(raw: LinuxProcessSupervisorCapture["raw"]): void {
  const names = new Set<string>();
  if (!hex(raw.sha256) || !Number.isInteger(raw.bytes) || raw.bytes < 1 || !raw.files.length) throw new Error("Linux process raw trace bundle is malformed.");
  let bytes = 0;
  for (const file of raw.files) {
    if (!file.name || names.has(file.name) || !hex(file.sha256) || file.sha256 !== sha(file.body)) throw new Error("Linux process raw trace bundle contains a duplicate or digest-mismatched artifact.");
    names.add(file.name); bytes += Buffer.byteLength(file.body);
  }
  const inventory = JSON.stringify(raw.files.map(({ name, sha256 }) => ({ name, sha256 })));
  if (bytes !== raw.bytes || sha(inventory) !== raw.sha256) throw new Error("Linux process raw trace bundle byte count or inventory digest is invalid.");
}

function rawTraceLines(body: string): string[] {
  const lines = body.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function completedSyscall(line: string): string | null { return /^\d+\.\d+\s+([A-Za-z0-9_]+)\(/u.exec(line)?.[1] ?? null; }
function explicitNoncausalClassification(line: string): string | null {
  const syscall = completedSyscall(line);
  if (["close", "close_range", "dup", "dup2", "dup3"].includes(syscall ?? "")) return `allowlist:${syscall}`;
  if (syscall === "fcntl" && /\bF_DUPFD(?:_CLOEXEC)?\b/u.test(line)) return "allowlist:fcntl-dup";
  return null;
}
function traceMetadataClassification(line: string): string | null {
  if (/^\d+\.\d+\s+\+\+\+ exited with \d+ \+\+\+$/u.test(line)) return "terminal:exited";
  if (/^\d+\.\d+\s+\+\+\+ killed by SIG[A-Z0-9]+(?: \(core dumped\))? \+\+\+$/u.test(line)) return "terminal:killed";
  if (/^\d+\.\d+\s+--- (?:stopped|continued)/u.test(line)) return "metadata:ptrace-stop";
  return null;
}
function deliveredSignalClassification(line: string): string | null {
  const signal = /^\d+\.\d+\s+--- (SIG[A-Z0-9]+)\s/u.exec(line)?.[1];
  return signal ? `signal:${signal.toLowerCase()}` : null;
}
function deliveredSignalAccess(line: string): ParsedAccess | null {
  const signal = /^\d+\.\d+\s+--- (SIG[A-Z0-9]+)\s+\{([^}]*)\}\s+---$/u.exec(line);
  if (!signal?.[1]) return null;
  const details = signal[2] ?? "", code = /\bsi_code=([A-Z0-9_-]+)/u.exec(details)?.[1] ?? "unknown", senderPid = /\bsi_pid=(\d+)/u.exec(details)?.[1] ?? "unknown", senderUid = /\bsi_uid=(\d+)/u.exec(details)?.[1] ?? "unknown";
  return objectAccess("signal", { namespace: "world", name: `delivery:${signal[1]}:code=${code}:sender-pid=${senderPid}:sender-uid=${senderUid}`, authority: "kernel-signal-delivery", sha256: null }, "success");
}
function unsupportedClassification(line: string): string {
  if (/unfinished \.\.\.>/u.test(line)) return "split:unfinished";
  if (/<\.\.\. [A-Za-z0-9_]+ resumed>/u.test(line)) return "split:resumed";
  const syscall = completedSyscall(line);
  return syscall ? `syscall:${syscall}` : "unmatched-record";
}
function categoryCounts(records: RawTraceAccountingV1["records"]): RawTraceAccountingV1["categoryCounts"] {
  const counts: RawTraceAccountingV1["categoryCounts"] = { normalized: 0, noncausal: 0, unsupported: 0, "terminal-metadata": 0 };
  for (const record of records) counts[record.category] += 1;
  return counts;
}

/**
 * Run one already-resolved executable under a root-owned Linux syscall
 * supervisor. The product runs as uid/gid 10001. Only the supervisor receives
 * SETUID, SETGID and SYS_PTRACE; the target cannot read its root-only trace.
 */
export interface LinuxProcessSupervisorInput {
  image: string;
  workspace: string;
  cwd: string;
  entryPath: string;
  entrypointRoot?: "workspace" | "support";
  arguments: string[];
  environment?: Record<string, string>;
  supportDirectory?: string;
  timeoutSeconds: number;
  /** Hard cgroup memory ceiling for this one traced namespace. The default is
   * intentionally small; callers must opt into a larger measured budget. */
  memoryMb?: number;
  /** Independent Docker control-plane allowance for namespace preparation and
   * evidence finalization. Product execution is still bounded exclusively by
   * timeoutSeconds, so a slow daemon cannot consume the target's run budget. */
  controlTimeoutMs?: number;
  /** Host-owned cumulative target budget shared across fresh trace attempts.
   * Only release through observed quiescence belongs to this scope. */
  runMeasuredExecution?: <T>(work: (remainingMs: number) => Promise<{ value: T; elapsedMs: number }>) => Promise<T>;
  onDiagnosticCapture?: (capture: LinuxProcessSupervisorCapture) => Promise<{ artifactPath: string; artifactSha256: string }>;
  instrumentation?: { kind: "node-runtime-hook" | "python-runtime-hook"; entrypoint: string; operationId: string; controlValues: Record<string, string>; mode?: "causal-observation" | "runtime-api-virtualization-v1" };
  boundaryFabric?: { plan: BoundaryFabricPlanV1; key: Uint8Array; runId: string };
  boundaryAdapter?: ExecutionBoundaryAdapterRequestV1 & { key: Uint8Array; runId: string; connectionId: string };
  /** Exact runtime-owned private bridge; omitted means network-none. */
  privateNetwork?: string;
  /** Exact host-issued DNS alias on a runtime-owned interaction bridge. */
  privateNetworkAlias?: string;
  containerName?: string;
  /** Request-scoped cancellation. The exact namespace is removed when aborted. */
  signal?: AbortSignal;
  /** Host-only diagnostics, never proof authority. Sink failure cannot prevent
   * execution cleanup or alter the observed product result. */
  onProgress?: (phase: "namespace" | "execution" | "capture" | "cleanup", status: "started" | "completed") => Promise<void>;
}

export interface PreparedLinuxProcessSupervisor {
  processIdentity: string;
  imageDigest: string;
  collector: LinuxProcessSupervisorCapture["collector"];
  /** Host-issued readback in this exact held container, before target release
   * or after collector-confirmed tree quiescence. */
  observeSqlite(guestPath: string): Promise<GuestSqlitePlacementEvidenceV1>;
  /** Release the host-owned gate without waiting for process completion.
   * This is solely for a bounded interaction-world service; callers must
   * subsequently finalize it before its namespace can be disposed. */
  release(): Promise<void>;
  /** Wait for a previously released process to quiesce and collect its exact
   * raw bundle. A long-lived service therefore times out as incomplete rather
   * than becoming an unbounded background process. */
  finalize(): Promise<LinuxProcessSupervisorCapture>;
  execute(): Promise<LinuxProcessSupervisorCapture>;
  dispose(): Promise<{ removed: boolean; processIdentity: string }>;
}

export interface GuestSqlitePlacementEvidenceV1 {
  kind: "resolve-owned-linux-guest-sqlite@1";
  phase: "before-exec" | "after-quiescence";
  containerName: string;
  containerId: string;
  imageDigest: string;
  guestPath: string;
  tmpfsMount: "/tmp" | "/home/resolve";
  tmpfsOptionsSha256: string;
  observerImplementationSha256: string;
  snapshot: SqliteSnapshot;
}

export async function runLinuxProcessSupervisor(input: LinuxProcessSupervisorInput): Promise<LinuxProcessSupervisorCapture> {
  await supervisorProgress(input, "namespace", "started");
  const prepared = await prepareLinuxProcessSupervisor(input);
  await supervisorProgress(input, "namespace", "completed");
  let executionFailure: unknown;
  try { await supervisorProgress(input, "execution", "started"); const capture = await prepared.execute(); await supervisorProgress(input, "execution", "completed"); return capture; }
  catch (error) { executionFailure = error; throw error; }
  finally {
    try { await supervisorProgress(input, "cleanup", "started"); await prepared.dispose(); await supervisorProgress(input, "cleanup", "completed"); }
    catch (cleanupFailure) {
      if (executionFailure !== undefined) throw new AggregateError(
        [executionFailure, cleanupFailure],
        `Linux process supervisor execution failed: ${errorMessage(executionFailure)} Cleanup also failed: ${errorMessage(cleanupFailure)}`,
      );
      throw cleanupFailure;
    }
  }
}

async function supervisorProgress(input: LinuxProcessSupervisorInput, phase: "namespace" | "execution" | "capture" | "cleanup", status: "started" | "completed"): Promise<void> {
  try { await input.onProgress?.(phase, status); } catch { /* optional diagnostic sink, not a lifecycle owner */ }
}

/** Remove every exact namespace still owned by this server process. This is
 * intentionally registry-based rather than a Docker name scan: shutdown can
 * never reap another Resolve process's work, even when several servers share
 * one daemon. */
export async function disposeAllLinuxProcessSupervisors(): Promise<void> {
  const results = await Promise.allSettled([...activeLinuxProcessSupervisors.keys()].map(async (container) => await cleanupLinuxProcessSupervisor(container)));
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
  if (failures.length) throw new Error(`Failed to remove ${failures.length} active Linux process supervisor namespace(s): ${failures.map(({ reason }) => reason instanceof Error ? reason.message : String(reason)).join("; ")}`);
}

/** Create the actual isolated namespace and host-owned semantic services before
 * ExecutionWorld signs reset. Product code remains blocked behind a root-only
 * release gate until execute(), and dispose() inspects that exact container. */
export async function prepareLinuxProcessSupervisor(input: LinuxProcessSupervisorInput): Promise<PreparedLinuxProcessSupervisor> {
  if (!input.image.trim() || !input.workspace.startsWith("/") || input.supportDirectory !== undefined && !input.supportDirectory.startsWith("/") || input.entrypointRoot !== undefined && !["workspace", "support"].includes(input.entrypointRoot) || input.entrypointRoot === "support" && !input.supportDirectory || !relative(input.cwd) && input.cwd !== "." || !relative(input.entryPath) || input.arguments.some((value) => value.includes("\0")) || Object.entries(input.environment ?? {}).some(([key, value]) => !/^RESOLVE_[A-Z0-9_]+$/u.test(key) || value.includes("\0")) || !Number.isInteger(input.timeoutSeconds) || input.timeoutSeconds < 1 || input.timeoutSeconds > 900 || input.memoryMb !== undefined && (!Number.isSafeInteger(input.memoryMb) || input.memoryMb < 128 || input.memoryMb > 4096) || input.controlTimeoutMs !== undefined && (!Number.isSafeInteger(input.controlTimeoutMs) || input.controlTimeoutMs < 1 || input.controlTimeoutMs > 300_000)) throw new Error("Linux process supervisor input is invalid.");
  const memoryMb = input.memoryMb ?? 512;
  if (input.instrumentation && (!['node-runtime-hook', 'python-runtime-hook'].includes(input.instrumentation.kind) || input.instrumentation.entrypoint !== input.entryPath || !input.instrumentation.operationId.trim() || input.instrumentation.mode !== undefined && !["causal-observation", "runtime-api-virtualization-v1"].includes(input.instrumentation.mode))) throw new Error("Linux process supervisor instrumentation coordinate is invalid.");
  const injectedNames = [...Object.keys(input.environment ?? {}), ...(input.boundaryFabric?.plan.transport.clientEnvironment ?? []), ...(input.boundaryAdapter?.clientEnvironment ?? [])];
  if (injectedNames.some(name => name.startsWith("RESOLVE_SUPERVISOR_") || name === "RESOLVE_EXECUTION_TIMEOUT_MS")) throw new Error("Target environment cannot override host-owned supervisor controls.");
  if (input.boundaryFabric && (input.boundaryFabric.key.byteLength < 32 || !input.boundaryFabric.runId.trim())) throw new Error("Linux process supervisor Boundary Fabric input is invalid.");
  if (input.boundaryFabric && input.boundaryAdapter) throw new Error("Linux process supervisor cannot activate two Boundary Fabric frontends.");
  if (input.boundaryAdapter) {
    validateExecutionBoundaryAdapterRequest(input.boundaryAdapter);
    if (input.boundaryAdapter.key.byteLength < 32 || !input.boundaryAdapter.runId.trim() || !input.boundaryAdapter.connectionId.trim()) throw new Error("Linux process supervisor Boundary Adapter identity is invalid.");
  }
  const controlTimeoutMs = input.controlTimeoutMs ?? 120_000;
  const preparationBudget = createDockerControlBudget(controlTimeoutMs, input.signal);
  const inspected = await runDocker(["image", "inspect", "--format", "{{.Id}}", input.image], 120, false, 4_000_000, preparationBudget);
  const imageDigest = inspected.stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/iu.test(imageDigest)) throw new Error(`Process supervisor image is not pinned by digest: ${inspected.stderr || inspected.stdout}`);
  const collector = await inspectCollector(imageDigest, preparationBudget);
  const container = input.containerName ?? `resolve-trace-${process.pid}-${randomUUID().slice(0, 10)}`;
  if (!validContainerName(container)) throw new Error("Linux process supervisor container identity is invalid.");
  const network = input.privateNetwork ?? "none";
  if (network !== "none" && !/^resolve-[0-9]+-[a-f0-9]{8}$/u.test(network) && !admittedWorldsInteractionNetworks.has(network)) throw new Error("Linux process supervisor network is not an exact runtime-owned private bridge.");
  if (input.privateNetworkAlias !== undefined && (network === "none" || !/^resolve-service-[a-f0-9]{8}$/u.test(input.privateNetworkAlias))) throw new Error("Linux process supervisor network alias is not an exact host-issued interaction identity.");
  if (network !== "none") {
    const worlds = admittedWorldsInteractionNetworks.get(network);
    const format = worlds?.kind === "compose" ? "{{index .Labels \"dev.worlds.compose-workspace\"}} {{.Driver}} {{.Internal}}" : worlds?.kind === "private" ? "{{index .Labels \"dev.worlds.private-network\"}} {{.Driver}} {{.Internal}}" : "{{index .Labels \"resolve.owner\"}} {{.Driver}}";
    const inspectedNetwork = await runDocker(["network", "inspect", "--format", format, network], 20, true, 4_000_000, preparationBudget);
    const expected = worlds?.kind === "compose" ? `${network} bridge true` : worlds?.kind === "private" ? `${worlds.scope} bridge true` : "runtime bridge";
    if (inspectedNetwork.exitCode !== 0 || inspectedNetwork.stdout.trim() !== expected) throw new Error("Linux process supervisor network lacks the exact runtime ownership label or private bridge driver.");
  }
  const containerCwd = input.cwd === "." ? "/work" : `/work/${input.cwd}`;
  let fabricDirectory: string | null = null, registered = false, executed = false, released = false, finalized = false, disposed = false, executionQuiescent = false;
  let launchedContainerId: string | null = null;
  let releaseAllowanceMs: number | null = null, releaseHostStartedAt: number | null = null;
  let settleLaunch!: () => void;
  const launchSettled = new Promise<void>((resolvePromise) => { settleLaunch = resolvePromise; });
  const abortListener = (): void => { void cleanupLinuxProcessSupervisor(container).catch(() => undefined); };
  try {
    // Colima/Docker Desktop only shares configured host roots. The directory,
    // plan and key are created inside the same cleanup-owned scope as launch;
    // cancellation or serialization/write failure cannot strand private bytes.
    if (input.boundaryFabric || input.boundaryAdapter) fabricDirectory = await mkdtemp(join(dirname(input.workspace), input.boundaryAdapter ? ".resolve-boundary-adapter-input-" : ".resolve-boundary-fabric-input-"));
    if (fabricDirectory && input.boundaryFabric) await Promise.all([
      writeFile(join(fabricDirectory, "plan.json"), JSON.stringify(input.boundaryFabric.plan), { mode: 0o600 }),
      writeFile(join(fabricDirectory, "key"), Buffer.from(input.boundaryFabric.key), { mode: 0o600 }),
    ]);
    if (fabricDirectory && input.boundaryAdapter) await Promise.all([
      writeFile(join(fabricDirectory, "plan.json"), JSON.stringify(input.boundaryAdapter.plan), { mode: 0o600 }),
      writeFile(join(fabricDirectory, "controls.json"), JSON.stringify(input.boundaryAdapter.controls), { mode: 0o600 }),
      writeFile(join(fabricDirectory, "key"), Buffer.from(input.boundaryAdapter.key), { mode: 0o600 }),
    ]);
    dockerControlTimeoutMs(preparationBudget, 60_000);
    const runtimeHook = input.instrumentation?.kind === "node-runtime-hook" ? ["--env", "NODE_OPTIONS=--require=/usr/local/lib/resolve/node-causal-hook.cjs"] : [];
    const instrumentEnvironment = input.instrumentation ? [...runtimeHook, "--env", "RESOLVE_CAUSAL_FD=3", "--env", `RESOLVE_CAUSAL_ENTRYPOINT=${input.instrumentation.entrypoint}`, "--env", `RESOLVE_CAUSAL_OPERATION=${input.instrumentation.operationId}`, "--env", `RESOLVE_CAUSAL_CONTROLS=${JSON.stringify(input.instrumentation.controlValues)}`, ...(input.instrumentation.mode === "runtime-api-virtualization-v1" ? ["--env", "RESOLVE_RUNTIME_API_VIRTUALIZATION=1", "--env", `RESOLVE_RUNTIME_API_SEED=${sha(input.instrumentation.operationId)}`, "--env", "RESOLVE_RUNTIME_API_EPOCH_MS=1700000000000"] : [])] : [];
    const fabricEnvironment = input.boundaryFabric ? ["--env", "RESOLVE_BOUNDARY_FABRIC=1", "--env", "RESOLVE_BOUNDARY_URL=http://127.0.0.1:47193", "--env", `RESOLVE_BOUNDARY_RUN_ID=${input.boundaryFabric.runId}`, ...input.boundaryFabric.plan.transport.clientEnvironment.flatMap((name) => ["--env", `${name}=http://127.0.0.1:47193`]), "--volume", `${fabricDirectory}:/resolve-private/input:ro`] : [];
    const adapterEnvironment = input.boundaryAdapter ? ["--env", "RESOLVE_BOUNDARY_TCP=1", "--env", `RESOLVE_BOUNDARY_RUN_ID=${input.boundaryAdapter.runId}`, "--env", `RESOLVE_BOUNDARY_CONNECTION_ID=${input.boundaryAdapter.connectionId}`, ...input.boundaryAdapter.clientEnvironment.flatMap((name) => ["--env", `${name}=127.0.0.1:47194`]), "--volume", `${fabricDirectory}:/resolve-private/input:ro`] : [];
    const supportMount = input.supportDirectory ? ["--volume", `${input.supportDirectory}:/resolve-support:ro`] : [];
    const targetEntrypoint = `${input.entrypointRoot === "support" ? "/resolve-support" : "/work"}/${input.entryPath}`;
    activeLinuxProcessSupervisors.set(container, { privateDirectory: fabricDirectory, cleanup: null, launchSettled }); registered = true;
    input.signal?.addEventListener("abort", abortListener, { once: true });
    let launched: Awaited<ReturnType<typeof runDocker>>;
    try { launched = await runDocker(["run", "--detach", "--name", container, "--label", "resolve.process-supervisor=1", "--label", `resolve.owner-pid=${process.pid}`, "--user", "root", "--read-only", "--network", network, ...(input.privateNetworkAlias ? ["--network-alias", input.privateNetworkAlias] : []), "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID", "--cap-add", "SYS_PTRACE", "--cap-add", "KILL", "--security-opt", "no-new-privileges", "--pids-limit", "512", "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`, "--cpus", "1", "--tmpfs", "/tmp:rw,noexec,nosuid,nodev", "--tmpfs", "/home/resolve:rw,nosuid,nodev,uid=10001,gid=10001", "--tmpfs", "/resolve-private:rw,noexec,nosuid,nodev,mode=0700,uid=0,gid=0", "--env", "RESOLVE_SUPERVISOR_HOLD=1", "--env", "RESOLVE_SUPERVISOR_WAIT_FOR_RELEASE=1", ...instrumentEnvironment, ...fabricEnvironment, ...adapterEnvironment, ...Object.entries(input.environment ?? {}).sort(([a], [b]) => a.localeCompare(b)).flatMap(([key, value]) => ["--env", `${key}=${value}`]), "--volume", `${input.workspace}:/work:ro`, ...supportMount, "--workdir", containerCwd, imageDigest, SUPERVISOR_PATH, targetEntrypoint, ...input.arguments], 60, false, 4_000_000, preparationBudget); }
    finally { settleLaunch(); }
    if (!launched.stdout.trim()) throw new Error(`Docker did not start the process supervisor: ${launched.stderr}`);
    launchedContainerId = launched.stdout.trim();
    if (!/^[a-f0-9]{64}$/u.test(launchedContainerId)) throw new Error("Docker did not return an exact immutable container ID.");
    while (dockerControlRemaining(preparationBudget)) {
      const ready = await runDocker(["exec", "--user", "root", container, "test", "-f", "/resolve-private/namespace-ready"], 10, true, 4_000_000, preparationBudget);
      if (ready.exitCode === 0) break;
      const state = await runDocker(["inspect", "--format", "{{.State.Running}}", container], 10, true, 4_000_000, preparationBudget);
      if (state.stdout.trim() !== "true") throw new Error("Process supervisor exited before preparing its namespace.");
      await waitForDockerBudget(25, preparationBudget);
    }
    const prepared = await runDocker(["exec", "--user", "root", container, "test", "-f", "/resolve-private/namespace-ready"], 10, true, 4_000_000, preparationBudget);
    if (prepared.exitCode !== 0) throw new Error("Process supervisor did not prepare its exact namespace before reset certification.");
    const observeSqlite = async (guestPath: string): Promise<GuestSqlitePlacementEvidenceV1> => {
      if (disposed || !registered || !activeLinuxProcessSupervisors.has(container) || !launchedContainerId || !/^\/(?:tmp|home\/resolve)\/[A-Za-z0-9_./-]+\.(?:db|sqlite|sqlite3)$/u.test(guestPath) || guestPath.split("/").includes("..")) throw new Error("Guest SQLite observation lacks an owned container or bounded database path.");
      const phase = !released && !executed && !finalized ? "before-exec" : executionQuiescent ? "after-quiescence" : null;
      if (!phase) throw new Error("Guest SQLite observation requires a held or quiescent target tree.");
      const budget = createDockerControlBudget(controlTimeoutMs, input.signal);
      const inspected = await runDocker(["inspect", "--format", "{{.Id}} {{.State.Running}}", container], 20, false, 4_000_000, budget);
      if (inspected.stdout.trim() !== `${launchedContainerId} true`) throw new Error("Guest SQLite observer container changed or stopped.");
      const tmpfsMount = guestPath.startsWith("/tmp/") ? "/tmp" : "/home/resolve";
      const mounts = await runDocker(["inspect", "--format", "{{json .HostConfig.Tmpfs}}", launchedContainerId], 20, false, 4_000_000, budget);
      let options: unknown;
      try { options = (JSON.parse(mounts.stdout) as Record<string, unknown>)[tmpfsMount]; } catch { /* rejected below */ }
      const flags = typeof options === "string" ? new Set(options.split(",")) : new Set<string>();
      const required = tmpfsMount === "/tmp" ? ["rw", "noexec", "nosuid", "nodev"] : ["rw", "nosuid", "nodev", "uid=10001", "gid=10001"];
      if (required.some(flag => !flags.has(flag))) throw new Error("Guest SQLite path is not on the exact host-declared private tmpfs mount.");
      const observed = await runDocker(["exec", "--user", "root", launchedContainerId, "python3", "-I", "-S", "-c", GUEST_SQLITE_OBSERVER_SCRIPT, guestPath], 30, false, 2048, budget);
      return { kind: "resolve-owned-linux-guest-sqlite@1", phase, containerName: container, containerId: launchedContainerId, imageDigest, guestPath, tmpfsMount, tmpfsOptionsSha256: sha(options as string), observerImplementationSha256: GUEST_SQLITE_OBSERVER_IMPLEMENTATION_SHA256, snapshot: parseGuestSqliteSnapshot(observed.stdout) };
    };
    const captureCompleted = async (allowance: number, command: string, observationStarted: number): Promise<LinuxProcessSupervisorCapture> => {
      const observationBudget = createDockerControlBudget(controlTimeoutMs + allowance, input.signal);
      const observed = await runDocker(["exec", "--user", "root", container, "python3", "-I", "-S", "-c", command, ...(command === RELEASE_AND_WAIT ? [String(allowance)] : [])], Math.ceil((controlTimeoutMs + allowance) / 1000), false, 4_000_000, observationBudget);
      const timing = validateGuestExecutionTiming(JSON.parse(observed.stdout), allowance), guestElapsed = guestExecutionElapsedMs(timing);
      const hostElapsed = performance.now() - observationStarted;
      if (guestElapsed > hostElapsed) throw new Error("Guest clock exceeds its enclosing host observation interval.");
      const remainingControl = Math.floor(controlTimeoutMs - (hostElapsed - guestElapsed));
      if (remainingControl < 1) throw new Error("Linux process supervisor exhausted its cumulative Docker control deadline.");
      const captureBudget = createDockerControlBudget(remainingControl, input.signal);
      await supervisorProgress(input, "capture", "started");
      const capture = await readCapture(container, { ...collector, imageDigest }, captureBudget, allowance);
      if (canonical(capture.executionTiming) !== canonical(timing)) throw new Error("Guest timing changed between completion and raw capture.");
      await supervisorProgress(input, "capture", "completed");
      if (capture.executionTiming!.deadlineExceeded) throw new LinuxProcessDeadlineError(capture, await input.onDiagnosticCapture?.(capture));
      return capture;
    };
    const release = async (): Promise<void> => {
      if (released || finalized || disposed) throw new Error("Prepared process supervisor is not releasable.");
      if (input.runMeasuredExecution) throw new Error("A measured execution wrapper cannot release an interaction service independently.");
      const allowance = input.timeoutSeconds * 1000, budget = createDockerControlBudget(controlTimeoutMs, input.signal);
      releaseHostStartedAt = performance.now();
      await runDocker(["exec", "--user", "root", container, "python3", "-I", "-S", "-c", RELEASE_ONLY, String(allowance)], Math.ceil(controlTimeoutMs / 1000), false, 4_000_000, budget);
      releaseAllowanceMs = allowance;
      released = true;
    };
    const finalize = async (): Promise<LinuxProcessSupervisorCapture> => {
      if (!released || finalized || disposed || releaseAllowanceMs === null || releaseHostStartedAt === null) throw new Error("Prepared process supervisor is not awaiting interaction finalization.");
      finalized = true;
      const capture = await captureCompleted(releaseAllowanceMs, WAIT_FOR_COMPLETION, releaseHostStartedAt);
      executionQuiescent = true;
      return capture;
    };
    const execute = async (): Promise<LinuxProcessSupervisorCapture> => {
      if (executed || released || finalized || disposed) throw new Error("Prepared process supervisor is not reusable.");
      executed = true;
      const runTarget = async (remainingMs: number): Promise<{ value: LinuxProcessSupervisorCapture; elapsedMs: number }> => {
        const allowance = Math.min(input.timeoutSeconds * 1000, remainingMs);
        const capture = await captureCompleted(allowance, RELEASE_AND_WAIT, performance.now());
        return { value: capture, elapsedMs: guestExecutionElapsedMs(capture.executionTiming!) };
      };
      const capture = input.runMeasuredExecution ? await input.runMeasuredExecution(runTarget) : (await runTarget(input.timeoutSeconds * 1000)).value;
    if (input.boundaryFabric) {
      const failure = capture.raw.files.find(({ name }) => name === "boundary-fabric-receipt.json.failure")?.body.trim();
      if (failure) throw new Error(`Boundary Fabric did not complete: ${failure}`);
      const body = capture.raw.files.find(({ name }) => name === "boundary-fabric-receipt.json")?.body;
      if (!body) throw new Error("Boundary Fabric emitted no complete receipt.");
      let receipt: BoundaryFabricReceiptV1;
      try { receipt = JSON.parse(body) as BoundaryFabricReceiptV1; } catch { throw new Error("Boundary Fabric receipt is not valid JSON."); }
      const receiptSha256 = verifyBoundaryFabricReceipt(receipt, input.boundaryFabric.plan, input.boundaryFabric.key);
      if (receipt.adapterImplementationSha256 !== collector.boundaryFabricSha256) throw new Error("Boundary Fabric plan is not bound to the measured frontend implementation.");
      capture.boundaryFabric = { receipt, receiptSha256, frontendImplementationSha256: collector.boundaryFabricSha256 };
    }
    if (input.boundaryAdapter) {
      const failure = capture.raw.files.find(({ name }) => name === "boundary-adapter-receipt.json.failure")?.body.trim();
      if (failure) throw new Error(`TCP Boundary Adapter did not complete: ${failure}`);
      const body = capture.raw.files.find(({ name }) => name === "boundary-adapter-receipt.json")?.body;
      if (!body) throw new Error("TCP Boundary Adapter emitted no complete receipt.");
      let receipt: BoundaryAdapterRunReceiptV1;
      try { receipt = JSON.parse(body) as BoundaryAdapterRunReceiptV1; } catch { throw new Error("TCP Boundary Adapter receipt is not valid JSON."); }
      if (receipt.runId !== input.boundaryAdapter.runId || receipt.connectionId !== input.boundaryAdapter.connectionId) throw new Error("TCP Boundary Adapter receipt belongs to another run or connection.");
      const receiptSha256 = verifyBoundaryAdapterRunReceipt(receipt, input.boundaryAdapter.plan, input.boundaryAdapter.manifest, input.boundaryAdapter.controls, input.boundaryAdapter.key);
      if (receipt.adapter.implementationSha256 !== collector.boundaryTcpSha256 || input.boundaryAdapter.manifest.implementationSha256 !== collector.boundaryTcpSha256) throw new Error("TCP Boundary Adapter plan is not bound to the measured frontend implementation.");
      capture.boundaryAdapter = { receipt, receiptSha256, frontendImplementationSha256: collector.boundaryTcpSha256 };
    }
      executionQuiescent = true;
      return capture;
    };
    const dispose = async (): Promise<{ removed: boolean; processIdentity: string }> => {
      if (disposed) {
        // A prior failed cleanup must never become a successful receipt merely
        // because dispose() was called again. Retry exact verification first.
        await cleanupLinuxProcessSupervisor(container);
        return { removed: true, processIdentity: container };
      }
      disposed = true;
      input.signal?.removeEventListener("abort", abortListener);
      await cleanupLinuxProcessSupervisor(container);
      return { removed: true, processIdentity: container };
    };
    return { processIdentity: container, imageDigest, collector: { ...collector, imageDigest }, observeSqlite, release, finalize, execute, dispose };
  } catch (error) {
    input.signal?.removeEventListener("abort", abortListener);
    if (registered) { settleLaunch(); await cleanupLinuxProcessSupervisor(container); }
    else if (fabricDirectory) await rm(fabricDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function cleanupLinuxProcessSupervisor(container: string): Promise<void> {
  const active = activeLinuxProcessSupervisors.get(container);
  if (!active) return;
  if (active.cleanup) return await active.cleanup;
  active.cleanup = (async () => {
    // A cancelled detached launch can settle after its Docker client has been
    // aborted. Ownership is registered before launch, so recovery first waits
    // for that client to settle and then verifies stable exact-name absence.
    // Cleanup intentionally gets a small fresh, non-cancellable budget: the
    // request deadline must never prevent removal of resources it created.
    await active.launchSettled;
    const cleanupBudget = createDockerControlBudget(120_000);
    await reapExactOwnedDockerContainer(container, cleanupBudget, async (argv, timeoutMs) =>
      await runDocker(argv, Math.max(1, Math.ceil(timeoutMs / 1_000)), true, 4_000_000, cleanupBudget));
    if (active.privateDirectory) await rm(active.privateDirectory, { recursive: true, force: true });
    activeLinuxProcessSupervisors.delete(container);
  })();
  try { await active.cleanup; }
  catch (error) { active.cleanup = null; throw error; }
}

async function inspectCollector(imageDigest: string, budget: DockerControlBudget): Promise<Omit<LinuxProcessSupervisorCapture["collector"], "imageDigest">> {
  dockerControlTimeoutMs(budget, 1);
  const cached = collectorInspections.get(imageDigest);
  if (cached) return cached;
  // Only resolved measurements are shared. An in-flight Promise would couple
  // unrelated request signals: aborting one waiter could poison every waiter.
  const inspected = await inspectCollectorUncached(imageDigest, budget);
  collectorInspections.set(imageDigest, inspected);
  return inspected;
}

/** Collector binaries are immutable image-layer bytes. Inspecting them once
 * per pinned digest is equivalent to repeating four throwaway containers for
 * every target, while avoiding Docker-daemon contention on the MCP cold path. */
async function inspectCollectorUncached(imageDigest: string, budget: DockerControlBudget): Promise<Omit<LinuxProcessSupervisorCapture["collector"], "imageDigest">> {
  // Read exactly the same immutable bytes and exact strace stdout in one
  // namespace. No repository, support volume or caller-controlled code enters
  // this inspector. Four serial Docker cold starts add no additional authority.
  const script = `const {readFileSync}=require('node:fs'),{createHash}=require('node:crypto'),{execFileSync}=require('node:child_process');
const digest=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const straceVersion=execFileSync('strace',['--version'],{encoding:'utf8'});
const guestDeadlineProtocol=readFileSync(${JSON.stringify(SUPERVISOR_PATH)},'utf8').includes('resolve-guest-execution@1')&&execFileSync('strace',['--help'],{encoding:'utf8'}).includes('--kill-on-exit');
process.stdout.write(JSON.stringify({supervisorSha256:digest(${JSON.stringify(SUPERVISOR_PATH)}),boundaryFabricSha256:digest('/usr/local/lib/resolve/boundary-fabric-sidecar.cjs'),boundaryTcpSha256:digest('/usr/local/lib/resolve/boundary-tcp-sidecar.cjs'),straceVersion,guestDeadlineProtocol}));`;
  const result = await runDocker(["run", "--rm", "--read-only", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", imageDigest, "node", "-e", script], 120, false, 4_000_000, budget);
  let value: unknown;
  try { value = JSON.parse(result.stdout); } catch { throw new Error("Sandbox collector inspection did not return a complete fingerprint record."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Sandbox collector inspection returned an invalid fingerprint record.");
  if ((value as Record<string, unknown>).guestDeadlineProtocol !== true) throw new Error("Sandbox collector lacks measured guest deadline support. Rebuild the sandbox image before target execution.");
  const { supervisorSha256, boundaryFabricSha256, boundaryTcpSha256, straceVersion } = value as Record<string, unknown>;
  if (typeof supervisorSha256 !== "string" || !hex(supervisorSha256) || typeof boundaryFabricSha256 !== "string" || !hex(boundaryFabricSha256) || typeof boundaryTcpSha256 !== "string" || !hex(boundaryTcpSha256) || typeof straceVersion !== "string" || !straceVersion.trim()) throw new Error("Sandbox collector inspection omitted an exact implementation fingerprint or working strace version.");
  const straceVersionSha256 = sha(straceVersion);
  return { id: "resolve-linux-strace@1", supervisorSha256, straceVersionSha256, boundaryFabricSha256, boundaryTcpSha256, implementationSha256: sha(`${imageDigest}\0${supervisorSha256}\0${straceVersionSha256}\0${boundaryFabricSha256}\0${boundaryTcpSha256}`) };
}

export async function inspectLinuxProcessCollector(image: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<LinuxProcessSupervisorCapture["collector"]> {
  const budget = createDockerControlBudget(options.timeoutMs ?? 120_000, options.signal);
  const inspected = await runDocker(["image", "inspect", "--format", "{{.Id}}", image], 120, false, 4_000_000, budget), imageDigest = inspected.stdout.trim();
  if (!/^sha256:[a-f0-9]{64}$/iu.test(imageDigest)) throw new Error("Sandbox image has no immutable digest for collector inspection.");
  return { ...(await inspectCollector(imageDigest, budget)), imageDigest };
}

async function readCapture(processIdentity: string, collector: LinuxProcessSupervisorCapture["collector"], budget: DockerControlBudget, allowanceMs: number): Promise<LinuxProcessSupervisorCapture> {
  // docker cp intentionally reads the image layer rather than this live tmpfs.
  // Read each root-owned file through Docker while the completed supervisor is
  // holding the container and the unprivileged target no longer exists.
  const transfer = await runDocker(["exec", "--user", "root", processIdentity, "python3", "-c", LINUX_CAPTURE_TRANSFER_SCRIPT, "/resolve-private", String(MAX_TRACE_BYTES)], 30, false, Math.ceil(MAX_TRACE_BYTES * 4 / 3) + 1_000_000, budget);
  const { files, bytes } = decodeLinuxCaptureTransfer(transfer.stdout, MAX_TRACE_BYTES);
  const names = files.map(({ name }) => name);
  if (!names.includes("collector-complete") || !names.includes("causal-events") || !names.includes("execution-timing.json") || !names.includes("exit-code") || !names.includes("stdout") || !names.includes("stderr") || !names.some((name) => /^trace\.\d+$/u.test(name)) || names.some((name) => !/^(?:boundary-(?:fabric|adapter)-ready|boundary-(?:fabric|adapter)-receipt\.json(?:\.failure)?|causal-events|collector-complete|collector-stderr|execution-timing\.json|exit-code|stdout|stderr|trace\.\d+)$/u.test(name))) {
    const summary = ["exit-code", "stdout", "stderr", "collector-stderr"].map(name => `${name}=${files.find(file => file.name === name)?.body.slice(0, 500) ?? "missing"}`).join("; ");
    throw new Error(`Process supervisor trace bundle is incomplete or contains an unknown artifact: ${names.join(", ")}. ${summary}`);
  }
  const get = (name: string): string => files.find((file) => file.name === name)?.body ?? "";
  const executionTiming = validateGuestExecutionTiming(JSON.parse(get("execution-timing.json")), allowanceMs);
  if (get("collector-complete") !== "complete\n" || get("collector-stderr")) throw new Error("Process collector did not complete cleanly.");
  const rawExit = get("exit-code").trim();
  if (!/^\d+$/u.test(rawExit)) throw new Error("Process supervisor omitted the target exit status.");
  const numericExit = Number(rawExit), signal = numericExit >= 128 && numericExit <= 192 ? signalName(numericExit - 128) : null;
  const stdout = get("stdout"), stderr = `${get("stderr")}${get("causal-events")}`;
  if (Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES || Buffer.byteLength(stderr) > MAX_OUTPUT_BYTES) throw new Error("Process output exceeded the complete-observation limit; truncation is forbidden.");
  const rawBody = JSON.stringify(files.map(({ name, sha256 }) => ({ name, sha256 })));
  const expectedExit = executionTiming.deadlineExceeded ? 124 : executionTiming.tracerReturnCode < 0 ? 128 - executionTiming.tracerReturnCode : executionTiming.tracerReturnCode;
  if (numericExit !== expectedExit) throw new Error("Guest execution timing disagrees with the collector exit status.");
  return { schemaVersion: 1, collector, processIdentity, exitCode: signal ? null : numericExit, signal, stdout, stderr, executionTiming, raw: { sha256: sha(rawBody), bytes, files }, boundaryFabric: null, boundaryAdapter: null };
}

async function runDocker(argv: string[], timeoutSeconds: number, allowFailure = false, maxBuffer = 4_000_000, budget?: DockerControlBudget): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const timeout = budget ? dockerControlTimeoutMs(budget, timeoutSeconds * 1000) : timeoutSeconds * 1000;
  try {
    const result = await exec("docker", argv, { timeout, maxBuffer, encoding: "utf8", ...(budget?.signal ? { signal: budget.signal } : {}) });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    if (budget?.signal?.aborted) throw cancelledControl();
    if (budget && budget.deadlineMs - budget.now() < 1) throw new Error("Linux process supervisor exhausted its cumulative Docker control deadline.");
    const value = error as Error & { stdout?: string; stderr?: string; code?: number | string };
    const result = { stdout: value.stdout ?? "", stderr: value.stderr ?? value.message, exitCode: typeof value.code === "number" ? value.code : 1 };
    if (!allowFailure) throw new Error(`Docker ${argv[0] ?? "command"} failed: ${result.stderr || result.stdout}`);
    return result;
  }
}

function dockerControlRemaining(budget: DockerControlBudget): boolean {
  if (budget.signal?.aborted) throw cancelledControl();
  return budget.deadlineMs - budget.now() >= 1;
}

async function waitForDockerBudget(delayMs: number, budget: DockerControlBudget): Promise<void> {
  const delay = dockerControlTimeoutMs(budget, delayMs);
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(done, delay);
    const onAbort = (): void => { clearTimeout(timer); budget.signal?.removeEventListener("abort", onAbort); rejectPromise(cancelledControl()); };
    function done(): void { budget.signal?.removeEventListener("abort", onAbort); resolvePromise(); }
    budget.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function cancelledControl(): Error {
  const error = new Error("Linux process supervisor was cancelled before preparation completed.");
  error.name = "AbortError";
  return error;
}

function validContainerName(value: string): boolean { return /^resolve-[a-z0-9][a-z0-9_.-]{0,100}$/u.test(value); }
function explicitContainerNotFound(result: DockerContainerCleanupResult, container: string): boolean {
  const escaped = container.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:no such (?:container|object):?\\s*${escaped}(?:\\s|$)|container\\s+${escaped}\\s+not found)`, "iu").test(`${result.stderr}\n${result.stdout}`);
}
function dockerCleanupDescription(result: DockerContainerCleanupResult): string { return `exit=${result.exitCode} ${result.stderr || result.stdout || "no output"}`; }
function errorMessage(value: unknown): string { return value instanceof Error ? value.message : String(value); }
function boundedCleanupValue(value: number | undefined, fallback: number): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < 1 || selected > 30_000) throw new Error("Linux process supervisor cleanup policy is invalid.");
  return selected;
}

function signalName(number: number): string { return ({ 1: "SIGHUP", 2: "SIGINT", 3: "SIGQUIT", 6: "SIGABRT", 9: "SIGKILL", 11: "SIGSEGV", 13: "SIGPIPE", 14: "SIGALRM", 15: "SIGTERM" } as Record<number, string>)[number] ?? `SIG${number}`; }
function relative(value: string): boolean { return Boolean(value) && !value.startsWith("/") && !value.startsWith("./") && !value.includes("\\") && !value.split("/").some((part) => !part || part === "." || part === ".."); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
