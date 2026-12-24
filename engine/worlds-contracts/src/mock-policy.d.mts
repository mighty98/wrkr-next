export type MockMode = "virtual" | "replay" | "emulator" | "real";
export type PayloadOrigin = "source-schema" | "accepted-case" | "captured-real";
export interface MockDecision {
    mode: MockMode;
    payloadOrigins: PayloadOrigin[];
    proofEligible: boolean;
    reason: string;
}
/**
 * Deterministic fidelity policy. Models may propose cases, but cannot select a
 * stronger runtime or invent a boundary payload source.
 */
export declare function selectMock(input: {
    operations: string[];
    sourceSchema: boolean;
    acceptedCase: boolean;
    replay: boolean;
    emulator: boolean;
    externalAuthority: boolean;
    realRequired: boolean;
}): MockDecision;
export declare function mockContractKey(input: {
    revision: string;
    component: string;
    operations: string[];
    payloadOrigins: PayloadOrigin[];
    actorDigest: string | null;
    worldDigest: string;
}): string;
/** Payloads are admitted only from code/schema facts, an accepted case, or a redacted real capture. */
export declare function admitMockPayload(origin: PayloadOrigin, value: unknown): unknown;
