import { verifyCommandTemporalObservation, type VerifyCommandTemporalControl, type VerifiedTemporalControlObservation } from "./temporal-control-observation.js";
import { createHash } from "node:crypto";
import type { CommandEvidence, OwnedBoundaryProvenance } from "../contracts.js";
import { validateOwnedNodeBoundaryReceipt } from "../evidence/boundary.js";
import { verifyNodeExecutionIsolationReceipt as verifyIsolation } from "../evidence/execution-isolation.js";
import { orphanNerveProofObligations, validateNerveProofPlan, validateNerveFixedProofPlan, type NerveFixedProofPlan, type NerveProofObligation, type NerveTargetExecutionReceipt } from "../runtime/coverage-obligations.js";
import { nerveGraphDigest, verifyNerveGraphReceipt, type NerveGraph, type NerveGraphReceipt } from "../runtime/nerve-graph.js";
import { compileNerveWorldsClosure, type NerveWorldsClosure } from "../runtime/nerve-worlds-closure.js";
import type { NerveProofBinding } from "../runtime/types.js";
import { parseInvocationPlan, type InvocationPlan, type MockNode } from "./module-world.js";
import {
  MicroWorldKernel,
  microWorldRepetitionCoordinate,
  type CertificationReceipt,
  type ExecutionPhase,
  type ExecutionReceipt,
  type ExecutionSample,
  type MicroWorldCandidate,
  type MicroWorldDimension,
} from "./microworld.js";
import type { VerifiedOwnedBoundaryAttempt } from "./owned-node-world.js";

export interface OwnedScenarioWorldProof {
  schemaVersion: 1;
  adapter: "resolve-owned-node-scenario-world@1";
  graphs: { base: NerveGraph; fixed: NerveGraph; baseReceipt: NerveGraphReceipt; fixedReceipt: NerveGraphReceipt };
  worldsClosures: { base: NerveWorldsClosure; fixed: NerveWorldsClosure };
  claim: ReturnType<MicroWorldKernel["claim"]>;
  candidate: MicroWorldCandidate;
  certificate: CertificationReceipt;
  commandBindings: Record<ExecutionPhase, string[]>;
  temporalBindings: Record<string, VerifiedTemporalControlObservation>;
  fixture: { planSha256: string; moduleWorldSha256: string | null; closureSha256: string; obligationSetSha256: string };
  obligations: { frozen: NerveProofObligation[]; bindings: NerveProofBinding[]; fixedProofPlan?: NerveFixedProofPlan | null; targetReceipts: NerveTargetExecutionReceipt[]; targetCommands: CommandEvidence[] };
  assuranceScope: "global" | "bounded-cone";
}

export interface OwnedScenarioWorldInput {
  kernel: MicroWorldKernel;
  baseGraph: NerveGraph;
  fixedGraph: NerveGraph;
  baseGraphReceipt: NerveGraphReceipt;
  fixedGraphReceipt: NerveGraphReceipt;
  commands: Record<ExecutionPhase, CommandEvidence[]>;
  baseTreeDigest: string;
  fixedTreeDigest: string;
  completePatchSha256: string;
  description: string;
  verifyHostAttempt: (command: CommandEvidence) => VerifiedOwnedBoundaryAttempt;
  verifyTemporalControl: VerifyCommandTemporalControl;
  graphKey: Uint8Array;
  obligations: NerveProofObligation[];
  bindings: NerveProofBinding[]; fixedProofPlan?: NerveFixedProofPlan | null;
  targetReceipts: NerveTargetExecutionReceipt[];
  targetCommands: CommandEvidence[];
  assuranceScope: "global" | "bounded-cone";
  seed?: string;
}

/**
 * Certify a code-free, multi-step Node lifecycle scenario. Unlike the older
 * pure-function adapter, this proof treats retained instances, controlled
 * state cells, async calls, failure/retry order, and disposal as first-class
 * transcript facts. It still fails closed unless both source graphs are closed
 * and every attempt has an authenticated fresh-process execution closure.
 */
