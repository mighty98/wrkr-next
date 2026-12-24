import { createHash } from "node:crypto";

export function createControls(plan, nextSequence = null, temporal = null) {
  const ports = new Map((plan?.ports ?? []).map((port) => [port.id, port]));
  const attempts = new Map();
  const events = [];
  const unexpected = [];
  const states = new Map();
  const queues = new Map();
  let localSequence = 0;
  const sequence = typeof nextSequence === "function" ? nextSequence : () => localSequence++;
  let context = { stageId: "execute", causes: [] };

  function clone(value) { return structuredClone(value); }

  function control(id, path = [], bound = context) {
    const callName = () => path.length ? path.join(".") : "$call";
    function target(...args) { return invoke(id, callName(), args, bound); }
    return new Proxy(target, {
      get(_target, property) {
        if (property === "then") return undefined;
        if (typeof property !== "string" || !/^[A-Za-z_$][\w$]*$/u.test(property) || path.length >= 6) {
          unexpected.push({ callSequence: sequence(), completionSequence: sequence(), stageId: bound.stageId, causes: clone(bound.causes), controlId: id, kind: ports.get(id)?.kind ?? "unknown", operation: [...path, String(property)].join("."), error: "invalid operation path" });
          throw new Error(`Invalid controlled operation path for ${id}.`);
        }
        return control(id, [...path, property], bound);
      },
      apply(_target, _this, args) { return invoke(id, callName(), args, bound); },
      construct(_target, args) { return invoke(id, [...path, "$new"].join("."), args, bound); },
    });
  }

  function invoke(id, operationName, args, bound) {
    let argumentDigest;
    try { argumentDigest = digest(args); }
    catch {
      unexpected.push({ callSequence: sequence(), completionSequence: sequence(), stageId: bound.stageId, causes: clone(bound.causes), controlId: id, operation: operationName, error: "arguments not canonical JSON" });
      throw new Error(`Controlled operation arguments are not canonical JSON: ${id}.${operationName}.`);
    }
    const port = ports.get(id);
    const operation = port?.operations && Object.hasOwn(port.operations, operationName) ? port.operations[operationName] : undefined;
    if (!port || !operation || !operationName) {
      unexpected.push({ callSequence: sequence(), completionSequence: sequence(), stageId: bound.stageId, causes: clone(bound.causes), controlId: id, kind: port?.kind ?? "unknown", operation: operationName, argumentDigest, argumentShape: shape(args), error: "operation not declared" });
      throw new Error(`Unexpected controlled operation: ${id}.${operationName || "<root>"}`);
    }
    const key = `${id}\0${operationName}`;
    const attempt = (attempts.get(key) ?? 0) + 1;
    attempts.set(key, attempt);
    let outcome = operation.outcomes[attempt - 1];
    let calibration = null;
    if (operation.replay) {
      try {
        const replay = operation.replay;
        if (new Date(replay.validUntil).getTime() <= Date.now()) throw new Error("calibrated replay expired");
        const inputDigest = argumentDigest;
        const matches = replay.tape.entries.filter((entry) => entry.inputDigest === inputDigest);
        if (matches.length === 0) throw new Error("no exact calibrated replay input");
        if (matches.some((entry) => canonical(entry.outcome) !== canonical(matches[0].outcome))) throw new Error("calibrated replay is ambiguous");
        const recorded = matches[0].outcome;
        outcome = recorded.kind === "return"
          ? { kind: "return", value: clone(recorded.value), committed: true, ticks: 0 }
          : { kind: "throw", error: typeof recorded.value === "string" ? recorded.value : JSON.stringify(recorded.value), ambiguity: "clear-failure", ticks: 0 };
        calibration = { profileId: replay.tape.profileId, receiptDigest: replay.receiptDigest, inputDigest, validUntil: replay.validUntil };
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "calibrated replay failed";
        const item = { callSequence: sequence(), completionSequence: sequence(), stageId: bound.stageId, causes: clone(bound.causes), controlId: id, kind: port.kind, operation: operationName, attempt, argumentDigest, argumentShape: shape(args), error: message };
        unexpected.push(item);
        const failure = new Error(`Calibrated boundary ${id}.${operationName} blocked: ${message}.`);
        if (operation.mode === "sync") throw failure;
        return Promise.reject(failure);
      }
    }
    if (!outcome) {
      const item = { callSequence: sequence(), completionSequence: sequence(), stageId: bound.stageId, causes: clone(bound.causes), controlId: id, kind: port.kind, operation: operationName, attempt, argumentDigest, argumentShape: shape(args), error: "control plan exhausted" };
      unexpected.push(item);
      const failure = new Error(`Control plan exhausted for ${id}.${operationName}.`);
      if (operation.mode === "sync") throw failure;
      return Promise.reject(failure);
    }
    const deferred = outcome.kind === "defer" ? outcome : null;
    if (deferred) {
      if (operation.mode !== "async" || typeof temporal?.wait !== "function" || typeof deferred.gate !== "string" || !deferred.outcome || !["return", "throw"].includes(deferred.outcome.kind)) throw new Error("Deferred control requires the owned temporal runtime");
      outcome = deferred.outcome;
    }
    const event = {
      callSequence: sequence(), completionSequence: null, stageId: bound.stageId, causes: clone(bound.causes), controlId: id, kind: port.kind, operation: operationName,
      attempt, argumentDigest, argumentShape: shape(args), outcome: outcome.kind, ambiguity: outcome.ambiguity ?? null,
      committed: outcome.kind === "return" ? outcome.committed : outcome.kind === "throw" ? outcome.ambiguity === "commit-with-response-lost" : outcome.kind === "state" ? outcome.action !== "get" : true,
      value: outcome.kind === "return" ? clone(outcome.value) : null,
      error: outcome.kind === "throw" ? outcome.error : null,
      calibration,
      ...(deferred ? { deferredGate: deferred.gate } : {}),
    };
    events.push(event);
    const applyOutcome = () => {
      event.completionSequence = sequence();
      if (outcome.kind === "throw") throw new Error(outcome.error);
      if (outcome.kind === "state") {
        const state = states.get(id) ?? new Map(); states.set(id, state);
        const key = JSON.stringify(resolveExpression(outcome.key, args));
        if (key === undefined || key.length > 8_192) throw new Error(`Controlled state key is invalid for ${id}.${operationName}.`);
        if (outcome.action === "put") {
          const value = resolveExpression(outcome.value, args); state.set(key, clone(value)); event.value = clone(value); return clone(value);
        }
        if (outcome.action === "get") { const value = state.has(key) ? clone(state.get(key)) : null; event.value = clone(value); return value; }
        const existed = state.delete(key); event.value = existed; return existed;
      }
      if (outcome.kind === "queue") {
        const channels = queues.get(id) ?? new Map(); queues.set(id, channels);
        const channel = JSON.stringify(resolveExpression(outcome.channel, args));
        if (channel === undefined || channel.length > 8_192) throw new Error(`Controlled queue channel is invalid for ${id}.${operationName}.`);
        const messages = channels.get(channel) ?? []; channels.set(channel, messages);
        if (outcome.action === "publish") {
          const value = resolveExpression(outcome.value, args);
          for (let copy = 0; copy < outcome.copies; copy += 1) messages.push(clone(value));
          event.value = clone(value); return clone(value);
        }
        const value = messages.length ? messages.shift() : null; event.value = clone(value); return clone(value);
      }
      return hydrateValue(clone(outcome.value), bound);
    };
    const complete = () => {
      try { return applyOutcome(); }
      catch (cause) {
        if (outcome.kind !== "throw") unexpected.push({ callSequence: sequence(), completionSequence: sequence(), stageId: bound.stageId, causes: clone(bound.causes), controlId: id, kind: port.kind, operation: operationName, attempt, argumentDigest, error: "controlled outcome could not be applied" });
        throw cause;
      }
    };
    if (operation.mode === "sync") return complete();
    return (async () => {
      if (deferred) await temporal.wait(deferred.gate);
      for (let tick = 0; tick < outcome.ticks; tick += 1) await new Promise((resolve) => setImmediate(resolve));
      return complete();
    })();
  }

  function hydrateValue(value, bound) {
    if (Array.isArray(value)) return value.map((item) => hydrateValue(item, bound));
    if (!value || typeof value !== "object") return value;
    if (Object.keys(value).length === 1 && typeof value.$control === "string") {
      if (!ports.has(value.$control)) throw new Error(`Unknown controlled port: ${value.$control}`);
      return control(value.$control, [], bound);
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hydrateValue(item, bound)]));
  }

  function hydrate(value, stageId = context.stageId, causes = context.causes) {
    return hydrateValue(value, { stageId, causes: clone(causes) });
  }

  function resolveExpression(value, args) {
    if (Array.isArray(value)) return value.map((item) => resolveExpression(item, args));
    if (!value || typeof value !== "object") return value;
    if (Number.isInteger(value.$arg) && Object.keys(value).every((key) => key === "$arg" || key === "path")) {
      let selected = args[value.$arg];
      for (const part of value.path ?? []) {
        if (selected === null || typeof selected !== "object" || !(part in selected)) throw new Error("Controlled state argument reference is invalid.");
        selected = selected[part];
      }
      return clone(selected);
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveExpression(item, args)]));
  }

  function audit() {
    const unused = [];
    for (const port of plan?.ports ?? []) for (const [name, operation] of Object.entries(port.operations)) {
      if (operation.replay) continue;
      const used = attempts.get(`${port.id}\0${name}`) ?? 0;
      if (used < operation.outcomes.length) unused.push({ controlId: port.id, operation: name, remainingOutcomes: operation.outcomes.length - used });
    }
    const pending = events.filter(event => event.completionSequence === null).map(event => ({ controlId: event.controlId, operation: event.operation, attempt: event.attempt, stageId: event.stageId, callSequence: event.callSequence }));
    return { events: clone(events), unused, unexpected: clone(unexpected), pending };
  }

  return {
    ...(temporal ? { plan: structuredClone(plan) } : {}),
    hydrate,
    enter(stageId, causes = []) { context = { stageId, causes: clone(causes) }; },
    audit,
  };
}

