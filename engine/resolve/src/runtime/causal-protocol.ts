import { createHash } from "node:crypto";
import type { ExecutionWorldRunReceipt } from "./execution-world-provider.js";
import { finalizeCausalSession, type CausalEventKind, type CausalEventV1, type CausalFrontierV1, type CausalParentBasis, type SourceMappingBasis, type StateObservationBasis } from "./causal-session.js";

/**
 * The small protocol Resolve accepts from an instrumented product process.
 * It deliberately transports digests only: product data never crosses into
 * evidence.  An adapter manifest is operator-owned configuration, frozen
 * before launch, and source hashes are supplied by the host (never the app).
 */
export const CAUSAL_PROTOCOL_PREFIX = "@@RESOLVE_CAUSAL_V1@@";

export interface CausalAdapterManifestV1 {
  schemaVersion: 1;
  id: string;
  entrypoint: string;
  sourcePaths: string[];
  controlDomain: Record<string, string[]>;
  /** Language-neutral injection coordinates owned by the operator, not by the
   * target repository or the model. When present, every finite control must
   * map to one exact process argument. Richer protocol/state adapters can be
   * added without changing the Failure Atlas or execution-world core. */
  controlBindings?: Record<string, { kind: "argument"; index: number }>;
  permittedAuthorities: string[];
  resetPolicySha256: string;
  schedulePolicySha256: string;
  sealedEgress: true;
  sourceMapping?: "exact-instrumentation" | "host-runtime-hook" | "host-probe";
}

type WireEvent = Omit<CausalEventV1, "sourceEvidence" | "sourceMapping" | "stateObservation"> & {
  source: { path: string; line?: number; symbol?: string };
  sourceMapping?: SourceMappingBasis;
  stateObservation?: StateObservationBasis;
};

export interface CausalProtocolParseResult {
  /** FD3 is writable by the target. Reconciliation makes its diagnostics
   * useful, but never changes their trust origin into host evidence. */
  evidenceOrigin: "target-authored-diagnostic";
  rawLines: string[];
  applicationStderr: string;
  events: CausalEventV1[];
  frontiers: CausalFrontierV1[];
}

export function causalProtocolSourcePaths(stderr: string): string[] {
  const paths: string[] = [];
  for (const line of stderr.split(/\r?\n/u)) {
    if (!line.startsWith(CAUSAL_PROTOCOL_PREFIX)) continue;
    try {
      const value = JSON.parse(line.slice(CAUSAL_PROTOCOL_PREFIX.length).trim()) as { source?: { path?: unknown } };
      if (typeof value.source?.path !== "string" || !relative(value.source.path)) throw new Error("invalid path");
      paths.push(value.source.path);
    } catch { throw new Error("Causal protocol source discovery encountered a malformed event."); }
  }
  return [...new Set(paths)].sort();
}

