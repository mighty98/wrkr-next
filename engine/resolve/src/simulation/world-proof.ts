import type { VerifyCommandTemporalControl } from "./temporal-control-observation.js";
import type { CommandEvidence } from "../contracts.js";
import { isDeepStrictEqual } from "node:util";
import type { RuntimeState } from "../runtime/types.js";
import { nerveGraphDigest } from "../runtime/nerve-graph.js";
import { verifyPersistedOwnedNodeWorldProof, type OwnedNodeWorldProof } from "./owned-node-world.js";
import { verifyPersistedOwnedScenarioWorldProof, type OwnedScenarioWorldProof } from "./owned-scenario-world.js";
import { verifyPersistedOwnedProcessWorldProof, type OwnedProcessWorldProof } from "./owned-process-world.js";
import { verifyPersistedOwnedAsyncModuleWorldProof, type OwnedAsyncModuleWorldProof } from "./owned-async-module-world.js";
import { verifyPersistedOwnedCompositionWorldProof, type OwnedCompositionWorldProof } from "./owned-composition-world.js";

export type ExecutableWorldProof = OwnedNodeWorldProof | OwnedScenarioWorldProof | OwnedProcessWorldProof | OwnedAsyncModuleWorldProof | OwnedCompositionWorldProof;

export async function verifyPersistedExecutableWorldProof(proof: ExecutableWorldProof, key: Uint8Array, commands: readonly CommandEvidence[], evidenceRoot?: string, verifyTemporalControl?: VerifyCommandTemporalControl): Promise<void> {
  if (proof.adapter === "resolve-owned-composition-world@1") {
    if (!evidenceRoot) throw new Error("Persisted composition verification requires its explicit evidence root.");
    await verifyPersistedOwnedCompositionWorldProof(proof, key, commands, evidenceRoot);
  }
  else if (proof.adapter === "resolve-owned-async-module-world@1") verifyPersistedOwnedAsyncModuleWorldProof(proof, key, commands);
  else if (proof.adapter === "resolve-owned-node-scenario-world@1") verifyPersistedOwnedScenarioWorldProof(proof, key, commands, verifyTemporalControl);
  else if (proof.adapter === "resolve-owned-process-world@1") {
    if (!evidenceRoot) throw new Error("Persisted process-world verification requires its explicit evidence root.");
    verifyPersistedOwnedProcessWorldProof(proof, key, commands, evidenceRoot);
  }
  else verifyPersistedOwnedNodeWorldProof(proof, key, commands);
}

/** A valid old certificate is not admission for a changed runtime ledger.
 * Reconstruct the certificate first, then compare its frozen coordinates with
 * the current state before caching, reporting final validation or publication. */
export function assertExecutableWorldProofLedger(proof: ExecutableWorldProof, state: RuntimeState): void {
  const counter = state.counterfactualProof, phases = state.simulationAttempts;
  const base = state.impactDiscovery?.nerveGraph, fixed = state.graphFrontierSession?.graph;
  const before = proof.candidate.executions.find(execution => execution.phase === "before");
  const after = proof.candidate.executions.find(execution => execution.phase === "after");
  if (!counter || !phases || !base || !fixed || !before || !after
    || before.sourceDigest !== counter.revertedTreeDigest || after.sourceDigest !== counter.fixedTreeDigest || after.patchDigest !== counter.patchSha256
    || !isDeepStrictEqual(proof.commandBindings, { before: phases.beforeCommandIds, after: phases.afterCommandIds, counterfactual: phases.counterfactualCommandIds })
    || nerveGraphDigest(proof.graphs.base) !== nerveGraphDigest(base) || nerveGraphDigest(proof.graphs.fixed) !== nerveGraphDigest(fixed)) throw new Error("World proof no longer matches the current patch, source, graph or attempt ledger.");
  if (proof.adapter === "resolve-owned-composition-world@1") {
    if (proof.patchSha256 !== counter.patchSha256 || proof.assuranceScope !== (state.impactDiscovery?.assuranceScope ?? "global")
      || !isDeepStrictEqual(proof.bindings, state.changeImpact?.proofBindings ?? [])
      || !isDeepStrictEqual(proof.fixedProofPlan ?? null, state.fixedProofPlan ?? null)
      || !isDeepStrictEqual(proof.targetReceipts, state.nerveCompositionExecutionReceipts ?? [])
      || !isDeepStrictEqual(proof.buggyOracle, state.reproduction?.buggyOracle)
      || !isDeepStrictEqual(proof.fixedOracle, state.reproduction?.fixedOracle)) throw new Error("Composition proof no longer matches the frozen oracle or obligation ledger.");
  } else if ("obligations" in proof) {
    if (!isDeepStrictEqual(proof.obligations.frozen, state.impactDiscovery?.proofObligations)
      || !isDeepStrictEqual(proof.obligations.bindings, state.changeImpact?.proofBindings ?? [])
      || !isDeepStrictEqual(proof.obligations.fixedProofPlan ?? null, state.fixedProofPlan ?? null)
      || !isDeepStrictEqual(proof.obligations.targetReceipts, state.nerveTargetExecutionReceipts ?? [])) throw new Error("World proof no longer matches the current obligation ledger.");
  }
}
