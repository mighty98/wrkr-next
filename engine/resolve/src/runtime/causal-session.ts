import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { selectAdapterPlan } from "./adapter-market.js";
import type { ExecutionWorldRunReceipt } from "./execution-world-provider.js";
import { hostCausalProbeEvidence, verifyHostCausalProbeIdentity, type HostCausalProbeIdentityV1 } from "./host-causal-probe.js";

export type CausalEventKind = "entry" | "exit" | "exec" | "read" | "write" | "ipc" | "ipc-send" | "ipc-receive" | "connect" | "state" | "observable" | "clock" | "random" | "synchronize";
export type CausalParentBasis = "program-order" | "fork" | "ipc-correlation" | "transaction-context" | "temporal-only";
export type SourceMappingBasis = "exact-instrumentation" | "host-runtime-hook" | "host-probe" | "target-diagnostic" | "runtime-context" | "entrypoint-attribution";
export type StateObservationBasis = "none" | "exact-snapshot" | "runtime-instrumentation" | "inferred";

export interface CausalEventV1 {
  id: string;
  sequence: number;
  causalParentIds: string[];
  causalParentBasis: Record<string, CausalParentBasis>;
  processId: string;
  threadOrTaskId: string | null;
  operationId: string;
  transactionId: string | null;
  kind: CausalEventKind;
  objectIdentity: string | null;
  authority: string | null;
  sourceEvidence: Array<{ path: string; sourceSha256: string; symbol?: string; line?: number }>;
  sourceMapping: SourceMappingBasis;
  inputSha256: string | null;
  outputSha256: string | null;
  stateBeforeSha256: string | null;
  stateAfterSha256: string | null;
  stateObservation: StateObservationBasis;
  controlValues: Record<string, string>;
}

export type FrontierKind = "dynamic-executable" | "dynamic-resource" | "transport" | "state-owner" | "input-domain" | "schedule" | "undeclared-egress";
export interface CausalFrontierV1 {
  id: string;
  kind: FrontierKind;
  evidencePaths: string[];
  requiredCapabilities: string[];
  status: "discovered" | "provider-selected" | "executing" | "closed" | "escalated";
  providerId: string | null;
  transitionLog: Array<{ status: CausalFrontierV1["status"]; at: string; evidenceSha256: string | null }>;
  reason: string | null;
}

export interface InferredStateMachineV1 {
  ownerId: string;
  stateIds: string[];
  initialStateId: string;
  transitions: Array<{ id: string; fromStateId: string; toStateId: string; eventIds: string[]; operationId: string; controlValues: Record<string, string> }>;
}

export interface CausalSessionV1 {
  schemaVersion: 1;
  sessionId: string;
  sourceCoordinate: { revision: string; inventorySha256: string; analyzerSetSha256: string };
  events: CausalEventV1[];
  stateMachines: InferredStateMachineV1[];
  frontiers: CausalFrontierV1[];
  bounds: {
    entrypoints: string[];
    controlDomain: Record<string, string[]>;
    observedControls: Record<string, string[]>;
    permittedAuthorities: string[];
    resetPolicySha256: string;
    schedulePolicySha256: string;
    sealedEgress: boolean;
  };
  completeness: { bounded: boolean; global: false; openFrontierIds: string[]; certificateSha256: string | null };
}

/** A pure CausalSession is analysis, not an authority. This host-issued
 * component is deliberately non-publishable until ProcessWorldAdmission has
 * independently reopened and reconstructed every bound artifact. */
export interface CausalSessionReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-causal-session@1";
  /** This receipt is a component, never standalone publication authority. */
  scope: "process-world-admission-only";
  sessionId: string;
  sessionSha256: string;
  rawEvidenceSha256: string;
  executionWorldSha256: string;
  collectorRawSha256: string;
  adapterManifestSha256: string;
  sourceInventorySha256: string;
  executionObservationSha256: string;
  sourceCoordinate: CausalSessionV1["sourceCoordinate"];
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export interface CausalSessionReceiptContextV1 {
  executionWorldSha256: string;
  collectorRawSha256: string;
  adapterManifestSha256: string;
  sourceInventorySha256: string;
  executionObservationSha256: string;
}

