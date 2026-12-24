import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { CommandEvidence, EvidenceRole, ReproductionOracle } from "../contracts.js";
import { evaluateCompositionChecks, isCompositionStoredStatePredicate, parseServiceCompositionPlan, compositionInputPlacement, type ServiceCompositionPlan } from "../runtime/service-composition.js";
import { validatePostgresObservation } from "../runtime/postgres-state-observer.js";
import { verifyCompositionRecord } from "./composition-record.js";
import { correlatePostgresDispatch, postgresCompositionSessionLabel, type postgresSessionObservation } from "../runtime/postgres-session-observer.js";
import type { NodeDebuggerObservation } from "../runtime/node-debugger-observer.js";
import {validateAttachedFileTrace} from '../runtime/attached-file-trace.js';

const hex = z.string().regex(/^[a-f0-9]{64}$/u);
const recordSchema = z.object({
  id: z.string().uuid(), planId: z.string().regex(/^COMP-[a-f0-9]{64}$/u), planSha256: hex,
  applicationImage: z.string().regex(/^sha256:[a-f0-9]{64}$/u), engineBuildDigest: hex, recipeSha256: hex,
  treeBefore: hex, treeAfter: hex, startedAt: z.string(), completedAt: z.string(),
  artifact: z.string(), status: z.enum(["execution-failed", "checks-failed", "checks-passed"]),
  serviceRemoved: z.boolean(), service: z.record(z.string(), z.unknown()).optional(),
  observations: z.record(z.string(), z.record(z.string(), z.unknown())),
  checks: z.array(z.object({ id: z.string(), passed: z.boolean(), error: z.string().optional() }).passthrough()),
  preparation: z.object({ sourceSnapshotSha256: hex, executionTree: z.object({ rootSha256: hex, auxiliarySha256: hex }).passthrough() }).passthrough(),
}).passthrough();
type CompositionRecord = z.infer<typeof recordSchema>;

/** The command is a deterministic projection of a host-authenticated record.
 * Keep all raw values in that record; clocks/IDs must not be silently stripped
 * from raw evidence to pretend byte-for-byte execution determinism. */
export function compositionCommand(raw: unknown, plan: ServiceCompositionPlan, role: EvidenceRole, key: Uint8Array): CommandEvidence {
  const value = recordSchema.parse(raw);
  verifyCompositionRecord(raw, value.id, key);
  if (value.planSha256 !== parseServiceCompositionPlan(plan).sha256 || value.artifact !== `composition-${value.id}.json`
    || !isDeepStrictEqual(value.checks.map(check => check.id), plan.checks.map(check => check.id))) throw new Error("Composition record does not describe the exact frozen scenario and comparisons.");
  return {
    id: value.id, role, argv: ["resolve:service-composition", value.planId], cwd: ".",
    purpose: "Replay the complete frozen fresh-service scenario and preserve its independent predicate results.",
    exitCode: value.status === "execution-failed" ? null : value.status === "checks-passed" ? 0 : 1,
    signal: null,
    stdout: JSON.stringify({ encoding: "resolve-composition-checks@1", checks: Object.fromEntries(value.checks.map(check => [check.id, check.passed])) }),
    stderr: value.status === "execution-failed" ? JSON.stringify({ error: value.error ?? null, cleanupError: value.cleanupError ?? null }) : "",
    startedAt: value.startedAt, completedAt: value.completedAt, treeBefore: value.treeBefore, treeAfter: value.treeAfter,
    compositionProvenance: { adapter: "service-composition", adapterVersion: 1, planId: value.planId, recordArtifact: value.artifact, recordSha256: raw.hostReceipt.bodySha256, planSha256: value.planSha256 },
  };
}

