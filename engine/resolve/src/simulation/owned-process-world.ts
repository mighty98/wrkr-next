import { createHash } from "node:crypto";
import type { CommandEvidence, ExecutionIsolationReceiptV3 } from "../contracts.js";
import { validateOwnedProcessBoundaryReceipt } from "../evidence/boundary.js";
import { verifyExecutionIsolationReceipt } from "../evidence/execution-isolation.js";
import { nerveGraphDigest, verifyNerveGraphReceipt, type NerveAssuranceScope, type NerveGraph, type NerveGraphReceipt } from "../runtime/nerve-graph.js";
import { compileNerveWorldsClosure, type NerveWorldsClosure } from "../runtime/nerve-worlds-closure.js";
import { MicroWorldKernel, microWorldRepetitionCoordinate, type CertificationReceipt, type ExecutionPhase, type ExecutionReceipt, type ExecutionSample, type MicroWorldCandidate } from "./microworld.js";
import { verifyProcessWorldAdmission } from "../runtime/process-world-admission.js";
import { certifyWorldsMicroWorldCoordinate, verifyWorldsMicroWorldCoordinate, type WorldsMicroWorldCertificationBridge } from "./worlds-microworld-bridge.js";

export interface OwnedProcessWorldProof {
  schemaVersion: 1;
  adapter: "resolve-owned-process-world@1";
  graphs: { base: NerveGraph; fixed: NerveGraph; baseReceipt: NerveGraphReceipt; fixedReceipt: NerveGraphReceipt };
  worldsClosures: { base: NerveWorldsClosure; fixed: NerveWorldsClosure };
  claim: ReturnType<MicroWorldKernel["claim"]>;
  candidate: MicroWorldCandidate;
  certificate: CertificationReceipt;
  /** Portable Worlds component certificate over Resolve's already sealed
   * claim/world/execution coordinate. Nerve remains the sole causal owner. */
  worldsMicroWorld: WorldsMicroWorldCertificationBridge;
  commandBindings: Record<ExecutionPhase, string[]>;
}