/** Host material that proves the receipt issuer is operating on a private,
 * independently collected execution observation rather than a target-authored
 * protocol transcript. The execution world and identity are both authenticated
 * again at issuance and verification; a sourceMapping string is never authority. */
export interface CausalSessionHostAuthorityV1 {
  identity: HostCausalProbeIdentityV1;
  executionWorld: ExecutionWorldRunReceipt;
}

export interface CausalFrontierProvider {
  id: string;
  capabilities: string[];
  measuredCost: { latencyMs: number; privateBytes: number } | null;
  conformanceSha256: string | null;
  conflictsWith?: string[];
  collect(input: { frontier: Readonly<CausalFrontierV1>; priorEvents: readonly CausalEventV1[] }): Promise<{
    events: CausalEventV1[];
    closed: boolean;
    evidence: unknown;
    newFrontiers?: Array<Omit<CausalFrontierV1, "status" | "providerId" | "transitionLog" | "reason">>;
    reason?: string;
  }>;
}

export async function runCausalSession(input: {
  sourceCoordinate: CausalSessionV1["sourceCoordinate"];
  entrypoints: string[];
  controlDomain: Record<string, string[]>;
  frontiers: Array<Omit<CausalFrontierV1, "status" | "providerId" | "transitionLog" | "reason">>;
  providers: CausalFrontierProvider[];
  permittedAuthorities: string[];
  resetPolicySha256: string;
  schedulePolicySha256: string;
  sealedEgress: boolean;
  now?: () => string;
}): Promise<CausalSessionV1> {
  validateCoordinate(input.sourceCoordinate);
  const now = input.now ?? (() => new Date().toISOString());
  const frontiers = new Map<string, CausalFrontierV1>();
  const add = (frontier: Omit<CausalFrontierV1, "status" | "providerId" | "transitionLog" | "reason">): void => {
    if (frontiers.has(frontier.id)) return;
    frontiers.set(frontier.id, { ...frontier, evidencePaths: unique(frontier.evidencePaths), requiredCapabilities: unique(frontier.requiredCapabilities), status: "discovered", providerId: null, transitionLog: [{ status: "discovered", at: now(), evidenceSha256: null }], reason: null });
  };
  input.frontiers.forEach(add);
  const events: CausalEventV1[] = [];
  const certifyingFrontiers = [...frontiers.values()].filter((frontier) => input.providers.some(({ measuredCost, conformanceSha256, capabilities }) => measuredCost && conformanceSha256 && frontier.requiredCapabilities.every((item) => capabilities.includes(item))));
  const globalPlan = certifyingFrontiers.length ? selectAdapterPlan(certifyingFrontiers.flatMap(({ requiredCapabilities }) => requiredCapabilities), input.providers) : null;
  const selectedProviderIds = new Set(globalPlan?.selectedIds ?? []);
  for (const frontier of frontiers.values()) {
    const eligible = input.providers
      .filter(({ id, measuredCost, conformanceSha256, capabilities }) => selectedProviderIds.has(id) && measuredCost && conformanceSha256 && frontier.requiredCapabilities.every((item) => capabilities.includes(item)))
      .sort((left, right) => left.measuredCost!.latencyMs - right.measuredCost!.latencyMs || left.measuredCost!.privateBytes - right.measuredCost!.privateBytes || left.id.localeCompare(right.id));
    const provider = eligible[0];
    if (!provider) {
      transition(frontier, "escalated", now(), null, "No measured conformant provider can observe this frontier.");
      continue;
    }
    frontier.providerId = provider.id;
    transition(frontier, "provider-selected", now(), sha(provider.id), null);
    transition(frontier, "executing", now(), null, null);
    let result: Awaited<ReturnType<CausalFrontierProvider["collect"]>>;
    try { result = await provider.collect({ frontier, priorEvents: events }); }
    catch (error) {
      transition(frontier, "escalated", now(), null, error instanceof Error ? error.message : String(error));
      continue;
    }
    const normalized = appendEvents(events, result.events);
    events.push(...normalized);
    for (const discovered of result.newFrontiers ?? []) add(discovered);
    transition(frontier, result.closed ? "closed" : "escalated", now(), sha(canonical(result.evidence)), result.closed ? null : result.reason ?? "Collector returned an open frontier.");
  }
  return finalizeCausalSession({ sourceCoordinate: input.sourceCoordinate, entrypoints: input.entrypoints, controlDomain: input.controlDomain, events, frontiers: [...frontiers.values()], permittedAuthorities: input.permittedAuthorities, resetPolicySha256: input.resetPolicySha256, schedulePolicySha256: input.schedulePolicySha256, sealedEgress: input.sealedEgress });
}

