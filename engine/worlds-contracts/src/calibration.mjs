import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assessRedaction } from "./evidence.mjs";
export function validateCalibrationProfile(value) {
    if (!record(value) || value.schemaVersion !== 1 || !validId(value.id) || typeof value.boundary !== "string" || !value.boundary.trim()
        || (value.simulator !== "emulator" && value.simulator !== "capture-replay") || typeof value.contractVersion !== "string" || !value.contractVersion.trim()
        || !Array.isArray(value.requiredKinds) || !Array.isArray(value.cases) || !Number.isInteger(value.maxAgeHours) || value.maxAgeHours < 1 || value.maxAgeHours > 720) {
        throw new Error("Boundary calibration profile is invalid.");
    }
    const requiredKinds = uniqueKinds(value.requiredKinds);
    if (requiredKinds.length === 0)
        throw new Error("Boundary calibration requires explicit contract case kinds.");
    if (value.cases.length === 0 || value.cases.length > 32)
        throw new Error("Boundary calibration requires one to thirty-two bounded cases.");
    const ids = new Set();
    const cases = value.cases.map((item) => {
        if (!record(item) || (!exact(item, ["id", "kind", "input"]) && !exact(item, ["id", "kind", "input", "arguments"]))
            || !validId(item.id) || ids.has(item.id) || !caseKind(item.kind) || ("arguments" in item && !Array.isArray(item.arguments)))
            throw new Error("Boundary calibration case is invalid or duplicated.");
        const encoded = JSON.stringify({ input: item.input, ...("arguments" in item ? { arguments: item.arguments } : {}) });
        if (encoded === undefined || Buffer.byteLength(encoded) > 64 * 1024)
            throw new Error(`Boundary calibration case ${item.id} exceeds its input limit.`);
        ids.add(item.id);
        return { id: item.id, kind: item.kind, input: structuredClone(item.input), ...("arguments" in item ? { arguments: structuredClone(item.arguments) } : {}) };
    });
    const covered = new Set(cases.map((item) => item.kind));
    const missing = requiredKinds.filter((kind) => !covered.has(kind));
    if (missing.length)
        throw new Error(`Boundary calibration omits required contract cases: ${missing.join(", ")}.`);
    let binding;
    if (value.binding !== undefined) {
        if (!record(value.binding) || !exact(value.binding, ["controlId", "operation"]) || typeof value.binding.controlId !== "string" || !validId(value.binding.controlId)
            || typeof value.binding.operation !== "string" || !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*){0,5}$/u.test(value.binding.operation)
            || cases.some((item) => !Array.isArray(item.arguments)))
            throw new Error("Boundary calibration proof binding is invalid or lacks exact call arguments.");
        binding = { controlId: value.binding.controlId, operation: value.binding.operation };
    }
    return {
        schemaVersion: 1, id: value.id, boundary: value.boundary.trim(), simulator: value.simulator,
        contractVersion: value.contractVersion.trim(), requiredKinds, cases, maxAgeHours: value.maxAgeHours, ...(binding ? { binding } : {}),
    };
}
export function calibrationProfileDigest(profile) {
    const valid = validateCalibrationProfile(profile);
    return createHash("sha256").update(JSON.stringify(valid)).digest("hex");
}
export function calibrationStatus(record, profile, now = new Date()) {
    if (record.status === "running")
        return "running";
    if (record.profileDigest !== calibrationProfileDigest(profile) || record.contractVersion !== profile.contractVersion)
        return "expired";
    if (record.status !== "calibrated")
        return record.status;
    return record.validUntil && new Date(record.validUntil).getTime() > now.getTime() ? "calibrated" : "expired";
}
export function calibrationReceipt(input) {
    const profile = validateCalibrationProfile(input.profile);
    const calibratedAt = new Date(input.calibratedAt);
    if (Number.isNaN(calibratedAt.getTime()))
        throw new Error("Boundary calibration time is invalid.");
    if (input.cases.length !== profile.cases.length || input.cases.some((item, index) => item.id !== profile.cases[index].id || item.kind !== profile.cases[index].kind)) {
        throw new Error("Boundary calibration result does not cover its exact profile cases.");
    }
    const replay = input.replay ? validateReplayTape(input.replay, profile) : null;
    const status = !input.real || !input.simulated || input.cases.some((item) => item.status === "blocked")
        || (profile.simulator === "capture-replay" && !replay) || (profile.binding && !replay) ? "blocked"
        : input.cases.every((item) => item.status === "matched") ? "calibrated" : "diverged";
    return {
        profileId: profile.id,
        profileDigest: calibrationProfileDigest(profile),
        boundary: profile.boundary,
        simulator: profile.simulator,
        contractVersion: profile.contractVersion,
        real: input.real ? attestation(input.real, "real") : null,
        simulated: input.simulated ? attestation(input.simulated, "simulator") : null,
        status,
        cases: structuredClone(input.cases),
        replay,
        calibratedAt: calibratedAt.toISOString(),
        validUntil: new Date(calibratedAt.getTime() + profile.maxAgeHours * 60 * 60 * 1000).toISOString(),
    };
}
/** Builds a deterministic replay without retaining real request bodies. */
export function captureReplayTape(profileValue, sourceValue, captured, recordedAt) {
    const profile = validateCalibrationProfile(profileValue);
    if (profile.simulator !== "capture-replay")
        throw new Error("Only capture-replay profiles can produce a replay tape.");
    return calibratedReplayTape(profile, sourceValue, captured, recordedAt);
}
/** Freezes exact matched simulator observations into a bounded proof replay. */
export function calibratedReplayTape(profileValue, sourceValue, captured, recordedAt) {
    const profile = validateCalibrationProfile(profileValue);
    const source = attestation(sourceValue, "real");
    const at = new Date(recordedAt);
    if (Number.isNaN(at.getTime()))
        throw new Error("Boundary replay recording time is invalid.");
    if (captured.length !== profile.cases.length || captured.some((item, index) => item.caseId !== profile.cases[index].id || item.kind !== profile.cases[index].kind)) {
        throw new Error("Boundary replay does not cover the exact calibration cases.");
    }
    const entries = captured.map((item, index) => {
        const expected = profile.cases[index];
        if (!isDeepStrictEqual(item.input, calibrationReplayInput(expected)))
            throw new Error(`Boundary replay input drifted for case ${item.caseId}.`);
        if (assessRedaction({ input: item.input, outcome: item.outcome }) !== "passed")
            throw new Error(`Boundary replay case ${item.caseId} contains sensitive material.`);
        return { caseId: item.caseId, kind: item.kind, inputDigest: replayInputDigest(item.input), outcome: probeOutcome(item.outcome) };
    });
    const byInput = new Map();
    for (const entry of entries) {
        const previous = byInput.get(entry.inputDigest);
        if (previous && !isDeepStrictEqual(previous, entry.outcome))
            throw new Error("Boundary replay has conflicting outcomes for the same canonical input.");
        byInput.set(entry.inputDigest, entry.outcome);
    }
    const tape = {
        schemaVersion: 1, profileId: profile.id, profileDigest: calibrationProfileDigest(profile), boundary: profile.boundary,
        contractVersion: profile.contractVersion, source, entries, recordedAt: at.toISOString(),
    };
    if (Buffer.byteLength(JSON.stringify(tape)) > 2 * 1024 * 1024)
        throw new Error("Boundary replay tape exceeds two MiB.");
    return structuredClone(tape);
}
export function validateReplayTape(value, profileValue) {
    if (!record(value) || value.schemaVersion !== 1 || !validId(value.profileId) || !/^[a-f0-9]{64}$/u.test(value.profileDigest)
        || typeof value.boundary !== "string" || !value.boundary.trim() || typeof value.contractVersion !== "string" || !value.contractVersion.trim()
        || !record(value.source) || !Array.isArray(value.entries) || value.entries.length === 0 || value.entries.length > 32
        || typeof value.recordedAt !== "string" || Number.isNaN(new Date(value.recordedAt).getTime()))
        throw new Error("Boundary replay tape is invalid.");
    const source = attestation(value.source, "real");
    const entries = value.entries.map((item) => {
        if (!record(item) || !exact(item, ["caseId", "kind", "inputDigest", "outcome"]) || !validId(item.caseId) || !caseKind(item.kind)
            || typeof item.inputDigest !== "string" || !/^[a-f0-9]{64}$/u.test(item.inputDigest))
            throw new Error("Boundary replay entry is invalid.");
        return { caseId: item.caseId, kind: item.kind, inputDigest: item.inputDigest, outcome: probeOutcome(item.outcome) };
    });
    const tape = {
        schemaVersion: 1, profileId: value.profileId, profileDigest: value.profileDigest, boundary: value.boundary.trim(),
        contractVersion: value.contractVersion.trim(), source, entries, recordedAt: new Date(value.recordedAt).toISOString(),
    };
    if (Buffer.byteLength(JSON.stringify(tape)) > 2 * 1024 * 1024 || assessRedaction(tape) !== "passed")
        throw new Error("Boundary replay tape is unsafe or too large.");
    const byInput = new Map();
    for (const entry of entries) {
        const previous = byInput.get(entry.inputDigest);
        if (previous && !isDeepStrictEqual(previous, entry.outcome))
            throw new Error("Boundary replay contains ambiguous outcomes.");
        byInput.set(entry.inputDigest, entry.outcome);
    }
    if (profileValue) {
        const profile = validateCalibrationProfile(profileValue);
        if (tape.profileId !== profile.id || tape.profileDigest !== calibrationProfileDigest(profile)
            || tape.boundary !== profile.boundary || tape.contractVersion !== profile.contractVersion
            || tape.entries.length !== profile.cases.length || tape.entries.some((entry, index) => entry.caseId !== profile.cases[index].id || entry.kind !== profile.cases[index].kind || entry.inputDigest !== replayInputDigest(calibrationReplayInput(profile.cases[index])))) {
            throw new Error("Boundary replay tape does not match its calibration profile.");
        }
    }
    return structuredClone(tape);
}
export function replayOutcome(tapeValue, input) {
    const tape = validateReplayTape(tapeValue);
    const digest = replayInputDigest(input);
    const matches = tape.entries.filter((entry) => entry.inputDigest === digest);
    if (matches.length === 0)
        throw new Error("Boundary replay has no exact recording for this input.");
    if (matches.some((entry) => !isDeepStrictEqual(entry.outcome, matches[0].outcome)))
        throw new Error("Boundary replay contains ambiguous outcomes.");
    return structuredClone(matches[0].outcome);
}
export function replayAttestation(tapeValue) {
    const tape = validateReplayTape(tapeValue);
    return { implementation: `qa-capture-replay:${tape.profileId}`, revision: createHash("sha256").update(JSON.stringify(tape)).digest("hex") };
}
export function replayInputDigest(input) {
    return createHash("sha256").update(canonicalJson(input)).digest("hex");
}
export function calibrationReplayInput(item) {
    return structuredClone(item.arguments ?? item.input);
}
export function compareCalibrationCase(id, kind, real, first, second) {
    if (!isDeepStrictEqual(first, second))
        return { id, kind, status: "nondeterministic", real: structuredClone(real), simulator: structuredClone(first), error: "Simulator produced different canonical outcomes for the same case." };
    if (!isDeepStrictEqual(real, first))
        return { id, kind, status: "diverged", real: structuredClone(real), simulator: structuredClone(first), error: null };
    return { id, kind, status: "matched", real: structuredClone(real), simulator: structuredClone(first), error: null };
}
function attestation(value, label) {
    if (!value.implementation.trim() || value.implementation.length > 200 || !/^[a-f0-9]{40,64}$/u.test(value.revision))
        throw new Error(`Boundary ${label} attestation is invalid.`);
    return { implementation: value.implementation.trim(), revision: value.revision };
}
function probeOutcome(value) {
    if (!record(value) || (value.kind !== "return" && value.kind !== "throw") || !exact(value, ["kind", "value"]))
        throw new Error("Boundary probe outcome is invalid.");
    const encoded = JSON.stringify(value.value);
    if (encoded === undefined || Buffer.byteLength(encoded) > 1024 * 1024)
        throw new Error("Boundary probe outcome exceeds one MiB.");
    return { kind: value.kind, value: structuredClone(value.value) };
}
function canonicalJson(value) {
    const seen = new Set();
    const visit = (item) => {
        if (item === null || typeof item === "string" || typeof item === "boolean")
            return item;
        if (typeof item === "number" && Number.isFinite(item))
            return item;
        if (Array.isArray(item)) {
            if (seen.has(item))
                throw new Error("Boundary replay input contains a cycle.");
            seen.add(item);
            const result = item.map(visit);
            seen.delete(item);
            return result;
        }
        if (record(item)) {
            if (seen.has(item))
                throw new Error("Boundary replay input contains a cycle.");
            seen.add(item);
            const result = Object.fromEntries(Object.keys(item).sort().map((key) => [key, visit(item[key])]));
            seen.delete(item);
            return result;
        }
        throw new Error("Boundary replay input is not canonical JSON.");
    };
    const encoded = JSON.stringify(visit(value));
    if (encoded === undefined)
        throw new Error("Boundary replay input is not canonical JSON.");
    return encoded;
}
function uniqueKinds(value) {
    if (value.some((item) => !caseKind(item)))
        throw new Error("Boundary calibration required case kind is invalid.");
    return [...new Set(value)];
}
function caseKind(value) { return value === "nominal" || value === "rejection" || value === "failure" || value === "duplicate" || value === "ordering" || value === "identity"; }
function validId(value) { return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/u.test(value); }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exact(value, keys) { return Object.keys(value).sort().join("\0") === [...keys].sort().join("\0"); }
