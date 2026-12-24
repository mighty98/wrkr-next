import { validateBoundaryInventory } from "@thewrkr/worlds/boundary-inventory";
import { NETWORK_WORLD_MECHANISMS, admitNetworkWorldPlan, validateNetworkWorldEvidence, networkCutOutcomes } from "@thewrkr/worlds/network-world";
import { NETWORK_BOUNDARY_ADAPTER } from "@thewrkr/worlds/network-boundary-discovery";
import type { NerveGraph } from "../runtime/nerve-graph.js";

/** Drivers whose sessions a network world can be attached to. */
export const NETWORK_WORLD_DRIVERS = Object.freeze(["http-service", "repository-runtime", "playwright-browser"]);

/** Per-node network world verdict copied onto a proof node result. */
export interface NetworkWorldNodeVerdict {
  version: 1;
  planDigest: string;
  receiptDigest: string;
  status: "satisfied" | "unsatisfied";
  /** `bindings` are the configuration keys the world set to reach this cut's stand-in (empty for a literal authority). */
  cuts: Array<{ candidateId: string; authority: string; protocol: string; model: string; basis: string; fidelity: { boundary: string; label: string }; calibration: NetworkCutCalibration | null; calls: number; satisfied: boolean; reasons: string[]; nerveNodeIds: string[]; bindings: Array<{ key: string; value: string }>; observation: { receiptDigest: string; attempts: number } | null }>;
  gaps: Array<{ code: "network-escape"; coordinate: { kind: "network"; protocol: string; authority: string }; disposition: string; attempts: number; detail: string }>;
  trustFindings: Array<{ code: string; detail: string }>;
  /** One per escape: the refused authority and the source sites that may have called it, to review before a later proof cuts it. */
  followUps: NetworkFollowUp[];
}

/** A refused outside call to review. It never changes the run it came from. */
export interface NetworkFollowUp {
  protocol: string; authority: string; attempts: number; evidenceDigest: string | null;
  /** The inventory candidate that already proves this authority, which the plan left uncut; null otherwise. */
  candidateId: string | null;
  callers: Array<{ code: string; path: string; line: number; match: "named" | "possible" }>;
}

/**
 * The calibration a cut's receipt claims, read from the calibration receipt
 * the evidence carries for it: when it was run, until when it holds, and how
 * each probe compared the stand-in with the real provider. A write (an HTTP
 * write, a recorded gRPC call or opaque-TLS exchange) says how it was declared
 * and where it was sent (the provider's sandbox, or the provider itself in
 * test mode or at a dry-run operation); a read says null.
 */
export interface NetworkCutCalibration {
  receiptDigest: string; calibratedAt: string; validUntil: string; current: boolean;
  cases: Array<{ id: string; method: string; path: string; compare: string; status: string; declared: { mode: string; authority: string } | null }>;
}

/** One exact network candidate and the stand-ins a world author may choose for it; `bindings` are the keys the world sets to reach it. */
export interface NetworkStandIns {
  candidateId: string; protocol: string; authority: string; operations: string[]; stateMachine: boolean; bindings?: Array<{ source: "env"; key: string; value: string }>;
  emulators: Array<{ reference: string; name: string; operations: string[] }>;
  replays: Array<{ reference: string; transport: "http" | "grpc" | "tls"; operation: string | null }>;
}
export interface VerifiedNetworkWorldDiscovery { kind: "WorldsNetworkWorldDiscovery"; version: 1; inventory: ReturnType<typeof validateBoundaryInventory>; mechanisms: typeof NETWORK_WORLD_MECHANISMS; standIns: NetworkStandIns[] }

const REPLAY_TRANSPORT: Record<string, string> = { http: "http", https: "http", grpc: "grpc", tls: "tls" };
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const boundedText = (value: unknown, max: number) => typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0");

