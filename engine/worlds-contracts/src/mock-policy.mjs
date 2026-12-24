import { createHash } from "node:crypto";
/**
 * Deterministic fidelity policy. Models may propose cases, but cannot select a
 * stronger runtime or invent a boundary payload source.
 */
export function selectMock(input) {
    if (!input.operations.length)
        throw new Error("Mock selection requires source-observed boundary operations.");
    if (!input.sourceSchema && !input.acceptedCase && !input.replay)
        return { mode: "virtual", payloadOrigins: [], proofEligible: false, reason: "No source, accepted-case, or captured payload contract is available." };
    if (input.realRequired)
        return { mode: "real", payloadOrigins: origins(input), proofEligible: input.externalAuthority, reason: input.externalAuthority ? "The claim requires an authentic external decision." : "Real execution was requested but no external authority was identified." };
    if (input.replay)
        return { mode: "replay", payloadOrigins: origins(input), proofEligible: true, reason: "An exact redacted capture is calibrated to this contract and immutable revision." };
    if (input.emulator)
        return { mode: "emulator", payloadOrigins: origins(input), proofEligible: true, reason: "A calibrated emulator covers the required contract cases." };
    return { mode: "virtual", payloadOrigins: origins(input), proofEligible: !input.externalAuthority, reason: input.externalAuthority ? "The controlled boundary cannot establish the external authority's decision." : "The product closure executes with source-observed operations and deterministic accepted inputs." };
}
export function mockContractKey(input) {
    if (!/^[a-f0-9]{40,64}$/u.test(input.revision) || !input.component || !/^[a-f0-9]{64}$/u.test(input.worldDigest)
        || input.operations.length === 0 || input.operations.some(operation => !operation.trim()) || input.actorDigest !== null && !/^[a-f0-9]{64}$/u.test(input.actorDigest))
        throw new Error("Mock contract key input is invalid.");
    return createHash("sha256").update(JSON.stringify({ revision: input.revision, component: input.component, operations: [...new Set(input.operations)].sort(), payloadOrigins: [...new Set(input.payloadOrigins)].sort(), actorDigest: input.actorDigest, worldDigest: input.worldDigest })).digest("hex");
}
/** Payloads are admitted only from code/schema facts, an accepted case, or a redacted real capture. */
export function admitMockPayload(origin, value) {
    if (origin !== "source-schema" && origin !== "accepted-case" && origin !== "captured-real")
        throw new Error("Mock payload origin is not governed.");
    const encoded = JSON.stringify(value);
    if (encoded === undefined || Buffer.byteLength(encoded) > 256 * 1024)
        throw new Error("Mock payload exceeds its bounded contract.");
    return structuredClone(value);
}
function origins(input) {
    return [input.sourceSchema ? "source-schema" : null, input.acceptedCase ? "accepted-case" : null, input.replay ? "captured-real" : null].filter((item) => item !== null);
}
