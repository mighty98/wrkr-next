// Shared lifecycle-plan parser extracted from Resolve. Execution and verification
// normalize the same structural DSL; a caller may supply its existing argument DSL.
function record(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function parseInvocationArguments(value) {
    if (!Array.isArray(value))
        throw new Error('Boundary arguments must be a JSON array.');
    const visit = (item, depth) => {
        if (depth > 20)
            throw new Error('Boundary arguments exceed depth20.');
        if (item === null || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item))
            return item;
        if (Array.isArray(item))
            return item.map(child => visit(child, depth + 1));
        if (!record(item) || Object.keys(item).some(key => key.startsWith('$resolve')))
            throw new Error('Unsupported controlled argument DSL.');
        return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, visit(child, depth + 1)]));
    };
    const parsed = value.map(item => visit(item, 0));
    return { value: parsed, canonicalJson: JSON.stringify(parsed), hasMocks: false };
}
function plainJson(value, path) {
    if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value))
        return value;
    if (Array.isArray(value))
        return value.map((item) => plainJson(item, path));
    if (!record(value) || Object.keys(value).some((key) => key.startsWith("$resolve")))
        throw new Error(`Module mock value '${path}' is not finite plain JSON.`);
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, plainJson(item, path)]));
}
export function parseInvocationPlan(value, options = {}) {
    if (!record(value) || ![1, 2].includes(value.schemaVersion) || !Array.isArray(value.steps) || value.steps.length < 1 || value.steps.length > 100)
        throw new Error("Boundary planJson must encode a typed lifecycle plan with 1..100 steps.");
    const schemaVersion = Number(value.schemaVersion);
    const expectedRootKeys = schemaVersion === 1 ? "schemaVersion,steps" : "clock,schemaVersion,steps";
    if (Object.keys(value).sort().join(",") !== expectedRootKeys)
        throw new Error(schemaVersion === 1
            ? "Boundary plan v1 must have exactly {schemaVersion:1,steps}."
            : "Boundary plan v2 must have exactly {schemaVersion:2,clock:{startMs},steps}; its clock and expectations are fail-closed.");
    let virtualNow;
    if (schemaVersion === 2) {
        if (!record(value.clock) || Object.keys(value.clock).join(",") !== "startMs" || !Number.isSafeInteger(value.clock.startMs) || Math.abs(Number(value.clock.startMs)) > 8_640_000_000_000_000)
            throw new Error("Boundary plan v2 clock.startMs must be a TimeClip-safe integer epoch in milliseconds.");
        virtualNow = Number(value.clock.startMs);
    }
    const rawSteps = value.steps;
    const slots = new Set();
    const ids = new Set();
    let hasMocks = false;
    const identifier = (item, label) => {
        if (typeof item !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(item))
            throw new Error(`Boundary plan ${label} must be a simple identifier.`);
        return item;
    };
    const stepId = (item, label) => {
        if (typeof item !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u.test(item))
            throw new Error(`Boundary plan ${label} must be a simple step ID (letters, digits, '_' or '-').`);
        return item;
    };
    const exportPath = (item, label) => {
        if (typeof item !== "string" || !/^(?:default|[A-Za-z_$][A-Za-z0-9_$]*)(?:\.[A-Za-z_$][A-Za-z0-9_$]*){0,7}$/u.test(item))
            throw new Error(`Boundary plan ${label} must be a static export path.`);
        return item;
    };
    const memberPath = (item, label) => {
        if (!Array.isArray(item) || item.length < 1 || item.length > 20)
            throw new Error(`Boundary plan ${label} must contain 1..20 static member segments.`);
        return item.map((segment, index) => {
            if (typeof segment === "number" && Number.isInteger(segment) && segment >= 0 && segment < 100_000)
                return segment;
            if (typeof segment === "string" && /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(segment))
                return segment;
            throw new Error(`Boundary plan ${label} has invalid segment ${index}.`);
        });
    };
    const args = (item, step) => {
        const parsed = (options.parseArguments ?? parseInvocationArguments)(item);
        hasMocks ||= parsed.hasMocks;
        return parsed.value;
    };
    const parseExpectation = (item, id) => {
        if (!record(item) || !["returned", "threw"].includes(String(item.outcome)))
            throw new Error(`Boundary plan v2 step '${id}' requires expect:{outcome:"returned",optional value} or expect:{outcome:"threw",optional name/message/code}.`);
        if (item.outcome === "returned") {
            if (Object.keys(item).some((key) => !["outcome", "value"].includes(key)))
                throw new Error(`Boundary plan step '${id}' returned expectation has unknown fields.`);
            return { outcome: "returned", ...(Object.prototype.hasOwnProperty.call(item, "value") ? { value: plainJson(item.value, `expectation ${id}`) } : {}) };
        }
        if (Object.keys(item).some((key) => !["outcome", "name", "message", "code"].includes(key)) || (item.name !== undefined && typeof item.name !== "string") || (item.message !== undefined && typeof item.message !== "string") || (item.code !== undefined && item.code !== null && typeof item.code !== "string"))
            throw new Error(`Boundary plan step '${id}' threw expectation is malformed.`);
        return { outcome: "threw", ...(item.name === undefined ? {} : { name: item.name }), ...(item.message === undefined ? {} : { message: item.message }), ...(item.code === undefined ? {} : { code: item.code }) };
    };
    const expectation = (raw, id) => {
        if (schemaVersion === 1) {
            if (Object.prototype.hasOwnProperty.call(raw, "expect"))
                throw new Error(`Boundary plan v1 step '${id}' cannot declare expect; use schemaVersion 2.`);
            return {};
        }
        return { expect: parseExpectation(raw.expect, id) };
    };
    const reserveId = (raw, label) => {
        const id = stepId(raw.id, label);
        if (ids.has(id))
            throw new Error(`Boundary plan step id '${id}' is duplicated.`);
        ids.add(id);
        return id;
    };
    const parseCall = (raw, id, expected, allowSaveAs = true) => {
        const keys = Object.keys(raw).filter((key) => key !== "expect").sort().join(",");
        if (schemaVersion === 2 && raw.op === "call-trpc" && keys === "arguments,contractId,id,op") {
            if (typeof raw.contractId !== "string" || !/^BCON-[A-F0-9]{16}$/u.test(raw.contractId))
                throw new Error("call-trpc requires a host-issued route contractId.");
            const values = args(raw.arguments, id);
            if (values.length !== 2)
                throw new Error("call-trpc arguments must be exactly [rawContext, rawInput].");
            return { id, op: "call-trpc", contractId: raw.contractId, arguments: values, ...expected };
        }
        if (raw.op === "call-export" && keys === "arguments,exportName,id,op")
            return { id, op: "call-export", exportName: exportPath(raw.exportName, `step '${id}' exportName`), arguments: args(raw.arguments, id), ...expected };
        if (raw.op === "call-export" && keys === "arguments,exportName,id,op,saveAs" && allowSaveAs) {
            const saveAs = identifier(raw.saveAs, `step '${id}' saveAs`);
            if (slots.has(saveAs))
                throw new Error(`Boundary plan slot '${saveAs}' is assigned more than once.`);
            slots.add(saveAs);
            return { id, op: "call-export", exportName: exportPath(raw.exportName, `step '${id}' exportName`), arguments: args(raw.arguments, id), saveAs, ...expected };
        }
        if (raw.op === "call-method" && (keys === "arguments,id,methodName,op,receiver" || schemaVersion === 2 && keys === "arguments,id,methodName,op,receiver,sourceMethod")) {
            const receiver = identifier(raw.receiver, `step '${id}' receiver`);
            if (!slots.has(receiver))
                throw new Error(`Boundary plan step '${id}' reads slot '${receiver}' before it is constructed.`);
            const methodName = identifier(raw.methodName, `step '${id}' methodName`);
            const sourceMethod = raw.sourceMethod === undefined ? undefined : exportPath(raw.sourceMethod, `step '${id}' sourceMethod`);
            if (sourceMethod !== undefined && (!/^(?:default|[A-Za-z_$][A-Za-z0-9_$]*)\.prototype\.[A-Za-z_$][A-Za-z0-9_$]*$/u.test(sourceMethod) || sourceMethod.split(".")[2] !== methodName))
                throw new Error("sourceMethod must name ClassExport.prototype.methodName exactly.");
            return { id, op: "call-method", receiver, methodName, arguments: args(raw.arguments, id), ...(sourceMethod === undefined ? {} : { sourceMethod }), ...expected };
        }
        if (raw.op === "call-path" && keys === "arguments,id,op,path,receiver") {
            const receiver = identifier(raw.receiver, `step '${id}' receiver`);
            if (!slots.has(receiver))
                throw new Error(`Boundary plan step '${id}' reads slot '${receiver}' before it is assigned.`);
            return { id, op: "call-path", receiver, path: memberPath(raw.path, `step '${id}' path`), arguments: args(raw.arguments, id), ...expected };
        }
        if (schemaVersion === 2 && raw.op === "call-captured" && keys === "arguments,id,op,slot") {
            return { id, op: "call-captured", slot: identifier(raw.slot, `step '${id}' slot`), arguments: args(raw.arguments, id), ...expected };
        }
        throw new Error(`Boundary plan step '${id}' callable shape is invalid. Use exactly call-export {id,op,exportName,arguments,optional saveAs}, call-method {id,op,receiver,methodName,arguments}, or call-path {id,op,receiver,path,arguments}, plus expect in v2. Received op=${String(raw.op)} keys=${Object.keys(raw).sort().join(",")}.`);
    };
    const steps = rawSteps.map((raw, index) => {
        if (!record(raw))
            throw new Error(`Boundary plan step ${index + 1} is malformed.`);
        const id = reserveId(raw, `step ${index + 1} id`);
        const keys = Object.keys(raw).filter((key) => key !== "expect").sort().join(",");
        if ((schemaVersion === 2) !== Object.prototype.hasOwnProperty.call(raw, "expect"))
            throw new Error(`Boundary plan step '${id}' ${schemaVersion === 2 ? "requires" : "does not allow"} expect.`);
        const expected = expectation(raw, id);
        if (raw.op === "construct" && keys === "arguments,exportName,id,op,saveAs") {
            const saveAs = identifier(raw.saveAs, `step '${id}' saveAs`);
            if (slots.has(saveAs))
                throw new Error(`Boundary plan slot '${saveAs}' is assigned more than once.`);
            slots.add(saveAs);
            return { id, op: "construct", exportName: exportPath(raw.exportName, `step '${id}' exportName`), arguments: args(raw.arguments, id), saveAs, ...expected };
        }
        if (raw.op === "call-export" || raw.op === "call-method" || raw.op === "call-path" || raw.op === "call-captured" || raw.op === "call-trpc")
            return parseCall(raw, id, expected);
        if (schemaVersion === 2 && raw.op === "release-captured" && keys === "id,op,slot") {
            return { id, op: "release-captured", slot: identifier(raw.slot, `step '${id}' slot`), ...expected };
        }
        if (raw.op === "dispose" && keys === "id,methodName,op,receiver") {
            const receiver = identifier(raw.receiver, `step '${id}' receiver`);
            if (!slots.has(receiver))
                throw new Error(`Boundary plan step '${id}' disposes slot '${receiver}' before it is constructed.`);
            slots.delete(receiver);
            return { id, op: "dispose", receiver, methodName: identifier(raw.methodName, `step '${id}' methodName`), ...expected };
        }
        if (raw.op === "discard" && keys === "id,op,receiver") {
            const receiver = identifier(raw.receiver, `step '${id}' receiver`);
            if (!slots.has(receiver))
                throw new Error(`Boundary plan step '${id}' discards slot '${receiver}' before it is assigned.`);
            slots.delete(receiver);
            return { id, op: "discard", receiver, ...expected };
        }
        if (schemaVersion === 2 && raw.op === "advance-time" && keys === "id,milliseconds,op") {
            if (!Number.isSafeInteger(raw.milliseconds) || Number(raw.milliseconds) <= 0)
                throw new Error(`Boundary plan step '${id}' milliseconds must be a positive safe integer.`);
            const next = virtualNow + Number(raw.milliseconds);
            if (!Number.isSafeInteger(next) || Math.abs(next) > 8_640_000_000_000_000)
                throw new Error(`Boundary plan step '${id}' advances the clock outside the TimeClip-safe range.`);
            virtualNow = next;
            return { id, op: "advance-time", milliseconds: Number(raw.milliseconds), ...expected };
        }
        if (schemaVersion === 2 && raw.op === "parallel" && keys === "id,lanes,op,schedule") {
            // A single suspended operation is a valid interruption schedule. Do not
            // force a second product call merely to pause and resume the first one.
            // One lane proves no multi-actor concurrency; the trace retains its size.
            if (!Array.isArray(raw.lanes) || raw.lanes.length < 1 || raw.lanes.length > 16 || !Array.isArray(raw.schedule) || raw.schedule.length < 1 || raw.schedule.length > 64)
                throw new Error(`Boundary plan parallel step '${id}' requires 1..16 lanes and 1..64 deterministic schedule actions.`);
            const lanes = raw.lanes.map((lane, laneIndex) => {
                if (!record(lane) || !Object.prototype.hasOwnProperty.call(lane, "expect"))
                    throw new Error(`Boundary plan parallel lane ${laneIndex + 1} in '${id}' requires expect.`);
                const laneId = reserveId(lane, `parallel lane ${laneIndex + 1} id`);
                const abortSignalArgument = lane.abortSignalArgument;
                const callInput = Object.fromEntries(Object.entries(lane).filter(([key]) => key !== "abortSignalArgument"));
                const parsed = parseCall(callInput, laneId, { expect: parseExpectation(lane.expect, laneId) }, false);
                if (abortSignalArgument === undefined)
                    return parsed;
                if (parsed.op === "call-trpc")
                    throw new Error("tRPC raw arguments are not a cancellation signal port.");
                if (!Number.isInteger(abortSignalArgument) || Number(abortSignalArgument) < 0 || Number(abortSignalArgument) >= parsed.arguments.length || parsed.arguments[Number(abortSignalArgument)] !== null)
                    throw new Error(`Boundary plan parallel lane '${laneId}' abortSignalArgument must select a null argument placeholder.`);
                return { ...parsed, abortSignalArgument: Number(abortSignalArgument) };
            });
            const laneById = new Map(lanes.map((lane) => [lane.id, lane]));
            const gateNames = new Set(), abortedLanes = new Set();
            const schedule = raw.schedule.map((action, actionIndex) => {
                const position = actionIndex + 1;
                if (typeof action === "string")
                    action = { op: "release", gate: action };
                if (!record(action) || typeof action.op !== "string")
                    throw new Error(`Boundary plan parallel step '${id}' schedule action ${position} is malformed.`);
                if (action.op === "release" && Object.keys(action).sort().join(",") === "gate,op" && typeof action.gate === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{0,159}$/u.test(action.gate)) {
                    if (gateNames.has(action.gate))
                        throw new Error(`Boundary plan parallel step '${id}' schedules a gate more than once.`);
                    gateNames.add(action.gate);
                    return { op: "release", gate: action.gate };
                }
                if (action.op === "advance-time" && Object.keys(action).sort().join(",") === "milliseconds,op" && Number.isSafeInteger(action.milliseconds) && Number(action.milliseconds) > 0) {
                    const next = virtualNow + Number(action.milliseconds);
                    if (!Number.isSafeInteger(next) || Math.abs(next) > 8_640_000_000_000_000)
                        throw new Error(`Boundary plan parallel step '${id}' schedule action ${position} advances the clock outside the TimeClip-safe range.`);
                    virtualNow = next;
                    return { op: "advance-time", milliseconds: Number(action.milliseconds) };
                }
                if (action.op === "abort" && Object.keys(action).every((key) => ["lane", "op", "reason"].includes(key)) && typeof action.lane === "string" && (action.reason === undefined || typeof action.reason === "string" && action.reason.length <= 500)) {
                    const lane = laneById.get(action.lane);
                    if (!lane?.abortSignalArgument && lane?.abortSignalArgument !== 0)
                        throw new Error(`Boundary plan parallel step '${id}' cannot abort lane '${action.lane}' without an abortSignalArgument.`);
                    if (abortedLanes.has(action.lane))
                        throw new Error(`Boundary plan parallel step '${id}' aborts lane '${action.lane}' more than once.`);
                    abortedLanes.add(action.lane);
                    return { op: "abort", lane: action.lane, ...(action.reason === undefined ? {} : { reason: action.reason }) };
                }
                throw new Error(`Boundary plan parallel step '${id}' schedule action ${position} is malformed or unsupported.`);
            });
            return { id, op: "parallel", lanes, schedule, ...expected };
        }
        throw new Error(`Boundary plan step '${id}' has an unsupported operation or fields. Call module_world_requirements and copy invocationPlanV2; received op=${String(raw.op)} keys=${Object.keys(raw).sort().join(",")}.`);
    });
    if (schemaVersion === 2 && slots.size)
        throw new Error(`Boundary plan v2 leaves live slot(s) without disposal: ${[...slots].sort().join(", ")}.`);
    const plan = schemaVersion === 2 ? { schemaVersion, clock: { startMs: Number(value.clock.startMs) }, steps } : { schemaVersion, steps };
    return { plan, canonicalJson: JSON.stringify(plan), hasMocks };
}
