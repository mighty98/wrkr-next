import { createHash } from "node:crypto";
import type { CommandEvidence, ExecutionIsolationReceiptV3 } from "../contracts.js";
import { validateOwnedNodeBoundaryReceipt } from "../evidence/boundary.js";
import { verifyExecutionIsolationReceipt } from "../evidence/execution-isolation.js";
import { deriveNerveProofObligations, orphanNerveProofObligations, validateNerveProofPlan, validateNerveFixedProofPlan, type NerveFixedProofPlan, type NerveProofObligation, type NerveTargetExecutionReceipt } from "../runtime/coverage-obligations.js";
import { ASYNC_MODULE_BOUNDARY_ENUMERATOR_CONFORMANCE_SHA256, ASYNC_MODULE_BOUNDARY_ENUMERATOR_ID, ASYNC_MODULE_BOUNDARY_ENUMERATOR_IMPLEMENTATION_SHA256, deriveBoundaryFabricRunKey, verifyAsyncModuleBoundaryCorrelation, type AsyncModuleBoundaryCorrelationReceiptV1 } from "../runtime/async-module-boundary.js";
import { verifyBoundaryFabricReceipt, type BoundaryFabricPlanV1 } from "../runtime/boundary-fabric.js";
import { GRAPH_FRONTIER_ISSUER } from "../runtime/graph-frontier-session.js";
import { nerveGraphDigest, verifyNerveGraphReceipt, verifyNerveGraphReceiptAuthentication, type NerveGraph, type NerveGraphReceipt } from "../runtime/nerve-graph.js";
import { compileNerveWorldsClosure, type NerveWorldsClosure } from "../runtime/nerve-worlds-closure.js";
import { verifyExecutionWorldRunReceipt, type ExecutionWorldRunReceipt } from "../runtime/execution-world-provider.js";
import { verifyRuntimeTopologyReceipt, type RuntimeTopologyReceipt } from "../runtime/runtime-topology.js";
import type { NerveProofBinding } from "../runtime/types.js";
import { MicroWorldKernel, microWorldRepetitionCoordinate, type CertificationReceipt, type ExecutionPhase, type ExecutionReceipt, type ExecutionSample, type MicroWorldCandidate } from "./microworld.js";

export interface OwnedAsyncModuleAttemptV1 {
  command: CommandEvidence;
  world: ExecutionWorldRunReceipt;
  boundaryPlan: BoundaryFabricPlanV1;
  correlation: AsyncModuleBoundaryCorrelationReceiptV1;
  topology: RuntimeTopologyReceipt;
  topologyPredecessorGraph: NerveGraph;
  topologyPredecessorGraphReceipt: NerveGraphReceipt;
}

export interface OwnedAsyncModuleWorldProof {
  schemaVersion: 1;
  adapter: "resolve-owned-async-module-world@1";
  graphs: { base: NerveGraph; baseExecution: NerveGraph; fixed: NerveGraph; baseReceipt: NerveGraphReceipt; baseExecutionReceipt: NerveGraphReceipt; fixedReceipt: NerveGraphReceipt };
  worldsClosures: { base: NerveWorldsClosure; fixed: NerveWorldsClosure };
  claim: ReturnType<MicroWorldKernel["claim"]>;
  candidate: MicroWorldCandidate;
  certificate: CertificationReceipt;
  commandBindings: Record<ExecutionPhase, string[]>;
  /** Full authenticated topology receipts are retained because they are the
   * nested authority for the finite selector domain, not a display summary. */
  attempts: Record<ExecutionPhase, OwnedAsyncModuleAttemptV1[]>;
  obligations: { frozen: NerveProofObligation[]; bindings: NerveProofBinding[]; fixedProofPlan?: NerveFixedProofPlan | null; targetReceipts: NerveTargetExecutionReceipt[]; targetCommands: CommandEvidence[] };
  patchSha256: string;
}