export function proveOwnedScenarioWorld(input: OwnedScenarioWorldInput): OwnedScenarioWorldProof {
  assertClosedGraph(input.baseGraph, "base", input.assuranceScope); assertClosedGraph(input.fixedGraph, "fixed", input.assuranceScope);
  verifyNerveGraphReceipt(input.baseGraphReceipt, input.baseGraph, input.graphKey);
  verifyNerveGraphReceipt(input.fixedGraphReceipt, input.fixedGraph, input.graphKey);
  assertGraphCoordinate(input.baseGraph, input.baseTreeDigest, "base"); assertGraphCoordinate(input.fixedGraph, input.fixedTreeDigest, "fixed");
  const baseGraphDigest = nerveGraphDigest(input.baseGraph), fixedGraphDigest = nerveGraphDigest(input.fixedGraph);
  const worldsClosures = {
    base: compileNerveWorldsClosure({ graph: input.baseGraph, receipt: input.baseGraphReceipt, key: input.graphKey, scope: input.assuranceScope }),
    fixed: compileNerveWorldsClosure({ graph: input.fixedGraph, receipt: input.fixedGraphReceipt, key: input.graphKey, scope: input.assuranceScope }),
  };
  if (baseGraphDigest === fixedGraphDigest) throw new Error("Scenario world requires independently changed base and fixed causal graphs.");
  if (!input.description.trim()) throw new Error("Scenario world requires a frozen human-readable invariant.");
  const frozen = validateNerveProofPlan(input.baseGraph, input.obligations, input.bindings);
  const additions = validateNerveFixedProofPlan({ baseGraph: input.baseGraph, fixedGraph: input.fixedGraph, patchSha256: input.completePatchSha256, ...(input.fixedProofPlan ? { plan: input.fixedProofPlan } : {}), key: input.graphKey });
  const allObligations = [...frozen, ...additions], allBindings = [...input.bindings, ...(input.fixedProofPlan?.bindings ?? [])];
  const semanticObligationIds = allObligations.filter((item) => allBindings.some((binding) => binding.obligationId === item.id && binding.mode === "semantic-execution")).map(({ id }) => id).sort();
  const receiptObligationIds = input.targetReceipts.map(({ obligationId }) => obligationId).sort();
  const receiptCommandIds = input.targetReceipts.map(({ commandId }) => commandId).sort();
  const targetCommandIds = input.targetCommands.map(({ id }) => id).sort();
  if (new Set(targetCommandIds).size !== targetCommandIds.length || new Set(receiptObligationIds).size !== receiptObligationIds.length || new Set(receiptCommandIds).size !== receiptCommandIds.length
    || canonical(receiptObligationIds) !== canonical(semanticObligationIds) || canonical(receiptCommandIds) !== canonical(targetCommandIds)) throw new Error("Scenario world target proof requires an exact one-to-one obligation, receipt, and command set with no reuse or extras.");
  const orphan = orphanNerveProofObligations({ graph: input.baseGraph, fixedGraph: input.fixedGraph, ...(input.fixedProofPlan ? { fixedProofPlan: input.fixedProofPlan } : {}), patchSha256: input.completePatchSha256, obligations: frozen, bindings: input.bindings, commands: [...Object.values(input.commands).flat(), ...input.targetCommands], authenticatedAfterCommandIds: [...input.commands.after.map(({ id }) => id), ...targetCommandIds], targetExecution: { receipts: input.targetReceipts, key: input.graphKey }, finalTreeDigest: input.fixedTreeDigest });
  if (orphan.length) throw new Error(`Scenario world has orphan Nerve obligations: ${orphan.join(", ")}.`);

  const phases = ["before", "after", "counterfactual"] as const;
  if (input.commands.before.length < 1 || input.commands.after.length < 2 || input.commands.counterfactual.length < 1) throw new Error("Scenario world requires B0/F/F/B1 attempts of at least 1/2/1.");
  const allCommands = phases.flatMap((phase) => input.commands[phase]);
  if (new Set(allCommands.map(({ id }) => id)).size !== allCommands.length) throw new Error("Scenario world cannot reuse a command as an independent attempt.");
  const attempts = new Map(allCommands.map((command) => [command.id, input.verifyHostAttempt(command)]));
  const provenance = new Map([...attempts].map(([id, attempt]) => [id, attempt.provenance]));
  for (const command of allCommands) {
    const structural = validateOwnedNodeBoundaryReceipt(command), attempt = attempts.get(command.id)!;
    if (structural.adapterVersion !== 5 || structural.exportName !== "$scenario") throw new Error("Scenario world accepts only host-owned lifecycle scenario receipts.");
    if (canonical(structural) !== canonical(attempt.provenance) || !attempt.sealedEgress || !attempt.effectiveExecutionSha256 || !attempt.auxiliaryWorkspaceSha256 || !hex(attempt.isolationReceiptSha256) || !hex(attempt.toolchainDigest) || !hex(attempt.sourceSnapshotSha256) || !attempt.processIdentity.trim()) throw new Error("Scenario world received an invalid host execution authority.");
  }
  if (new Set([...attempts.values()].map(({ processIdentity }) => processIdentity)).size !== allCommands.length) throw new Error("Scenario world requires a fresh isolated process for every proof attempt.");
  const first = provenance.get(input.commands.before[0]!.id)!, firstFixed = provenance.get(input.commands.after[0]!.id)!;
  const parsed = parseInvocationPlan(JSON.parse(first.argumentsJson));
  if (parsed.plan.schemaVersion !== 2 || parsed.canonicalJson !== first.argumentsJson) throw new Error("Scenario certification requires a canonical fail-closed InvocationPlan v2.");
  const coordinates = [...provenance.values()];
  if (coordinates.some(item => item.valueEncoding !== first.valueEncoding)) throw new Error("Scenario world changed its data observation encoding between proof phases; re-establish before evidence with the same observer.");
  if (coordinates.some((item) => item.boundaryPath !== first.boundaryPath || item.exportName !== "$scenario" || item.argumentsJson !== first.argumentsJson || item.moduleMocksJson !== first.moduleMocksJson)) throw new Error("Scenario world changed its boundary, plan, or controlled dependency world between phases.");
  if (coordinates.some(({ moduleClosure }) => Boolean(moduleClosure) !== Boolean(first.moduleClosure))) throw new Error("Scenario world changed between a sparse module closure and a complete source snapshot.");
  // The selected entry may be unchanged while a real transitive dependency is
  // fixed. Require phase-consistent entry bytes here; the complete authenticated
  // source snapshots below establish the actual base/fixed/base reversal.
  if (input.commands.before.concat(input.commands.counterfactual).some((command) => provenance.get(command.id)!.boundarySha256 !== first.boundarySha256) || input.commands.after.some((command) => provenance.get(command.id)!.boundarySha256 !== firstFixed.boundarySha256)) throw new Error("Scenario world source bytes do not preserve phase-consistent entrypoints.");
  requirePhaseTree(input.commands.before, input.baseTreeDigest, "before"); requirePhaseTree(input.commands.after, input.fixedTreeDigest, "after"); requirePhaseTree(input.commands.counterfactual, input.baseTreeDigest, "counterfactual");
  const sourceRoots = Object.fromEntries(phases.map((phase) => [phase, unique(input.commands[phase].map((command) => attempts.get(command.id)!.sourceSnapshotSha256))])) as Record<ExecutionPhase, string[]>;
  if (phases.some((phase) => sourceRoots[phase].length !== 1) || sourceRoots.before[0] !== sourceRoots.counterfactual[0] || sourceRoots.before[0] === sourceRoots.after[0]) throw new Error("Scenario world source closures do not preserve exact base/fixed/counterfactual coordinates.");
  const auxiliaryRoots = unique([...attempts.values()].map(({ auxiliaryWorkspaceSha256 }) => auxiliaryWorkspaceSha256!));
  const toolchains = unique([...attempts.values()].map(({ toolchainDigest }) => toolchainDigest));
  if (auxiliaryRoots.length !== 1 || toolchains.length !== 1) throw new Error("Scenario world detected dependency, loader, build-output, or toolchain drift.");
  if (first.moduleClosure && firstFixed.moduleClosure) assertScenarioClosure(input, first, firstFixed);

  const temporalBindings = Object.fromEntries(allCommands.map(command => [command.id, verifyCommandTemporalObservation(command, input.verifyTemporalControl)]));
  if (unique(Object.values(temporalBindings).map(value => value.controlsDigest)).length !== 1 || unique(Object.values(temporalBindings).map(value => value.runnerDigest)).length !== 1) throw new Error("Scenario world changed its exact controlled outcomes or enforcement runner between phases.");
  const observations = new Map(allCommands.map((command) => [command.id, scenarioObservation(command)]));
  const phaseObservationDigests = Object.fromEntries(phases.map((phase) => [phase, unique(input.commands[phase].map((command) => provenance.get(command.id)!.observationSha256))])) as Record<ExecutionPhase, string[]>;
  if (phases.some((phase) => phaseObservationDigests[phase].length !== 1) || phaseObservationDigests.before[0] !== phaseObservationDigests.counterfactual[0] || phaseObservationDigests.before[0] === phaseObservationDigests.after[0]) throw new Error("Scenario world does not prove deterministic buggy/fixed/buggy observations.");

  const planSha256 = sha256(first.argumentsJson), moduleWorldSha256 = first.moduleMocksJson ? sha256(first.moduleMocksJson) : null;
  const closureSha256 = first.moduleClosure?.sha256 ?? sourceRoots.before[0]!;
  const obligations = scenarioObligations(parsed.plan, first, observations.get(input.commands.before[0]!.id)!);
  const obligationSetSha256 = sha256(canonical(input.fixedProofPlan ? { scenario: obligations, fixedProofPlan: input.fixedProofPlan } : obligations));
  const baseReceiptSha256 = sha256(canonical(input.baseGraphReceipt)), fixedReceiptSha256 = sha256(canonical(input.fixedGraphReceipt));
  const dimensions = scenarioDimensions(parsed.plan, first.moduleMocksJson);
  const boundaryId = `scenario:${sha256(`${first.boundaryPath}\0${first.exportName}`).slice(0, 24)}`;
  const claim = input.kernel.claim({
    description: input.description, scope: { kind: "exact-fixture", invocationSha256: first.invocationSha256 },
    provenance: { kind: "causal-scenario", baseGraphDigest, fixedGraphDigest, baseGraphReceiptSha256: baseReceiptSha256, fixedGraphReceiptSha256: fixedReceiptSha256, obligationSetSha256, worldsBaseClosureSha256: worldsClosures.base.digest, worldsFixedClosureSha256: worldsClosures.fixed.digest },
    fidelityFloor: "module", dimensions, boundaryRequirements: [{ boundaryId, dimensions }], realWorldDependencies: [],
    buggyObservationSha256: phaseObservationDigests.before[0]!, fixedObservationSha256: phaseObservationDigests.after[0]!,
  });
  const fidelity = "module" as const;
  const capability = input.kernel.capability({ boundaryId, adapterId: "resolve-owned-node-scenario-world", adapterVersion: "1", fidelity, semanticBasis: "owned-executable-contract", dimensions, evidenceSha256: sha256(canonical({ planSha256, moduleWorldSha256, closureSha256, obligations, graphReceipts: [baseReceiptSha256, fixedReceiptSha256] })) });
  const fixtureDigest = sha256(canonical({ planSha256, moduleWorldSha256 }));
  const scheduleDigest = sha256(canonical({ kind: "invocation-plan-v2", clock: parsed.plan.clock, steps: parsed.plan.steps.map((step) => ({ id: step.id, op: step.op, ...(step.op === "advance-time" ? { milliseconds: step.milliseconds } : {}), ...(step.op === "parallel" ? { schedule: step.schedule, lanes: step.lanes.map(({ id, op }) => ({ id, op })) } : {}) })) }));
  const seed = input.seed ?? "resolve-owned-scenario-world:deterministic";
  const world = input.kernel.world({ fidelity, capabilityIds: [capability.capabilityId], fixtureDigest, seed, scheduleDigest, toolchainDigest: toolchains[0]!, sealedEgress: true });
  const completeWorldEvidence = sha256(canonical({ baseGraphReceiptSha256: baseReceiptSha256, fixedGraphReceiptSha256: fixedReceiptSha256, closureSha256, obligationSetSha256 }));
  const slice = input.kernel.slice({ worldId: world.worldId, fidelity, includedBoundaryIds: [boundaryId], capabilityIds: [capability.capabilityId], parentSliceId: null, rootBasis: "complete-world", rootBasisEvidenceSha256: completeWorldEvidence });
  const noPatchDigest = sha256("resolve:no-patch");
  const executions = phases.map((phase): ExecutionReceipt => {
    const commands = input.commands[phase];
    const samples = commands.map((command): ExecutionSample => {
      const owned = provenance.get(command.id)!, observation = observations.get(command.id)!, attempt = attempts.get(command.id)!;
      return {
        sampleId: sha256(canonical({ owned: owned.receiptSha256, isolation: attempt.isolationReceiptSha256, execution: attempt.effectiveExecutionSha256 })), attemptId: command.id,
        observationSha256: owned.observationSha256,
        stateSha256: sha256(canonical({ transitions: observation.mockCalls.flatMap((call) => call.stateTransition ? [call.stateTransition] : []), lifecycle: observation.value.steps.map(({ id, op, outcome }) => ({ id, op, outcome })) })),
        boundaryTranscriptSha256: sha256(canonical({ steps: observation.value.steps, mockCalls: observation.mockCalls, controlTrace: observation.value.controlTrace })),
        outsideSliceSha256: sha256(canonical({ auxiliaryWorkspaceSha256: attempt.auxiliaryWorkspaceSha256, sealedEgress: attempt.sealedEgress })),
      };
    });
    return input.kernel.execution({ phase, claimId: claim.claimId, worldId: world.worldId, sliceId: slice.sliceId, sourceDigest: phase === "after" ? input.fixedTreeDigest : input.baseTreeDigest, patchDigest: phase === "after" ? input.completePatchSha256 : noPatchDigest, fixtureDigest, seed, scheduleDigest, toolchainDigest: toolchains[0]!, observedBoundaryIds: [boundaryId], escapedBoundaryIds: [], samples });
  });
  const repetitionPolicy = input.kernel.repetitionPolicy({ basis: "closed-deterministic", coordinateSha256: microWorldRepetitionCoordinate(claim, world, slice), minimumSamples: { before: 1, after: 2, counterfactual: 1 }, resetEvidenceSha256: null });
  const candidate: MicroWorldCandidate = { world, slice, capabilities: [capability], executions, repetitionPolicy, parentParity: null };
  const certificate = input.kernel.certify(claim, [candidate]);
  return { schemaVersion: 1, adapter: "resolve-owned-node-scenario-world@1", graphs: { base: structuredClone(input.baseGraph), fixed: structuredClone(input.fixedGraph), baseReceipt: input.baseGraphReceipt, fixedReceipt: input.fixedGraphReceipt }, worldsClosures: structuredClone(worldsClosures), claim, candidate, certificate, temporalBindings, commandBindings: Object.fromEntries(phases.map((phase) => [phase, input.commands[phase].map(({ id }) => id)])) as Record<ExecutionPhase, string[]>, fixture: { planSha256, moduleWorldSha256, closureSha256, obligationSetSha256 }, obligations: { frozen: structuredClone(frozen), bindings: structuredClone(input.bindings), ...(input.fixedProofPlan ? { fixedProofPlan: structuredClone(input.fixedProofPlan) } : {}), targetReceipts: structuredClone(input.targetReceipts), targetCommands: structuredClone(input.targetCommands) }, assuranceScope: input.assuranceScope };
}