export function proveOwnedProcessWorld(input: {
  kernel: MicroWorldKernel; graphKey: Uint8Array; baseGraph: NerveGraph; fixedGraph: NerveGraph; baseGraphReceipt: NerveGraphReceipt; fixedGraphReceipt: NerveGraphReceipt;
  commands: Record<ExecutionPhase, CommandEvidence[]>; baseTreeDigest: string; fixedTreeDigest: string; completePatchSha256: string; description: string; isolationKey: Uint8Array; evidenceRoot: string;
  /** A bounded fixture may certify only its closed cone. Global remains the
   * default for callers making a repository-wide process-world claim. */
  assuranceScope?: NerveAssuranceScope;
  seed?: string;
}): OwnedProcessWorldProof {
  assertClosed(input.baseGraph, "base"); assertClosed(input.fixedGraph, "fixed"); verifyNerveGraphReceipt(input.baseGraphReceipt, input.baseGraph, input.graphKey); verifyNerveGraphReceipt(input.fixedGraphReceipt, input.fixedGraph, input.graphKey);
  assertGraphCoordinate(input.baseGraph, input.baseTreeDigest, "base"); assertGraphCoordinate(input.fixedGraph, input.fixedTreeDigest, "fixed");
  const worldsClosures = {
    base: compileNerveWorldsClosure({ graph: input.baseGraph, receipt: input.baseGraphReceipt, key: input.graphKey, scope: input.assuranceScope ?? "global" }),
    fixed: compileNerveWorldsClosure({ graph: input.fixedGraph, receipt: input.fixedGraphReceipt, key: input.graphKey, scope: input.assuranceScope ?? "global" }),
  };
  const baseGraphDigest = nerveGraphDigest(input.baseGraph), fixedGraphDigest = nerveGraphDigest(input.fixedGraph);
  if (baseGraphDigest === fixedGraphDigest || !input.description.trim()) throw new Error("Process world requires changed closed graphs and a frozen invariant.");
  const phases = ["before", "after", "counterfactual"] as const;
  if (input.commands.before.length < 1 || input.commands.after.length < 2 || input.commands.counterfactual.length < 1) throw new Error("Process world requires B0/F/F/B1 attempts of at least 1/2/1.");
  const commands = phases.flatMap((phase) => input.commands[phase]);
  if (new Set(commands.map(({ id }) => id)).size !== commands.length) throw new Error("Process world cannot reuse an execution attempt.");
  const causalWorlds = new Map(commands.map((command) => [command.id, requireCertifiedCausalWorld(command, input.isolationKey, input.evidenceRoot)]));
  requirePhaseCausalClosures(input.commands, worldsClosures);
  const provenance = new Map(commands.map((command) => [command.id, validateOwnedProcessBoundaryReceipt(command)]));
  const isolation = new Map(commands.map((command) => {
    const verified = verifyExecutionIsolationReceipt(command, input.isolationKey);
    const receipt = command.executionIsolation;
    if (!receipt || receipt.schemaVersion !== 3) throw new Error("Language-neutral process proof requires a v3 effective-execution receipt.");
    const world = command.executionWorld;
    if (!world) throw new Error("Language-neutral process proof requires an execution-world coordinate.");
    return [command.id, { ...verified, enforcement: receipt.enforcement, effectiveExecution: receipt.effectiveExecution, substrate: receipt.substrate, capabilities: receipt.capabilities, providerId: world.providerId, proofCoordinate: world.proofCoordinate }] as const;
  }));
  if (new Set([...isolation.values()].map(({ processIdentity }) => processIdentity)).size !== commands.length) throw new Error("Process world requires a fresh isolated process for every attempt.");
  const first = provenance.get(input.commands.before[0]!.id)!, firstFixed = provenance.get(input.commands.after[0]!.id)!;
  if ([...provenance.values()].some((item) => item.boundaryPath !== first.boundaryPath || item.argumentsJson !== first.argumentsJson || item.invocationSha256 !== first.invocationSha256)) throw new Error("Process world changed entrypoint or arguments between proof phases.");
  if (input.commands.before.concat(input.commands.counterfactual).some((command) => provenance.get(command.id)!.boundarySha256 !== first.boundarySha256) || input.commands.after.some((command) => provenance.get(command.id)!.boundarySha256 !== firstFixed.boundarySha256) || first.boundarySha256 === firstFixed.boundarySha256) throw new Error("Process world source bytes do not prove base/fixed/base reversal.");
  requireTrees(input.commands.before, input.baseTreeDigest, "before"); requireTrees(input.commands.after, input.fixedTreeDigest, "after"); requireTrees(input.commands.counterfactual, input.baseTreeDigest, "counterfactual");
  const receipts = [...isolation.values()];
  if (receipts.some(({ provenance: _provenance, ...receipt }) => receipt.enforcement.network !== "sealed" || receipt.enforcement.source !== "snapshot-read-only" || receipt.enforcement.evidence !== "absent" || receipt.enforcement.process !== "fresh" || receipt.enforcement.root !== "read-only" || receipt.enforcement.privileges !== "restricted" || !receipt.effectiveExecutionSha256 || !receipt.auxiliaryWorkspaceSha256)) throw new Error("Process world lacks a complete immutable, sealed execution authority.");
  if (receipts.some(({ effectiveExecution }) => effectiveExecution.workspace.inventoryMode !== "complete-tree")) throw new Error("Language-neutral process proof requires a complete source-tree execution world.");
  const toolchains = unique(receipts.map(({ toolchainDigest }) => toolchainDigest)), auxiliary = unique(receipts.map(({ auxiliaryWorkspaceSha256 }) => auxiliaryWorkspaceSha256!));
  if (toolchains.length !== 1 || auxiliary.length !== 1) throw new Error("Process world detected toolchain or outside-source drift.");
  const worldCoordinates = unique(receipts.map(exactWorldCoordinate));
  if (worldCoordinates.length !== 1) throw new Error("Process world detected B0/F/F/B1 execution-world coordinate drift outside the declared source patch.");
  for (const receipt of receipts) requireClosedDeterministicWorld(receipt);
  const phaseObservations = Object.fromEntries(phases.map((phase) => [phase, unique(input.commands[phase].map((command) => provenance.get(command.id)!.observationSha256))])) as Record<ExecutionPhase, string[]>;
  if (phases.some((phase) => phaseObservations[phase].length !== 1) || phaseObservations.before[0] !== phaseObservations.counterfactual[0] || phaseObservations.before[0] === phaseObservations.after[0]) throw new Error("Process world does not prove deterministic buggy/fixed/buggy observations.");
  const baseReceiptSha256 = sha(canonical(input.baseGraphReceipt)), fixedReceiptSha256 = sha(canonical(input.fixedGraphReceipt));
  const obligationSetSha256 = sha(canonical({ entryPath: first.boundaryPath, argumentsJson: first.argumentsJson, graphCuts: input.baseGraph.cuts, sealedWorld: ["network", "source", "evidence", "process", "root", "privileges"] }));
  const boundaryId = `process:${sha(`${first.boundaryPath}\0${first.argumentsJson}`).slice(0, 24)}`, dimensions = ["value", "shape", "error", "lifecycle"] as const;
  const claim = input.kernel.claim({ description: input.description, scope: { kind: "exact-fixture", invocationSha256: first.invocationSha256 }, provenance: { kind: "causal-process", baseGraphDigest, fixedGraphDigest, baseGraphReceiptSha256: baseReceiptSha256, fixedGraphReceiptSha256: fixedReceiptSha256, obligationSetSha256, worldsBaseClosureSha256: worldsClosures.base.digest, worldsFixedClosureSha256: worldsClosures.fixed.digest }, fidelityFloor: "composition", dimensions: [...dimensions], boundaryRequirements: [{ boundaryId, dimensions: [...dimensions] }], realWorldDependencies: [], buggyObservationSha256: phaseObservations.before[0]!, fixedObservationSha256: phaseObservations.after[0]! });
  const fidelity = "composition" as const;
  const capability = input.kernel.capability({ boundaryId, adapterId: "resolve-owned-process-world", adapterVersion: "2", fidelity, semanticBasis: "owned-executable-contract", dimensions: [...dimensions], evidenceSha256: sha(canonical({ graphReceipts: [baseReceiptSha256, fixedReceiptSha256], entryPath: first.boundaryPath, invocationSha256: first.invocationSha256, isolation: receipts.map(({ isolationReceiptSha256 }) => isolationReceiptSha256).sort(), causalWorlds: [...causalWorlds.values()].sort() })) });
  const fixtureDigest = sha(first.argumentsJson), seed = input.seed ?? "resolve-owned-process-world:deterministic", scheduleDigest = receipts[0]!.proofCoordinate.schedulePolicySha256;
  const world = input.kernel.world({ fidelity, capabilityIds: [capability.capabilityId], fixtureDigest, seed, scheduleDigest, toolchainDigest: toolchains[0]!, sealedEgress: true });
  const slice = input.kernel.slice({ worldId: world.worldId, fidelity, includedBoundaryIds: [boundaryId], capabilityIds: [capability.capabilityId], parentSliceId: null, rootBasis: "complete-world", rootBasisEvidenceSha256: sha(canonical({ baseReceiptSha256, fixedReceiptSha256, obligationSetSha256, auxiliary: auxiliary[0] })) });
  const executions = phases.map((phase): ExecutionReceipt => {
    const samples = input.commands[phase].map((command): ExecutionSample => {
      const owned = provenance.get(command.id)!, attempt = isolation.get(command.id)!;
      return { sampleId: sha(canonical({ command: command.id, owned: owned.receiptSha256, isolation: attempt.isolationReceiptSha256, causalWorld: causalWorlds.get(command.id) })), attemptId: command.id, observationSha256: owned.observationSha256, stateSha256: sha(canonical({ freshProcess: true, exitCode: owned.observation.exitCode, signal: owned.observation.signal })), boundaryTranscriptSha256: sha(canonical(owned.observation)), outsideSliceSha256: sha(canonical({ auxiliary: attempt.auxiliaryWorkspaceSha256, sealedEgress: attempt.enforcement.network })) };
    });
    return input.kernel.execution({ phase, claimId: claim.claimId, worldId: world.worldId, sliceId: slice.sliceId, sourceDigest: phase === "after" ? input.fixedTreeDigest : input.baseTreeDigest, patchDigest: phase === "after" ? input.completePatchSha256 : sha("resolve:no-patch"), fixtureDigest, seed, scheduleDigest, toolchainDigest: toolchains[0]!, observedBoundaryIds: [boundaryId], escapedBoundaryIds: [], samples });
  });
  const repetitionPolicy = input.kernel.repetitionPolicy({ basis: "closed-deterministic", coordinateSha256: microWorldRepetitionCoordinate(claim, world, slice), minimumSamples: { before: 1, after: 2, counterfactual: 1 }, resetEvidenceSha256: null });
  const candidate: MicroWorldCandidate = { world, slice, capabilities: [capability], executions, repetitionPolicy, parentParity: null }, certificate = input.kernel.certify(claim, [candidate]);
  const worldsMicroWorld = certifyWorldsMicroWorldCoordinate({ key: input.graphKey, claim, candidate });
  return { schemaVersion: 1, adapter: "resolve-owned-process-world@1", graphs: { base: structuredClone(input.baseGraph), fixed: structuredClone(input.fixedGraph), baseReceipt: input.baseGraphReceipt, fixedReceipt: input.fixedGraphReceipt }, worldsClosures: structuredClone(worldsClosures), claim, candidate, certificate, worldsMicroWorld, commandBindings: Object.fromEntries(phases.map((phase) => [phase, input.commands[phase].map(({ id }) => id)])) as Record<ExecutionPhase, string[]> };
}

