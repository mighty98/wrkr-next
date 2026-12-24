import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { sourceProcessPlanSchema, sourceProcessProgram } from "./source-process-plan.js";
import { postgresObservationSchema, postgresObservationSql } from "./postgres-state-observer.js";
import {rowProjectionSchema,projectPostgresRow} from './composition-row-projection.js';

const id = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u);
const command = z.array(z.string().max(64_000)).min(1).max(64);
const step = z.discriminatedUnion("kind", [
  z.object({ id, kind: z.literal("state"), driver: z.literal("postgres"), plan: postgresObservationSchema, timeoutSeconds: z.number().int().min(1).max(60).default(30) }).strict(),
  z.object({ id, kind: z.literal("application-setup"), argv: command, cwd: z.string().default("."), scratchDirectories: z.array(z.string()).max(4).default([]), timeoutSeconds: z.number().int().min(1).max(600).default(120) }).strict(),
  z.object({ id, kind: z.literal("source"), role: z.enum(["setup", "action"]), cwd: z.string().default("."), plan: sourceProcessPlanSchema, timeoutSeconds: z.number().int().min(1).max(600).default(120) }).strict(),
  z.object({ id, kind: z.literal("service"), role: z.enum(["setup", "fault", "observe"]), argv: command, stdin: z.string().max(1_000_000).optional(), output: z.enum(["text", "json"]).default("text"), timeoutSeconds: z.number().int().min(1).max(60).default(30) }).strict(),
]);
const coordinate = z.object({ stepId: id, path: z.array(z.union([z.string().refine(key => !["__proto__", "prototype", "constructor"].includes(key)), z.number().int().nonnegative()])).max(32) }).strict();
export const serviceCompositionPlanSchema = z.object({
  schemaVersion: z.literal(1), serviceId: z.string().min(1).max(64),
  inputPlacement: z.enum(['host-bind','linux-volume']).optional(),
  inputReductionPlacement: z.enum(['host-bind','linux-volume']).optional(),
  reductionInputSource: z.enum(['current-checkout','frozen-reference']).optional(),
  timeoutSeconds: z.number().int().min(30).max(1800).default(300),
  environment: z.record(z.string(), z.string().nullable()).default({}),
  steps: z.array(step).min(3).max(64),
  checks: z.array(z.object({ id, left: coordinate, operator: z.enum(["equals", "not-equals", "contains"]),
    right: z.union([z.object({ literal: z.unknown() }).strict(), z.object({ reference: coordinate, projection:rowProjectionSchema.optional() }).strict()]),
  }).strict()).min(1).max(128),
}).strict();
export type ServiceCompositionPlan = z.infer<typeof serviceCompositionPlanSchema>;

/** Placement is a frozen execution policy, not a behavioral equivalence claim. */
export function compositionInputPlacement(plan:ServiceCompositionPlan,reduced:boolean){
  return (reduced?plan.inputReductionPlacement:undefined)??plan.inputPlacement??'host-bind';
}

/** Only projected stored rows (or their count/cells), not transport identity,
 * schema metadata or a containing envelope, can discriminate a data defect.
 * Controls may still compare metadata. A predicate against itself cannot
 * distinguish product behavior, regardless of which comparison operator it uses. */
export function isCompositionStoredStatePredicate(plan: ServiceCompositionPlan, check: ServiceCompositionPlan["checks"][number]): boolean {
  if ("reference" in check.right && check.left.stepId === check.right.reference.stepId
    && isDeepStrictEqual(check.left.path.map(String), check.right.reference.path.map(String))) return false;
  const coordinates = [check.left, ...("reference" in check.right ? [check.right.reference] : [])];
  return coordinates.some(coordinate => isCompositionStoredStateCoordinate(plan, coordinate));
}