export function proveOwnedAsyncModuleWorld(input: {
  kernel: MicroWorldKernel;
  key: Uint8Array;
  baseGraph: NerveGraph;
  baseExecutionGraph: NerveGraph;
  fixedGraph: NerveGraph;
  baseGraphReceipt: NerveGraphReceipt;
  baseExecutionGraphReceipt: NerveGraphReceipt;
  fixedGraphReceipt: NerveGraphReceipt;
  attempts: Record<ExecutionPhase, OwnedAsyncModuleAttemptV1[]>;
  baseTreeDigest: string;
  fixedTreeDigest: string;
  completePatchSha256: string;
  description: string;
  obligations: NerveProofObligation[];
  bindings: NerveProofBinding[]; fixedProofPlan?: NerveFixedProofPlan | null;
  targetReceipts: NerveTargetExecutionReceipt[];
  targetCommands: CommandEvidence[];
  assuranceScope: "global" | "bounded-cone";
  seed?: string;
}): OwnedAsyncModuleWorldProof {
  requireKey(input.key);
  assertClosed(input.baseGraph, input.baseTreeDigest, "base");
  assertClosed(input.baseExecutionGraph, input.baseTreeDigest, "base execution");
  assertClosed(input.fixedGraph, input.fixedTreeDigest, "fixed");
  verifyNerveGraphReceipt(input.baseGraphReceipt, input.baseGraph, input.key);
  verifyNerveGraphReceipt(input.baseExecutionGraphReceipt, input.baseExecutionGraph, input.key);
  verifyNerveGraphReceipt(input.fixedGraphReceipt, input.fixedGraph, input.key);
  const worldsClosures = {
    base: compileNerveWorldsClosure({ graph: input.baseGraph, receipt: input.baseGraphReceipt, key: input.key, scope: input.assuranceScope }),
    fixed: compileNerveWorldsClosure({ graph: input.fixedGraph, receipt: input.fixedGraphReceipt, key: input.key, scope: input.assuranceScope }),
  };
  if (canonical(input.baseExecutionGraph.sourceCoordinate) !== canonical(input.baseGraph.sourceCoordinate) || canonical(input.baseExecutionGraph.fileReceipts) !== canonical(input.baseGraph.fileReceipts)) throw new Error("Controlled-dependency base execution graph changed the frozen source universe.");
  const baseGraphDigest = nerveGraphDigest(input.baseGraph), baseExecutionGraphDigest = nerveGraphDigest(input.baseExecutionGraph), fixedGraphDigest = nerveGraphDigest(input.fixedGraph);
  if (baseGraphDigest === fixedGraphDigest || !digest(input.completePatchSha256) || !input.description.trim()) throw new Error("Controlled-dependency world requires distinct closed graphs, the complete patch, and a frozen claim.");
  const frozen = validateNerveProofPlan(input.baseGraph, input.obligations, input.bindings);
  const additions = validateNerveFixedProofPlan({ baseGraph: input.baseGraph, fixedGraph: input.fixedGraph, patchSha256: input.completePatchSha256, ...(input.fixedProofPlan ? { plan: input.fixedProofPlan } : {}), key: input.key });
  const allObligations = [...frozen, ...additions], allBindings = [...input.bindings, ...(input.fixedProofPlan?.bindings ?? [])];
  const phases = ["before", "after", "counterfactual"] as const;
  const all = phases.flatMap((phase) => input.attempts[phase]);
  const baseBoundary = input.attempts.before[0]?.command.boundaryProvenance;
  const baseEncoding = baseBoundary?.adapter === "node-export" ? baseBoundary.valueEncoding : undefined;
  if (all.some(attempt => attempt.command.boundaryProvenance?.adapter === "node-export" && attempt.command.boundaryProvenance.valueEncoding !== baseEncoding)) throw new Error("Controlled-dependency world changed its data observation encoding between proof phases; re-establish before evidence with the same observer.");
  if (input.attempts.before.length < 2 || input.attempts.after.length < 4 || input.attempts.counterfactual.length < 2) throw new Error("Controlled-dependency world requires B0/F/F/B1 for every selector value.");
  if (new Set(all.map(({ command }) => command.id)).size !== all.length) throw new Error("Controlled-dependency world cannot reuse a command attempt.");
  const verified = new Map(phases.flatMap((phase) => input.attempts[phase].map((attempt) => [attempt.command.id, verifyAttempt(attempt, input.key, phase === "after" ? input.fixedGraph : input.baseExecutionGraph, phase)] as const)));
  if (new Set([...verified.values()].map(({ processIdentity }) => processIdentity)).size !== all.length) throw new Error("Controlled-dependency world requires a fresh isolated process for every selector attempt.");
  requireTrees(input.attempts.before, input.baseTreeDigest, "before");
  requireTrees(input.attempts.after, input.fixedTreeDigest, "after");
  requireTrees(input.attempts.counterfactual, input.baseTreeDigest, "counterfactual");

  const first = verified.get(input.attempts.before[0]!.command.id)!;
  const baseDomain = first.domain, domainValues = baseDomain.selectorDomain.map(canonical), domainSha256 = sha(canonical(baseDomain.selectorDomain));
  if (domainValues.length < 2 || new Set(domainValues).size !== domainValues.length) throw new Error("Controlled-dependency selector domain is not a unique finite table.");
  const baseEnumerator = baseDomain.enumeratorSha256;
  const fixedEnumerator = verified.get(input.attempts.after[0]!.command.id)!.domain.enumeratorSha256;
  if (baseEnumerator === fixedEnumerator) throw new Error("Controlled-dependency fix did not change the exact source/enumerator coordinate.");
  for (const phase of phases) {
    const expectedEnumerator = phase === "after" ? fixedEnumerator : baseEnumerator;
    const groups = groupBySelector(input.attempts[phase], verified);
    if (canonical([...groups.keys()].sort()) !== canonical([...domainValues].sort())) throw new Error(`Controlled-dependency '${phase}' attempts omit or add a selector value.`);
    for (const value of domainValues) {
      const attempts = groups.get(value) ?? [], minimum = phase === "after" ? 2 : 1;
      if (attempts.length < minimum) throw new Error(`Controlled-dependency '${phase}' selector '${value}' lacks ${minimum} independent attempt(s).`);
    }
    for (const attempt of input.attempts[phase]) {
      const item = verified.get(attempt.command.id)!;
      if (item.domain.enumeratorSha256 !== expectedEnumerator || canonical(item.domain.selectorDomain) !== canonical(baseDomain.selectorDomain)
        || item.domain.boundaryPath !== baseDomain.boundaryPath || item.domain.exportName !== baseDomain.exportName || item.domain.selectorParameter !== baseDomain.selectorParameter
        || item.domain.mock.path !== baseDomain.mock.path || item.domain.mock.specifier !== baseDomain.mock.specifier || item.moduleWorldSha256 !== first.moduleWorldSha256) {
        throw new Error(`Controlled-dependency '${phase}' changed its boundary, finite domain, or module world.`);
      }
    }
  }

  const cases = domainValues.map((encoded) => {
    const before = groupBySelector(input.attempts.before, verified).get(encoded)![0]!;
    const after = groupBySelector(input.attempts.after, verified).get(encoded)![0]!;
    const selectedValueSha256 = verified.get(before.command.id)!.correlation.selectedValueSha256;
    return { caseId: selectedValueSha256, selectedValueSha256, buggyObservationSha256: verified.get(before.command.id)!.observationSha256, fixedObservationSha256: verified.get(after.command.id)!.observationSha256 };
  });
  if (cases.every(({ buggyObservationSha256, fixedObservationSha256 }) => buggyObservationSha256 === fixedObservationSha256)) throw new Error("Controlled-dependency fix changed no selector outcome.");
  const graphReceipts = { base: sha(canonical(input.baseGraphReceipt)), baseExecution: sha(canonical(input.baseExecutionGraphReceipt)), fixed: sha(canonical(input.fixedGraphReceipt)) };
  const obligationSetSha256 = sha(canonical({ frozen, bindings: input.bindings, ...(input.fixedProofPlan ? { fixedProofPlan: input.fixedProofPlan } : {}) }));
  const targetExecutionSetSha256 = sha(canonical({ receipts: [...input.targetReceipts].sort((a, b) => `${a.obligationId}:${a.commandId}`.localeCompare(`${b.obligationId}:${b.commandId}`)), commands: [...input.targetCommands].sort((a, b) => a.id.localeCompare(b.id)) }));
  const semanticObligationIds = allObligations.filter((item) => allBindings.some((binding) => binding.obligationId === item.id && binding.mode === "semantic-execution")).map(({ id }) => id).sort();
  const receiptObligationIds = input.targetReceipts.map(({ obligationId }) => obligationId).sort(), receiptCommandIds = input.targetReceipts.map(({ commandId }) => commandId).sort(), targetCommandIds = input.targetCommands.map(({ id }) => id).sort();
  if (new Set(targetCommandIds).size !== targetCommandIds.length
    || new Set(receiptObligationIds).size !== receiptObligationIds.length
    || new Set(receiptCommandIds).size !== receiptCommandIds.length
    || canonical(receiptObligationIds) !== canonical(semanticObligationIds)
    || canonical(receiptCommandIds) !== canonical(targetCommandIds)) throw new Error("Controlled-dependency target proof requires an exact one-to-one obligation, receipt, and command set with no reuse or extras.");
  const orphan = orphanNerveProofObligations({ graph: input.baseGraph, fixedGraph: input.fixedGraph, ...(input.fixedProofPlan ? { fixedProofPlan: input.fixedProofPlan } : {}), patchSha256: input.completePatchSha256, obligations: frozen, bindings: input.bindings, commands: [...all.map(({ command }) => command), ...input.targetCommands], authenticatedAfterCommandIds: [...input.attempts.after.map(({ command }) => command.id), ...input.targetCommands.map(({ id }) => id)], targetExecution: { receipts: input.targetReceipts, key: input.key }, finalTreeDigest: input.fixedTreeDigest });
  if (orphan.length) throw new Error(`Controlled-dependency world has orphan Nerve obligations: ${orphan.join(", ")}.`);
  const boundaryId = `controlled-dependency:${sha(`${baseDomain.boundaryPath}\0${baseDomain.mock.path}`).slice(0, 24)}`;
  const dimensions = ["value", "shape", "error", "side-effect"] as const;
  const claim = input.kernel.claim({
    description: input.description,
    scope: { kind: "finite-domain", domainSha256, caseCount: cases.length, cases },
    provenance: { kind: "causal-controlled-dependency", baseGraphDigest, baseExecutionGraphDigest, fixedGraphDigest, baseGraphReceiptSha256: graphReceipts.base, baseExecutionGraphReceiptSha256: graphReceipts.baseExecution, fixedGraphReceiptSha256: graphReceipts.fixed, obligationSetSha256, targetExecutionSetSha256, baseEnumeratorSha256: baseEnumerator, fixedEnumeratorSha256: fixedEnumerator, moduleWorldSha256: first.moduleWorldSha256, assuranceScope: input.assuranceScope, worldsBaseClosureSha256: worldsClosures.base.digest, worldsFixedClosureSha256: worldsClosures.fixed.digest },
    fidelityFloor: "module", dimensions: [...dimensions], boundaryRequirements: [{ boundaryId, dimensions: [...dimensions] }],
    realWorldDependencies: [{ id: baseDomain.mock.path, requirement: "controlled" }],
    buggyObservationSha256: cases[0]!.buggyObservationSha256, fixedObservationSha256: cases.find((item) => item.fixedObservationSha256 !== item.buggyObservationSha256)!.fixedObservationSha256,
  });
  const fidelity = "hybrid" as const;
  const capabilityEvidence = sha(canonical({ graphReceipts, patchSha256: input.completePatchSha256, obligationSetSha256, targetExecutionSetSha256, attempts: all.map(({ command }) => verified.get(command.id)!.exactBinding).sort(), domainSha256, baseEnumerator, fixedEnumerator, moduleWorldSha256: first.moduleWorldSha256 }));
  const capability = input.kernel.capability({ boundaryId, adapterId: "resolve-owned-async-module-world", adapterVersion: "1", fidelity, semanticBasis: "owned-executable-contract", dimensions: [...dimensions], evidenceSha256: capabilityEvidence });
  const toolchains = unique([...verified.values()].map(({ toolchainDigest }) => toolchainDigest));
  const auxiliary = unique([...verified.values()].map(({ auxiliaryWorkspaceSha256 }) => auxiliaryWorkspaceSha256));
  if (toolchains.length !== 1 || auxiliary.length !== 1) throw new Error("Controlled-dependency world changed toolchain or non-source workspace bytes.");
  const fixtureDigest = sha(canonical({ domain: baseDomain.selectorDomain, boundary: baseDomain.boundaryPath, exportName: baseDomain.exportName, mock: baseDomain.mock.path, moduleWorldSha256: first.moduleWorldSha256 }));
  const seed = input.seed ?? "resolve-owned-async-module-world:finite-domain", scheduleDigest = sha("resolve:exact-one-awaited-call-per-fresh-process@1");
  const world = input.kernel.world({ fidelity, capabilityIds: [capability.capabilityId], fixtureDigest, seed, scheduleDigest, toolchainDigest: toolchains[0]!, sealedEgress: true });
  const completeUniverse = input.baseGraph.universe?.status === "closed" && input.fixedGraph.universe?.status === "closed";
  if (input.assuranceScope === "global" && !completeUniverse) throw new Error("Controlled-dependency global assurance requires closed base and fixed topology universes; a bounded slice cannot satisfy it.");
  const slice = input.kernel.slice({ worldId: world.worldId, fidelity, includedBoundaryIds: [boundaryId], capabilityIds: [capability.capabilityId], parentSliceId: null, rootBasis: completeUniverse ? "complete-world" : "closed-static-slice", rootBasisEvidenceSha256: capabilityEvidence });
  const executions = phases.map((phase): ExecutionReceipt => input.kernel.execution({
    phase, claimId: claim.claimId, worldId: world.worldId, sliceId: slice.sliceId,
    sourceDigest: phase === "after" ? input.fixedTreeDigest : input.baseTreeDigest,
    patchDigest: phase === "after" ? input.completePatchSha256 : sha("resolve:no-patch"), fixtureDigest, seed, scheduleDigest, toolchainDigest: toolchains[0]!,
    observedBoundaryIds: [boundaryId], escapedBoundaryIds: [],
    samples: input.attempts[phase].map(({ command }): ExecutionSample => {
      const item = verified.get(command.id)!;
      return { sampleId: sha(item.exactBinding), attemptId: command.id, caseId: item.correlation.selectedValueSha256, observationSha256: item.observationSha256, stateSha256: item.normalizedStateSha256, boundaryTranscriptSha256: item.normalizedTranscriptSha256, outsideSliceSha256: item.outsideSliceSha256 };
    }),
  }));
  const repetitionPolicy = input.kernel.repetitionPolicy({ basis: "closed-deterministic", coordinateSha256: microWorldRepetitionCoordinate(claim, world, slice), minimumSamples: { before: 1, after: 2, counterfactual: 1 }, resetEvidenceSha256: null });
  const candidate: MicroWorldCandidate = { world, slice, capabilities: [capability], executions, repetitionPolicy, parentParity: null };
  const certificate = input.kernel.certify(claim, [candidate]);
  return { schemaVersion: 1, adapter: "resolve-owned-async-module-world@1", graphs: { base: structuredClone(input.baseGraph), baseExecution: structuredClone(input.baseExecutionGraph), fixed: structuredClone(input.fixedGraph), baseReceipt: input.baseGraphReceipt, baseExecutionReceipt: input.baseExecutionGraphReceipt, fixedReceipt: input.fixedGraphReceipt }, worldsClosures: structuredClone(worldsClosures), claim, candidate, certificate, commandBindings: Object.fromEntries(phases.map((phase) => [phase, input.attempts[phase].map(({ command }) => command.id)])) as Record<ExecutionPhase, string[]>, attempts: structuredClone(input.attempts), obligations: { frozen: structuredClone(frozen), bindings: structuredClone(input.bindings), ...(input.fixedProofPlan ? { fixedProofPlan: structuredClone(input.fixedProofPlan) } : {}), targetReceipts: structuredClone(input.targetReceipts), targetCommands: structuredClone(input.targetCommands) }, patchSha256: input.completePatchSha256 };
}