export function finalizeCausalSession(input: {
  sourceCoordinate: CausalSessionV1["sourceCoordinate"];
  entrypoints: string[];
  controlDomain: Record<string, string[]>;
  events: CausalEventV1[];
  frontiers: CausalFrontierV1[];
  permittedAuthorities: string[];
  resetPolicySha256: string;
  schedulePolicySha256: string;
  sealedEgress: boolean;
}): CausalSessionV1 {
  validateCoordinate(input.sourceCoordinate);
  const events = appendEvents([], input.events), stateMachines = inferStateMachines(events);
  const declaredEntrypoints = unique(input.entrypoints).sort();
  const eventEntrypoints = new Set(events.filter(({ kind }) => kind === "entry").flatMap(({ sourceEvidence }) => sourceEvidence.map(({ path }) => path)));
  const expectedCombinations = controlCombinations(input.controlDomain);
  const observedCombinations = new Set(events.filter(({ kind }) => kind === "entry").map(({ controlValues }) => canonical(controlValues)));
  const observedControls = Object.fromEntries(Object.keys(input.controlDomain).sort().map((id) => [id, unique(events.flatMap(({ controlValues }) => controlValues[id] === undefined ? [] : [controlValues[id]!])).sort()]));
  const missingControls = Object.entries(input.controlDomain).flatMap(([id, values]) => unique(values).filter((value) => !observedControls[id]?.includes(value)).map((value) => `${id}=${value}`));
  const authorityViolations = events.filter(({ authority }) => authority !== null && !input.permittedAuthorities.includes(authority)).map(({ id }) => id);
  const invalidControls = events.flatMap(({ id, controlValues }) => Object.entries(controlValues).flatMap(([key, value]) => !input.controlDomain[key]?.includes(value) ? [`${id}:${key}=${value}`] : []));
  const eventById = new Map(events.map((event) => [event.id, event]));
  const children = new Map<string, string[]>();
  for (const event of events) for (const parent of event.causalParentIds) children.set(parent, [...(children.get(parent) ?? []), event.id]);
  const descendants = (root: string): Set<string> => {
    const seen = new Set<string>(), pending = [root];
    while (pending.length) {
      const id = pending.pop()!; if (seen.has(id)) continue; seen.add(id); pending.push(...(children.get(id) ?? []));
    }
    return seen;
  };
  const pathGaps = expectedCombinations.flatMap((combination) => {
    const entries = events.filter((event) => event.kind === "entry" && canonical(event.controlValues) === combination);
    if (!entries.length) return [];
    const complete = entries.some((entry) => {
      const reachable = descendants(entry.id), path = [...reachable].map((id) => eventById.get(id)!).filter(Boolean);
      return path.some((event) => event.kind === "observable" && event.operationId === entry.operationId && canonical(event.controlValues) === combination)
        && path.some((event) => event.kind === "exit" && event.operationId === entry.operationId && canonical(event.controlValues) === combination);
    });
    return complete ? [] : [`control-path:${sha(combination)}`];
  });
  const postTerminalEvents = events.flatMap((terminal) => terminal.kind !== "exit" ? [] : events
    .filter((event) => event.operationId === terminal.operationId && event.sequence > terminal.sequence)
    .map((event) => `${terminal.id}:${event.id}`));
  const ipcMismatches = events.filter(({ kind }) => kind === "ipc-receive").flatMap((event) => {
    const correlations = event.causalParentIds.filter((parentId) => event.causalParentBasis[parentId] === "ipc-correlation");
    if (!correlations.length) return [`${event.id}:missing-correlation`];
    return correlations.flatMap((parentId) => {
      const parent = eventById.get(parentId);
      return !parent || parent.kind !== "ipc-send" || parent.objectIdentity !== event.objectIdentity || !parent.outputSha256 || parent.outputSha256 !== event.inputSha256 ? [`${event.id}:${parentId}`] : [];
    });
  });
  const stateContinuityGaps = [...new Set(events.flatMap(({ objectIdentity }) => objectIdentity ? [objectIdentity] : []))].flatMap((ownerId) => {
    const transitions = events.filter((event) => event.objectIdentity === ownerId && event.stateBeforeSha256 && event.stateAfterSha256).sort((left, right) => left.sequence - right.sequence);
    return transitions.slice(1).flatMap((event, index) => transitions[index]!.stateAfterSha256 === event.stateBeforeSha256 ? [] : [`${ownerId}:${transitions[index]!.id}:${event.id}`]);
  });
  const openFrontierIds = unique([
    ...(events.length ? [] : ["trace:empty"]),
    ...declaredEntrypoints.filter((path) => !eventEntrypoints.has(path)).map((path) => `entrypoint:${path}`),
    ...(events.some(({ kind }) => kind === "exit") ? [] : ["trace:missing-exit"]),
    ...(events.some(({ kind }) => kind === "observable") ? [] : ["trace:missing-observable"]),
    ...input.frontiers.filter(({ status }) => status !== "closed").map(({ id }) => id),
    ...missingControls.map((value) => `control:${value}`),
    ...expectedCombinations.filter((value) => !observedCombinations.has(value)).map((value) => `combination:${sha(value)}`),
    ...pathGaps,
    ...postTerminalEvents.map((value) => `post-exit:${value}`),
    ...invalidControls.map((value) => `undeclared-control:${value}`),
    ...ipcMismatches.map((value) => `ipc-pair:${value}`),
    ...stateContinuityGaps.map((value) => `state-continuity:${value}`),
    ...authorityViolations.map((id) => `authority:${id}`),
    ...events.filter(({ sourceMapping }) => !["exact-instrumentation", "host-runtime-hook", "host-probe"].includes(sourceMapping)).map(({ id }) => `source-map:${id}`),
    ...events.filter(({ causalParentBasis }) => Object.values(causalParentBasis).includes("temporal-only")).map(({ id }) => `causality:${id}`),
    ...events.filter(({ stateObservation, stateBeforeSha256 }) => stateBeforeSha256 !== null && stateObservation !== "exact-snapshot" && stateObservation !== "runtime-instrumentation").map(({ id }) => `state:${id}`),
    ...(input.sealedEgress ? [] : ["egress:unsealed"]),
  ]).sort();
  const body = {
    schemaVersion: 1 as const,
    sourceCoordinate: input.sourceCoordinate,
    events,
    stateMachines,
    frontiers: [...input.frontiers].sort((left, right) => left.id.localeCompare(right.id)),
    bounds: {
      entrypoints: declaredEntrypoints, controlDomain: normalizeDomain(input.controlDomain), observedControls,
      permittedAuthorities: unique(input.permittedAuthorities).sort(), resetPolicySha256: input.resetPolicySha256, schedulePolicySha256: input.schedulePolicySha256, sealedEgress: input.sealedEgress,
    },
    completeness: { bounded: openFrontierIds.length === 0, global: false as const, openFrontierIds },
  };
  // A stable digest makes diagnostics diffable. It is deliberately not a
  // certificate: caller-authored input must never mint publication authority.
  return { ...body, sessionId: `CAUSAL-${sha(canonical(body)).toUpperCase()}`, completeness: { ...body.completeness, certificateSha256: null } };
}

