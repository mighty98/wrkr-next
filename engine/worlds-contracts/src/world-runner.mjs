import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { createControls } from "./controls.mjs";

const [, , root, programPath] = process.argv;
if (!root || !programPath) throw new Error("Execution-world invocation arguments are incomplete.");
const program = JSON.parse(await readFile(programPath, "utf8"));
if (program?.schemaVersion !== 1 || !Array.isArray(program.stages) || !program.result) throw new Error("Execution-world program is invalid.");
let sequence = 0;
const controls = createControls(program.controls, () => sequence++);
const outputs = new Map();
const checkpoints = [];
const timeline = [];
const interventions = [];
let completed = true;
let error = null;

function clone(value) { return structuredClone(value); }
function select(value, path) {
  let selected = value;
  for (const part of path ?? []) {
    if (selected === null || typeof selected !== "object" || !(part in selected)) throw new Error(`Execution-world reference has no path ${(path ?? []).join(".")}.`);
    selected = selected[part];
  }
  return clone(selected);
}
function resolve(value) {
  if (Array.isArray(value)) return value.map(resolve);
  if (!value || typeof value !== "object") return value;
  if (typeof value.$step === "string" && Object.keys(value).every((key) => key === "$step" || key === "path")) {
    if (!outputs.has(value.$step)) throw new Error(`Execution-world stage output is unavailable: ${value.$step}.`);
    return select(outputs.get(value.$step), value.path);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item)]));
}

function location(root, path) {
  let parent = null;
  let key = null;
  let value = root;
  for (const part of path ?? []) {
    if (value === null || typeof value !== "object" || !(part in value)) throw new Error(`Execution-world intervention has no path ${(path ?? []).join(".")}.`);
    parent = value; key = part; value = value[part];
  }
  return { parent, key, value };
}

function intervene(stage, args) {
  const selected = (program.interventions ?? []).filter((item) => item.stageId === stage.id);
  for (const intervention of selected) {
    const chosen = intervention.cases.find((item) => item.name === intervention.selectedCase);
    if (!chosen) throw new Error(`Execution-world intervention case is unavailable: ${intervention.id}.`);
    const target = location(args[intervention.argumentIndex], intervention.path);
    const before = clone(target.value);
    if (chosen.operation === "replace") {
      if (intervention.path.length === 0) args[intervention.argumentIndex] = clone(chosen.value);
      else target.parent[target.key] = clone(chosen.value);
    } else if (chosen.operation === "delete") {
      if (Array.isArray(target.parent) && Number.isInteger(target.key)) target.parent.splice(target.key, 1);
      else delete target.parent[target.key];
    }
    const after = chosen.operation === "delete" ? null : clone(location(args[intervention.argumentIndex], intervention.path).value);
    interventions.push({
      id: intervention.id, stageId: stage.id, argumentIndex: intervention.argumentIndex, path: clone(intervention.path),
      selectedCase: intervention.selectedCase, operation: chosen.operation, before, after,
    });
  }
  return args;
}

async function runStage(stage) {
  const maximumAttempts = stage.retry?.maximumAttempts ?? 1;
  for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
    const started = sequence++;
    timeline.push({ sequence: started, kind: "stage-start", stageId: stage.id, component: stage.component, attempt, causes: clone(stage.dependsOn) });
    try {
      const loaded = await import(pathToFileURL(join(root, stage.entryPath)).href);
      const target = loaded[stage.exportName];
      if (typeof target !== "function") throw new Error(`Stage ${stage.id} does not export function ${stage.exportName}.`);
      const handedOff = intervene(stage, resolve(stage.arguments));
      const args = controls.hydrate(handedOff, stage.id, stage.dependsOn);
      const value = await target(...args);
      outputs.set(stage.id, clone(value));
      const controlEvents = controls.audit().events.filter((event) => event.stageId === stage.id).length;
      checkpoints.push({ stageId: stage.id, component: stage.component, sequence: sequence++, attempt, arguments: clone(handedOff), value: clone(value), controlEvents });
      timeline.push({ sequence: sequence++, kind: "stage-complete", stageId: stage.id, component: stage.component, attempt, causes: [started] });
      return null;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : `Execution-world stage ${stage.id} failed.`;
      timeline.push({ sequence: sequence++, kind: "stage-failed", stageId: stage.id, component: stage.component, attempt, causes: [started], error: message });
      if (attempt === maximumAttempts) return message;
    }
  }
}

const pending = new Map(program.stages.map((stage) => [stage.id, stage]));
const finished = new Set();
while (pending.size > 0) {
  let ready = program.stages.filter((stage) => pending.has(stage.id) && stage.dependsOn.every((dependency) => finished.has(dependency)));
  if (ready.length === 0) throw new Error("Execution-world scheduler found no runnable stage.");
  if (program.schedule?.mode === "serial") {
    const priority = new Map(program.schedule.order.map((id, index) => [id, index]));
    ready = ready.sort((left, right) => priority.get(left.id) - priority.get(right.id)).slice(0, 1);
  }
  for (const stage of ready) pending.delete(stage.id);
  const results = await Promise.all(ready.map(runStage));
  const failed = results.find((result) => result !== null);
  if (failed !== undefined) {
    completed = false;
    error = failed;
    break;
  }
  for (const stage of ready) finished.add(stage.id);
}
let value = null;
if (completed) {
  try { value = select(outputs.get(program.result.stageId), program.result.path); }
  catch (cause) { completed = false; error = cause instanceof Error ? cause.message : "Execution-world result could not be selected."; }
}
const unusedInterventions = (program.interventions ?? []).filter((item) => !interventions.some((event) => event.id === item.id)).map((item) => item.id);
process.stdout.write(JSON.stringify({ completed, value, error, stages: timeline, checkpoints, interventions: { events: interventions, unused: unusedInterventions }, control: controls.audit() }));
