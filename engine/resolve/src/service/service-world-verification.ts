import { admitProcessBatchIntent } from "./process-batch-verification.js";
import { assuranceDigest, canonicalAssuranceJson } from "@thewrkr/worlds";
import { networkCutOutcomes } from "@thewrkr/worlds/network-world";
import { networkTier, storageTier } from "@thewrkr/worlds/world-composition";
import { moduleTierInput } from "@thewrkr/worlds/module-tier";
import { trustedModuleAdapters } from "./module-tier-verification.js";
import type { BoundaryAdapterIdentityV1 } from "@thewrkr/worlds/boundary-inventory";
import { admitServiceWorld, serviceClockMode, validateServiceWorldExecution, type ServiceClockMode } from "@thewrkr/worlds/service-world";
import { admitServiceBatch, pairServiceBatchReceipts, serviceBatchWorldDigest, validateServiceBatchEvidence, type ServiceBatchPairV1, type VerifiedServiceBatchEvidence } from "@thewrkr/worlds/service-batch";
import {
  anchorGaps, escapeGap, processInventoryGaps, verifiedProcessCuts, verifiedProcessInventory, verifyTrustedAdapter,
  type ProcessWorldGap, type VerifiedProcessWorldCut,
} from "./process-world-verification.js";

/**
 * Resolve's admission of a service world: the process world of a long-running
 * HTTP service, composed with its network world when it has one, run against
 * two fresh instances that must agree. Worlds's evidence is re-admitted
 * from its parts and must be exactly the world the proof asked for; the
 * process adapter must be the one this Resolve trusts by digest and every
 * process cut must have been installed with no unused or unexpected calls.
 * Escapes of every tier, open boundaries and inventory gaps become named
 * gaps; fidelity comes from each cut's receipt.
 */
export interface ServiceWorldGap extends ProcessWorldGap { tier: string }
export interface VerifiedServiceSegment {
  phase: "startup" | "request"; index: number | null; clock: string | null;
  wallReads: number; wallAnswers: number; monotonicReads: number; monotonicAnswers: number; randomCalls: number; randomBytes: number;
}
export interface ResolveVerifiedServiceWorld {
  kind: "ResolveVerifiedServiceWorld"; version: 1;
  adapter: BoundaryAdapterIdentityV1; admissionDigest: string; worldDigest: string; inventoryDigest: string; planDigest: string; receiptDigest: string; observationDigest: string; outputDigest: string;
  entryPath: string; clockMode: ServiceClockMode | null; requestClock: Array<string | null>; requests: number; instances: number;
  segments: VerifiedServiceSegment[]; receipts: Array<{ tier: string; planDigest: string; digest: string }>;
  cuts: VerifiedProcessWorldCut[]; gaps: ServiceWorldGap[];
}

/** The generated cases an http-service node's batch ran after its reviewed requests, verified against the admitted batch, and the revision-free identity of the world they ran in. */
export interface ResolveVerifiedServiceBatch { kind: "ResolveVerifiedServiceBatch"; version: 1; revision: string; worldDigest: string; evidence: VerifiedServiceBatchEvidence }

interface ServiceInput {
  sourcePath?: unknown; entrypointPath?: unknown; workflow?: unknown; goCoverage?: unknown;
  processWorld?: { plan?: unknown; requestClock?: unknown }; networkWorld?: { plan?: unknown; inventory?: unknown }; storageWorld?: unknown; moduleTier?: unknown; batch?: unknown;
}

/** The number of requests a service node sends: its workflow actions other than restarts, or its one request. */
export function serviceRequestCount(input: ServiceInput): number {
  return Array.isArray(input.workflow) ? input.workflow.filter(action => (action as { kind?: unknown } | null)?.kind !== "restart").length : 1;
}

/**
 * Before anything runs: a service world attaches only to an http-service node,
 * carries exactly its plan and one clock entry per request, and is not combined
 * with what a service world cannot honour (Go coverage observation, restarts).
 * The plan itself is admitted by Worlds against the inventory it
 * rediscovers from pinned source, and again by Resolve after execution.
 */