function assertGraphCoordinate(graph: NerveGraph, treeDigest: string, phase: string): void {
  const coordinate = graph.sourceCoordinate;
  if (!coordinate || coordinate.revision !== treeDigest || ![coordinate.inventorySha256, coordinate.analysisContextSha256].every((value) => /^[a-f0-9]{64}$/iu.test(value))) throw new Error(`Scenario world ${phase} graph is bound to a different source or analysis coordinate.`);
}

export function verifyPersistedOwnedScenarioWorldProof(proof: OwnedScenarioWorldProof, key: Uint8Array, commands: readonly CommandEvidence[], verifyTemporalControl?: VerifyCommandTemporalControl): void {
  if (proof.schemaVersion !== 1 || proof.adapter !== "resolve-owned-node-scenario-world@1") throw new Error("Persisted scenario proof has an unsupported adapter.");
  if (!verifyTemporalControl) throw new Error("Persisted scenario proof requires authenticated retained temporal evidence verification.");
  const byId = new Map(commands.map((command) => [command.id, command])), phases = ["before", "after", "counterfactual"] as const;
  const bound = Object.fromEntries(phases.map((phase) => [phase, proof.commandBindings[phase].map((id) => { const command = byId.get(id); if (!command) throw new Error(`Persisted scenario proof cites missing command '${id}'.`); return command; })])) as Record<ExecutionPhase, CommandEvidence[]>;
  const executions = Object.fromEntries(proof.candidate.executions.map((item) => [item.phase, item])) as Record<ExecutionPhase, ExecutionReceipt>;
  const rebuilt = proveOwnedScenarioWorld({ kernel: new MicroWorldKernel(key), baseGraph: proof.graphs.base, fixedGraph: proof.graphs.fixed, baseGraphReceipt: proof.graphs.baseReceipt, fixedGraphReceipt: proof.graphs.fixedReceipt, commands: bound, verifyTemporalControl, baseTreeDigest: executions.before!.sourceDigest, fixedTreeDigest: executions.after!.sourceDigest, completePatchSha256: executions.after!.patchDigest, description: proof.claim.description, verifyHostAttempt: (command) => { const receipt = command.executionIsolation; if (!receipt) throw new Error("Persisted scenario command lacks isolation authority."); const structural = validateOwnedNodeBoundaryReceipt(command), verified = verifyIsolation(command, key); if (canonical(structural) !== canonical(verified.provenance)) throw new Error("Persisted scenario provenance changed."); return verified; }, graphKey: key, obligations: proof.obligations.frozen, bindings: proof.obligations.bindings, ...(proof.obligations.fixedProofPlan ? { fixedProofPlan: proof.obligations.fixedProofPlan } : {}), targetReceipts: proof.obligations.targetReceipts, targetCommands: proof.obligations.targetCommands, assuranceScope: proof.assuranceScope, seed: proof.candidate.world.seed });
  if (canonical(rebuilt) !== canonical(proof)) throw new Error("Persisted scenario proof does not reconstruct from its exact graph, commands, fixture, and source coordinates.");
  new MicroWorldKernel(key).verifyCertification(proof.claim, [proof.candidate], proof.certificate);
}

