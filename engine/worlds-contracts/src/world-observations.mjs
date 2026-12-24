import { validateWorldProgram } from './world-program.mjs';
export function observeWorldStage(input) {
    if (!record(input) || !record(input.execution) || input.execution.completed !== true || typeof input.stageId !== "string" || !Array.isArray(input.execution.checkpoints)) {
        throw new Error("Execution-world stage attestation is invalid.");
    }
    const matches = input.execution.checkpoints.filter((item) => record(item) && item.stageId === input.stageId);
    if (matches.length !== 1 || typeof matches[0].component !== "string" || !("value" in matches[0]))
        throw new Error(`Execution-world stage was not executed exactly once: ${input.stageId}`);
    return { outcome: "ok", output: structuredClone(matches[0].value) };
}
export function observeWorldPort(input) {
    if (!record(input) || !record(input.execution) || input.execution.completed !== true || typeof input.portId !== "string" || !Array.isArray(input.stageIds)
        || input.stageIds.some((id) => typeof id !== "string") || !record(input.execution.control) || !Array.isArray(input.execution.control.events)) {
        throw new Error("Execution-world boundary attestation is invalid.");
    }
    const stages = new Set(input.stageIds);
    const events = input.execution.control.events.filter((item) => record(item) && item.controlId === input.portId && stages.has(String(item.stageId)));
    if (events.length === 0)
        throw new Error(`Execution-world boundary was not exercised: ${input.portId}`);
    if (input.calibrated === true && events.some((item) => !record(item.calibration) || typeof item.calibration.receiptDigest !== "string"))
        throw new Error(`Execution-world calibrated boundary lacks replay evidence: ${input.portId}`);
    return { outcome: "ok", output: structuredClone(events) };
}
export function observeWorldHistory(input) {
    if (!record(input) || !record(input.execution))
        throw new Error("Execution-world history input is invalid.");
    const program = validateWorldProgram(input.program, true);
    if (!program.history?.length)
        throw new Error("Execution-world history has no reviewed assertions.");
    const results = program.history.map((assertion) => ({ id: assertion.id, matched: matchHistory(assertion, input.execution) }));
    return { outcome: "ok", output: { matches: results.every((item) => item.matched), assertions: results } };
}
export function validExecution(value, program) {
    if (!record(value) || value.completed !== true || !Array.isArray(value.checkpoints) || !record(value.control)
        || !Array.isArray(value.control.pending) || value.control.pending.length > 0
        || !Array.isArray(value.control.unused) || value.control.unused.length > 0 || !Array.isArray(value.control.unexpected) || value.control.unexpected.length > 0
        || !record(value.interventions) || !Array.isArray(value.interventions.events) || !Array.isArray(value.interventions.unused) || value.interventions.unused.length > 0
        || value.interventions.events.length !== (program.interventions ?? []).length)
        return false;
    const stages = value.checkpoints.map((item) => record(item) ? item.stageId : null);
    if (stages.length !== program.stages.length || new Set(stages).size !== program.stages.length || !program.stages.every((stage) => stages.includes(stage.id)))
        return false;
    const completion = new Map(value.checkpoints.map((item) => record(item) && typeof item.stageId === "string" && typeof item.sequence === "number" ? [item.stageId, item.sequence] : ["", -1]));
    return program.stages.every((stage) => stage.dependsOn.every((dependency) => (completion.get(dependency) ?? Number.MAX_SAFE_INTEGER) < (completion.get(stage.id) ?? -1)));
}
function matchHistory(assertion, execution) {
    if (assertion.kind === "count" || assertion.kind === "effect-count")
        return controlEvents(execution).filter((event) => event.stageId === assertion.stageId && event.controlId === assertion.controlId && event.operation === assertion.operation && (assertion.kind === "count" || event.committed === true)).length === assertion.exactly;
    if (assertion.kind === "outcome") {
        const matches = controlEvents(execution).filter((event) => event.stageId === assertion.stageId && event.controlId === assertion.controlId && event.operation === assertion.operation && event.attempt === assertion.attempt);
        return matches.length === 1 && matches[0].outcome === assertion.outcome && matches[0].committed === assertion.committed;
    }
    if (assertion.kind === "before") {
        const first = tracePoint(assertion.first, execution);
        const then = tracePoint(assertion.then, execution);
        return first !== null && then !== null && first < then;
    }
    const left = traceSpan(assertion.left, execution);
    const right = traceSpan(assertion.right, execution);
    return left !== null && right !== null && left.start < right.end && right.start < left.end;
}
function tracePoint(selector, execution) {
    const span = traceSpan(selector, execution);
    return span === null ? null : selector.point === "call" ? span.start : span.end;
}
function traceSpan(selector, execution) {
    if (selector.source === "stage") {
        if (!Array.isArray(execution.stages))
            return null;
        const start = execution.stages.filter((item) => record(item) && item.kind === "stage-start" && item.stageId === selector.stageId);
        const end = execution.stages.filter((item) => record(item) && item.kind === "stage-complete" && item.stageId === selector.stageId);
        return start.length === 1 && end.length === 1 && integer(start[0].sequence) && integer(end[0].sequence) ? { start: start[0].sequence, end: end[0].sequence } : null;
    }
    const events = controlEvents(execution).filter((event) => event.stageId === selector.stageId && event.controlId === selector.controlId && event.operation === selector.operation && event.attempt === selector.attempt);
    return events.length === 1 && integer(events[0].callSequence) && integer(events[0].completionSequence) ? { start: events[0].callSequence, end: events[0].completionSequence } : null;
}
function controlEvents(execution) {
    return record(execution.control) && Array.isArray(execution.control.events) ? execution.control.events.filter(record) : [];
}
function integer(value) { return Number.isInteger(value) && value >= 0; }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