export function verifyPersistedOwnedAsyncModuleWorldProof(proof: OwnedAsyncModuleWorldProof, key: Uint8Array, commands: readonly CommandEvidence[]): void {
  if (proof.adapter !== "resolve-owned-async-module-world@1") throw new Error("Persisted controlled-dependency proof has an unsupported adapter.");
  const byId = new Map(commands.map((command) => [command.id, command]));
  for (const phase of ["before", "after", "counterfactual"] as const) for (const attempt of proof.attempts[phase]) {
    const command = byId.get(attempt.command.id);
    if (!command || canonical(command) !== canonical(attempt.command) || !proof.commandBindings[phase].includes(command.id)) throw new Error("Persisted controlled-dependency proof cites a missing or changed command.");
  }
  const executions = Object.fromEntries(proof.candidate.executions.map((item) => [item.phase, item])) as Record<ExecutionPhase, ExecutionReceipt>;
  for (const target of proof.obligations.targetCommands) { const command = byId.get(target.id); if (!command || canonical(command) !== canonical(target)) throw new Error("Persisted controlled-dependency proof cites a missing or changed target command."); }
  const provenance = proof.claim.provenance;
  if (provenance.kind !== "causal-controlled-dependency") throw new Error("Persisted controlled-dependency proof has different claim provenance.");
  const rebuilt = proveOwnedAsyncModuleWorld({ kernel: new MicroWorldKernel(key), key, baseGraph: proof.graphs.base, baseExecutionGraph: proof.graphs.baseExecution, fixedGraph: proof.graphs.fixed, baseGraphReceipt: proof.graphs.baseReceipt, baseExecutionGraphReceipt: proof.graphs.baseExecutionReceipt, fixedGraphReceipt: proof.graphs.fixedReceipt, attempts: proof.attempts, baseTreeDigest: executions.before.sourceDigest, fixedTreeDigest: executions.after.sourceDigest, completePatchSha256: proof.patchSha256, description: proof.claim.description, obligations: proof.obligations.frozen, bindings: proof.obligations.bindings, ...(proof.obligations.fixedProofPlan ? { fixedProofPlan: proof.obligations.fixedProofPlan } : {}), targetReceipts: proof.obligations.targetReceipts, targetCommands: proof.obligations.targetCommands, assuranceScope: provenance.assuranceScope, seed: proof.candidate.world.seed });
  if (canonical(rebuilt) !== canonical(proof)) throw new Error("Persisted controlled-dependency proof does not reconstruct from its exact graphs, attempts, topology, domain, and obligations.");
}

