import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { CommandEvidence, ReproductionOracle } from "../contracts.js";
import { loadCompositionEvidence } from "./composition-artifacts.js";
import { validateCompositionReplayInputs, validateCompositionReproductionPair } from "./composition-command.js";
import { evaluateOracle } from "./oracle.js";
import { microWorldObservedReplayDigest, type RepetitionPolicyReceipt } from "../simulation/microworld.js";

/** Authenticate the full phase set before graph/world admission. A passing
 * phase contract is not a graph certificate and must never replace target
 * semantic execution or independent regression obligations. */
export async function loadCompositionProofAttempts(input: {
  evidenceDirectory: string;
  before: CommandEvidence[]; after: CommandEvidence[]; counterfactual: CommandEvidence[];
  baseTreeDigest: string; fixedTreeDigest: string;
  buggyOracle: ReproductionOracle; fixedOracle: ReproductionOracle;
}) {
  if (input.before.length !== 1 || input.after.length !== 2 || input.counterfactual.length !== 1) throw new Error("Composition proof requires exactly B0/F/F/B1, with four distinct attempts.");
  if (!/^[a-f0-9]{64}$/u.test(input.baseTreeDigest) || !/^[a-f0-9]{64}$/u.test(input.fixedTreeDigest)
    || input.baseTreeDigest === input.fixedTreeDigest) throw new Error("Composition proof requires distinct exact base and fixed source coordinates.");
  const phases = ["before", "after", "counterfactual"] as const;
  const commands = phases.flatMap(phase => input[phase]);
  if (new Set(commands.map(command => command.id)).size !== 4) throw new Error("Composition proof cannot reuse an attempt across phases.");
  const loaded = await Promise.all(commands.map(command => loadCompositionEvidence(command, input.evidenceDirectory)));
  const first = loaded[0]!;
  validateCompositionReproductionPair(commands[0]!, first.plan, input.buggyOracle, input.fixedOracle);
  const services = loaded.map(item => item.record.service?.processId);
  if (services.some(id => typeof id !== "string" || !id) || new Set(services).size !== 4) throw new Error("Composition proof requires a fresh owned state service per attempt.");
  for (const item of loaded.slice(1)) validateCompositionReplayInputs(first.record, item.record);
  let index = 0;
  const attempts = phases.flatMap(phase => input[phase].map(command => {
    const evidence = loaded[index++]!;
    const expectedTree = phase === "after" ? input.fixedTreeDigest : input.baseTreeDigest;
    if (command.treeBefore !== expectedTree || command.treeAfter !== expectedTree) throw new Error(`Composition ${phase} attempt does not bind the expected unchanged source tree.`);
    const expected = phase === "after" ? input.fixedOracle : input.buggyOracle;
    const forbidden = phase === "after" ? input.buggyOracle : input.fixedOracle;
    if (!evaluateOracle(command, expected) || evaluateOracle(command, forbidden)) throw new Error(`Composition ${phase} attempt does not distinguish the frozen buggy/fixed contracts.`);
    const baseline = phase === "after" ? loaded[1]! : first;
    if (evidence.record.preparation.sourceSnapshotSha256 !== baseline.record.preparation.sourceSnapshotSha256) throw new Error(`Composition ${phase} changed its measured source snapshot within the same source phase.`);
    if (!isDeepStrictEqual(evidence.record.checks, baseline.record.checks)) throw new Error(`Composition ${phase} changed the frozen predicate vector within its source phase.`);
    return { phase, commandId: command.id, sourceTreeDigest: expectedTree,
      recordSha256: command.compositionProvenance!.recordSha256,
      planId: command.compositionProvenance!.planId,
      serviceProcessId: evidence.record.service!.processId,
      sourceSnapshotSha256: evidence.record.preparation.sourceSnapshotSha256,
    };
  }));
  return { schemaVersion: 1 as const, claim: "authenticated-composition-phase-replay" as const,
    certifies: false as const, plan: first.plan, attempts,
    note: "Four authenticated phase attempts, fixed stimuli and non-source inputs, fresh state owners and frozen predicate outcomes. No graph closure, target attribution, regression discharge, reduced-world equivalence or performance claim." };
}

/** Fresh owner identity is evidence of isolation, not equality of all initial
 * state or control over every scheduler. Preserve that distinction in the
 * kernel input. The caller must still establish boundaries and graph coverage. */
export async function loadCompositionObservedRepetition(input: Parameters<typeof loadCompositionProofAttempts>[0]) {
  const phaseReplay = await loadCompositionProofAttempts(input);
  const observedReplay: NonNullable<RepetitionPolicyReceipt["observedReplay"]> = {
    scope: "recorded-attempts-only",
    projectionSha256: hash(phaseReplay.plan.checks),
    initializationContractSha256: hash(phaseReplay.plan),
    attempts: phaseReplay.attempts.map(attempt => ({ attemptId: attempt.commandId,
      recordSha256: attempt.recordSha256, stateOwnerSha256: hash(attempt.serviceProcessId) })),
  };
  return { phaseReplay, observedReplay, resetEvidenceSha256: microWorldObservedReplayDigest(observedReplay) };
}

function hash(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))) : item);
  return createHash("sha256").update(canonical).digest("hex");
}
