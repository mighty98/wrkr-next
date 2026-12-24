import { createHash } from "node:crypto";
import type { CommandEvidence, OwnedBoundaryProvenance } from "../contracts.js";
import { validateOwnedNodeBoundaryReceipt } from "../evidence/boundary.js";
import { verifyNodeExecutionIsolationReceipt as verifyIsolation } from "../evidence/execution-isolation.js";
import { behaviorGraphDigest, behaviorImpactCertificateDigest } from "../runtime/behavior-graph.js";
import { orphanNerveProofObligations, validateNerveProofPlan, validateNerveFixedProofPlan, type NerveFixedProofPlan, type NerveProofObligation, type NerveTargetExecutionReceipt } from "../runtime/coverage-obligations.js";
import { nerveGraphDigest, verifyNerveGraphReceipt, type NerveGraph, type NerveGraphReceipt } from "../runtime/nerve-graph.js";
import type { NerveProofBinding } from "../runtime/types.js";
import { ECMA_PURE_UNIVERSE_ISSUER } from "./ecma-pure-universe.js";
import { verifyBehaviorMicroWorldClaimBundle, type BehaviorMicroWorldClaimBundle } from "./behavior-bridge.js";
import {
  MicroWorldKernel,
  microWorldRepetitionCoordinate,
  type CertificationReceipt,
  type ExecutionPhase,
  type ExecutionReceipt,
  type ExecutionSample,
  type MicroWorldCandidate,
} from "./microworld.js";

export interface OwnedNodeWorldInput {
  kernel: MicroWorldKernel;
  claimBundle: BehaviorMicroWorldClaimBundle;
  fixedClaimBundle: BehaviorMicroWorldClaimBundle;
  commands: Record<ExecutionPhase, CommandEvidence[]>;
  baseTreeDigest: string;
  fixedTreeDigest: string;
  completePatchSha256: string;
  key: Uint8Array;
  baseGraph: NerveGraph;
  fixedGraph: NerveGraph;
  baseGraphReceipt: NerveGraphReceipt;
  fixedGraphReceipt: NerveGraphReceipt;
  obligations: NerveProofObligation[];
  bindings: NerveProofBinding[]; fixedProofPlan?: NerveFixedProofPlan | null;
  targetReceipts: NerveTargetExecutionReceipt[];
  targetCommands: CommandEvidence[];
  assuranceScope: "global" | "bounded-cone";
  verifyHostAttempt: (command: CommandEvidence) => VerifiedOwnedBoundaryAttempt;
  seed?: string;
}

export interface VerifiedOwnedBoundaryAttempt {
  provenance: OwnedBoundaryProvenance;
  isolationReceiptSha256: string;
  toolchainDigest: string;
  processIdentity: string;
  sourceSnapshotSha256: string;
  effectiveExecutionSha256: string | null;
  auxiliaryWorkspaceSha256: string | null;
  sealedEgress: true;
}

export interface OwnedNodeWorldProof {
  schemaVersion: 1;
  adapter: "resolve-owned-node-world@1";
  claimBundle: BehaviorMicroWorldClaimBundle;
  fixedClaimBundle: BehaviorMicroWorldClaimBundle;
  graphs: { base: NerveGraph; fixed: NerveGraph; baseReceipt: NerveGraphReceipt; fixedReceipt: NerveGraphReceipt };
  obligations: { frozen: NerveProofObligation[]; bindings: NerveProofBinding[]; fixedProofPlan?: NerveFixedProofPlan | null; targetReceipts: NerveTargetExecutionReceipt[]; targetCommands: CommandEvidence[] };
  patchSha256: string;
  assuranceScope: "global" | "bounded-cone";
  candidate: MicroWorldCandidate;
  certificate: CertificationReceipt;
  commandBindings: Record<ExecutionPhase, string[]>;
}

/**
 * Cheapest executable world for a genuinely stateless owned Node boundary.
 * All receipts are derived from already host-owned command observations. This
 * adapter refuses to pretend one return value observed state, I/O, scheduling,
 * transactions, messages, or multiple product observables.
 */
