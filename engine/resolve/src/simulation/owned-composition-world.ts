import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CommandEvidence, ReproductionOracle } from "../contracts.js";
import { loadCompositionEvidence } from "../evidence/composition-artifacts.js";
import { loadCompositionObservedRepetition } from "../evidence/composition-proof-attempts.js";
import { issueNerveCompositionExecutionReceipt, type NerveCompositionExecutionReceipt } from "../evidence/composition-proof-binding.js";
import { deriveNerveProofObligations, orphanNerveProofObligations, validateNerveProofPlan, validateNerveFixedProofPlan, type NerveFixedProofPlan } from "../runtime/coverage-obligations.js";
import { nerveCertificationFailure, nerveGraphDigest, verifyNerveGraphReceipt, type NerveGraph, type NerveGraphReceipt } from "../runtime/nerve-graph.js";
import { compileNerveWorldsClosure, type NerveWorldsClosure } from "../runtime/nerve-worlds-closure.js";
import type { NerveProofBinding } from "../runtime/types.js";
import { MicroWorldKernel, microWorldRepetitionCoordinate, type ExecutionPhase, type MicroWorldCandidate, type CertificationReceipt, type ClaimReceipt } from "./microworld.js";

export interface OwnedCompositionWorldInput {
  key: Uint8Array; evidenceRoot: string;
  graphs: { base: NerveGraph; fixed: NerveGraph; baseReceipt: NerveGraphReceipt; fixedReceipt: NerveGraphReceipt };
  commands: Record<ExecutionPhase, CommandEvidence[]>;
  allCommands: readonly CommandEvidence[];
  bindings: NerveProofBinding[];
  fixedProofPlan?: NerveFixedProofPlan | null;
  targetReceipts: NerveCompositionExecutionReceipt[];
  baseTreeDigest: string; fixedTreeDigest: string; patchSha256: string;
  buggyOracle: ReproductionOracle; fixedOracle: ReproductionOracle;
  assuranceScope: "global" | "bounded-cone";
}

export interface OwnedCompositionWorldProof {
  schemaVersion: 1;
  adapter: "resolve-owned-composition-world@1";
  graphs: OwnedCompositionWorldInput["graphs"];
  bindings: NerveProofBinding[];
  fixedProofPlan?: NerveFixedProofPlan | null;
  targetReceipts: NerveCompositionExecutionReceipt[];
  patchSha256: string;
  buggyOracle: ReproductionOracle; fixedOracle: ReproductionOracle;
  assuranceScope: OwnedCompositionWorldInput["assuranceScope"];
  worldsClosures: { base: NerveWorldsClosure; fixed: NerveWorldsClosure };
  commandBindings: Record<ExecutionPhase, string[]>;
  claim: ClaimReceipt;
  candidate: MicroWorldCandidate;
  certificate: CertificationReceipt;
}

/** The complete owned execution world, not a reduced slice or a provider
 * emulator. Reconstruct raw executions and target receipts before sealing a
 * strictly observational claim. Unsupported graph targets remain obligations. */