export function verifyPersistedOwnedProcessWorldProof(proof: OwnedProcessWorldProof, key: Uint8Array, commands: readonly CommandEvidence[], evidenceRoot: string): void {
  if (proof.adapter !== "resolve-owned-process-world@1") throw new Error("Persisted process proof has an unsupported adapter.");
  const byId = new Map(commands.map((command) => [command.id, command])), phases = ["before", "after", "counterfactual"] as const;
  const bound = Object.fromEntries(phases.map((phase) => [phase, proof.commandBindings[phase].map((id) => { const command = byId.get(id); if (!command) throw new Error(`Persisted process proof cites missing command '${id}'.`); return command; })])) as Record<ExecutionPhase, CommandEvidence[]>;
  const executions = Object.fromEntries(proof.candidate.executions.map((execution) => [execution.phase, execution])) as Record<ExecutionPhase, ExecutionReceipt>;
  const rebuilt = proveOwnedProcessWorld({ kernel: new MicroWorldKernel(key), graphKey: key, baseGraph: proof.graphs.base, fixedGraph: proof.graphs.fixed, baseGraphReceipt: proof.graphs.baseReceipt, fixedGraphReceipt: proof.graphs.fixedReceipt, commands: bound, baseTreeDigest: executions.before!.sourceDigest, fixedTreeDigest: executions.after!.sourceDigest, completePatchSha256: executions.after!.patchDigest, description: proof.claim.description, isolationKey: key, evidenceRoot, assuranceScope: proof.worldsClosures.base.plan.closure.scope, seed: proof.candidate.world.seed });
  if (canonical(rebuilt) !== canonical(proof)) throw new Error("Persisted process proof does not reconstruct from its exact graphs, commands, and worlds.");
  new MicroWorldKernel(key).verifyCertification(proof.claim, [proof.candidate], proof.certificate);
  verifyWorldsMicroWorldCoordinate({ key, claim: proof.claim, candidate: proof.candidate, bridge: proof.worldsMicroWorld });
}

