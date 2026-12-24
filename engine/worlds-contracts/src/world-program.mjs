import { validateControlPlan } from './control.mjs';
import { safeSlicePath } from './slice.mjs';
export function validateWorldProgram(value, allowReplay = false) {
    if (!record(value) || value.schemaVersion !== 1 || !Array.isArray(value.stages) || value.stages.length < 1 || value.stages.length > 8 || !record(value.result)) {
        throw new Error("Execution-world program requires one to eight bounded stages.");
    }
    const ids = new Set();
    const components = new Set();
    const stages = value.stages.map((candidate) => {
        const stageKeys = ["id", "component", "entryPath", "exportName", "governedPaths", "dependsOn", "arguments"];
        const optional = [candidate && record(candidate) && candidate.seam !== undefined ? "seam" : null, candidate && record(candidate) && candidate.retry !== undefined ? "retry" : null].filter((item) => item !== null);
        if (!record(candidate) || !exact(candidate, [...stageKeys, ...optional])
            || typeof candidate.id !== "string" || !validId(candidate.id) || ids.has(candidate.id)
            || typeof candidate.component !== "string" || !candidate.component.trim() || components.has(candidate.component)
            || typeof candidate.entryPath !== "string" || !safeSlicePath(candidate.entryPath)
            || typeof candidate.exportName !== "string" || !/^[A-Za-z_$][\w$]*$/u.test(candidate.exportName)
            || !Array.isArray(candidate.governedPaths) || !Array.isArray(candidate.dependsOn) || !Array.isArray(candidate.arguments)) {
            throw new Error("Execution-world program has an invalid or duplicate stage.");
        }
        const governedPaths = [...new Set(candidate.governedPaths)];
        const dependsOn = [...new Set(candidate.dependsOn)];
        if (governedPaths.length === 0 || governedPaths.length > 32 || governedPaths.some((path) => typeof path !== "string" || !safeSlicePath(path)) || !governedPaths.includes(candidate.entryPath)
            || dependsOn.some((id) => typeof id !== "string" || !validId(id)))
            throw new Error(`Execution-world stage ${candidate.id} has invalid governed paths or dependencies.`);
        ids.add(candidate.id);
        components.add(candidate.component);
        if (candidate.seam !== undefined && (!record(candidate.seam) || candidate.seam.schemaVersion !== 1 || candidate.seam.entryPath !== candidate.entryPath
            || candidate.seam.exportName !== candidate.exportName || typeof candidate.seam.sourceDigest !== "string" || !/^[a-f0-9]{64}$/u.test(candidate.seam.sourceDigest)
            || typeof candidate.seam.outputDigest !== "string" || !/^[a-f0-9]{64}$/u.test(candidate.seam.outputDigest) || !Array.isArray(candidate.seam.bindings))) {
            throw new Error(`Execution-world stage ${candidate.id} has an invalid deterministic seam.`);
        }
        if (candidate.retry !== undefined && (!record(candidate.retry) || !exact(candidate.retry, ["maximumAttempts", "sourceRefs"])
            || !Number.isInteger(candidate.retry.maximumAttempts) || candidate.retry.maximumAttempts < 2 || candidate.retry.maximumAttempts > 20
            || !Array.isArray(candidate.retry.sourceRefs) || candidate.retry.sourceRefs.length === 0 || candidate.retry.sourceRefs.length > 32
            || candidate.retry.sourceRefs.some((reference) => typeof reference !== "string" || !safeSlicePath(reference.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/u, ""))))) {
            throw new Error(`Execution-world stage ${candidate.id} has an invalid bounded retry policy.`);
        }
        return {
            id: candidate.id, component: candidate.component, entryPath: candidate.entryPath, exportName: candidate.exportName, governedPaths: governedPaths, dependsOn: dependsOn, arguments: structuredClone(candidate.arguments),
            ...(candidate.seam === undefined ? {} : { seam: structuredClone(candidate.seam) }),
            ...(candidate.retry === undefined ? {} : { retry: { maximumAttempts: candidate.retry.maximumAttempts, sourceRefs: [...candidate.retry.sourceRefs] } }),
        };
    });
    const byId = new Map(stages.map((stage) => [stage.id, stage]));
    for (const stage of stages) {
        for (const dependency of stage.dependsOn)
            if (!byId.has(dependency) || dependency === stage.id)
                throw new Error(`Execution-world stage ${stage.id} has an invalid dependency.`);
        for (const reference of stepReferences(stage.arguments))
            if (!stage.dependsOn.includes(reference))
                throw new Error(`Execution-world stage ${stage.id} reads undeclared stage ${reference}.`);
    }
    const ordered = orderStages(byId);
    if (!ordered.some((stage) => stage.dependsOn.length > 0) && !ordered.some((stage) => (stage.retry?.maximumAttempts ?? 1) > 1))
        throw new Error("Execution-world program has no causal link or bounded retry between executions.");
    const governed = new Set(ordered.flatMap((stage) => stage.governedPaths));
    if (governed.size > 32)
        throw new Error("Execution-world program exceeds its governed source limit.");
    const controls = value.controls === null ? null : validateControlPlan(value.controls, ordered.flatMap((stage) => stage.arguments), allowReplay);
    if (!controls && controlReferences(ordered.flatMap((stage) => stage.arguments)).length > 0)
        throw new Error("Execution-world program references an absent control plane.");
    const interventions = validateInterventions(value.interventions, byId);
    const schedule = worldSchedule(value.schedule, ordered);
    const history = validateWorldHistory(value.history, ordered, controls);
    if (!exact(value.result, ["stageId", "path"]) || typeof value.result.stageId !== "string" || !byId.has(value.result.stageId) || !validPath(value.result.path))
        throw new Error("Execution-world result reference is invalid.");
    return {
        schemaVersion: 1, stages: ordered, controls,
        ...(interventions.length > 0 ? { interventions } : {}),
        schedule,
        ...(history.length > 0 ? { history } : {}),
        result: { stageId: value.result.stageId, path: structuredClone(value.result.path) },
    };
}
export function validateWorldHistory(value, worldStages, controls) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value) || value.length === 0 || value.length > 32)
        throw new Error("Execution-world history requires one to thirty-two bounded assertions.");
    const stages = new Map(worldStages.map((stage) => [stage.id, new Set(reachableControlReferences(stage.arguments, controls))]));
    const ports = new Map(controls?.ports.map((port) => [port.id, port]) ?? []);
    const ids = new Set();
    return value.map((raw) => {
        if (!record(raw) || typeof raw.id !== "string" || !validId(raw.id) || ids.has(raw.id))
            throw new Error("Execution-world history has an invalid or duplicate assertion.");
        ids.add(raw.id);
        if ((raw.kind === "count" || raw.kind === "effect-count") && exact(raw, ["id", "kind", "stageId", "controlId", "operation", "exactly"]) && Number.isInteger(raw.exactly) && raw.exactly >= 0 && raw.exactly <= 20) {
            groundedStageOperation(raw.stageId, raw.controlId, raw.operation, stages, ports);
            return { id: raw.id, kind: raw.kind, stageId: raw.stageId, controlId: raw.controlId, operation: raw.operation, exactly: raw.exactly };
        }
        if (raw.kind === "outcome" && exact(raw, ["id", "kind", "stageId", "controlId", "operation", "attempt", "outcome", "committed"])
            && Number.isInteger(raw.attempt) && raw.attempt >= 1 && raw.attempt <= 20
            && (raw.outcome === "return" || raw.outcome === "throw" || raw.outcome === "state" || raw.outcome === "queue") && typeof raw.committed === "boolean") {
            const operation = groundedStageOperation(raw.stageId, raw.controlId, raw.operation, stages, ports);
            if (raw.attempt > operation.outcomes.length)
                throw new Error(`Execution-world history names an unplanned control attempt: ${String(raw.controlId)}.${String(raw.operation)}`);
            return { id: raw.id, kind: "outcome", stageId: raw.stageId, controlId: raw.controlId, operation: raw.operation, attempt: raw.attempt, outcome: raw.outcome, committed: raw.committed };
        }
        if (raw.kind === "before" && exact(raw, ["id", "kind", "first", "then"])) {
            const first = tracePoint(raw.first, stages, ports);
            const then = tracePoint(raw.then, stages, ports);
            if (tracePointKey(first) === tracePointKey(then))
                throw new Error("Execution-world history ordering requires two distinct trace points.");
            return { id: raw.id, kind: "before", first, then };
        }
        if (raw.kind === "overlap" && exact(raw, ["id", "kind", "left", "right"])) {
            const left = traceSpan(raw.left, stages, ports);
            const right = traceSpan(raw.right, stages, ports);
            if (traceSpanKey(left) === traceSpanKey(right))
                throw new Error("Execution-world history overlap requires two distinct trace spans.");
            return { id: raw.id, kind: "overlap", left, right };
        }
        throw new Error(`Execution-world history assertion is invalid: ${raw.id}`);
    });
}
export function validId(value) { return /^[a-z0-9][a-z0-9._-]*$/u.test(value); }
export function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
export function exact(value, keys) { return Object.keys(value).sort().join("\0") === [...keys].sort().join("\0"); }
export function validPath(value) { return Array.isArray(value) && value.length <= 16 && value.every((part) => typeof part === "string" || (Number.isInteger(part) && part >= 0)); }
export function validateInterventions(value, stages) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value) || value.length > 1)
        throw new Error("An execution-world case supports at most one independently-oracled intervention axis.");
    const ids = new Set();
    const targets = new Set();
    return value.map((candidate) => {
        if (!record(candidate) || !exact(candidate, ["id", "stageId", "argumentIndex", "path", "selectedCase", "cases"])
            || typeof candidate.id !== "string" || !validId(candidate.id) || ids.has(candidate.id)
            || typeof candidate.stageId !== "string" || typeof candidate.selectedCase !== "string" || !candidate.selectedCase.trim()
            || !Number.isInteger(candidate.argumentIndex) || candidate.argumentIndex < 0
            || !validPath(candidate.path) || !Array.isArray(candidate.cases) || candidate.cases.length < 2 || candidate.cases.length > 8) {
            throw new Error("Execution-world intervention is invalid.");
        }
        const stage = stages.get(candidate.stageId);
        const argumentIndex = candidate.argumentIndex;
        if (!stage || argumentIndex >= stage.arguments.length || stepReferences([stage.arguments[argumentIndex]]).length === 0) {
            throw new Error(`Execution-world intervention ${candidate.id} must target a dependency-backed stage input.`);
        }
        const target = `${candidate.stageId}\0${argumentIndex}\0${JSON.stringify(candidate.path)}`;
        if (targets.has(target))
            throw new Error("Execution-world interventions cannot overlap the same input location.");
        const names = new Set();
        const cases = candidate.cases.map((raw) => {
            if (!record(raw) || typeof raw.name !== "string" || !raw.name.trim() || raw.name.length > 120 || names.has(raw.name))
                throw new Error(`Execution-world intervention ${candidate.id} has an invalid case.`);
            names.add(raw.name);
            if (raw.operation === "pass" && exact(raw, ["name", "operation", "expected"]))
                return { name: raw.name, operation: "pass", expected: structuredClone(raw.expected) };
            if (raw.operation === "replace" && exact(raw, ["name", "operation", "value", "expected"]))
                return { name: raw.name, operation: "replace", value: structuredClone(raw.value), expected: structuredClone(raw.expected) };
            if (raw.operation === "delete" && exact(raw, ["name", "operation", "expected"]) && candidate.path.length > 0)
                return { name: raw.name, operation: "delete", expected: structuredClone(raw.expected) };
            throw new Error(`Execution-world intervention ${candidate.id} has an invalid operation.`);
        });
        if (!names.has(candidate.selectedCase))
            throw new Error(`Execution-world intervention ${candidate.id} does not contain its selected case.`);
        ids.add(candidate.id);
        targets.add(target);
        return {
            id: candidate.id, stageId: candidate.stageId, argumentIndex,
            path: structuredClone(candidate.path), selectedCase: candidate.selectedCase, cases,
        };
    });
}
export function stepReferences(value) { return references(value, "$step"); }
export function reachableControlReferences(value, controls) {
    const ports = new Map(controls?.ports.map((port) => [port.id, port]) ?? []);
    const found = new Set();
    const pending = controlReferences(value);
    while (pending.length) {
        const id = pending.shift();
        if (found.has(id))
            continue;
        found.add(id);
        const port = ports.get(id);
        if (!port)
            continue;
        for (const nested of controlReferences(Object.values(port.operations).flatMap((operation) => operation.outcomes)))
            if (!found.has(nested))
                pending.push(nested);
    }
    return [...found].sort();
}
export function controlReferences(value) { return references(value, "$control"); }
export function references(value, key) {
    const result = new Set();
    const visit = (current) => {
        if (Array.isArray(current))
            return void current.forEach(visit);
        if (!record(current))
            return;
        if (typeof current[key] === "string")
            result.add(current[key]);
        Object.values(current).forEach(visit);
    };
    visit(value);
    return [...result].sort();
}
export function orderStages(stages) {
    const visiting = new Set();
    const visited = new Set();
    const result = [];
    const visit = (id) => {
        if (visiting.has(id))
            throw new Error(`Execution-world program contains a cycle at ${id}.`);
        if (visited.has(id))
            return;
        visiting.add(id);
        for (const dependency of stages.get(id).dependsOn)
            visit(dependency);
        visiting.delete(id);
        visited.add(id);
        result.push(stages.get(id));
    };
    for (const id of [...stages.keys()].sort())
        visit(id);
    return result;
}
export function worldSchedule(value, stages) {
    if (value === undefined || (record(value) && value.mode === "concurrent" && exact(value, ["mode"])))
        return { mode: "concurrent" };
    if (!record(value) || value.mode !== "serial" || !exact(value, ["mode", "order"]) || !Array.isArray(value.order))
        throw new Error("Execution-world schedule is invalid.");
    const order = value.order;
    const ids = stages.map((stage) => stage.id);
    if (order.length !== ids.length || new Set(order).size !== ids.length || order.some((id) => typeof id !== "string" || !ids.includes(id)))
        throw new Error("Execution-world serial schedule must name every stage exactly once.");
    const priority = new Map(order.map((id, index) => [id, index]));
    if (stages.some((stage) => stage.dependsOn.some((dependency) => priority.get(dependency) >= priority.get(stage.id))))
        throw new Error("Execution-world serial schedule violates a causal dependency.");
    return { mode: "serial", order: [...order] };
}
export function dependsOn(stageId, possibleDependency, stages, seen = new Set()) {
    if (seen.has(stageId))
        return false;
    seen.add(stageId);
    return stages.get(stageId)?.dependsOn.some((dependency) => dependency === possibleDependency || dependsOn(dependency, possibleDependency, stages, seen)) ?? false;
}
export function groundedOperation(controlId, operationName, ports) {
    if (typeof controlId !== "string" || typeof operationName !== "string" || !ports.get(controlId)?.operations[operationName]) {
        throw new Error(`Execution-world history references an unknown control operation: ${String(controlId)}.${String(operationName)}`);
    }
    return ports.get(controlId).operations[operationName];
}
export function groundedStageOperation(stageId, controlId, operationName, stages, ports) {
    if (typeof stageId !== "string" || typeof controlId !== "string" || !stages.get(stageId)?.has(controlId)) {
        throw new Error(`Execution-world history control is not grounded in stage ${String(stageId)}: ${String(controlId)}`);
    }
    return groundedOperation(controlId, operationName, ports);
}
export function traceSpan(value, stages, ports) {
    if (!record(value))
        throw new Error("Execution-world history trace span is invalid.");
    if (value.source === "stage" && exact(value, ["source", "stageId"]) && typeof value.stageId === "string" && stages.has(value.stageId)) {
        return { source: "stage", stageId: value.stageId };
    }
    if (value.source === "control" && exact(value, ["source", "stageId", "controlId", "operation", "attempt"]) && Number.isInteger(value.attempt) && value.attempt >= 1 && value.attempt <= 20) {
        const operation = groundedStageOperation(value.stageId, value.controlId, value.operation, stages, ports);
        if (value.attempt > operation.outcomes.length)
            throw new Error("Execution-world history trace span names an unplanned control attempt.");
        return { source: "control", stageId: value.stageId, controlId: value.controlId, operation: value.operation, attempt: value.attempt };
    }
    throw new Error("Execution-world history trace span is not grounded in the executable program.");
}
export function tracePoint(value, stages, ports) {
    if (!record(value) || (value.point !== "call" && value.point !== "completion"))
        throw new Error("Execution-world history trace point is invalid.");
    const { point: _point, ...spanValue } = value;
    return { ...traceSpan(spanValue, stages, ports), point: value.point };
}
export function traceSpanKey(value) {
    return value.source === "stage" ? `stage\0${value.stageId}` : `control\0${value.stageId}\0${value.controlId}\0${value.operation}\0${value.attempt}`;
}
export function tracePointKey(value) { return `${traceSpanKey(value)}\0${value.point}`; }