/** Admission for functional predicate replay, not graph/world certification. */
export function validateCompositionCommand(command: CommandEvidence, raw: unknown, plan: ServiceCompositionPlan, key: Uint8Array): CompositionRecord {
  if (!isDeepStrictEqual(command, compositionCommand(raw, plan, command.role, key))) throw new Error("Composition command changed from its authenticated full scenario record.");
  const value = recordSchema.parse(raw);
  const recomputed=evaluateCompositionChecks(plan,value.observations);
  if(compositionInputPlacement(plan,value.preparation.inputReduction!==undefined)==='linux-volume'){
    if((value.preparation.nativeInput as {removed?:unknown}|undefined)?.removed!==true)throw new Error('Native composition input cleanup is unverified');
  }else if(value.preparation.nativeInput!==undefined)throw new Error('Unplanned native composition inputs');
  if(!isDeepStrictEqual(recomputed.map(check=>[check.id,check.passed,check.error??null]),value.checks.map(check=>[check.id,check.passed,check.error??null]))
    || value.status!=='execution-failed' && (value.status==='checks-passed')!==recomputed.every(check=>check.passed))throw new Error('Composition comparisons do not reconstruct from frozen observations.');
  if (value.status === "execution-failed" || !value.serviceRemoved || value.treeBefore !== value.treeAfter || value.checks.some(check => check.error)
    || value.service?.isolation !== "loopback-only" || value.service?.ready !== true
    || !isDeepStrictEqual(Object.keys(value.observations), plan.steps.map(step => step.id))) throw new Error("Composition was incomplete, source-mutating, or missing clean owned-service execution; it cannot prove a product symptom.");
  for (const step of plan.steps) {
    const observation = value.observations[step.id]!;
    if (step.kind === "state") {
      if (!isDeepStrictEqual(observation.plan, step.plan)) throw new Error("Stored-state observer changed its frozen projection.");
      validatePostgresObservation(step.plan, observation.observed);
      if (step.plan.includeIdentity && observation.serviceProcessId !== value.service?.processId) throw new Error("Database identity observation belongs to a different state owner.");
    }
    if (step.kind === "source" || step.kind === "application-setup") {
      const execution = (step.kind === "source" ? observation.execution : observation) as Record<string, unknown> | undefined;
      const tree = execution?.executionTree as Record<string, unknown> | undefined;
      const cleanup = execution?.cleanup as Record<string, unknown> | undefined;
      const mounts = execution?.mounts as Array<{ destination: string; writable: boolean }> | undefined;
      if (!execution || execution.exitCode !== 0 || execution.termination !== "completed" || cleanup?.removed !== true
        || execution.serviceProcessId !== value.service?.processId || execution.image !== value.applicationImage
        || execution.treeBefore !== value.treeBefore || execution.treeAfter !== value.treeAfter
        || execution.sourceSnapshotSha256 !== value.preparation.sourceSnapshotSha256 || tree?.rootSha256 !== value.preparation.executionTree.rootSha256
        || mounts?.filter(mount => mount.destination === "/work" && mount.writable === false).length !== 1
        || mounts.some(mount => mount.destination === "/resolve-support")) throw new Error("Composition lacks its exact application input, service, completion, mount, or cleanup witness.");
      if (step.kind === "source" && (!isDeepStrictEqual(observation.plan, step.plan) || observation.sourceIdentityPreserved !== true)) throw new Error("Composition source invocation changed from its frozen plan.");
      if(step.kind==='source'){
        const debuggerObservation=observation.sourceObservation as NodeDebuggerObservation|undefined;
        if(step.plan.observe?.traceOwnedFiles)validateAttachedFileTrace(debuggerObservation?.attachedFileTrace,debuggerObservation?.processIsolation?.targetUid??0);
        else if(debuggerObservation?.attachedFileTrace!==undefined)throw new Error('Composition contains file tracing outside its frozen observation plan.');
      }
      if (step.kind === "source" && step.plan.databaseObservation) {
        const database = z.object({ serviceProcessId: z.string(), applicationCommandId: z.string(), label: z.string(),
          observation: z.object({ label: z.string(), gaps: z.array(z.string()), sessions: z.array(z.unknown()).min(1) }).passthrough(),
          error: z.never().optional(),
        }).passthrough().parse(observation.databaseObservation);
        if (database.serviceProcessId !== value.service?.processId || database.applicationCommandId !== observation.commandId
          || database.label !== postgresCompositionSessionLabel(value.planId, step.id)
          || database.observation.label !== database.label || database.observation.gaps.length) throw new Error("Composition database sessions lack their exact owned service/process, stable step label, or complete observation.");
        const wire = (observation.sourceObservation as NodeDebuggerObservation | undefined)?.postgresWire;
        if (wire) {
          const correlation = correlatePostgresDispatch(wire, database.observation as ReturnType<typeof postgresSessionObservation>);
          if (correlation.gaps.length || !isDeepStrictEqual(correlation, observation.databaseDispatch)) throw new Error("Composition protocol observation is incomplete or changed; observer failures cannot establish product behavior.");
        }
      }
    }
  }
  return value;
}