export function issueCausalSessionReceipt(session: CausalSessionV1, rawEvidence: Uint8Array | string, key: Uint8Array, sourceInventory: Record<string, string>, context: CausalSessionReceiptContextV1, hostAuthority?: CausalSessionHostAuthorityV1, issuedAt = new Date().toISOString()): CausalSessionReceiptV1 {
  requireReconstructableSession(session);
  requireHostDerivedSession(session);
  requireHostAuthority(session, rawEvidence, key, context, hostAuthority);
  if (key.byteLength < 32 || !session.completeness.bounded || session.completeness.global || !session.events.length || !session.events.some(({ kind }) => kind === "entry") || !session.events.some(({ kind }) => kind === "exit") || !session.events.some(({ kind }) => kind === "observable")) throw new Error("Only a complete bounded causal session with entry, exit, and observable events can be host-certified.");
  validateReceiptContext(context);
  for (const event of session.events) for (const evidence of event.sourceEvidence) if (sourceInventory[evidence.path] !== evidence.sourceSha256) throw new Error(`Causal source evidence '${evidence.path}' is absent from the frozen host source inventory.`);
  for (const entrypoint of session.bounds.entrypoints) if (!sourceInventory[entrypoint]) throw new Error(`Causal entrypoint '${entrypoint}' is absent from the frozen host source inventory.`);
  const sessionSha256 = sha(canonical(session)), rawEvidenceSha256 = sha(typeof rawEvidence === "string" ? rawEvidence : Buffer.from(rawEvidence));
  const unsigned = { schemaVersion: 1 as const, issuer: "resolve-causal-session@1" as const, scope: "process-world-admission-only" as const, sessionId: session.sessionId, sessionSha256, rawEvidenceSha256, ...context, sourceCoordinate: session.sourceCoordinate, nonce: randomUUID(), issuedAt };
  return { ...unsigned, hmacSha256: sign(unsigned, key) };
}