/**
 * Checks the network part of a /boundaries/discover answer before any world
 * author sees it. The inventory must be sealed by the network discovery this
 * Resolve trusts, for the requested entry and revision; every stand-in offer
 * must name an exact network candidate once, repeat that candidate's
 * coordinate and operations exactly, and offer only what its protocol can
 * carry: state machines and emulators for HTTP and HTTPS, replays by the
 * transport of the protocol (a recording for HTTP and HTTPS, gRPC and opaque
 * TLS). Worlds re-admits every chosen offer again.
 */
export function verifyNetworkWorldDiscovery(value: unknown, request: { revision: string; entryPath: string }): VerifiedNetworkWorldDiscovery {
  const answer = value as { kind?: unknown; version?: unknown; inventory?: unknown; mechanisms?: unknown; standIns?: unknown } | null;
  if (!answer || typeof answer !== "object" || answer.kind !== "WorldsNetworkWorldDiscovery" || answer.version !== 1) throw new Error("Worlds returned an invalid network boundary discovery.");
  const inventory = validateBoundaryInventory(answer.inventory);
  if (inventory.source.revision !== request.revision || inventory.entry.path !== request.entryPath || inventory.entry.symbol !== null) throw new Error("Network boundary discovery describes a different entry or revision.");
  if (JSON.stringify(inventory.adapter) !== JSON.stringify(NETWORK_BOUNDARY_ADAPTER)) throw new Error("Network boundary discovery came from an untrusted network discovery.");
  if (inventory.candidates.some(candidate => candidate.tier !== "network")) throw new Error("Network boundary discovery carries a boundary of another tier.");
  if (JSON.stringify(answer.mechanisms) !== JSON.stringify(NETWORK_WORLD_MECHANISMS)) throw new Error("Network boundary discovery names a mechanism other than the network world's.");
  if (!Array.isArray(answer.standIns) || answer.standIns.length > inventory.candidates.length) throw new Error("Network boundary discovery stand-ins are invalid.");
  const exact = new Map(inventory.candidates.filter(candidate => candidate.completeness === "exact").map(candidate => [candidate.id, candidate]));
  const seen = new Set<string>();
  const standIns = (answer.standIns as Array<Record<string, unknown>>).map(item => {
    const candidate = item && typeof item === "object" ? exact.get(item.candidateId as string) : undefined;
    if (!candidate) throw new Error("A network stand-in offer names what is not an exact network candidate.");
    if (seen.has(candidate.id)) throw new Error("A network candidate is offered stand-ins more than once.");
    seen.add(candidate.id);
    const coordinate = candidate.coordinate as { protocol: string; authority: string };
    if (item.protocol !== coordinate.protocol || item.authority !== coordinate.authority || JSON.stringify(item.operations) !== JSON.stringify(candidate.operations)) throw new Error(`The stand-in offer for ${candidate.id} differs from its candidate.`);
    // A bound candidate's offer repeats exactly the keys the world will set; an unbound one names none.
    const bindings = (candidate as { bindings?: Array<{ source: "env"; key: string; value: string }> }).bindings;
    if (JSON.stringify(item.bindings ?? null) !== JSON.stringify(bindings ?? null)) throw new Error(`The stand-in offer for ${candidate.id} names other configuration bindings than its candidate.`);
    const http = ["http", "https"].includes(coordinate.protocol);
    if (item.stateMachine !== http) throw new Error(`A state machine can stand in for HTTP and HTTPS only (${candidate.id}).`);
    if (!Array.isArray(item.emulators) || item.emulators.length > 16 || (!http && item.emulators.length)) throw new Error(`Emulator offers for ${candidate.id} are invalid.`);
    const emulators = (item.emulators as Array<Record<string, unknown>>).map(model => {
      if (!model || !digestPattern.test(String(model.reference)) || !boundedText(model.name, 256) || !Array.isArray(model.operations) || model.operations.length > 1000 || model.operations.some(operation => !boundedText(operation, 300))) throw new Error(`An emulator offer for ${candidate.id} is invalid.`);
      return { reference: model.reference as string, name: model.name as string, operations: [...model.operations as string[]] };
    });
    if (!Array.isArray(item.replays) || item.replays.length > 16) throw new Error(`Replay offers for ${candidate.id} are invalid.`);
    const replays = (item.replays as Array<Record<string, unknown>>).map(replay => {
      if (!replay || !digestPattern.test(String(replay.reference)) || replay.transport !== REPLAY_TRANSPORT[coordinate.protocol] || !(replay.operation === null || boundedText(replay.operation, 300))) throw new Error(`A replay offer for ${candidate.id} has a transport its protocol does not carry or is invalid.`);
      return { reference: replay.reference as string, transport: replay.transport as "http" | "grpc" | "tls", operation: replay.operation as string | null };
    });
    return { candidateId: candidate.id, protocol: coordinate.protocol, authority: coordinate.authority, operations: [...candidate.operations], stateMachine: http, emulators, replays, ...(bindings ? { bindings: bindings.map(binding => ({ ...binding })) } : {}) };
  });
  return { kind: "WorldsNetworkWorldDiscovery", version: 1, inventory, mechanisms: NETWORK_WORLD_MECHANISMS, standIns };
}