function verifyAttempt(attempt: OwnedAsyncModuleAttemptV1, key: Uint8Array, phaseGraph: NerveGraph, phase: ExecutionPhase) {
  const command = attempt.command, provenance = validateOwnedNodeBoundaryReceipt(command), binding = command.asyncModuleBoundary;
  if (!binding || !command.executionWorld || !command.boundaryFabric || !command.executionIsolation || command.executionIsolation.schemaVersion !== 3 || command.exitCode !== 0 || command.signal !== null || command.treeBefore !== command.treeAfter) throw new Error(`Controlled-dependency command '${command.id}' lacks an unchanged successful v3 execution.`);
  const isolation = verifyExecutionIsolationReceipt(command, key), isolationReceipt = command.executionIsolation as ExecutionIsolationReceiptV3;
  const worldSha256 = verifyExecutionWorldRunReceipt(attempt.world, key), fabricSha256 = verifyBoundaryFabricReceipt(attempt.world.boundaryFabric?.receipt ?? fail("missing Boundary Fabric receipt"), attempt.boundaryPlan, deriveBoundaryFabricRunKey(key, attempt.world.attemptId));
  const correlationSha256 = verifyAsyncModuleBoundaryCorrelation(attempt.correlation, { commandId: command.id, attemptId: attempt.world.attemptId, treeDigest: command.treeBefore, boundarySha256: provenance.boundarySha256, enumeratorSha256: binding.domain.enumeratorSha256 }, key);
  const topologySha256 = verifyRuntimeTopologyReceipt(attempt.topology, { sourceKey: command.treeBefore, key, trustedIssuers: new Set([GRAPH_FRONTIER_ISSUER]), domainAuthorityTrust: [{ key, trustedIssuers: new Set([GRAPH_FRONTIER_ISSUER]), conformantEnumerators: new Map([[ASYNC_MODULE_BOUNDARY_ENUMERATOR_ID, { implementationSha256: ASYNC_MODULE_BOUNDARY_ENUMERATOR_IMPLEMENTATION_SHA256, conformanceSha256: ASYNC_MODULE_BOUNDARY_ENUMERATOR_CONFORMANCE_SHA256 }]]) }] });
  const correlationInTopology = (attempt.topology.semanticCorrelations ?? []).filter((item) => canonical(item) === canonical(attempt.correlation));
  const closure = (attempt.topology.closureClaims ?? []).find((item) => item.criterion === "exhaustive-finite-domain" && item.evidence.path === provenance.boundaryPath && item.evidence.sourceSha256 === provenance.boundarySha256 && item.controlDomainSha256 === sha(canonical(binding.domain.selectorDomain)));
  const authority = closure?.criterion === "exhaustive-finite-domain" ? (attempt.topology.domainAuthorities ?? []).find((item) => sha(canonical(item)) === closure.domainAuthoritySha256) : undefined;
  verifyNerveGraphReceiptAuthentication(attempt.topologyPredecessorGraphReceipt, key);
  verifyNerveGraphReceipt(attempt.topologyPredecessorGraphReceipt, attempt.topologyPredecessorGraph, key);
  const predecessorMatchesAuthority = attempt.topologyPredecessorGraphReceipt.graphId === authority?.graphId;
  const graphLineage = (phaseGraph.runtimeEvidence ?? []).filter(({ receiptSha256, predecessorGraphId, predecessorGraphSha256 }) => receiptSha256 === topologySha256 && predecessorGraphId === attempt.topologyPredecessorGraphReceipt.graphId && predecessorGraphSha256 === attempt.topologyPredecessorGraphReceipt.graphSha256);
  const resource = attempt.topology.entities.find((item) => item.kind === "external-system" && item.name === binding.domain.mock.path && item.authority === `boundary-fabric:${binding.domain.mock.specifier}`);
  const edge = resource && attempt.topology.edges.find((item) => item.kind === "calls" && item.to === resource.id && item.eventIds.includes(`command:${command.id}`));
  const checks = {
    noGaps: attempt.topology.gaps.length === 0,
    exactCorrelation: correlationInTopology.length === 1,
    closure: Boolean(closure), authority: Boolean(authority), predecessorMatchesAuthority,
    predecessorLineage: graphLineage.length === 1,
    enumerator: authority?.domainInstanceSha256 === binding.domain.enumeratorSha256,
    completeDomain: authority?.completeness === "complete" && authority.openAxes.length === 0 && authority.unsupportedConstructs.length === 0,
    resource: Boolean(resource), edge: Boolean(edge),
  };
  if (Object.values(checks).some((value) => !value)) throw new Error(`Controlled-dependency '${phase}' command '${command.id}' lacks exact closed topology/correlation authority and predecessor graph lineage: ${canonical(checks)}.`);
  if (attempt.world.attemptId !== command.executionWorld.attemptId || attempt.world.execution.processIdentity !== isolation.processIdentity || attempt.world.execution.exitCode !== command.exitCode || attempt.world.execution.signal !== command.signal || attempt.world.execution.stderr !== command.stderr || !attempt.world.boundaryFabric || attempt.world.boundaryFabric.receiptSha256 !== fabricSha256 || attempt.correlation.boundaryFabricReceiptSha256 !== fabricSha256 || command.boundaryFabric.receiptSha256 !== fabricSha256 || binding.correlationSha256 !== correlationSha256 || command.executionWorld.sha256 !== sha(JSON.stringify(attempt.world, null, 2))) throw new Error(`Controlled-dependency command '${command.id}' world/fabric/isolation coordinates disagree.`);
  let observation: { outcome?: unknown; value?: unknown; error?: unknown; mockCalls?: unknown[] }; try { observation = JSON.parse(command.stdout) as typeof observation; } catch { throw new Error(`Controlled-dependency command '${command.id}' has no protected JSON result.`); }
  const calls = Array.isArray(observation.mockCalls) ? observation.mockCalls.filter(record).filter((item) => item.path === binding.domain.mock.path && item.index === 0) : [];
  if (calls.length !== 1 || sha(canonical(calls[0]!.args)) !== attempt.correlation.argumentsSha256 || sha(canonical(calls[0]!.outcome)) !== attempt.correlation.outcomeSha256) throw new Error(`Controlled-dependency command '${command.id}' semantic transcript is not one-to-one with its adapter exchange.`);
  // stateOwnerId contains the fresh command identity by design. The semantic
  // state projection retains the owner class and exact before/after value,
  // while the raw command-specific owner and commitments remain in
  // exactBinding and the authenticated Fabric receipt.
  const moduleWorldSha256 = sha(provenance.moduleMocksJson ?? ""), normalizedStateSha256 = sha(canonical({ stateOwnerClass: "exact-async-module-call", initial: { nextCallIndex: 0 }, final: { nextCallIndex: 1 } }));
  const normalizedTranscriptSha256 = sha(canonical({ mockPath: binding.domain.mock.path, selectedValueSha256: attempt.correlation.selectedValueSha256, argumentsSha256: attempt.correlation.argumentsSha256, outcomeSha256: attempt.correlation.outcomeSha256, callIndex: 0 }));
  const outsideSliceSha256 = sha(canonical({ provider: attempt.world.selection.selection.selected.id, selection: attempt.world.selection, claims: attempt.world.claims, resetOwnerKinds: attempt.world.reset.owners.map(({ kind }) => kind).sort(), auxiliaryWorkspaceSha256: isolation.auxiliaryWorkspaceSha256, toolchainDigest: isolation.toolchainDigest, enforcement: isolationReceipt.enforcement }));
  const observationSha256 = sha(canonical({ outcome: observation.outcome, value: observation.value, error: observation.error, mockCalls: calls.map((call) => ({ path: call.path, index: call.index, args: call.args, outcome: call.outcome })) }));
  return { domain: binding.domain, correlation: attempt.correlation, moduleWorldSha256, observationSha256, normalizedStateSha256, normalizedTranscriptSha256, outsideSliceSha256, processIdentity: isolation.processIdentity, toolchainDigest: isolation.toolchainDigest, auxiliaryWorkspaceSha256: isolation.auxiliaryWorkspaceSha256 ?? fail("missing auxiliary workspace"), exactBinding: canonical({ commandId: command.id, boundaryReceiptSha256: provenance.receiptSha256, isolationReceiptSha256: isolation.isolationReceiptSha256, worldSha256, fabricSha256, correlationSha256, topologySha256, workspaceRootSha256: isolationReceipt.effectiveExecution.workspace.rootSha256, supportRootSha256: isolationReceipt.effectiveExecution.support.rootSha256 }) };
}

