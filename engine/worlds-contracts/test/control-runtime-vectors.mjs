import { readdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

/** Reference interpreter for the control-runtime conformance vectors (see conformance/README.md). */
export const vectorDirectory = new URL("../conformance/control-runtime/", import.meta.url);
export const behaviourCatalog = new URL("../conformance/control-runtime.behaviours.json", import.meta.url);

export function loadVectors() {
  return readdirSync(vectorDirectory).filter((name) => name.endsWith(".json")).sort().map((name) => ({ name, vector: JSON.parse(readFileSync(new URL(name, vectorDirectory), "utf8")) }));
}

const vectorKeys = ["format", "name", "description", "covers", "now", "temporal", "plan", "calls", "expectedAudit"];
const stepKeys = {
  enter: [["op", "stageId", "causes"], []],
  hydrate: [["op", "value", "as", "expect"], ["stageId", "causes"]],
  call: [["op", "target", "path", "arguments", "expect"], ["construct", "as", "handle"]],
  await: [["op", "handle", "expect"], ["as"]],
  release: [["op", "gate"], []],
  turns: [["op", "count"], []],
  mutate: [["op", "target", "path", "value"], []],
};
const expectKeys = ["returns", "throws", "resolves", "rejects", "pending"];

export function checkVectorShape(name, vector) {
  const problems = [];
  const keys = Object.keys(vector ?? {});
  if (keys.sort().join() !== [...vectorKeys].sort().join()) problems.push(`top-level fields must be exactly ${vectorKeys.join(", ")}`);
  if (vector.format !== "worlds-control-runtime-vector/v1") problems.push("format must be worlds-control-runtime-vector/v1");
  if (`${vector.name}.json` !== name) problems.push("name must equal the file name without .json");
  if (vector.now !== null && Number.isNaN(Date.parse(vector.now))) problems.push("now must be null or an ISO time");
  if (typeof vector.temporal !== "boolean") problems.push("temporal must be a boolean");
  for (const [index, step] of (vector.calls ?? []).entries()) {
    const shape = stepKeys[step?.op];
    if (!shape) { problems.push(`calls[${index}] has unknown op ${step?.op}`); continue; }
    const [required, optional] = shape;
    for (const key of required) if (!Object.hasOwn(step, key)) problems.push(`calls[${index}] (${step.op}) needs ${key}`);
    for (const key of Object.keys(step)) if (!required.includes(key) && !optional.includes(key)) problems.push(`calls[${index}] (${step.op}) has unknown field ${key}`);
    if (step.expect !== undefined && (Object.keys(step.expect).length !== 1 || !expectKeys.includes(Object.keys(step.expect)[0]))) problems.push(`calls[${index}] expect must have exactly one of ${expectKeys.join(", ")}`);
    if (step.expect?.pending !== undefined && !step.handle) problems.push(`calls[${index}] expects pending but names no handle`);
  }
  return problems;
}

/** Runs one vector against a createControls implementation and returns { failures, audit }. */
export async function runVector(vector, createControls) {
  const failures = [];
  const realNow = Date.now;
  const gates = new Map();
  const released = new Set();
  const temporal = vector.temporal ? {
    wait(gate) {
      if (released.has(gate)) return Promise.resolve();
      return new Promise((resolve) => { gates.set(gate, [...(gates.get(gate) ?? []), resolve]); });
    },
  } : null;
  if (vector.now !== null) Date.now = () => Date.parse(vector.now);
  try {
    const controls = createControls(vector.plan, null, temporal);
    const names = new Map();
    const handles = new Map();
    for (const [index, step] of vector.calls.entries()) {
      const where = `calls[${index}] (${step.op})`;
      if (step.op === "enter") controls.enter(step.stageId, step.causes);
      else if (step.op === "release") { released.add(step.gate); for (const resolve of gates.get(step.gate) ?? []) resolve(); gates.delete(step.gate); }
      else if (step.op === "turns") for (let turn = 0; turn < step.count; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      else if (step.op === "mutate") {
        let target = names.get(step.target);
        for (const part of step.path.slice(0, -1)) target = target[part];
        target[step.path.at(-1)] = structuredClone(step.value);
      } else if (step.op === "hydrate") {
        let outcome;
        try { outcome = { returns: controls.hydrate(step.value, ...(step.stageId === undefined ? [] : [step.stageId, step.causes ?? []])) }; }
        catch (error) { outcome = { throws: message(error) }; }
        check(failures, where, step.expect, outcome);
        if (Object.hasOwn(outcome, "returns")) names.set(step.as, outcome.returns);
      } else if (step.op === "call") {
        let outcome;
        try {
          if (!names.has(step.target)) throw new Error(`vector names unknown reference ${step.target}`);
          let callee = names.get(step.target);
          for (const part of step.path) callee = callee[part];
          const args = decodeArguments(step.arguments);
          const result = step.construct ? new callee(...args) : callee(...args);
          outcome = result instanceof Promise ? { promise: result } : { returns: result };
        } catch (error) { outcome = { throws: message(error) }; }
        if (outcome.promise) {
          outcome.promise.catch(() => {});
          if (step.handle) { handles.set(step.handle, outcome.promise); outcome = { pending: true }; }
          else outcome = await settle(outcome.promise);
        }
        check(failures, where, step.expect, outcome);
        if (step.as && Object.hasOwn(outcome, "returns")) names.set(step.as, outcome.returns);
        if (step.as && Object.hasOwn(outcome, "resolves")) names.set(step.as, outcome.resolves);
      } else if (step.op === "await") {
        if (!handles.has(step.handle)) { failures.push(`${where}: unknown handle ${step.handle}`); continue; }
        const outcome = await settle(handles.get(step.handle));
        check(failures, where, step.expect, outcome);
        if (step.as && Object.hasOwn(outcome, "resolves")) names.set(step.as, outcome.resolves);
      }
    }
    const audit = controls.audit();
    if (!isDeepStrictEqual(audit, vector.expectedAudit)) failures.push("audit differs from expectedAudit");
    return { failures, audit };
  } finally {
    Date.now = realNow;
  }
}

async function settle(promise) {
  try { return { resolves: await promise }; } catch (error) { return { rejects: message(error) }; }
}
function check(failures, where, expected, outcome) {
  const [kind] = Object.keys(expected);
  const [actualKind] = Object.keys(outcome);
  if (kind !== actualKind) { failures.push(`${where}: expected ${kind} but got ${actualKind} ${JSON.stringify(encode(outcome[actualKind]))}`); return; }
  if (kind === "pending") return;
  if ((kind === "throws" || kind === "rejects") && expected[kind] === null) return;
  const actual = kind === "throws" || kind === "rejects" ? outcome[kind] : encode(outcome[kind]);
  if (!isDeepStrictEqual(actual, expected[kind])) failures.push(`${where}: expected ${kind} ${JSON.stringify(expected[kind])} but got ${JSON.stringify(actual)}`);
}
/** Control references compare as {"$controlReference": true}; undefined as {"$undefined": true}. */
function encode(value) {
  if (typeof value === "function") return { $controlReference: true };
  if (value === undefined) return { $undefined: true };
  if (Array.isArray(value)) return value.map(encode);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
  return value;
}
function decodeArguments(value) {
  if (Array.isArray(value)) return value.map(decodeArguments);
  if (!value || typeof value !== "object") return value;
  if (Object.keys(value).length === 1 && typeof value.$nonJson === "string") {
    switch (value.$nonJson) {
      case "undefined": return undefined;
      case "nan": return Number.NaN;
      case "infinity": return Number.POSITIVE_INFINITY;
      case "function": return () => {};
      case "bigint": return 1n;
      case "cycle": { const cycle = { name: "cycle" }; cycle.self = cycle; return cycle; }
      default: throw new Error(`Unknown $nonJson value ${value.$nonJson}`);
    }
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeArguments(item)]));
}
function message(error) { return error instanceof Error ? error.message : String(error); }

