import { validateReplayTape } from "./calibration.mjs";
/** Keeps the reserved marker structural: it is either the complete value or not a marker. */
export function normalizeControlMarkers(value) {
    if (Array.isArray(value))
        return value.map(normalizeControlMarkers);
    if (!record(value))
        return value;
    if (Object.keys(value).length === 1 && typeof value.$control === "string")
        return { $control: value.$control };
    return Object.fromEntries(Object.entries(value).filter(([key]) => key !== "$control").map(([key, item]) => [key, normalizeControlMarkers(item)]));
}
export function normalizeControlPlan(value) {
    return {
        schemaVersion: 1,
        ports: value.ports.map((port) => ({
            ...structuredClone(port),
            operations: Object.fromEntries(Object.entries(port.operations).map(([name, operation]) => [name, {
                    ...structuredClone(operation), outcomes: normalizeControlMarkers(operation.outcomes),
                }])),
        })),
    };
}
/** Validates the serializable control plane interpreted by the isolated runner. */
export function validateControlPlan(value, argumentsValue, allowReplay = false) {
    if (!record(value) || value.schemaVersion !== 1 || !Array.isArray(value.ports) || value.ports.length === 0 || value.ports.length > 12) {
        throw new Error("Controlled source slice requires a bounded versioned control plan.");
    }
    const ids = new Set();
    const ports = value.ports.map((candidate) => {
        if (!record(candidate) || !exact(candidate, ["id", "kind", "operations"]) || typeof candidate.id !== "string" || !validId(candidate.id) || ids.has(candidate.id) || !controlKind(candidate.kind) || !record(candidate.operations)) {
            throw new Error("Controlled source slice has an invalid or duplicate port.");
        }
        ids.add(candidate.id);
        const entries = Object.entries(candidate.operations);
        if (entries.length === 0 || entries.length > 32)
            throw new Error(`Control port ${candidate.id} has an invalid operation count.`);
        const operations = {};
        for (const [name, operation] of entries) {
            if (!validOperation(name) || !record(operation) || (!exact(operation, ["mode", "outcomes"]) && !(allowReplay && exact(operation, ["mode", "outcomes", "replay"])))
                || (operation.mode !== "async" && operation.mode !== "sync") || !Array.isArray(operation.outcomes) || operation.outcomes.length === 0 || operation.outcomes.length > 20) {
                throw new Error(`Control operation is invalid: ${candidate.id}.${name}`);
            }
            operations[name] = {
                mode: operation.mode,
                outcomes: operation.outcomes.map((outcome) => controlOutcome(outcome, operation.mode, candidate.kind)),
                ...(operation.replay === undefined ? {} : { replay: calibratedReplay(operation.replay) }),
            };
        }
        return { id: candidate.id, kind: candidate.kind, operations };
    });
    const roots = controlReferences(argumentsValue);
    if (roots.length === 0)
        throw new Error("Controlled source slice arguments do not reference a control port.");
    const byId = new Map(ports.map((port) => [port.id, port]));
    const reachable = new Set();
    const pending = [...roots];
    while (pending.length) {
        const id = pending.shift();
        if (reachable.has(id))
            continue;
        if (!ids.has(id))
            throw new Error(`Controlled source slice references an unknown port: ${id}`);
        reachable.add(id);
        for (const nested of controlReferences(Object.values(byId.get(id).operations).flatMap((operation) => operation.outcomes)))
            if (!reachable.has(nested))
                pending.push(nested);
    }
    for (const id of ids)
        if (!reachable.has(id))
            throw new Error(`Controlled source slice declares an unused port: ${id}`);
    const plan = { schemaVersion: 1, ports };
    if (Buffer.byteLength(JSON.stringify({ plan, arguments: argumentsValue })) > 256 * 1024)
        throw new Error("Controlled source slice input exceeds its byte limit.");
    return structuredClone(plan);
}
/** Replaces only exact configured operations after the model-authored plan has validated. */
export function attachControlReplays(value, argumentsValue, bindings) {
    const plan = validateControlPlan(value, argumentsValue);
    const seen = new Set();
    for (const binding of bindings) {
        const key = `${binding.controlId}\0${binding.operation}`;
        if (seen.has(key))
            throw new Error("Calibrated boundary binding is duplicated.");
        seen.add(key);
        const port = plan.ports.find((item) => item.id === binding.controlId);
        const operation = port?.operations[binding.operation];
        if (!operation || port?.kind !== "boundary")
            throw new Error(`Calibrated boundary does not match a reviewed boundary control: ${binding.controlId}.${binding.operation}`);
        operation.replay = calibratedReplay(binding.replay);
    }
    return validateControlPlan(plan, argumentsValue, true);
}
export function controlReplays(plan) {
    return plan?.ports.flatMap((port) => Object.values(port.operations).flatMap((operation) => operation.replay ? [structuredClone(operation.replay)] : [])) ?? [];
}
function controlOutcome(value, mode, portKind) {
    if (!record(value) || (value.kind !== "return" && value.kind !== "throw" && value.kind !== "state" && value.kind !== "queue") || !Number.isInteger(value.ticks) || value.ticks < 0 || value.ticks > 1_000 || (mode === "sync" && value.ticks !== 0)) {
        throw new Error("Control outcome is invalid.");
    }
    if (value.kind === "return") {
        if (!exact(value, ["kind", "value", "committed", "ticks"]) || typeof value.committed !== "boolean")
            throw new Error("Control return outcome is invalid.");
        return { kind: "return", value: structuredClone(value.value), committed: value.committed, ticks: value.ticks };
    }
    if (value.kind === "state") {
        if (portKind !== "state" || (value.action !== "put" && value.action !== "get" && value.action !== "delete"))
            throw new Error("State control outcome is invalid.");
        if (value.action === "put") {
            if (!exact(value, ["kind", "action", "key", "value", "ticks"]))
                throw new Error("State put outcome is invalid.");
            return { kind: "state", action: "put", key: structuredClone(value.key), value: structuredClone(value.value), ticks: value.ticks };
        }
        if (!exact(value, ["kind", "action", "key", "ticks"]))
            throw new Error("State read or delete outcome is invalid.");
        return { kind: "state", action: value.action, key: structuredClone(value.key), ticks: value.ticks };
    }
    if (value.kind === "queue") {
        if (portKind !== "queue" || (value.action !== "publish" && value.action !== "consume"))
            throw new Error("Queue control outcome is invalid.");
        if (value.action === "publish") {
            if (!exact(value, ["kind", "action", "channel", "value", "copies", "ticks"]) || !Number.isInteger(value.copies) || value.copies < 1 || value.copies > 10)
                throw new Error("Queue publish outcome is invalid.");
            return { kind: "queue", action: "publish", channel: structuredClone(value.channel), value: structuredClone(value.value), copies: value.copies, ticks: value.ticks };
        }
        if (!exact(value, ["kind", "action", "channel", "ticks"]))
            throw new Error("Queue consume outcome is invalid.");
        return { kind: "queue", action: "consume", channel: structuredClone(value.channel), ticks: value.ticks };
    }
    if (!exact(value, ["kind", "error", "ambiguity", "ticks"]) || typeof value.error !== "string" || !value.error.trim() || (value.ambiguity !== "clear-failure" && value.ambiguity !== "commit-with-response-lost")) {
        throw new Error("Control failure outcome is invalid.");
    }
    return { kind: "throw", error: value.error, ambiguity: value.ambiguity, ticks: value.ticks };
}
function calibratedReplay(value) {
    if (!record(value) || !exact(value, ["tape", "receiptDigest", "validUntil"]) || typeof value.receiptDigest !== "string" || !/^[a-f0-9]{64}$/u.test(value.receiptDigest)
        || typeof value.validUntil !== "string" || Number.isNaN(new Date(value.validUntil).getTime()))
        throw new Error("Calibrated boundary replay reference is invalid.");
    return { tape: validateReplayTape(value.tape), receiptDigest: value.receiptDigest, validUntil: new Date(value.validUntil).toISOString() };
}
function controlReferences(value) {
    const found = new Set();
    const visit = (current) => {
        if (Array.isArray(current))
            return void current.forEach(visit);
        if (!record(current))
            return;
        if (Object.keys(current).length === 1 && typeof current.$control === "string") {
            found.add(current.$control);
            return;
        }
        Object.values(current).forEach(visit);
    };
    visit(value);
    return [...found].sort();
}
function controlKind(value) { return value === "boundary" || value === "clock" || value === "identity" || value === "queue" || value === "state"; }
function validId(value) { return /^[a-z][a-z0-9-]{1,63}$/u.test(value); }
function validOperation(value) { return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,5}$/u.test(value); }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys) { return Object.keys(value).sort().join("\0") === [...keys].sort().join("\0"); }