export function isCompositionStoredStateCoordinate(plan: ServiceCompositionPlan, { stepId, path }: ServiceCompositionPlan["checks"][number]["left"]): boolean {
    const owner = plan.steps.find(step => step.id === stepId);
    if (owner?.kind !== "state" || path[0] !== "observed" || path[1] !== "relations" || path[3] !== "rows") return false;
    const selector = owner.plan.selectors.find(selector => selector.id === path[2]);
    if (!selector) return false;
    if (path.length === 4 || path.length === 5 && path[4] === "length") return true;
    const row = path[4];
    if (!(typeof row === "number" && Number.isSafeInteger(row) && row >= 0
      || typeof row === "string" && /^(?:0|[1-9][0-9]*)$/u.test(row))) return false;
    return path.length === 5 || path.length === 6 && selector.columns.includes(String(path[5]));
}

/** Equality of a containing object implies equality of its included rows only
 * when that comparison passed. A failed envelope cannot locate the difference
 * in rows rather than metadata. Keep this implication distinct from a direct
 * row discriminator; do not rewrite the original frozen check. */
export interface CompositionStoredStateProjection {
  coordinate: ServiceCompositionPlan["checks"][number]["left"];
  basis: "direct-row-predicate" | "implied-by-passing-envelope-equality";
}
export function compositionStoredStateProjections(plan: ServiceCompositionPlan, check: ServiceCompositionPlan["checks"][number], passed: boolean): CompositionStoredStateProjection[] {
  if ("reference" in check.right && check.left.stepId === check.right.reference.stepId
    && isDeepStrictEqual(check.left.path.map(String), check.right.reference.path.map(String))) return [];
  const coordinates = [check.left, ...("reference" in check.right ? [check.right.reference] : [])];
  return coordinates.flatMap<CompositionStoredStateProjection>(coordinate => {
    if (isCompositionStoredStateCoordinate(plan, coordinate)) return [{ coordinate, basis: "direct-row-predicate" as const }];
    if (!passed || check.operator !== "equals") return [];
    const owner = plan.steps.find(step => step.id === coordinate.stepId);
    if (owner?.kind !== "state") return [];
    return owner.plan.selectors.flatMap(selector => {
      const rows = ["observed", "relations", selector.id, "rows"];
      if (coordinate.path.length >= rows.length || !coordinate.path.every((part, index) => part === rows[index])) return [];
      return [{ coordinate: { stepId: coordinate.stepId, path: rows }, basis: "implied-by-passing-envelope-equality" as const }];
    });
  });
}

/** A role label is not a read-only guarantee. Only the owned state adapter is
 * known not to mutate the service; setup/fault/observe commands all intervene. */
export function interveningCompositionOperations(plan: ServiceCompositionPlan, fromStepId: string, toStepId: string): string[] {
  const from = plan.steps.findIndex(step => step.id === fromStepId), to = plan.steps.findIndex(step => step.id === toStepId);
  if (from < 0 || to <= from) throw new Error("Composition observation interval has invalid ordered endpoints.");
  return plan.steps.slice(from + 1, to).filter(step => step.kind !== "state").map(step => step.id);
}

/** Planning feedback, not execution evidence. Do not silently rewrite frozen
 * scenarios or reject useful functional checks just because effect tracing is
 * incomplete. Report fixable measurement gaps before expensive preparation. */
export function serviceCompositionObservationPlan(plan: ServiceCompositionPlan) {
  return plan.steps.flatMap((action, index) => {
    if (action.kind !== "source" || action.role !== "action" || !action.plan.databaseObservation) return [];
    const states = plan.steps.flatMap((step, position) => step.kind === "state" && step.plan.includeIdentity ? [{ step, position }] : []);
    const before = states.filter(item => item.position < index).at(-1);
    const after = states.find(item => item.position > index);
    const interveningSteps = after ? interveningCompositionOperations(plan, action.id, after.step.id) : [];
    const beforeInterveningSteps = before ? interveningCompositionOperations(plan, before.step.id, action.id) : [];
    const missingBeforeRelations = after?.step.plan.selectors.filter(selector => !before?.step.plan.selectors.some(other =>
      other.schema === selector.schema && other.table === selector.table)).map(selector => ({ schema: selector.schema, table: selector.table })) ?? [];
    const gaps = [
      ...(!action.plan.observe ? [{ code: "missing-source-window", action: "Declare the target invocation and exact production source paths to observe." }] : []),
      ...(!before ? [{ code: "missing-before-identity", action: "Add an includeIdentity:true state observation before this action, including the first action." }] : []),
      ...(!after ? [{ code: "missing-after-identity", action: "Add an includeIdentity:true state observation immediately after this action." }] : []),
      ...(before && missingBeforeRelations.length ? [{ code: "unpaired-relations", action: "Observe the intended post-state relations before this action too; preserve the intended row filters and projected columns." }] : []),
      ...(interveningSteps.length ? [{ code: "intervening-operations", action: "Capture state immediately after the action, before other source, setup or raw service operations; otherwise their effects remain unresolved." }] : []),
      ...(beforeInterveningSteps.length ? [{ code: "intervening-before-operations", action: "Capture a fresh before-state after setup, fault installation or other service operations and immediately before the action; an earlier snapshot cannot isolate this action's effects." }] : []),
    ];
    return [{ stepId: action.id, beforeStepId: before?.step.id ?? null, afterStepId: after?.step.id ?? null,
      interveningSteps, beforeInterveningSteps, missingBeforeRelations, gaps, certifies: false as const }];
  });
}