export function proveOwnedNodeWorld(input: OwnedNodeWorldInput): OwnedNodeWorldProof {
  const { kernel, claimBundle } = input;
  if (input.key.byteLength < 32) throw new Error("Owned Node world proof key must contain at least 32 bytes.");
  assertClosedGraph(input.baseGraph, input.baseTreeDigest, "base", input.assuranceScope);
  assertClosedGraph(input.fixedGraph, input.fixedTreeDigest, "fixed", input.assuranceScope);
  verifyNerveGraphReceipt(input.baseGraphReceipt, input.baseGraph, input.key);
  verifyNerveGraphReceipt(input.fixedGraphReceipt, input.fixedGraph, input.key);
  if (nerveGraphDigest(input.baseGraph) === nerveGraphDigest(input.fixedGraph)) throw new Error("Owned Node world requires distinct base and fixed causal graphs.");
  const frozen = validateNerveProofPlan(input.baseGraph, input.obligations, input.bindings);
  const additions = validateNerveFixedProofPlan({ baseGraph: input.baseGraph, fixedGraph: input.fixedGraph, patchSha256: input.completePatchSha256, ...(input.fixedProofPlan ? { plan: input.fixedProofPlan } : {}), key: input.key });
  const allObligations = [...frozen, ...additions], allBindings = [...input.bindings, ...(input.fixedProofPlan?.bindings ?? [])];
  kernel.verifyClaimReceipt(claimBundle.claim); kernel.verifyClaimReceipt(input.fixedClaimBundle.claim);
  verifyBehaviorMicroWorldClaimBundle(claimBundle, input.key);
  verifyBehaviorMicroWorldClaimBundle(input.fixedClaimBundle, input.key);
  const baseSeed = claimBundle.seedAuthority, fixedSeed = input.fixedClaimBundle.seedAuthority;
  const conservative = baseSeed.kind === "changed-source-conservative" && fixedSeed.kind === "changed-source-conservative" && baseSeed.patchSha256 === input.completePatchSha256 && fixedSeed.patchSha256 === input.completePatchSha256;
  const transition = baseSeed.kind === "source-transition" && fixedSeed.kind === "source-transition" && baseSeed.phase === "base" && fixedSeed.phase === "fixed"
    && baseSeed.receipt.patchSha256 === input.completePatchSha256 && canonical(baseSeed.receipt) === canonical(fixedSeed.receipt)
    && baseSeed.receipt.base.sourceKey === input.baseGraph.graphId && baseSeed.receipt.fixed.sourceKey === input.fixedGraph.graphId;
  if (!conservative && !transition) throw new Error("Owned Node world requires graph impact seeds derived conservatively from the exact complete patch.");
  if (!claimBundle.impact.certifiable || claimBundle.claim.provenance.kind !== "behavior-impact") throw new Error("Owned Node world requires a graph-bound, globally certifiable claim.");
  if (claimBundle.impact.universeClosure?.issuer !== ECMA_PURE_UNIVERSE_ISSUER) throw new Error("Owned Node world requires the trusted pure-ECMAScript universe authority.");
  if (!input.fixedClaimBundle.impact.certifiable || input.fixedClaimBundle.impact.universeClosure?.issuer !== ECMA_PURE_UNIVERSE_ISSUER) throw new Error("Owned Node world requires a separately closed fixed-source behavior universe.");
  if (claimBundle.boundaries.length !== 1 || claimBundle.boundaries[0]!.kind !== "observable") {
    throw new Error("Owned Node world can certify exactly one stateless product observable; widen for state, I/O, scheduling, transactions, messages, or multiple observables.");
  }
  if (claimBundle.claim.realWorldDependencies.length) throw new Error("Owned Node world cannot satisfy controlled or live-only dependencies.");
  const boundary = claimBundle.boundaries[0]!;
  const binding = boundary.observableBinding;
  if (!binding || binding.kind !== "owned-node-export" || boundary.contractId !== `contract:${binding.oracleSha256}`) throw new Error("Owned Node world requires an authenticated observable-to-export binding.");
  const allowedDimensions = new Set(["value", "shape", "presence", "cardinality", "error"]);
  if (claimBundle.claim.dimensions.some((dimension) => !allowedDimensions.has(dimension))) throw new Error("Owned Node world cannot certify identity, authority, timing, ordering, side effects, lifecycle, state, or failure from a normalized return/throw observation.");
  const graphRules = new Map(claimBundle.graph.rules.map((rule) => [rule.id, rule]));
  if (claimBundle.impact.impactedRuleIds.some((id) => { const rule = graphRules.get(id); return !rule || rule.certainty !== "exact" || rule.schedule.kind !== "sync" || rule.transactionId !== null || !["success", "error"].includes(rule.branch); })) throw new Error("Owned Node world requires exact synchronous non-transactional impacted rules.");
  const baseEntities = new Map(claimBundle.graph.entities.map((entity) => [entity.id, entity]));
  if (claimBundle.impact.entityImpacts.some(({ entityId, kind }) => ["request", "response", "message", "scheduler", "transaction"].includes(kind) || kind === "state" && baseEntities.get(entityId)?.lifetime !== "expression")) throw new Error("Owned Node world cannot certify persistent state, I/O, scheduled, message, or transactional impact.");
  const fixedRules = new Map(input.fixedClaimBundle.graph.rules.map((rule) => [rule.id, rule]));
  const fixedEntities = new Map(input.fixedClaimBundle.graph.entities.map((entity) => [entity.id, entity]));
  if (input.fixedClaimBundle.impact.impactedRuleIds.some((id) => { const rule = fixedRules.get(id); return !rule || rule.certainty !== "exact" || rule.schedule.kind !== "sync" || rule.transactionId !== null || !["success", "error"].includes(rule.branch); }) || input.fixedClaimBundle.impact.entityImpacts.some(({ entityId, kind }) => ["request", "response", "message", "scheduler", "transaction"].includes(kind) || kind === "state" && fixedEntities.get(entityId)?.lifetime !== "expression")) throw new Error("Owned Node world fixed graph is not a pure synchronous stateless boundary.");
  const fixedBoundary = input.fixedClaimBundle.boundaries.find(({ kind, contractId }) => kind === "observable" && contractId === boundary.contractId), fixedBinding = fixedBoundary?.observableBinding;
  if (!fixedBoundary || !fixedBinding || input.fixedClaimBundle.boundaries.length !== 1 || input.fixedClaimBundle.claim.description !== claimBundle.claim.description || canonical(input.fixedClaimBundle.claim.scope) !== canonical(claimBundle.claim.scope) || canonical(input.fixedClaimBundle.claim.dimensions) !== canonical(claimBundle.claim.dimensions) || input.fixedClaimBundle.claim.buggyObservationSha256 !== claimBundle.claim.buggyObservationSha256 || input.fixedClaimBundle.claim.fixedObservationSha256 !== claimBundle.claim.fixedObservationSha256) throw new Error("Owned Node world base and fixed graph claims do not describe the same scoped product contract.");
  const phases = ["before", "after", "counterfactual"] as const;
  const commands = phases.flatMap((phase) => input.commands[phase]);
  if (input.commands.before.length < 1 || input.commands.after.length < 2 || input.commands.counterfactual.length < 1) throw new Error("Owned Node world requires B0/F/B1 attempts of at least 1/2/1.");
  if (new Set(commands.map(({ id }) => id)).size !== commands.length) throw new Error("Owned Node world cannot reuse a command as an independent attempt.");
  const verified = new Map(commands.map((command) => [command.id, input.verifyHostAttempt(command)]));
  const semanticObligationIds = allObligations.filter((item) => allBindings.some((binding) => binding.obligationId === item.id && binding.mode === "semantic-execution")).map(({ id }) => id).sort();
  const receiptObligationIds = input.targetReceipts.map(({ obligationId }) => obligationId).sort();
  const receiptCommandIds = input.targetReceipts.map(({ commandId }) => commandId).sort();
  const targetCommandIds = input.targetCommands.map(({ id }) => id).sort();
  if (new Set(targetCommandIds).size !== targetCommandIds.length || new Set(receiptObligationIds).size !== receiptObligationIds.length || new Set(receiptCommandIds).size !== receiptCommandIds.length
    || canonical(receiptObligationIds) !== canonical(semanticObligationIds) || canonical(receiptCommandIds) !== canonical(targetCommandIds)) throw new Error("Owned Node world target proof requires an exact one-to-one obligation, receipt, and command set with no reuse or extras.");
  const orphan = orphanNerveProofObligations({ graph: input.baseGraph, fixedGraph: input.fixedGraph, ...(input.fixedProofPlan ? { fixedProofPlan: input.fixedProofPlan } : {}), patchSha256: input.completePatchSha256, obligations: frozen, bindings: input.bindings, commands: [...commands, ...input.targetCommands], authenticatedAfterCommandIds: [...input.commands.after.map(({ id }) => id), ...targetCommandIds], targetExecution: { receipts: input.targetReceipts, key: input.key }, finalTreeDigest: input.fixedTreeDigest });
  if (orphan.length) throw new Error(`Owned Node world has orphan Nerve obligations: ${orphan.join(", ")}.`);
  const provenance = new Map([...verified].map(([id, receipt]) => [id, receipt.provenance]));
  for (const [id, receipt] of verified) {
    const structural = validateOwnedNodeBoundaryReceipt(commands.find((command) => command.id === id)!);
    if (canonical(structural) !== canonical(receipt.provenance) || !receipt.sealedEgress || !/^[a-f0-9]{64}$/iu.test(receipt.isolationReceiptSha256) || !/^[a-f0-9]{64}$/iu.test(receipt.toolchainDigest) || !/^[a-f0-9]{64}$/iu.test(receipt.sourceSnapshotSha256) || !receipt.processIdentity.trim()) throw new Error("Owned Node world received an invalid host execution authority.");
    if (!receipt.effectiveExecutionSha256 || !receipt.auxiliaryWorkspaceSha256) throw new Error("Owned Node world requires a complete Effective Execution Closure for every attempt.");
  }
  if (new Set([...verified.values()].map(({ processIdentity }) => processIdentity)).size !== commands.length) throw new Error("Owned Node world requires a fresh isolated process for every proof attempt.");
  const auxiliaryRoots = unique([...verified.values()].map(({ auxiliaryWorkspaceSha256 }) => auxiliaryWorkspaceSha256!));
  if (auxiliaryRoots.length !== 1) throw new Error("Owned Node world detected dependency, build-output, loader, or other ignored-byte drift between proof phases.");
  const sourceRoots = Object.fromEntries(phases.map((phase) => [phase, unique(input.commands[phase].map((command) => verified.get(command.id)!.sourceSnapshotSha256))])) as Record<ExecutionPhase, string[]>;
  if (phases.some((phase) => sourceRoots[phase].length !== 1) || sourceRoots.before[0] !== sourceRoots.counterfactual[0] || sourceRoots.before[0] === sourceRoots.after[0]) throw new Error("Owned Node world source closures do not preserve exact base/fixed/counterfactual coordinates.");
  const first = provenance.get(input.commands.before[0]!.id)!;
  if ([...provenance.values()].some(item => item.valueEncoding !== first.valueEncoding)) throw new Error("Owned Node world changed its data observation encoding between proof phases; re-establish before evidence with the same observer.");
  if ([...provenance.values()].some(({ moduleMocksJson }) => moduleMocksJson !== undefined)) throw new Error("Owned Node world is stateless and cannot certify module-world state or dependency effects.");
  if (binding.boundaryPath !== first.boundaryPath || binding.exportName !== first.exportName || binding.observationReceiptSha256 !== first.receiptSha256 || claimBundle.claim.scope.kind !== "exact-fixture" || claimBundle.claim.scope.invocationSha256 !== first.invocationSha256) throw new Error("Owned Node world invocation does not match the exact graph observable and fixture scope.");
  const firstFixed = provenance.get(input.commands.after[0]!.id)!;
  if (fixedBinding.boundaryPath !== firstFixed.boundaryPath || fixedBinding.exportName !== firstFixed.exportName || fixedBinding.observationReceiptSha256 !== firstFixed.receiptSha256) throw new Error("Owned Node world fixed invocation does not match the separately analyzed fixed graph observable.");
  for (const item of provenance.values()) {
    if (item.boundaryPath !== first.boundaryPath || item.exportName !== first.exportName || item.argumentsJson !== first.argumentsJson || item.invocationSha256 !== first.invocationSha256) {
      throw new Error("Owned Node world changed its product boundary, export, or input between proof phases.");
    }
  }
  requirePhaseTree(input.commands.before, input.baseTreeDigest, "before");
  requirePhaseTree(input.commands.after, input.fixedTreeDigest, "after");
  requirePhaseTree(input.commands.counterfactual, input.baseTreeDigest, "counterfactual");
  const observations = Object.fromEntries(phases.map((phase) => [phase, unique(input.commands[phase].map((command) => provenance.get(command.id)!.observationSha256))])) as Record<ExecutionPhase, string[]>;
  if (phases.some((phase) => observations[phase].length !== 1)) throw new Error("Owned Node world observed nondeterministic product output within a proof phase.");
  if (observations.before[0] !== observations.counterfactual[0]) throw new Error("Owned Node world counterfactual did not restore the exact base observation.");
  if (observations.before[0] === observations.after[0]) throw new Error("Owned Node world did not observe a before/after symptom flip.");
  if (claimBundle.claim.buggyObservationSha256 !== observations.before[0] || claimBundle.claim.fixedObservationSha256 !== observations.after[0]) throw new Error("Owned Node world observations do not match the frozen graph-bound claim.");
  const baseSourceHashes = new Set(claimBundle.graph.entities.flatMap(({ evidence }) => evidence.filter(({ path }) => path === first.boundaryPath).map(({ sourceSha256 }) => sourceSha256)));
  if (baseSourceHashes.size !== 1 || !baseSourceHashes.has(first.boundarySha256)) throw new Error("Owned Node world base graph is not bound to the exact executed boundary bytes.");
  const fixedSourceHashes = new Set(input.fixedClaimBundle.graph.entities.flatMap(({ evidence }) => evidence.filter(({ path }) => path === firstFixed.boundaryPath).map(({ sourceSha256 }) => sourceSha256)));
  if (fixedSourceHashes.size !== 1 || !fixedSourceHashes.has(firstFixed.boundarySha256)) throw new Error("Owned Node world fixed graph is not bound to the exact executed boundary bytes.");
  if (behaviorGraphDigest(claimBundle.graph) !== claimBundle.impact.graphDigest || behaviorImpactCertificateDigest(claimBundle.impact) !== claimBundle.impactCertificateSha256) throw new Error("Owned Node world graph bundle changed after claim issuance.");
  const toolchainDigests = unique([...verified.values()].map(({ toolchainDigest }) => toolchainDigest));
  if (toolchainDigests.length !== 1) throw new Error("Owned Node world changed toolchain between proof attempts.");
  const toolchainDigest = toolchainDigests[0]!;

  const fidelity = "symbol" as const;
  const graphReceipts = { base: sha256(canonical(input.baseGraphReceipt)), fixed: sha256(canonical(input.fixedGraphReceipt)) };
  const obligationSetSha256 = sha256(canonical({ frozen, bindings: input.bindings, ...(input.fixedProofPlan ? { fixedProofPlan: input.fixedProofPlan } : {}) }));
  const targetExecutionSetSha256 = sha256(canonical({ receipts: [...input.targetReceipts].sort((a, b) => `${a.obligationId}:${a.commandId}`.localeCompare(`${b.obligationId}:${b.commandId}`)), commands: [...input.targetCommands].sort((a, b) => a.id.localeCompare(b.id)) }));
  const capability = kernel.capability({
    boundaryId: boundary.boundaryId, adapterId: "resolve-owned-node-world", adapterVersion: "1", fidelity,
    semanticBasis: "owned-executable-contract", dimensions: boundary.dimensions,
    evidenceSha256: sha256(canonical({
      graphDigest: claimBundle.impact.graphDigest, contractId: boundary.contractId, boundaryId: boundary.boundaryId,
      boundaryPath: first.boundaryPath, exportName: first.exportName, invocationSha256: first.invocationSha256,
      isolationReceipts: [...verified.values()].map(({ isolationReceiptSha256 }) => isolationReceiptSha256).sort(),
      effectiveExecutionClosures: [...verified.values()].map(({ effectiveExecutionSha256 }) => effectiveExecutionSha256).sort(), toolchainDigest,
      graphReceipts, obligationSetSha256, targetExecutionSetSha256,
    })),
  });
  const fixtureDigest = sha256(first.argumentsJson), seed = input.seed ?? "resolve-owned-node-world:deterministic",
    scheduleDigest = sha256("resolve-owned-node-world:synchronous:no-scheduler");
  const world = kernel.world({ fidelity, capabilityIds: [capability.capabilityId], fixtureDigest, seed, scheduleDigest, toolchainDigest, sealedEgress: true });
  const slice = kernel.slice({
    worldId: world.worldId, fidelity, includedBoundaryIds: [boundary.boundaryId], capabilityIds: [capability.capabilityId],
    parentSliceId: null, rootBasis: claimBundle.rootBasis.kind, rootBasisEvidenceSha256: claimBundle.rootBasis.evidenceSha256,
  });
  const noPatchDigest = sha256("resolve:no-patch");
  const executions = phases.map((phase): ExecutionReceipt => {
    const phaseCommands = input.commands[phase];
    const sourceDigest = phase === "after" ? input.fixedTreeDigest : input.baseTreeDigest;
    const patchDigest = phase === "after" ? input.completePatchSha256 : noPatchDigest;
    const samples = phaseCommands.map((command): ExecutionSample => {
      const owned = provenance.get(command.id)!;
      return {
        sampleId: sha256(canonical({ ownedReceiptSha256: owned.receiptSha256, isolationReceiptSha256: verified.get(command.id)!.isolationReceiptSha256, effectiveExecutionSha256: verified.get(command.id)!.effectiveExecutionSha256 })), attemptId: command.id, observationSha256: owned.observationSha256,
        stateSha256: sha256(canonical({ kind: "stateless-owned-export", boundaryId: boundary.boundaryId })),
        boundaryTranscriptSha256: sha256(canonical(normalizedBoundary(owned))),
        outsideSliceSha256: sha256(canonical({ kind: "sealed-static-source", treeDigest: command.treeAfter })),
      };
    });
    return kernel.execution({
      phase, claimId: claimBundle.claim.claimId, worldId: world.worldId, sliceId: slice.sliceId,
      sourceDigest, patchDigest, fixtureDigest, seed, scheduleDigest, toolchainDigest,
      observedBoundaryIds: [boundary.boundaryId], escapedBoundaryIds: [], samples,
    });
  });
  const repetitionPolicy = kernel.repetitionPolicy({
    basis: "closed-deterministic", coordinateSha256: microWorldRepetitionCoordinate(claimBundle.claim, world, slice),
    minimumSamples: { before: 1, after: 2, counterfactual: 1 }, resetEvidenceSha256: null,
  });
  const candidate: MicroWorldCandidate = { world, slice, capabilities: [capability], executions, repetitionPolicy, parentParity: null };
  const certificate = kernel.certify(claimBundle.claim, [candidate]);
  return {
    schemaVersion: 1, adapter: "resolve-owned-node-world@1", claimBundle, fixedClaimBundle: input.fixedClaimBundle,
    graphs: { base: structuredClone(input.baseGraph), fixed: structuredClone(input.fixedGraph), baseReceipt: input.baseGraphReceipt, fixedReceipt: input.fixedGraphReceipt },
    obligations: { frozen: structuredClone(frozen), bindings: structuredClone(input.bindings), ...(input.fixedProofPlan ? { fixedProofPlan: structuredClone(input.fixedProofPlan) } : {}), targetReceipts: structuredClone(input.targetReceipts), targetCommands: structuredClone(input.targetCommands) },
    patchSha256: input.completePatchSha256, assuranceScope: input.assuranceScope, candidate, certificate,
    commandBindings: Object.fromEntries(phases.map((phase) => [phase, input.commands[phase].map(({ id }) => id)])) as Record<ExecutionPhase, string[]>,
  };
}