export function admitServiceWorldIntent(intent: unknown): Set<string> {
  const admitted = new Set<string>();
  const nodes = (intent as { nodes?: Array<{ id?: unknown; driverId?: unknown; input?: ServiceInput }> } | null)?.nodes;
  if (!Array.isArray(nodes)) return admitted;
  for (const node of nodes) {
    const world = node?.input?.processWorld;
    // A batch's generated cases are admitted by their digests and generator; Worlds runs them on two fresh instances.
    if (node?.input?.batch !== undefined) {
      if (node.driverId === "repository-runtime") admitProcessBatchIntent(node.input as Parameters<typeof admitProcessBatchIntent>[0]);
      else if (node.driverId === "http-service") admitServiceBatch(node.input.batch);
      else throw new Error(`Proof node ${String(node.id)} sends a batch, which only an http-service or reviewed repository-runtime node runs.`);
    }
    if (world === undefined) continue;
    if (typeof node.id !== "string" || node.driverId !== "http-service") throw new Error("A service world attaches only to http-service proof nodes.");
    if (!world || typeof world !== "object" || Array.isArray(world) || Object.keys(world).sort().join(",") !== "plan,requestClock" || !world.plan || typeof world.plan !== "object" || !Array.isArray(world.requestClock)) throw new Error(`Proof node ${node.id} service world is invalid.`);
    const input = node.input!;
    if (world.requestClock.length !== serviceRequestCount(input)) throw new Error(`Proof node ${node.id} service world needs one clock entry per request.`);
    if (input.goCoverage !== undefined) throw new Error(`Proof node ${node.id} cannot combine a service world with Go coverage observation.`);
    if (Array.isArray(input.workflow) && input.workflow.some(action => (action as { kind?: unknown } | null)?.kind === "restart")) throw new Error(`Proof node ${node.id} cannot restart a service inside a service world.`);
    admitted.add(node.id);
  }
  return admitted;
}

/** Admits one executed service world for the http-service node input that asked for it. */
export function verifyServiceWorldExecution(input: { input: ServiceInput; evidence: unknown; output: unknown; revision: string; now: number; trusted?: BoundaryAdapterIdentityV1 }): ResolveVerifiedServiceWorld {
  const requested = input.input;
  const execution = input.evidence as { serviceWorld?: { inventory?: unknown; mechanisms?: unknown }; source?: unknown; outputDigest?: unknown } | null;
  if (!execution || typeof execution !== "object" || execution.serviceWorld === undefined) throw new Error("Service evidence lacks its service world receipt.");
  if (execution.source !== input.revision) throw new Error("Service world evidence is for another revision.");
  const entryPath = requested.entrypointPath ?? requested.sourcePath;
  if (typeof entryPath !== "string" || !requested.processWorld) throw new Error("Service world request names no entry.");
  const network = requested.networkWorld === undefined ? undefined : { networkPlan: requested.networkWorld.plan, networkInventory: requested.networkWorld.inventory };
  // A module tier is re-admitted with the module adapters this Resolve trusts.
  const registry = requested.moduleTier !== undefined ? trustedModuleAdapters() : undefined;
  const verified = validateServiceWorldExecution(execution, { ...network, ...(requested.storageWorld !== undefined ? { storageWorld: requested.storageWorld } : {}), ...(registry ? { moduleRegistry: registry } : {}), now: input.now });
  const inventory = verifiedProcessInventory(execution.serviceWorld.inventory, { revision: input.revision, entryPath });
  verifyTrustedAdapter(inventory.adapter, input.trusted);
  verifyTrustedAdapter(verified.process.receipt.adapter, input.trusted);
  // The world that ran must be the plan, clock and tiers the proof asked for.
  const asked = admitServiceWorld({ process: { inventory, plan: requested.processWorld.plan, mechanisms: execution.serviceWorld.mechanisms as never }, requestClock: requested.processWorld.requestClock,
    tiers: [...(requested.networkWorld === undefined ? [] : [networkTier({ inventory: requested.networkWorld.inventory, plan: requested.networkWorld.plan })]), ...(requested.storageWorld === undefined ? [] : [storageTier(requested.storageWorld as never)]),
      ...(registry ? [moduleTierInput({ inventory: (execution as { moduleTier?: { inventory?: unknown } }).moduleTier?.inventory, plan: requested.moduleTier }, registry)] : [])] });
  if (asked.digest !== verified.admission.digest) throw new Error("Service world ran a different world than the proof asked for.");
  const requests = serviceRequestCount(requested);
  if (verified.admission.requestClock.length !== requests || verified.segments.filter(segment => segment.phase === "request").length !== requests) throw new Error("Service world segments do not match the node's requests.");
  // Two fresh instances agreed on responses, writes and outside calls (the contract refuses otherwise; Resolve keeps its own floor).
  if (verified.instances.length !== 2 || new Set(verified.instances.map(instance => instance.digest)).size !== 1) throw new Error("A service world must agree across two fresh instances.");
  const cuts = verifiedProcessCuts(verified.process.receipt, inventory, input.now);

  // The output the oracle compares must be exactly the responses the world observed.
  if (execution.outputDigest !== verified.process.observation.outputDigest || assuranceDigest(input.output) !== verified.process.observation.outputDigest) throw new Error("Service world output differs from its sealed observation.");
  // Each tier names its own escapes; the network tier's wording is its own contract's.
  const networkDetails = new Map(verified.network ? networkCutOutcomes(verified.network, input.now).gaps.map(gap => [canonicalAssuranceJson(gap.coordinate), gap.detail] as const) : []);
  const gaps: ServiceWorldGap[] = [
    // The module tier's escapes are its own verdict's gaps (verifyModuleTierExecution); they are not repeated here.
    ...verified.gaps.filter(gap => gap.tier !== "module").map(gap => {
      const base = escapeGap(gap.coordinate, gap.attempts);
      const detail = gap.tier === "process" ? base.detail : networkDetails.get(canonicalAssuranceJson(gap.coordinate)) ?? `The ${gap.tier} world observed ${gap.attempts} crossing${gap.attempts === 1 ? "" : "s"} that no admitted cut models.`;
      return { ...base, tier: gap.tier, code: gap.code, detail };
    }),
    ...processInventoryGaps(inventory).map(gap => ({ ...gap, tier: "process" })),
  ];
  return {
    kind: "ResolveVerifiedServiceWorld", version: 1, adapter: verified.process.receipt.adapter, admissionDigest: verified.admission.digest, worldDigest: verified.digest,
    inventoryDigest: inventory.digest, planDigest: verified.process.admission.planDigest, receiptDigest: verified.process.receipt.digest, observationDigest: verified.process.observationDigest,
    outputDigest: verified.process.observation.outputDigest, entryPath, clockMode: serviceClockMode(verified.process.admission.plan), requestClock: [...verified.admission.requestClock],
    requests, instances: verified.instances.length, segments: verified.segments.map(segment => ({ ...segment })), receipts: verified.receipts.map(receipt => ({ ...receipt })), cuts, gaps,
  };
}