export function parseServiceCompositionPlan(raw: unknown) {
  const plan = serviceCompositionPlanSchema.parse(raw), ids = new Set<string>();
  for (const value of Object.values(plan.environment)) for (const placeholder of value?.match(/\$\{[^}]*\}/gu) ?? []) {
    if (!/^\$\{service\.(?:host|port|env\.[A-Z][A-Z0-9_]*)\}$/u.test(placeholder)) throw new Error(`Unsupported composition environment binding: ${placeholder}`);
  }
  for (const step of plan.steps) {
    if (ids.has(step.id)) throw new Error(`Duplicate composition step: ${step.id}`);
    ids.add(step.id);
    if (step.kind === "source") sourceProcessProgram(step.plan, {}, "plan-validation");
    if (step.kind === "state") postgresObservationSql(step.plan);
  }
  if (!plan.steps.some(step => step.kind === "source" && step.role === "action")) throw new Error("Composition requires an actual source action, not only setup commands.");
  const observed = new Set(plan.steps.filter(step => step.kind === "state" || step.kind === "service" && step.role === "observe").map(step => step.id));
  if (!observed.size) throw new Error("Composition requires an independent service-state observation.");
  const checkIds = new Set<string>();
  for (const check of plan.checks) {
    if (checkIds.has(check.id)) throw new Error(`Duplicate composition check: ${check.id}`);
    checkIds.add(check.id);
    if (!ids.has(check.left.stepId) || "reference" in check.right && !ids.has(check.right.reference.stepId)) throw new Error("Composition check references an unknown step.");
    if('reference' in check.right && check.right.projection){
      const point=check.right.reference,owner=plan.steps.find(step=>step.id===point.stepId);
      if(owner?.kind!=='state' || !isCompositionStoredStateCoordinate(plan,point) || point.path.length!==5)throw new Error('Row projection requires one independently observed stored row.');
      const selector=owner.plan.selectors.find(item=>item.id===point.path[2])!;
      if(check.right.projection.fields.some(field=>!selector.columns.includes(field.column))
        || new Set(check.right.projection.fields.map(field=>field.name)).size!==check.right.projection.fields.length)throw new Error('Row projection has unobserved columns or duplicate output fields.');
    }
    if (!("reference" in check.right) && !Object.prototype.hasOwnProperty.call(check.right, "literal")) throw new Error("Composition comparison requires an explicit literal or observation reference.");
  }
  if (!plan.checks.some(check => observed.has(check.left.stepId) || "reference" in check.right && observed.has(check.right.reference.stepId))) throw new Error("Composition checks must observe service state, not merely a command exit or a claimed call.");
  for (const step of plan.steps) {
    if (step.kind !== 'source') continue;
    for (const [index, call] of step.plan.steps.entries()) {
      if (call.onError !== 'continue') continue;
      const literalsAt = (suffix: string[]) => plan.checks.flatMap(check =>
        check.operator === 'equals' && check.left.stepId === step.id
        && isDeepStrictEqual(check.left.path.map(String), ['observation','steps',String(index),...suffix])
        && 'literal' in check.right ? [check.right.literal] : []);
      const outcomes = literalsAt(['outcome']);
      if (outcomes.length !== 1 || typeof outcomes[0] !== 'string' || !['returned','threw'].includes(outcomes[0])) {
        throw new Error(`Continued call '${step.id}/${call.id}' requires one frozen equality check on its observation.steps[${index}].outcome (returned or threw).`);
      }
      if (outcomes[0] === 'threw') {
        const phases = literalsAt(['error','phase']);
        const discriminators = [...literalsAt(['error','code']), ...literalsAt(['error','message'])];
        if (phases.length !== 1 || typeof phases[0] !== 'string' || !['resolve-target','import-source','materialize-arguments','call-target','capture-result'].includes(phases[0])
          || !discriminators.some(value => typeof value === 'string' && value.length > 0)) {
          throw new Error(`Continued error '${step.id}/${call.id}' requires frozen equality checks on error.phase and a nonempty error.code or error.message; an arbitrary exception is not the expected fault.`);
        }
      }
    }
  }
  const canonicalJson = JSON.stringify(plan, (_key, value) => {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Composition plans require finite JSON values.");
    return value;
  });
  return { plan, canonicalJson, sha256: createHash("sha256").update(canonicalJson).digest("hex") };
}