export function verifyPersistedOwnedNodeWorldProof(proof: OwnedNodeWorldProof, key: Uint8Array, commands: readonly CommandEvidence[]): void {
  if (proof.schemaVersion !== 1 || proof.adapter !== "resolve-owned-node-world@1") throw new Error("Persisted MicroWorld proof has an unsupported adapter.");
  const byId = new Map(commands.map((command) => [command.id, command])), phases = ["before", "after", "counterfactual"] as const;
  const bound = Object.fromEntries(phases.map((phase) => [phase, proof.commandBindings[phase].map((id) => { const command = byId.get(id); if (!command) throw new Error(`Persisted MicroWorld proof cites missing command '${id}'.`); return command; })])) as Record<ExecutionPhase, CommandEvidence[]>;
  const executions = Object.fromEntries(proof.candidate.executions.map((item) => [item.phase, item])) as Record<ExecutionPhase, ExecutionReceipt>;
  for (const target of proof.obligations.targetCommands) { const command = byId.get(target.id); if (!command || canonical(command) !== canonical(target)) throw new Error("Persisted MicroWorld proof cites a missing or changed Nerve target command."); }
  const after = executions.after, before = executions.before;
  if (!after || !before) throw new Error("Persisted MicroWorld proof lacks source coordinates.");
  const rebuilt = proveOwnedNodeWorld({ kernel: new MicroWorldKernel(key), key, claimBundle: proof.claimBundle, fixedClaimBundle: proof.fixedClaimBundle, baseGraph: proof.graphs.base, fixedGraph: proof.graphs.fixed, baseGraphReceipt: proof.graphs.baseReceipt, fixedGraphReceipt: proof.graphs.fixedReceipt, obligations: proof.obligations.frozen, bindings: proof.obligations.bindings, ...(proof.obligations.fixedProofPlan ? { fixedProofPlan: proof.obligations.fixedProofPlan } : {}), targetReceipts: proof.obligations.targetReceipts, targetCommands: proof.obligations.targetCommands, assuranceScope: proof.assuranceScope, commands: bound, baseTreeDigest: before.sourceDigest, fixedTreeDigest: after.sourceDigest, completePatchSha256: proof.patchSha256, verifyHostAttempt: (command) => {
    const receipt = command.executionIsolation;
    if (!receipt) throw new Error("Persisted MicroWorld command lacks isolation authority.");
    // The receipt is authenticated by the same private proof ledger key.
    const structural = validateOwnedNodeBoundaryReceipt(command);
    const verified = verifyIsolation(command, key);
    if (canonical(structural) !== canonical(verified.provenance)) throw new Error("Persisted MicroWorld command provenance changed.");
    return verified;
  }, seed: proof.candidate.world.seed });
  if (canonical(rebuilt) !== canonical(proof)) throw new Error("Persisted MicroWorld proof does not reconstruct from its exact graph, commands, and source coordinates.");
  new MicroWorldKernel(key).verifyCertification(proof.claimBundle.claim, [proof.candidate], proof.certificate);
}