/** Each generated case of an http-service node must be the admitted one, with both instances' outcomes and an honest agreement, bound to this revision. */
export function verifyServiceBatchExecution(input: { input: ServiceInput; evidence: unknown; revision: string }): ResolveVerifiedServiceBatch | undefined {
  const execution = input.evidence as { serviceBatch?: unknown; source?: unknown } | null;
  const evidence = execution?.serviceBatch;
  if ((input.input.batch === undefined) !== (evidence === undefined)) throw new Error("A service batch must be both asked for and run.");
  if (input.input.batch === undefined) return undefined;
  if (execution?.source !== input.revision) throw new Error("Service batch evidence is for another revision.");
  return { kind: "ResolveVerifiedServiceBatch", version: 1, revision: input.revision, worldDigest: serviceBatchWorldDigest(input.input), evidence: validateServiceBatchEvidence(evidence, input.input.batch) };
}

/**
 * Pairs the batch a change ran with the base batches that cover its cases:
 * each verified on its own receipt and bound to its own revision, all in a
 * world with the same identity. The pair holds only cases both sides'
 * instances agreed on; the rest are named as dropped.
 */
export function pairServiceBatches(bases: ReadonlyArray<ResolveVerifiedServiceBatch | undefined>, head: ResolveVerifiedServiceBatch | undefined): ServiceBatchPairV1 {
  if (!head || !bases.length || bases.some(base => !base)) throw new Error("Every proof must have run a verified service batch.");
  return pairServiceBatchReceipts(bases.map(base => ({ revision: base!.revision, worldDigest: base!.worldDigest, batch: base!.evidence })), { revision: head.revision, worldDigest: head.worldDigest, batch: head.evidence });
}

/** Every service world cut must match the source Resolve analysed (see anchorProcessWorld). */
export function anchorServiceWorld(world: ResolveVerifiedServiceWorld, analysedFiles: ReadonlyMap<string, string | null>): ResolveVerifiedServiceWorld {
  return { ...world, gaps: [...world.gaps, ...anchorGaps(world.cuts, analysedFiles).map(gap => ({ ...gap, tier: "process" }))] };
}
