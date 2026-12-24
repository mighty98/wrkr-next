import { isDeepStrictEqual } from "node:util";
import type { CommandEvidence } from "../contracts.js";
import type { FailureInteraction, FailureInvariant } from "../runtime/types.js";

/** Code-free, frozen assertions. Their evaluation proves only the declared
 * assertion on this observation, not the intent or completeness of the rule. */
export interface InvariantOutputCheck {
  when: Record<string, string>;
  transitionId?: string | undefined;
  stepId?: string | undefined;
  channel: "stdout-json" | "stderr-json";
  path: Array<string | number>;
  expectedJson: string;
}

export function validateInvariantChecks(invariant: FailureInvariant, vectors: ReadonlyMap<string, { values: string[] }>): void {
  if (invariant.checks === undefined) return;
  if (!invariant.checks.length || invariant.checks.length > 64) throw new Error(`Invariant '${invariant.id}' requires 1..64 output checks when supplied.`);
  for (const check of invariant.checks) {
    if (check.transitionId !== undefined && (typeof check.transitionId !== "string" || !check.transitionId.trim() || check.transitionId.length > 200 || check.channel !== "stdout-json")) throw new Error(`Invariant '${invariant.id}' has an invalid transition scope.`);
    if (check.stepId !== undefined && (check.transitionId === undefined || typeof check.stepId !== "string" || !check.stepId.trim() || check.stepId.length > 200)) throw new Error(`Invariant '${invariant.id}' observation step requires a transition scope.`);
    if (!["stdout-json", "stderr-json"].includes(check.channel) || !Array.isArray(check.path) || check.path.length > 32
      || !check.path.every(part => typeof part === "string" && part.length <= 500 || Number.isSafeInteger(part) && Number(part) >= 0)) throw new Error(`Invariant '${invariant.id}' has an invalid observation coordinate.`);
    if (typeof check.expectedJson !== "string" || check.expectedJson.length > 20_000) throw new Error(`Invariant '${invariant.id}' has an invalid expected JSON value.`);
    try { JSON.parse(check.expectedJson); } catch { throw new Error(`Invariant '${invariant.id}' expectedJson must be valid JSON.`); }
    if (!check.when || typeof check.when !== "object" || Array.isArray(check.when)) throw new Error(`Invariant '${invariant.id}' requires an explicit when object.`);
    for (const [id, value] of Object.entries(check.when)) if (!invariant.vectorIds.includes(id) || !vectors.get(id)?.values.includes(value))
      throw new Error(`Invariant '${invariant.id}' check references an unknown control assignment '${id}=${value}'.`);
  }
}

export function evaluateInvariantChecks(invariant: FailureInvariant, interaction: FailureInteraction, command: CommandEvidence): {
  invariantId: string; status: "passed" | "failed" | "unavailable"; checks: number; reason: string;
} {
  const checks = (invariant.checks ?? []).filter(check => (!check.transitionId || interaction.transitionPath.includes(check.transitionId)) && Object.entries(check.when).every(([id, value]) => interaction.assignment[id] === value));
  if (!checks.length) return { invariantId: invariant.id, status: "unavailable", checks: 0, reason: "No frozen executable check applies to this assignment." };
  for (const check of checks) {
    let observed: unknown, expected: unknown;
    try { observed = JSON.parse(check.channel === "stdout-json" ? command.stdout : command.stderr); expected = JSON.parse(check.expectedJson); }
    catch { return { invariantId: invariant.id, status: "failed", checks: checks.length, reason: "Observed output or frozen expectation is not valid JSON." }; }
    if (check.transitionId) {
      const envelope = observed as { value?: { steps?: Array<{ id?: string }> } } | null;
      const steps = envelope?.value?.steps;
      const matches = Array.isArray(steps) ? steps.filter(step => step?.id === (check.stepId ?? check.transitionId)) : [];
      if (matches.length !== 1) return { invariantId: invariant.id, status: "failed", checks: checks.length, reason: "The scoped product observation step is absent or ambiguous." };
      observed = matches[0];
    }
    for (const part of check.path) {
      if (observed === null || typeof observed !== "object" || !Object.hasOwn(observed, part))
        return { invariantId: invariant.id, status: "failed", checks: checks.length, reason: "The asserted observation path is absent." };
      observed = (observed as Record<string | number, unknown>)[part];
    }
    if (!isDeepStrictEqual(observed, expected)) return { invariantId: invariant.id, status: "failed", checks: checks.length, reason: "Observed value differs from the frozen expectation." };
  }
  return { invariantId: invariant.id, status: "passed", checks: checks.length, reason: "All applicable frozen output checks passed; intended semantics and impact completeness require separate evidence." };
}