export async function proveOwnedCompositionWorld(input: OwnedCompositionWorldInput): Promise<OwnedCompositionWorldProof> {
  if (input.key.byteLength !== 32 || !/^[a-f0-9]{64}$/u.test(input.patchSha256)) throw new Error("Composition world requires the exact host key and complete patch identity.");
  const { base, fixed, baseReceipt, fixedReceipt } = input.graphs;
  for (const [graph, receipt, tree] of [[base, baseReceipt, input.baseTreeDigest], [fixed, fixedReceipt, input.fixedTreeDigest]] as const) {
    verifyNerveGraphReceipt(receipt, graph, input.key);
    const failure = nerveCertificationFailure(graph, input.assuranceScope);
    if (failure || graph.sourceCoordinate.revision !== tree) throw new Error(`Composition world has an open or stale graph: ${failure ?? "source mismatch"}.`);
  }
  const obligations = validateNerveProofPlan(base, deriveNerveProofObligations(base), input.bindings);
  const worldsClosures = {
    base: compileNerveWorldsClosure({ graph: base, receipt: baseReceipt, key: input.key, scope: input.assuranceScope }),
    fixed: compileNerveWorldsClosure({ graph: fixed, receipt: fixedReceipt, key: input.key, scope: input.assuranceScope }),
  };
  const introduced = validateNerveFixedProofPlan({ baseGraph: base, fixedGraph: fixed, patchSha256: input.patchSha256,
    ...(input.fixedProofPlan ? { plan: input.fixedProofPlan } : {}), key: input.key });
  const contexts = [...input.bindings.map(binding => ({ binding, graph: base, obligation: obligations.find(item => item.id === binding.obligationId)! })),
    ...(input.fixedProofPlan?.bindings ?? []).map(binding => ({ binding, graph: input.fixedProofPlan!.graph, obligation: introduced.find(item => item.id === binding.obligationId)! }))];
  const expectedIds = contexts.map(item => item.binding.obligationId).sort();
  if (!isDeepStrictEqual(input.targetReceipts.map(item => item.obligationId).sort(), expectedIds)) throw new Error("Composition world target receipts are missing, duplicated or unrelated.");
  const byId = new Map(input.allCommands.map(command => [command.id, command]));
  if (byId.size !== input.allCommands.length) throw new Error("Composition world command identities are duplicated.");
  const phaseCommands = (["before", "after", "counterfactual"] as const).flatMap(phase => input.commands[phase]);
  if (phaseCommands.some(command => !isDeepStrictEqual(byId.get(command.id), command))) throw new Error("Composition phase differs from its exact retained command.");
  const phaseIds = new Set(phaseCommands.map(command => command.id));
  const used = new Set<string>();
  for (const { binding, graph, obligation } of contexts) {
    if (binding.mode !== "composition-execution" || !obligation) throw new Error("Composition world needs a supported semantic carrier for every graph obligation; other source/state/resource targets remain unproven.");
    const receipt = input.targetReceipts.find(item => item.obligationId === obligation.id)!;
    const command = byId.get(receipt.commandId), template = byId.get(binding.templateCommandId);
    if (!command || !template || phaseIds.has(command.id) || used.has(command.id)) throw new Error("Composition target requires its own distinct retained replay, not a borrowed phase or target attempt.");
    const rebuilt = await issueNerveCompositionExecutionReceipt({ baseGraph: graph, fixedGraph: fixed, obligation, binding,
      template, command, evidenceDirectory: input.evidenceRoot, patchSha256: input.patchSha256, key: input.key });
    if (!isDeepStrictEqual(rebuilt, receipt)) throw new Error("Composition target receipt does not reconstruct from its full retained evidence.");
    used.add(command.id);
  }
  const orphans = orphanNerveProofObligations({ graph: base, fixedGraph: fixed, ...(input.fixedProofPlan ? { fixedProofPlan: input.fixedProofPlan } : {}),
    patchSha256: input.patchSha256, obligations, bindings: input.bindings, commands: [...input.allCommands], authenticatedAfterCommandIds: [...used],
    targetExecution: { receipts: [], key: input.key }, compositionExecutionReceipts: input.targetReceipts, finalTreeDigest: input.fixedTreeDigest });
  if (orphans.length) throw new Error(`Composition world has unproven graph obligations: ${orphans.join(", ")}.`);
  const repetition = await loadCompositionObservedRepetition({ evidenceDirectory: input.evidenceRoot, ...input.commands,
    baseTreeDigest: input.baseTreeDigest, fixedTreeDigest: input.fixedTreeDigest, buggyOracle: input.buggyOracle, fixedOracle: input.fixedOracle });
  const loaded = await Promise.all(phaseCommands.map(command => loadCompositionEvidence(command, input.evidenceRoot)));
  if (loaded.some(item => item.record.serviceLifecycle === undefined)) throw new Error("Composition world requires authenticated final service lifecycle and network evidence in every phase; historical readiness is insufficient.");
  if (loaded.some(item => item.record.preparation.executionTree.inventoryMode !== "complete-tree")) throw new Error("Composition complete-world proof requires a complete execution-tree inventory; reduced input needs separate parity admission.");
  const first = loaded[0]!, kernel = new MicroWorldKernel(input.key);
  const dimensions = ["value", "state"] as const;
  const boundaryIds = first.plan.steps.map(step => `composition-step:${step.id}`);
  const claim = kernel.claim({ description: input.fixedOracle.semantic!.contract.statement,
    scope: { kind: "exact-fixture", invocationSha256: first.planSha256 },
    provenance: { kind: "causal-composition", baseGraphDigest: nerveGraphDigest(base), fixedGraphDigest: nerveGraphDigest(fixed),
      baseGraphReceiptSha256: hash(baseReceipt), fixedGraphReceiptSha256: hash(fixedReceipt), obligationSetSha256: hash({ obligations, introduced, bindings: input.bindings, fixedProofPlan: input.fixedProofPlan ?? null, receipts: input.targetReceipts }),
      worldsBaseClosureSha256: worldsClosures.base.digest, worldsFixedClosureSha256: worldsClosures.fixed.digest,
      phaseReplaySha256: repetition.resetEvidenceSha256 },
    fidelityFloor: "composition", dimensions: [...dimensions], boundaryRequirements: boundaryIds.map(boundaryId => ({ boundaryId, dimensions: [...dimensions] })),
    realWorldDependencies: [], buggyObservationSha256: hash(input.commands.before[0]!.stdout), fixedObservationSha256: hash(input.commands.after[0]!.stdout) });
  // One capability per actual boundary, all grounded in the same full execution
  // evidence, without pretending each step has its own independent emulator.
  const capabilities = boundaryIds.map(boundaryId => kernel.capability({ boundaryId, adapterId: "resolve-owned-composition-world", adapterVersion: "1",
    fidelity: "composition", semanticBasis: "owned-executable-contract", dimensions: [...dimensions], evidenceSha256: hash(repetition) }));
  const world = kernel.world({ fidelity: "composition", capabilityIds: capabilities.map(item => item.capabilityId), fixtureDigest: first.planSha256,
    seed: "observed-uncontrolled-clock-and-randomness", scheduleDigest: hash({ kind: "declared-step-order-not-os-schedule", plan: first.planSha256 }),
    toolchainDigest: hash({ image: first.record.applicationImage, engine: first.record.engineBuildDigest, recipe: first.record.recipeSha256, auxiliary: first.record.preparation.executionTree.auxiliarySha256 }), sealedEgress: true });
  const slice = kernel.slice({ worldId: world.worldId, fidelity: "composition", includedBoundaryIds: boundaryIds, capabilityIds: world.capabilityIds,
    parentSliceId: null, rootBasis: "complete-world", rootBasisEvidenceSha256: hash(loaded.map(item => ({ preparation: item.record.preparation, lifecycle: item.record.serviceLifecycle }))) });
  let index = 0;
  const executions = (["before", "after", "counterfactual"] as const).map(phase => kernel.execution({
    phase, claimId: claim.claimId, worldId: world.worldId, sliceId: slice.sliceId, sourceDigest: phase === "after" ? input.fixedTreeDigest : input.baseTreeDigest,
    patchDigest: phase === "after" ? input.patchSha256 : hash("no-candidate-patch"), fixtureDigest: world.fixtureDigest, seed: world.seed, scheduleDigest: world.scheduleDigest,
    toolchainDigest: world.toolchainDigest, observedBoundaryIds: boundaryIds, escapedBoundaryIds: [],
    samples: input.commands[phase].map(command => { const item = loaded[index++]!; return { sampleId: command.id, attemptId: command.id,
      observationSha256: hash(command.stdout), stateSha256: hash(item.record.observations), boundaryTranscriptSha256: command.compositionProvenance!.recordSha256,
      outsideSliceSha256: hash("complete-owned-world-no-reduction-claim") }; }),
  }));
  const repetitionPolicy = kernel.repetitionPolicy({ basis: "fresh-owner-observed", coordinateSha256: microWorldRepetitionCoordinate(claim, world, slice),
    minimumSamples: { before: 1, after: 2, counterfactual: 1 }, resetEvidenceSha256: repetition.resetEvidenceSha256, observedReplay: repetition.observedReplay });
  const candidate: MicroWorldCandidate = { world, slice, capabilities, executions, repetitionPolicy, parentParity: null };
  return { schemaVersion: 1, adapter: "resolve-owned-composition-world@1", graphs: structuredClone(input.graphs), worldsClosures: structuredClone(worldsClosures), bindings: structuredClone(input.bindings),
    ...(input.fixedProofPlan ? { fixedProofPlan: structuredClone(input.fixedProofPlan) } : {}), targetReceipts: structuredClone(input.targetReceipts),
    patchSha256: input.patchSha256, buggyOracle: structuredClone(input.buggyOracle), fixedOracle: structuredClone(input.fixedOracle), assuranceScope: input.assuranceScope,
    commandBindings: { before: input.commands.before.map(item => item.id), after: input.commands.after.map(item => item.id), counterfactual: input.commands.counterfactual.map(item => item.id) },
    claim, candidate, certificate: kernel.certify(claim, [candidate]) };
}