export interface CompositionHost {
  state: (step: Extract<ServiceCompositionPlan["steps"][number], {kind:"state"}>, service: Record<string, unknown>) => Promise<Record<string, unknown>>;
  start: (serviceId: string) => Promise<Record<string, unknown>>;
  application: (step: Extract<ServiceCompositionPlan["steps"][number], {kind:"application-setup"}>, service: Record<string, unknown>, environment: Record<string, string | null>) => Promise<Record<string, unknown>>;
  source: (step: Extract<ServiceCompositionPlan["steps"][number], {kind:"source"}>, service: Record<string, unknown>, environment: Record<string, string | null>) => Promise<Record<string, unknown>>;
  service: (step: Extract<ServiceCompositionPlan["steps"][number], {kind:"service"}>, service: Record<string, unknown>) => Promise<Record<string, unknown>>;
  stop: (service: Record<string, unknown>) => Promise<void>;
  progress: (event: Record<string, unknown>) => Promise<void>;
}

export function serviceCompositionEnvironment(plan: ServiceCompositionPlan, service: Record<string, unknown>): Record<string, string | null> {
  return Object.fromEntries(Object.entries(plan.environment).map(([key, value]) => [key, value === null ? null : value.replace(/\$\{service\.(host|port|env\.[A-Z][A-Z0-9_]*)\}/gu, (_match, field: string) => {
    const resolved = field.startsWith("env.") ? (service.syntheticEnvironment as Record<string, string> | undefined)?.[field.slice(4)] : service[field];
    if (typeof resolved !== "string" && typeof resolved !== "number") throw new Error(`Unknown composition service binding: ${field}`);
    return String(resolved);
  })]));
}