/** Candidate source may change; the fixture, predicates, infrastructure,
 * engine and non-source input universe must not. A replay can be genuine yet
 * fail to isolate the effect of the patch if any of those changed. */
export function validateCompositionReplayInputs(before: unknown, after: unknown): void {
  const left = recordSchema.parse(before), right = recordSchema.parse(after);
  for (const field of ["planId", "planSha256", "recipeSha256", "applicationImage", "engineBuildDigest"] as const) {
    if (left[field] !== right[field]) throw new Error(`Composition replay changed frozen ${field}; re-establish the baseline instead of attributing the result to the patch.`);
  }
  if (left.preparation.executionTree.auxiliarySha256 !== right.preparation.executionTree.auxiliarySha256) throw new Error("Composition replay changed non-source execution inputs; dependency, generated input, or ignored-file drift cannot prove a source fix.");
  if (left.service?.processId === right.service?.processId) throw new Error("Composition replay reused the same state owner instead of a fresh isolated service.");
}

/** A database reproduction must distinguish actual stored-state predicates.
 * Setup/fault receipts and arbitrary service stdout cannot stand in for that.
 * Unmentioned checks remain controls and must already pass. */
export function validateCompositionReproductionPair(command: CommandEvidence, plan: ServiceCompositionPlan, buggy: ReproductionOracle, fixed: ReproductionOracle): void {
  const left = buggy.semantic, right = fixed.semantic;
  if (!left || !right || !isDeepStrictEqual(left.contract, right.contract)) throw new Error("Composition reproduction needs two semantic oracles for the same source-grounded contract.");
  const expected = (oracle: ReproductionOracle) => {
    if (Object.keys(oracle).some(key => key !== "semantic")) throw new Error("Composition reproduction uses structured predicate assertions, not broad stdout or exit-code matches.");
    const result = new Map<string, boolean>();
    for (const assertion of oracle.semantic!.assertions) {
      if (assertion.kind !== "json" || assertion.channel !== "stdout" || assertion.operator !== "equals" || typeof assertion.value !== "boolean"
        || !/^\/checks\/[A-Za-z][A-Za-z0-9_-]{0,79}$/u.test(assertion.pointer)) throw new Error("Composition oracle must select a frozen check by /checks/<id> with a boolean expected result.");
      const id = assertion.pointer.slice(8);
      if (!plan.checks.some(check => check.id === id) || result.has(id)) throw new Error("Composition oracle names an unknown or duplicate predicate.");
      result.set(id, assertion.value);
    }
    return result;
  };
  const before = expected(buggy), after = expected(fixed);
  if (!isDeepStrictEqual([...before.keys()].sort(), [...after.keys()].sort()) || [...after.values()].some(value => value !== true)) throw new Error("Buggy/fixed composition oracles must use the same predicates and require them all to pass after the fix.");
  const symptoms = new Set([...before].filter(([, passed]) => !passed).map(([id]) => id));
  if (!plan.checks.some(check => symptoms.has(check.id) && isCompositionStoredStatePredicate(plan, check))) throw new Error("Composition reproduction lacks a discriminating independent stored-row predicate; metadata and self-comparisons are not product symptoms.");
  const observed = JSON.parse(command.stdout).checks as Record<string, boolean>;
  if (plan.checks.some(check => !symptoms.has(check.id) && observed[check.id] !== true)) throw new Error("A non-symptom control failed; repair scenario setup or classify the missing observation before recording a defect.");
}