export function parseCausalProtocol(stderr: string, input: {
  manifest: CausalAdapterManifestV1;
  sourceInventory: Record<string, string>;
  observation: ExecutionWorldRunReceipt["accessObservation"];
  execution?: Pick<ExecutionWorldRunReceipt["execution"], "stdout" | "exitCode" | "signal">;
}): CausalProtocolParseResult {
  validateManifest(input.manifest, input.sourceInventory);
  if (!input.observation || input.observation.lostEvents !== 0 || input.observation.unsupportedEvents.length) throw new Error("Causal protocol requires a complete OS observation with no lost or unsupported events.");
  const processIds = new Set(input.observation.accesses.map(({ processId }) => processId));
  const rawLines: string[] = [], application: string[] = [], events: CausalEventV1[] = [];
  const processSequences = new Map<string, number>();
  for (const line of stderr.split(/\r?\n/u)) {
    if (!line.startsWith(CAUSAL_PROTOCOL_PREFIX)) { application.push(line); continue; }
    const raw = line.slice(CAUSAL_PROTOCOL_PREFIX.length).trim();
    if (!raw) throw new Error("Causal protocol line has no JSON payload.");
    let wire: WireEvent;
    try { wire = JSON.parse(raw) as WireEvent; } catch { throw new Error("Causal protocol line is not valid JSON."); }
    if (!wire || typeof wire !== "object" || Array.isArray(wire)) throw new Error("Causal protocol event must be an object.");
    if (!processIds.has(wire.processId)) throw new Error(`Causal protocol event '${String(wire.id)}' names a process absent from the OS trace.`);
    if (!wire.source || typeof wire.source !== "object" || !input.manifest.sourcePaths.includes(wire.source.path) || !input.sourceInventory[wire.source.path]) throw new Error(`Causal protocol event '${String(wire.id)}' names source outside the frozen adapter manifest.`);
    const expectedMapping = input.manifest.sourceMapping ?? "exact-instrumentation";
    if (wire.sourceMapping && wire.sourceMapping !== expectedMapping) throw new Error("A certifying causal adapter event does not match its host-selected source mapping basis.");
    if (wire.stateObservation && !["none", "exact-snapshot", "runtime-instrumentation"].includes(wire.stateObservation)) throw new Error("A certifying causal adapter cannot use inferred logical state.");
    rawLines.push(raw);
    const { source, sourceMapping: _mapping, stateObservation: _state, ...rest } = wire;
    let normalized = rest;
    if (expectedMapping === "host-runtime-hook") {
      const expectedProcessSequence = processSequences.get(rest.processId) ?? 0;
      if (rest.sequence !== expectedProcessSequence) throw new Error(`Runtime hook process '${rest.processId}' emitted a reordered local sequence.`);
      processSequences.set(rest.processId, expectedProcessSequence + 1);
      let parents = rest.causalParentIds, bases = rest.causalParentBasis;
      if (!parents.length && events.length) {
        const parentProcessId = input.observation.accesses.find(({ processId }) => processId === rest.processId)?.parentProcessId;
        const parent = parentProcessId ? [...events].reverse().find(({ processId }) => processId === parentProcessId) : undefined;
        if (!parent) throw new Error(`Runtime hook process '${rest.processId}' cannot be causally attached to its observed parent.`);
        parents = [parent.id]; bases = { [parent.id]: "fork" };
      }
      normalized = { ...rest, sequence: events.length, causalParentIds: parents, causalParentBasis: bases };
    }
    events.push({ ...normalized, sourceEvidence: [{ path: source.path, sourceSha256: input.sourceInventory[source.path]!, ...(source.line === undefined ? {} : { line: source.line }), ...(source.symbol === undefined ? {} : { symbol: source.symbol }) }], sourceMapping: "target-diagnostic", stateObservation: _state ?? (rest.stateBeforeSha256 === null ? "none" : "runtime-instrumentation") });
  }
  if (!events.length) throw new Error("The selected causal adapter emitted no protocol events.");
  for (const event of events) {
    if (event.kind !== "ipc-receive" || !event.inputSha256 || !event.objectIdentity) continue;
    const send = [...events].reverse().find((candidate) => candidate.sequence < event.sequence && candidate.kind === "ipc-send" && candidate.objectIdentity === event.objectIdentity && candidate.outputSha256 === event.inputSha256);
    if (!send) continue;
    event.causalParentIds = [...new Set([...event.causalParentIds, send.id])].sort();
    event.causalParentBasis = { ...event.causalParentBasis, [send.id]: "ipc-correlation" };
  }
  const consumedAccesses = reconcileWithExecution(events, input.manifest, input.observation, input.execution);
  const frontiers = [
    targetAuthoredProtocolFrontier(input.manifest),
    ...((input.manifest.sourceMapping ?? "exact-instrumentation") === "host-runtime-hook" ? [diagnosticRuntimeFrontier(input.manifest)] : []),
    ...unaccountedKernelFrontiers(events, input.manifest, input.observation, consumedAccesses),
  ];
  return { evidenceOrigin: "target-authored-diagnostic", rawLines, applicationStderr: application.join("\n"), events, frontiers };
}