export async function verifyPersistedOwnedCompositionWorldProof(proof: OwnedCompositionWorldProof, key: Uint8Array, commands: readonly CommandEvidence[], evidenceRoot: string): Promise<void> {
  if (proof.adapter !== "resolve-owned-composition-world@1" || proof.schemaVersion !== 1) throw new Error("Unsupported persisted composition world proof.");
  const get = (id: string) => { const command = commands.find(command => command.id === id); if (!command) throw new Error(`Missing composition command '${id}'.`); return command; };
  const phases = { before: proof.commandBindings.before.map(get), after: proof.commandBindings.after.map(get), counterfactual: proof.commandBindings.counterfactual.map(get) };
  const rebuilt = await proveOwnedCompositionWorld({ key, evidenceRoot, graphs: proof.graphs, commands: phases, allCommands: commands,
    bindings: proof.bindings, ...(proof.fixedProofPlan ? { fixedProofPlan: proof.fixedProofPlan } : {}), targetReceipts: proof.targetReceipts,
    baseTreeDigest: phases.before[0]?.treeBefore ?? "", fixedTreeDigest: phases.after[0]?.treeBefore ?? "", patchSha256: proof.patchSha256,
    buggyOracle: proof.buggyOracle, fixedOracle: proof.fixedOracle, assuranceScope: proof.assuranceScope });
  if (!isDeepStrictEqual(rebuilt, proof)) throw new Error("Persisted composition proof differs from independently reconstructed evidence.");
}

function hash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))) : item);
  return createHash("sha256").update(canonical).digest("hex");
}