/**
 * Checks what a runtime in another language reported for one vector. `result`
 * is `{ name, outcomes, audit }`: one outcome per step (null for steps without
 * an expectation), with values already encoded as in `encode` above.
 */
export function checkForeignVector(vector, result) {
  const failures = [];
  if (result?.name !== vector.name) return { failures: [`result names ${result?.name}, not ${vector.name}`], audit: result?.audit };
  if (!Array.isArray(result.outcomes) || result.outcomes.length !== vector.calls.length) return { failures: ["one outcome per step is required"], audit: result.audit };
  for (const [index, step] of vector.calls.entries()) {
    const where = `calls[${index}] (${step.op})`;
    const outcome = result.outcomes[index];
    if (step.expect === undefined) { if (outcome !== null) failures.push(`${where}: a step without an expectation reports null`); continue; }
    if (!outcome || typeof outcome !== "object" || Object.keys(outcome).length !== 1 || !expectKeys.includes(Object.keys(outcome)[0])) { failures.push(`${where}: invalid outcome ${JSON.stringify(outcome)}`); continue; }
    check(failures, where, step.expect, outcome);
  }
  if (!isDeepStrictEqual(result.audit, vector.expectedAudit)) failures.push("audit differs from expectedAudit");
  return { failures, audit: result.audit };
}