export async function executeServiceComposition(plan: ServiceCompositionPlan, host: CompositionHost) {
  let service: Record<string, unknown> | undefined, error: string | undefined, cleanupError: string | undefined;
  const observations: Record<string, Record<string, unknown>> = Object.create(null);
  const stepTimings: Array<{stepId:string;startedAt:string;declaredTimeoutSeconds:number;remainingCompositionSeconds:number;
    effectiveTimeoutSeconds:number;completedAt?:string;outcome?:"observed"|"failed"}> = [];
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + plan.timeoutSeconds * 1000;
  try {
    service = await host.start(plan.serviceId);
    const environment = serviceCompositionEnvironment(plan, service);
    for (const declared of plan.steps) {
      const remaining = Math.ceil((deadline - Date.now()) / 1000);
      if (remaining <= 0) throw new Error(`Composition exhausted its total ${plan.timeoutSeconds}s execution window before '${declared.id}'.`);
      const step = { ...declared, timeoutSeconds: Math.min(declared.timeoutSeconds, remaining) };
      const timing = {stepId:step.id,startedAt:new Date().toISOString(),declaredTimeoutSeconds:declared.timeoutSeconds,
        remainingCompositionSeconds:remaining,effectiveTimeoutSeconds:step.timeoutSeconds};
      stepTimings.push(timing);
      await host.progress({ ...timing, phase: "started" });
      let result: Record<string, unknown>;
      if (step.kind === "state") {
        result = await host.state(step, service);
        observations[step.id] = result;
      } else if (step.kind === "application-setup") {
        result = await host.application(step, service, environment);
        observations[step.id] = result;
        if (result.exitCode !== 0) throw new Error(`Composition setup '${step.id}' failed; retained execution: ${String(result.artifact)}`);
      } else if (step.kind === "source") {
        result = await host.source(step, service, environment);
        observations[step.id] = result;
        const observation = result.observation as { steps: Array<{ outcome: string; error?: { phase?: string } }>; cleanup: Array<{ outcome: string }>; observationGaps?: unknown[] };
        if (observation.observationGaps?.length || observation.cleanup.some(item => item.outcome !== "returned") || observation.steps.some(item => item.outcome === "threw" && (step.role === "setup" || item.error?.phase !== "call-target"))) throw new Error(`Composition source '${step.id}' had an initialization, adapter, observation or cleanup failure; retained execution: ${String(result.artifact)}`);
      } else {
        result = await host.service(step, service);
        observations[step.id] = result;
        if (result.exitCode !== 0) throw new Error(`Composition service step '${step.id}' failed; retained execution: ${String(result.artifact)}`);
        if (step.output === "json") result = { ...result, parsed: JSON.parse(String(result.stdout)) };
      }
      observations[step.id] = result;
      Object.assign(timing,{completedAt:new Date().toISOString(),outcome:"observed"});
      await host.progress({ stepId: step.id, phase: "observed", result });
    }
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
    const active=stepTimings.at(-1);
    if(active && !active.completedAt) Object.assign(active,{completedAt:new Date().toISOString(),outcome:"failed"});
  }
  finally {
    if (service) try { await host.stop(service); } catch (cause) { cleanupError = String(cause); }
  }
  const checks=evaluateCompositionChecks(plan,observations);
  return { schemaVersion: 1, startedAt, completedAt: new Date().toISOString(), service, observations, checks, stepTimings,
    status: error || cleanupError ? "execution-failed" : checks.every(check => check.passed) ? "checks-passed" : "checks-failed",
    ...(error ? { error } : {}), ...(cleanupError ? { cleanupError } : {}), serviceRemoved: Boolean(service) && !cleanupError, certifies: false };
}

/** Re-evaluate frozen comparisons from observations when reopening evidence;
 * the producer's signed booleans are not themselves a correctness oracle. */
export function evaluateCompositionChecks(plan:ServiceCompositionPlan,observations:Record<string,Record<string,unknown>>) {
  const read = (point: z.infer<typeof coordinate>) => {
    let value: unknown = observations[point.stepId];
    for (const key of point.path) {
      if (!value || typeof value !== "object" || !Object.prototype.hasOwnProperty.call(value, key)) throw new Error(`Missing composition observation at ${point.stepId}:${point.path.join(".")}`);
      value = (value as Record<string | number, unknown>)[key];
    }
    if (value === undefined) throw new Error(`Missing composition step ${point.stepId}`);
    return value;
  };
  const checks = plan.checks.map(check => {
    try {
      const left = read(check.left);
      let right = "reference" in check.right ? read(check.right.reference) : check.right.literal;
      if('reference' in check.right && check.right.projection)right=projectPostgresRow(right,
        read({stepId:check.right.reference.stepId,path:[...check.right.reference.path.slice(0,3),'columnTypes']}),check.right.projection);
      const passed = check.operator === "equals" ? isDeepStrictEqual(left, right) : check.operator === "not-equals" ? !isDeepStrictEqual(left, right) : typeof left === "string" && typeof right === "string" && left.includes(right);
      const preview = (value: unknown) => { const json = JSON.stringify(value); return { json: json.slice(0, 1000), truncated: json.length > 1000 }; };
      return { id: check.id, passed, ...(!passed ? { left: preview(left), right: preview(right) } : {}) };
    } catch (cause) { return { id: check.id, passed: false, error: String(cause) }; }
  });
  return checks;
}