interface NetworkWorldInput { inventory: unknown; plan: unknown; stateMachines?: unknown }
type IntentNode = { id?: unknown; driverId?: unknown; input?: { networkWorld?: NetworkWorldInput } };

/**
 * Admission of every network world a proof intent asks for, before anything
 * runs. The inventory must come from the network discovery Resolve trusts (by
 * its implementation and conformance digests) at the proof's revision; the
 * plan must re-admit against it with the network mechanism only, which keeps
 * every cut exact and inside the inventory. Worlds then re-derives the
 * inventory from the pinned source before it installs anything.
 *
 * A cut discharges Nerve uncertainty only where it matches a Nerve resource of
 * the same authority; it is returned with those node ids. A cut Nerve cannot
 * see (most non-JavaScript HTTP clients today) still controls the world but
 * discharges nothing.
 */
export function admitNetworkWorldIntent(intent: unknown, context: { revision: string; graph: Pick<NerveGraph, "nodes" | "fileReceipts"> }): Map<string, { nerveNodeIds: Map<string, string[]> }> {
  const admitted = new Map<string, { nerveNodeIds: Map<string, string[]> }>();
  const nodes = (intent as { nodes?: IntentNode[] } | null)?.nodes;
  if (!Array.isArray(nodes)) return admitted;
  for (const node of nodes) {
    const world = node?.input?.networkWorld;
    if (world === undefined) continue;
    if (typeof node.id !== "string" || !NETWORK_WORLD_DRIVERS.includes(String(node.driverId))) throw new Error("A network world attaches only to supported source-owned service, script and browser proof nodes.");
    if (!world || typeof world !== "object" || Object.keys(world).some(key => !["inventory", "plan", "stateMachines"].includes(key))) throw new Error(`Proof node ${node.id} network world is invalid.`);
    const inventory = validateBoundaryInventory(world.inventory);
    if (inventory.source.revision !== context.revision) throw new Error(`Proof node ${node.id} network inventory was discovered at another revision.`);
    if (JSON.stringify(inventory.adapter) !== JSON.stringify(NETWORK_BOUNDARY_ADAPTER)) throw new Error(`Proof node ${node.id} network inventory was not produced by the trusted network discovery.`);
    const admission = admitNetworkWorldPlan(world.plan, inventory);
    const nerveNodeIds = new Map<string, string[]>();
    const analysed = new Map(context.graph.fileReceipts.filter(receipt => receipt.sha256).map(receipt => [receipt.path, `sha256:${String(receipt.sha256).replace(/^sha256:/u, "")}`] as const));
    for (const cut of admission.plan.cuts) {
      const candidate = inventory.candidates.find(item => item.id === cut.candidateId)!;
      // A cut anchored in a file the analysis read must be anchored in the same bytes.
      for (const anchor of candidate.anchors) if (analysed.has(anchor.path) && analysed.get(anchor.path) !== anchor.sourceDigest) throw new Error(`Network cut anchor in ${anchor.path} differs from the analysed source.`);
      const coordinate = candidate.coordinate as { protocol: string; authority: string };
      const origins = originsFor(coordinate);
      nerveNodeIds.set(cut.candidateId, context.graph.nodes.filter(item => item.authority !== null && origins.includes(item.authority)).map(item => item.id).sort());
    }
    admitted.set(node.id, { nerveNodeIds });
  }
  return admitted;
}