function digest(value) { return createHash("sha256").update(canonical(value)).digest("hex"); }
function shape(value, depth = 0) {
  if (depth >= 8) return "depth-limit";
  if (value === null) return "null";
  if (Array.isArray(value)) return { type: "array", length: value.length, items: value.map((item) => shape(item, depth + 1)) };
  if (typeof value === "object") return { type: "object", fields: Object.keys(value).sort().map((name) => ({ name, shape: shape(value[name], depth + 1) })) };
  if (typeof value === "string") return { type: "string", length: value.length };
  if (typeof value === "number") return Number.isFinite(value) ? "number" : "non-finite-number";
  return typeof value;
}
function canonical(value) {
  const seen = new Set();
  const visit = (item) => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (Array.isArray(item)) { if (seen.has(item)) throw new Error("replay input contains a cycle"); seen.add(item); const result = item.map(visit); seen.delete(item); return result; }
    if (item && typeof item === "object") { if (seen.has(item)) throw new Error("replay input contains a cycle"); seen.add(item); const result = Object.fromEntries(Object.keys(item).sort().map((key) => [key, visit(item[key])])); seen.delete(item); return result; }
    throw new Error("replay input is not canonical JSON");
  };
  const encoded = JSON.stringify(visit(value));
  if (encoded === undefined) throw new Error("replay input is not canonical JSON");
  return encoded;
}