function groupBySelector(attempts: OwnedAsyncModuleAttemptV1[], verified: Map<string, ReturnType<typeof verifyAttempt>>): Map<string, OwnedAsyncModuleAttemptV1[]> {
  const result = new Map<string, OwnedAsyncModuleAttemptV1[]>();
  for (const attempt of attempts) { const key = canonical(verified.get(attempt.command.id)!.domain.selectedValue); result.set(key, [...(result.get(key) ?? []), attempt]); }
  return result;
}
function assertClosed(graph: NerveGraph, tree: string, phase: string): void { if (!graph.certifiable || graph.uncertainties.some(({ blocking }) => blocking) || graph.sourceCoordinate.revision !== tree) throw new Error(`Controlled-dependency ${phase} graph is not closed within its declared assurance cone or belongs to another source tree.`); }
function requireTrees(attempts: OwnedAsyncModuleAttemptV1[], tree: string, phase: string): void { if (!digest(tree) || attempts.some(({ command, world, correlation, topology }) => command.treeBefore !== tree || command.treeAfter !== tree || command.boundaryProvenance?.treeDigest !== tree || correlation.treeDigest !== tree || topology.sourceKey !== tree || world.attemptId !== command.executionWorld?.attemptId)) throw new Error(`Controlled-dependency '${phase}' attempts do not share the exact phase tree.`); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Controlled-dependency world requires a host proof key."); }
function unique(values: string[]): string[] { return [...new Set(values)]; }
function record(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function fail(message: string): never { throw new Error(message); }
function digest(value: string): boolean { return /^[a-f0-9]{40,64}$/iu.test(value); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (record(value)) return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