/**
 * After execution: the adapter's evidence must be the receipt of exactly the
 * admitted world. A cut is satisfied only when it was installed, answered every
 * operation it admitted and refused nothing; every escape is an open gap.
 * Fidelity is read from the receipt, at the time the result is verified.
 */
export function verifyNetworkWorldResult(input: { node: IntentNode; adapterEvidence: unknown; nerveNodeIds: Map<string, string[]>; now: Date }): NetworkWorldNodeVerdict {
  const world = input.node.input!.networkWorld!;
  const evidence = (input.adapterEvidence as { networkWorld?: unknown } | null)?.networkWorld;
  if (evidence === undefined) throw new Error(`Proof node ${String(input.node.id)} asked for a network world but its evidence has none.`);
  const validated = validateNetworkWorldEvidence(evidence, { plan: world.plan, inventory: world.inventory });
  const outcomes = networkCutOutcomes(validated, input.now);
  // validateNetworkWorldEvidence has already refused any claimed calibration
  // that no carried receipt gives exactly this cut's stand-in.
  const calibrationOf = (candidateId: string): NetworkCutCalibration | null => {
    const claimed = (validated.receipt.cuts as Array<{ candidateId: string; calibration: { receiptDigest: string } | null }>).find(cut => cut.candidateId === candidateId)?.calibration;
    const receipt = claimed ? validated.calibrations.find(item => item.digest === claimed.receiptDigest) : undefined;
    return receipt ? { receiptDigest: receipt.digest, calibratedAt: receipt.calibratedAt, validUntil: receipt.validUntil, current: Date.parse(receipt.validUntil) > input.now.getTime(), cases: receipt.cases.map(item => ({ id: item.id, method: item.method, path: item.path, compare: item.compare, status: item.status, declared: item.declared ? { ...item.declared } : null })) } : null;
  };
  const cuts = outcomes.cuts.map(cut => ({ candidateId: cut.candidateId, authority: cut.authority, protocol: cut.protocol, model: cut.model, basis: cut.basis, fidelity: { ...cut.fidelity }, calibration: calibrationOf(cut.candidateId), calls: cut.calls, satisfied: cut.satisfied, reasons: [...cut.reasons], nerveNodeIds: input.nerveNodeIds.get(cut.candidateId) ?? [], bindings: cut.bindings.map(binding => ({ key: binding.key, value: binding.value })), observation: cut.observation ? { ...cut.observation } : null }));
  return {
    version: 1, planDigest: (validated.admission as { planDigest: string }).planDigest, receiptDigest: validated.receipt.digest,
    status: cuts.every(cut => cut.satisfied) ? "satisfied" : "unsatisfied", cuts,
    gaps: outcomes.gaps.map(gap => ({ code: gap.code, coordinate: { ...gap.coordinate }, disposition: gap.disposition, attempts: gap.attempts, detail: gap.detail })),
    trustFindings: outcomes.trustFindings.map(finding => ({ code: finding.code, detail: finding.detail })),
    followUps: outcomes.followUps.map(item => ({ protocol: item.protocol, authority: item.authority, attempts: item.attempts, evidenceDigest: item.evidenceDigest, candidateId: item.candidateId, callers: item.callers.map(caller => ({ ...caller })) })),
  };
}

function originsFor(coordinate: { protocol: string; authority: string }): string[] {
  const [host, port] = [coordinate.authority.slice(0, coordinate.authority.lastIndexOf(":")), coordinate.authority.slice(coordinate.authority.lastIndexOf(":") + 1)];
  if (coordinate.protocol === "http") return [port === "80" ? `http://${host}` : `http://${host}:${port}`];
  if (coordinate.protocol === "https" || coordinate.protocol === "grpc") return [port === "443" ? `https://${host}` : `https://${host}:${port}`];
  return [];
}