function assertClosedGraph(graph: NerveGraph, treeDigest: string, phase: string, assuranceScope: "global" | "bounded-cone"): void {
  if (!graph.certifiable || graph.uncertainties.some(({ blocking }) => blocking) || graph.sourceCoordinate.revision !== treeDigest) throw new Error(`Owned Node world requires an exact certifiable ${phase} causal graph.`);
  if (assuranceScope === "global" && graph.universe?.status !== "closed") throw new Error(`Owned Node world global assurance requires a closed ${phase} topology universe.`);
}

function requirePhaseTree(commands: CommandEvidence[], expected: string, phase: ExecutionPhase): void {
  if (!/^[a-f0-9]{40,64}$/iu.test(expected) || commands.some(({ treeBefore, treeAfter }) => treeBefore !== expected || treeAfter !== expected)) throw new Error(`Owned Node world '${phase}' commands do not match the exact source tree.`);
}
function normalizedBoundary(value: OwnedBoundaryProvenance): Omit<OwnedBoundaryProvenance, "receiptSha256" | "treeDigest" | "boundarySha256"> {
  const { receiptSha256: _receipt, treeDigest: _tree, boundarySha256: _bytes, ...semantic } = value;
  return semantic;
}
function unique(values: string[]): string[] { return [...new Set(values)]; }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)]));
  return value;
}