export function verifyCausalSessionReceipt(receipt: CausalSessionReceiptV1, session: CausalSessionV1, rawEvidence: Uint8Array | string, key: Uint8Array, sourceInventory: Record<string, string>, context: CausalSessionReceiptContextV1, hostAuthority?: CausalSessionHostAuthorityV1): string {
  requireReconstructableSession(session);
  requireHostDerivedSession(session);
  requireHostAuthority(session, rawEvidence, key, context, hostAuthority);
  validateReceiptContext(context);
  if (key.byteLength < 32 || receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-causal-session@1" || receipt.scope !== "process-world-admission-only" || !hex(receipt.sessionSha256) || !hex(receipt.rawEvidenceSha256) || !hex(receipt.hmacSha256) || !Number.isFinite(Date.parse(receipt.issuedAt))) throw new Error("Causal session receipt is malformed or is not scoped exclusively to process-world admission.");
  const { hmacSha256, ...unsigned } = receipt;
  if (!safeEqual(hmacSha256, sign(unsigned, key)) || receipt.sessionId !== session.sessionId || receipt.sessionSha256 !== sha(canonical(session)) || receipt.rawEvidenceSha256 !== sha(typeof rawEvidence === "string" ? rawEvidence : Buffer.from(rawEvidence)) || canonical(receipt.sourceCoordinate) !== canonical(session.sourceCoordinate) || canonical({ executionWorldSha256: receipt.executionWorldSha256, collectorRawSha256: receipt.collectorRawSha256, adapterManifestSha256: receipt.adapterManifestSha256, sourceInventorySha256: receipt.sourceInventorySha256, executionObservationSha256: receipt.executionObservationSha256 }) !== canonical(context)) throw new Error("Causal session receipt is unauthenticated or bound to different evidence.");
  for (const event of session.events) for (const evidence of event.sourceEvidence) if (sourceInventory[evidence.path] !== evidence.sourceSha256) throw new Error("Causal session receipt references source outside the frozen host source inventory.");
  return sha(canonical(receipt));
}
function requireHostDerivedSession(session: CausalSessionV1): void {
  const untrusted = session.events.filter(({ sourceMapping }) => sourceMapping !== "host-probe");
  const untrustedState = session.events.filter(({ stateObservation, stateBeforeSha256, stateAfterSha256 }) => stateObservation === "inferred" || stateObservation === "runtime-instrumentation" || (stateBeforeSha256 !== null || stateAfterSha256 !== null) && stateObservation !== "exact-snapshot");
  if (untrusted.length || untrustedState.length) throw new Error(`Causal receipt issuance requires separately authenticated host-origin source and state evidence; untrusted events: ${unique([...untrusted, ...untrustedState].map(({ id }) => id)).join(", ")}.`);
}
function requireHostAuthority(session: CausalSessionV1, rawEvidence: Uint8Array | string, key: Uint8Array, context: CausalSessionReceiptContextV1, authority?: CausalSessionHostAuthorityV1): void {
  if (!authority) throw new Error("Causal receipt issuance requires a separately authenticated host-probe identity and execution world.");
  verifyHostCausalProbeIdentity(authority.identity, authority.executionWorld, key, session.sourceCoordinate);
  const expectedEvidence = hostCausalProbeEvidence(authority.executionWorld, authority.identity);
  const actualEvidence = typeof rawEvidence === "string" ? rawEvidence : Buffer.from(rawEvidence).toString();
  if (actualEvidence !== expectedEvidence || context.executionWorldSha256 !== authority.identity.executionWorldSha256 || context.collectorRawSha256 !== authority.identity.collectorRawSha256 || context.executionObservationSha256 !== sha(canonical(authority.executionWorld.execution))) throw new Error("Causal receipt host authority belongs to different raw evidence, execution, or collector bytes.");
}
function requireReconstructableSession(session: CausalSessionV1): void {
  const rebuilt = finalizeCausalSession({ sourceCoordinate: session.sourceCoordinate, entrypoints: session.bounds.entrypoints, controlDomain: session.bounds.controlDomain, events: session.events, frontiers: session.frontiers, permittedAuthorities: session.bounds.permittedAuthorities, resetPolicySha256: session.bounds.resetPolicySha256, schedulePolicySha256: session.bounds.schedulePolicySha256, sealedEgress: session.bounds.sealedEgress });
  if (canonical(rebuilt) !== canonical(session)) throw new Error("Causal session is not the deterministic result of its events, bounds, and frontiers.");
}
function validateReceiptContext(value: CausalSessionReceiptContextV1): void { if (!Object.values(value).every(hex)) throw new Error("Causal session receipt context is incomplete or malformed."); }

export function inferStateMachines(events: readonly CausalEventV1[]): InferredStateMachineV1[] {
  const owners = new Map<string, CausalEventV1[]>();
  for (const event of events) if (event.objectIdentity && event.stateBeforeSha256 && event.stateAfterSha256) owners.set(event.objectIdentity, [...(owners.get(event.objectIdentity) ?? []), event]);
  return [...owners.entries()].map(([ownerId, ownerEvents]) => {
    const transitions = ownerEvents.map((event) => ({ id: `TRANSITION-${sha(canonical({ ownerId, eventId: event.id, before: event.stateBeforeSha256, after: event.stateAfterSha256 })).toUpperCase()}`, fromStateId: event.stateBeforeSha256!, toStateId: event.stateAfterSha256!, eventIds: [event.id], operationId: event.operationId, controlValues: stableRecord(event.controlValues) }));
    return { ownerId, stateIds: unique(transitions.flatMap(({ fromStateId, toStateId }) => [fromStateId, toStateId])).sort(), initialStateId: transitions[0]!.fromStateId, transitions };
  }).sort((left, right) => left.ownerId.localeCompare(right.ownerId));
}

function appendEvents(prior: readonly CausalEventV1[], incoming: readonly CausalEventV1[]): CausalEventV1[] {
  const known = new Set(prior.map(({ id }) => id)), output: CausalEventV1[] = [];
  for (const raw of incoming) {
    const event = { ...raw, causalParentIds: unique(raw.causalParentIds).sort(), causalParentBasis: stableRecord(raw.causalParentBasis) as Record<string, CausalParentBasis>, sourceEvidence: [...raw.sourceEvidence], controlValues: stableRecord(raw.controlValues) };
    if (event.sequence !== prior.length + output.length || !event.id.trim() || known.has(event.id) || !event.processId.trim() || !event.operationId.trim()) throw new Error("Causal event has a duplicate, missing, or reordered identity.");
    if (event.causalParentIds.some((id) => !known.has(id))) throw new Error(`Causal event '${event.id}' references a missing or future parent.`);
    if (event.sequence > 0 && event.causalParentIds.length === 0) throw new Error(`Causal event '${event.id}' is disconnected from the execution DAG.`);
    if (canonical(Object.keys(event.causalParentBasis).sort()) !== canonical(event.causalParentIds) || Object.values(event.causalParentBasis).some((basis) => !["program-order", "fork", "ipc-correlation", "transaction-context", "temporal-only"].includes(basis))) throw new Error(`Causal event '${event.id}' lacks an evidence basis for every parent edge.`);
    if (!event.sourceEvidence.length || event.sourceEvidence.some(({ path, sourceSha256, line }) => !relative(path) || !hex(sourceSha256) || line !== undefined && (!Number.isSafeInteger(line) || line < 1))) throw new Error(`Causal event '${event.id}' lacks exact source evidence.`);
    if (!["exact-instrumentation", "host-runtime-hook", "host-probe", "target-diagnostic", "runtime-context", "entrypoint-attribution"].includes(event.sourceMapping)) throw new Error(`Causal event '${event.id}' has no valid source-mapping basis.`);
    if ((event.stateBeforeSha256 === null) !== (event.stateAfterSha256 === null) || [event.inputSha256, event.outputSha256, event.stateBeforeSha256, event.stateAfterSha256].some((value) => value !== null && !hex(value))) throw new Error(`Causal event '${event.id}' has malformed input/output/state digests.`);
    if (!["none", "exact-snapshot", "runtime-instrumentation", "inferred"].includes(event.stateObservation) || event.stateBeforeSha256 === null && event.stateObservation !== "none" || event.stateBeforeSha256 !== null && event.stateObservation === "none") throw new Error(`Causal event '${event.id}' has an invalid state-observation basis.`);
    if (["ipc", "ipc-send", "ipc-receive", "read", "write", "connect", "state"].includes(event.kind) && !event.objectIdentity) throw new Error(`Causal event '${event.id}' lacks the accessed object identity.`);
    known.add(event.id); output.push(event);
  }
  return output;
}

function transition(frontier: CausalFrontierV1, status: CausalFrontierV1["status"], at: string, evidenceSha256: string | null, reason: string | null): void {
  const allowed: Record<CausalFrontierV1["status"], CausalFrontierV1["status"][]> = { discovered: ["provider-selected", "escalated"], "provider-selected": ["executing"], executing: ["closed", "escalated"], closed: [], escalated: [] };
  if (!allowed[frontier.status].includes(status)) throw new Error(`Invalid frontier transition '${frontier.status}' -> '${status}'.`);
  frontier.status = status; frontier.reason = reason; frontier.transitionLog.push({ status, at, evidenceSha256 });
}

function validateCoordinate(value: CausalSessionV1["sourceCoordinate"]): void {
  if (!value.revision.trim() || !hex(value.inventorySha256) || !hex(value.analyzerSetSha256)) throw new Error("Causal session source coordinate is invalid.");
}
function controlCombinations(domain: Record<string, string[]>): string[] {
  const entries = Object.entries(normalizeDomain(domain));
  if (entries.some(([, values]) => !values.length)) throw new Error("A causal control domain contains an empty dimension.");
  const count = entries.reduce((total, [, values]) => total * values.length, 1);
  if (count > 4096) throw new Error("Causal control domain exceeds the bounded 4096-combination certificate limit; partition it into campaigns.");
  let combinations: Array<Record<string, string>> = [{}];
  for (const [key, values] of entries) combinations = combinations.flatMap((base) => values.map((value) => ({ ...base, [key]: value })));
  return combinations.map(canonical).sort();
}
function normalizeDomain(value: Record<string, string[]>): Record<string, string[]> { return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([id, values]) => [id, unique(values).sort()])); }
function stableRecord(value: Record<string, string>): Record<string, string> { return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))); }
function unique<T>(values: T[]): T[] { return [...new Set(values)]; }
function relative(value: string): boolean { return Boolean(value) && !value.startsWith("/") && !value.startsWith("./") && !value.includes("\\") && !value.split("/").includes(".."); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update(`resolve:causal-session:v1\0`).update(canonical(value)).digest("hex"); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