interface ScenarioObservation { outcome: "returned"; value: { schemaVersion: 2; satisfied: true; steps: Array<{ id: string; op: string; outcome: string; expectationMatched?: boolean }>; controlTrace: unknown[] }; mockCalls: Array<{ path: string; stateTransition?: unknown }> }
function scenarioObservation(command: CommandEvidence): ScenarioObservation {
  const value = JSON.parse(command.stdout) as ScenarioObservation;
  if (value.outcome !== "returned" || value.value?.schemaVersion !== 2 || value.value.satisfied !== true || !Array.isArray(value.value.steps) || value.value.steps.some((step) => step.expectationMatched !== true) || !Array.isArray(value.value.controlTrace) || !Array.isArray(value.mockCalls)) throw new Error("Scenario world received a failed, unchecked, or malformed InvocationPlan observation.");
  return value;
}
function scenarioObligations(plan: InvocationPlan, provenance: OwnedBoundaryProvenance, observation: ScenarioObservation): object {
  return { boundaryPath: provenance.boundaryPath, closureSha256: provenance.moduleClosure?.sha256 ?? null, steps: plan.steps.map(({ id, op, expect }) => ({ id, op, expect })), observedPorts: unique(observation.mockCalls.map(({ path }) => path)).sort(), requiredOutcomes: observation.value.steps.map(({ id, op, outcome }) => ({ id, op, outcome })) };
}
function scenarioDimensions(plan: InvocationPlan, moduleMocksJson: string | undefined): MicroWorldDimension[] {
  const values = new Set<MicroWorldDimension>(["value", "shape", "error", "lifecycle", "timing"]);
  if (plan.steps.length > 1) { values.add("ordering"); values.add("state"); }
  const inspect = (node: MockNode): void => {
    if (node.kind === "array") for (const child of node.items) inspect(child);
    if (node.kind === "object") for (const child of Object.values(node.properties)) inspect(child);
    if (node.kind === "function") {
      if (node.mode === "async") { values.add("timing"); values.add("ordering"); }
      if (node.outcomes.some(({ kind }) => kind === "throw")) values.add("failure");
      for (const outcome of node.outcomes) {
        if (outcome.kind === "return-node") inspect(outcome.node);
        if (outcome.kind === "invoke-argument") for (const argument of outcome.arguments) inspect(argument);
      }
      values.add("side-effect");
    }
    if (node.kind === "stateful-function") { values.add("state"); values.add("ordering"); values.add("side-effect"); if (node.mode === "async") values.add("timing"); }
  };
  if (moduleMocksJson) {
    const raw = JSON.parse(moduleMocksJson) as { modules?: Array<{ exports?: Record<string, MockNode> }> };
    for (const module of raw.modules ?? []) for (const node of Object.values(module.exports ?? {})) inspect(node);
  }
  return [...values].sort((a, b) => dimensionOrder.indexOf(a) - dimensionOrder.indexOf(b));
}
function assertScenarioClosure(input: OwnedScenarioWorldInput, base: OwnedBoundaryProvenance, fixed: OwnedBoundaryProvenance): void {
  if (input.assuranceScope === "global") {
    assertClosureInsideGraph(base, input.baseGraph);
    assertClosureInsideGraph(fixed, input.fixedGraph);
    return;
  }
  // A bounded impact cone and an execution closure answer different questions:
  // the former contains code that can carry this change, while the latter also
  // contains unchanged loader premises needed to execute that code. Permit an
  // off-cone premise only when the authenticated base/fixed closures prove its
  // bytes and every incident local edge/cut are identical. The boundary itself
  // must remain inside both causal cones.
  for (const [phase, provenance, graph] of [["base", base, input.baseGraph], ["fixed", fixed, input.fixedGraph]] as const) {
    const impacted = impactedGraphPaths(graph);
    if (!impacted.has(provenance.boundaryPath)) throw new Error(`Scenario ${phase} boundary escapes its bounded causal graph.`);
  }
  const basePaths = impactedGraphPaths(input.baseGraph), fixedPaths = impactedGraphPaths(input.fixedGraph);
  const baseOffCone = offConeClosureCoordinate(base, basePaths), fixedOffCone = offConeClosureCoordinate(fixed, fixedPaths);
  if (canonical(baseOffCone) !== canonical(fixedOffCone)) throw new Error("Scenario off-cone execution premises changed across the patch; widen the Nerve causal cone before certification.");
}
function impactedGraphPaths(graph: NerveGraph): Set<string> {
  return new Set(graph.nodes.filter(({ kind, id }) => kind === "file" && graph.impactedNodeIds.includes(id)).map(({ name }) => name));
}
function offConeClosureCoordinate(provenance: OwnedBoundaryProvenance, impacted: ReadonlySet<string>): object {
  const closure = provenance.moduleClosure!;
  const offConePaths = new Set(closure.sourceFiles.map(({ path }) => path).filter((path) => !impacted.has(path)));
  return {
    sourceFiles: closure.sourceFiles.filter(({ path }) => offConePaths.has(path)).sort((a, b) => a.path.localeCompare(b.path)),
    localEdges: closure.localEdges.filter(({ from, to }) => offConePaths.has(from) || offConePaths.has(to)).sort((a, b) => canonical(a).localeCompare(canonical(b))),
    localCuts: (closure.localCuts ?? []).filter(({ from, to }) => offConePaths.has(from) || offConePaths.has(to)).sort((a, b) => canonical(a).localeCompare(canonical(b))),
  };
}
function assertClosureInsideGraph(provenance: OwnedBoundaryProvenance, graph: NerveGraph): void {
  const impactedFiles = impactedGraphPaths(graph);
  const absent = provenance.moduleClosure!.sourceFiles.map(({ path }) => path).filter((path) => !impactedFiles.has(path));
  if (absent.length) throw new Error(`Scenario source closure escapes the closed causal graph: ${absent.join(", ")}.`);
}
function assertClosedGraph(graph: NerveGraph, phase: string, assuranceScope: "global" | "bounded-cone"): void {
  if (!graph.certifiable || graph.uncertainties.some(({ blocking }) => blocking)) throw new Error(`Scenario world ${phase} causal graph is not closed and certifiable.`);
  if (assuranceScope === "global" && graph.universe?.status !== "closed") throw new Error(`Scenario world global assurance requires a closed ${phase} topology universe.`);
}
function requirePhaseTree(commands: CommandEvidence[], expected: string, phase: string): void { if (!hex(expected) && !/^[a-f0-9]{40}$/iu.test(expected) || commands.some(({ treeBefore, treeAfter }) => treeBefore !== expected || treeAfter !== expected)) throw new Error(`Scenario world '${phase}' commands do not match the exact source tree.`); }
const dimensionOrder: MicroWorldDimension[] = ["value", "shape", "presence", "cardinality", "identity", "authority", "error", "timing", "ordering", "side-effect", "lifecycle", "state", "failure"];
function unique(values: string[]): string[] { return [...new Set(values)]; }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