export function causalSessionFromProtocol(input: {
  manifest: CausalAdapterManifestV1;
  sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string };
  parsed: CausalProtocolParseResult;
  /** Measured execution-world policies override any manifest declaration. */
  measuredPolicies?: { resetPolicySha256: string; schedulePolicySha256: string };
}): ReturnType<typeof finalizeCausalSession> {
  return finalizeCausalSession({
    sourceCoordinate: input.sourceCoordinate,
    entrypoints: [input.manifest.entrypoint],
    controlDomain: input.manifest.controlDomain,
    events: input.parsed.events,
    frontiers: input.parsed.frontiers,
    permittedAuthorities: input.manifest.permittedAuthorities,
    resetPolicySha256: input.measuredPolicies?.resetPolicySha256 ?? input.manifest.resetPolicySha256,
    schedulePolicySha256: input.measuredPolicies?.schedulePolicySha256 ?? input.manifest.schedulePolicySha256,
    sealedEgress: input.manifest.sealedEgress,
  });
}
function targetAuthoredProtocolFrontier(manifest: CausalAdapterManifestV1): CausalFrontierV1 {
  const id = `target-protocol:${createHash("sha256").update(manifest.id).digest("hex").slice(0, 24)}`;
  return { id, kind: "dynamic-executable", evidencePaths: [...manifest.sourcePaths].sort(), requiredCapabilities: ["authenticated-host-probe", "host-source-or-instruction-map"], status: "escalated", providerId: null, transitionLog: [{ status: "discovered", at: "1970-01-01T00:00:00.000Z", evidenceSha256: null }, { status: "escalated", at: "1970-01-01T00:00:00.000Z", evidenceSha256: null }], reason: "FD3 causal protocol is writable by the target process. Its events are diagnostic only until an authenticated host probe independently derives and source-maps the same path." };
}
function diagnosticRuntimeFrontier(manifest: CausalAdapterManifestV1): CausalFrontierV1 {
  const id = `runtime-semantics:${createHash("sha256").update(manifest.id).digest("hex").slice(0, 24)}`;
  return { id, kind: "dynamic-resource", evidencePaths: [...manifest.sourcePaths].sort(), requiredCapabilities: ["host-boundary-semantics", "bidirectional-kernel-reconciliation"], status: "escalated", providerId: null, transitionLog: [{ status: "discovered", at: "1970-01-01T00:00:00.000Z", evidenceSha256: null }, { status: "escalated", at: "1970-01-01T00:00:00.000Z", evidenceSha256: null }], reason: "The automatic runtime lens binds process entry/output/exit but does not yet account for every application state or boundary effect." };
}
function unaccountedKernelFrontiers(events: CausalEventV1[], manifest: CausalAdapterManifestV1, observation: NonNullable<ExecutionWorldRunReceipt["accessObservation"]>, consumed: ReadonlySet<number>): CausalFrontierV1[] {
  const ipcProcesses = new Map<string, Set<string>>();
  for (const access of observation.accesses) if (access.kind === "ipc") ipcProcesses.set(access.object.name, new Set([...(ipcProcesses.get(access.object.name) ?? []), access.processId]));
  const relevant = observation.accesses.filter((access) => {
    if (consumed.has(access.sequence)) return false;
    if (access.kind === "connect" || access.kind === "dns") return true;
    if (access.kind === "ipc") return (ipcProcesses.get(access.object.name)?.size ?? 0) > 1;
    if (access.kind === "exec") return access.object.namespace === "workspace" && !manifest.sourcePaths.includes(access.object.name);
    if (access.kind === "read" || access.kind === "write" || access.kind === "list") return access.object.namespace === "world" || access.object.namespace === "workspace" && !manifest.sourcePaths.includes(access.object.name);
    return false;
  });
  const semanticState = events.filter(({ kind }) => kind === "state").map((event) => ({ key: `semantic-state:${event.id}`, path: event.sourceEvidence[0]!.path, reason: `State event '${event.id}' is target-authored and has no host-owned state-owner receipt.` }));
  return [...relevant.map((access) => ({ key: `kernel:${access.sequence}`, path: manifest.entrypoint, reason: `Kernel ${access.kind} '${access.object.namespace}:${access.object.name}' (${access.result}) is not consumed by a semantic boundary event.` })), ...semanticState].map(({ key, path, reason }) => openFrontier(key, path, reason));
}
function openFrontier(key: string, path: string, reason: string): CausalFrontierV1 {
  const id = `kernel-semantics:${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
  return { id, kind: "dynamic-resource", evidencePaths: [path], requiredCapabilities: ["host-boundary-semantics", "bidirectional-kernel-reconciliation"], status: "escalated", providerId: null, transitionLog: [{ status: "discovered", at: "1970-01-01T00:00:00.000Z", evidenceSha256: null }, { status: "escalated", at: "1970-01-01T00:00:00.000Z", evidenceSha256: null }], reason };
}

export function causalProtocolDigest(lines: readonly string[]): string {
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function validateManifest(manifest: CausalAdapterManifestV1, inventory: Record<string, string>): void {
  if (manifest.schemaVersion !== 1 || !manifest.id.trim() || !manifest.sourcePaths.length || !manifest.sourcePaths.includes(manifest.entrypoint) || !manifest.sealedEgress) throw new Error("Causal adapter manifest is incomplete.");
  for (const path of manifest.sourcePaths) if (!relative(path) || !hex(inventory[path] ?? "")) throw new Error(`Causal adapter source '${path}' is absent from the frozen inventory.`);
  for (const [id, values] of Object.entries(manifest.controlDomain)) if (!id || !values.length || values.some((value) => !value)) throw new Error("Causal adapter manifest has an invalid control domain.");
  if (manifest.controlBindings) {
    const domainIds = Object.keys(manifest.controlDomain).sort(), bindingIds = Object.keys(manifest.controlBindings).sort();
    if (JSON.stringify(domainIds) !== JSON.stringify(bindingIds)) throw new Error("Causal adapter control bindings must cover the exact declared control domain.");
    const indices = Object.values(manifest.controlBindings).map((binding) => binding.index);
    if (Object.values(manifest.controlBindings).some((binding) => binding.kind !== "argument" || !Number.isSafeInteger(binding.index) || binding.index < 0 || binding.index > 127) || new Set(indices).size !== indices.length) throw new Error("Causal adapter control bindings must use unique bounded argument indices.");
  }
  if (!hex(manifest.resetPolicySha256) || !hex(manifest.schedulePolicySha256)) throw new Error("Causal adapter manifest has invalid policy hashes.");
}
function reconcileWithExecution(events: CausalEventV1[], manifest: CausalAdapterManifestV1, observation: NonNullable<ExecutionWorldRunReceipt["accessObservation"]>, execution: Pick<ExecutionWorldRunReceipt["execution"], "stdout" | "exitCode" | "signal"> | undefined): Set<number> {
  const rootEntries = events.filter(({ kind, sourceEvidence }) => kind === "entry" && sourceEvidence.some(({ path }) => path === manifest.entrypoint));
  const entryProcesses = new Set(observation.accesses.filter(({ kind, object, result }) => kind === "exec" && object.namespace === "workspace" && object.name === manifest.entrypoint && result === "success").map(({ processId }) => processId));
  if (!rootEntries.length || rootEntries.some(({ processId }) => !entryProcesses.has(processId))) throw new Error("Causal protocol entry does not reconcile with the kernel-observed tracked executable.");
  const lowerKind = (kind: CausalEventKind): string | null => ({ exec: "exec", read: "read", write: "write", connect: "connect", clock: "clock", random: "random", synchronize: "synchronize", "ipc-send": "ipc", "ipc-receive": "ipc", ipc: "ipc" } as Partial<Record<CausalEventKind, string>>)[kind] ?? null;
  const consumed = new Set<number>(), exactObjects = (manifest.sourceMapping ?? "exact-instrumentation") === "exact-instrumentation";
  for (const event of events) {
    const kind = lowerKind(event.kind); if (!kind) continue;
    const access = observation.accesses.find((candidate) => !consumed.has(candidate.sequence) && candidate.processId === event.processId && candidate.kind === kind && (!exactObjects || !event.objectIdentity || candidate.object.name === event.objectIdentity));
    if (!access) throw new Error(`Causal event '${event.id}' has no distinct corresponding lower-level ${kind} observation in process '${event.processId}'.`);
    consumed.add(access.sequence);
  }
  if (execution) {
    const outputSha256 = createHash("sha256").update(execution.stdout).digest("hex");
    const observable = [...events].reverse().find(({ kind, outputSha256: digest }) => kind === "observable" && digest === outputSha256);
    if (!observable) throw new Error("Causal protocol has no observable bound to the exact captured stdout.");
    if (!events.some(({ kind, sequence }) => kind === "exit" && sequence > observable.sequence)) throw new Error("Causal protocol omitted a terminal exit after the exact measured observable.");
  }
  return consumed;
}
function relative(value: string): boolean { return Boolean(value) && !value.startsWith("/") && !value.startsWith("./") && !value.includes("\\") && !value.split("/").includes(".."); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }

// Kept here to make the strict wire type visible in generated declarations.
export type { CausalEventKind, CausalParentBasis };