function assertClosed(graph: NerveGraph, phase: string): void { if (!graph.certifiable || graph.universe?.status !== "closed" || graph.uncertainties.some(({ blocking }) => blocking)) throw new Error(`Process world ${phase} causal graph is not closed.`); }
function assertGraphCoordinate(graph: NerveGraph, treeDigest: string, phase: string): void {
  const coordinate = graph.sourceCoordinate;
  if (!coordinate || coordinate.revision !== treeDigest || ![coordinate.inventorySha256, coordinate.analysisContextSha256].every((value) => /^[a-f0-9]{64}$/iu.test(value))) throw new Error(`Process world ${phase} graph is bound to a different source or analysis coordinate.`);
}
function requireCertifiedCausalWorld(command: CommandEvidence, key: Uint8Array, evidenceRoot: string): string {
  const world = command.executionWorld, causal = command.causalSession;
  if (!world || !causal || command.processWorld?.status !== "certified" || !command.processWorld.admission || !causal.bounded || causal.openFrontierIds.length || !causal.receiptArtifactPath || !causal.receiptSha256) throw new Error(`Process world command '${command.id}' lacks a complete certified execution/causal sidecar.`);
  if (!world.attemptId.trim() || !world.providerId.trim() || !world.artifactPath.trim() || !causal.sessionId.trim() || !causal.artifactPath.trim() || !causal.receiptArtifactPath.trim() || ![world.sha256, causal.sha256, causal.receiptSha256].every((value) => /^[a-f0-9]{64}$/iu.test(value))) throw new Error(`Process world command '${command.id}' has a malformed execution/causal sidecar binding.`);
  return verifyProcessWorldAdmission(command, command.processWorld.admission, key, evidenceRoot);
}
function requirePhaseCausalClosures(commands: Record<ExecutionPhase, CommandEvidence[]>, closures: OwnedProcessWorldProof["worldsClosures"]): void {
  const expected: Record<ExecutionPhase, string> = { before: closures.base.digest, after: closures.fixed.digest, counterfactual: closures.base.digest };
  for (const phase of ["before", "after", "counterfactual"] as const) for (const command of commands[phase]) {
    const closure = command.executionWorld?.proofCoordinate.causalClosure;
    if (!closure || closure.mode !== "required" || closure.digest !== expected[phase]) throw new Error(`Process world '${phase}' command '${command.id}' is not bound to its exact signed Nerve closure.`);
  }
}
function requireTrees(commands: CommandEvidence[], tree: string, phase: string): void { if (!/^[a-f0-9]{40,64}$/iu.test(tree) || commands.some(({ treeBefore, treeAfter }) => treeBefore !== tree || treeAfter !== tree)) throw new Error(`Process world '${phase}' commands do not match the source tree.`); }
function exactWorldCoordinate(receipt: {
  toolchainDigest: string;
  providerId: string;
  substrate: ExecutionIsolationReceiptV3["substrate"];
  capabilities: readonly string[];
  enforcement: object;
  effectiveExecution: ExecutionIsolationReceiptV3["effectiveExecution"];
  proofCoordinate: NonNullable<CommandEvidence["executionWorld"]>["proofCoordinate"];
}): string {
  const execution = receipt.effectiveExecution;
  return canonical({
    providerId: receipt.providerId,
    substrate: receipt.substrate,
    capabilities: [...receipt.capabilities].sort(),
    enforcement: receipt.enforcement,
    toolchainDigest: receipt.toolchainDigest,
    support: execution.support,
    launch: execution.launch,
    resetPolicySha256: receipt.proofCoordinate.resetPolicySha256,
    schedulePolicySha256: receipt.proofCoordinate.schedulePolicySha256,
    claims: receipt.proofCoordinate.claims,
    openRuntimeEffectKinds: receipt.proofCoordinate.openRuntimeEffectKinds,
  });
}
function requireClosedDeterministicWorld(receipt: {
  capabilities: readonly string[];
  proofCoordinate: NonNullable<CommandEvidence["executionWorld"]>["proofCoordinate"];
}): void {
  const capabilities = new Set(receipt.capabilities), claims = receipt.proofCoordinate.claims;
  const required = ["deterministic-time", "deterministic-randomness", "deterministic-scheduling"] as const;
  const missing = required.filter((capability) => !capabilities.has(capability));
  if (!claims.deterministicState || !claims.deterministicTime || !claims.deterministicRandomness || !claims.deterministicScheduling || missing.length) throw new Error(`Process world cannot use closed-deterministic certification without measured deterministic state, time, randomness, and scheduling${missing.length ? `; missing capabilities: ${missing.join(", ")}` : ""}.`);
  if (receipt.proofCoordinate.openRuntimeEffectKinds.length) throw new Error(`Process world has uncontrolled runtime effects: ${receipt.proofCoordinate.openRuntimeEffectKinds.join(", ")}.`);
}
function unique(values: string[]): string[] { return [...new Set(values)]; }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
