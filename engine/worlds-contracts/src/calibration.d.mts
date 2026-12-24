export type CalibrationCaseKind = "nominal" | "rejection" | "failure" | "duplicate" | "ordering" | "identity";
export type SimulatorKind = "emulator" | "capture-replay";
export type CalibrationStatus = "never-run" | "running" | "calibrated" | "diverged" | "blocked" | "expired";
export interface CalibrationCase {
    id: string;
    kind: CalibrationCaseKind;
    input: unknown;
    arguments?: unknown[];
}
export interface CalibrationBinding {
    controlId: string;
    operation: string;
}
export interface CalibrationProfile {
    schemaVersion: 1;
    id: string;
    boundary: string;
    simulator: SimulatorKind;
    contractVersion: string;
    requiredKinds: CalibrationCaseKind[];
    cases: CalibrationCase[];
    maxAgeHours: number;
    binding?: CalibrationBinding;
}
export interface ProbeAttestation {
    implementation: string;
    revision: string;
}
export interface ProbeOutcome {
    kind: "return" | "throw";
    value: unknown;
}
export interface CalibrationCaseResult {
    id: string;
    kind: CalibrationCaseKind;
    status: "matched" | "diverged" | "nondeterministic" | "blocked";
    real: ProbeOutcome | null;
    simulator: ProbeOutcome | null;
    error: string | null;
}
export interface CalibrationReceipt {
    profileId: string;
    profileDigest: string;
    boundary: string;
    simulator: SimulatorKind;
    contractVersion: string;
    real: ProbeAttestation | null;
    simulated: ProbeAttestation | null;
    status: "calibrated" | "diverged" | "blocked";
    cases: CalibrationCaseResult[];
    replay: ReplayTape | null;
    calibratedAt: string;
    validUntil: string;
}
export interface ReplayEntry {
    caseId: string;
    kind: CalibrationCaseKind;
    inputDigest: string;
    outcome: ProbeOutcome;
}
/** Exact, safe boundary observations. It contains no request payloads or credentials. */
export interface ReplayTape {
    schemaVersion: 1;
    profileId: string;
    profileDigest: string;
    boundary: string;
    contractVersion: string;
    source: ProbeAttestation;
    entries: ReplayEntry[];
    recordedAt: string;
}
export interface CalibrationRecord {
    id: string;
    boundary: string;
    simulator: SimulatorKind;
    contractVersion: string;
    profileDigest: string;
    status: CalibrationStatus;
    receiptDigest: string | null;
    runCount: number;
    redaction: "passed" | "quarantined" | null;
    error: string | null;
    calibratedAt: string | null;
    validUntil: string | null;
    version: number;
    createdAt: string;
    updatedAt: string;
}
export declare function validateCalibrationProfile(value: unknown): CalibrationProfile;
export declare function calibrationProfileDigest(profile: CalibrationProfile): string;
export declare function calibrationStatus(record: CalibrationRecord, profile: CalibrationProfile, now?: any): CalibrationStatus;
export declare function calibrationReceipt(input: {
    profile: CalibrationProfile;
    real: ProbeAttestation | null;
    simulated: ProbeAttestation | null;
    cases: CalibrationCaseResult[];
    replay?: ReplayTape | null;
    calibratedAt: string;
}): CalibrationReceipt;
/** Builds a deterministic replay without retaining real request bodies. */
export declare function captureReplayTape(profileValue: CalibrationProfile, sourceValue: ProbeAttestation, captured: Array<{
    caseId: string;
    kind: CalibrationCaseKind;
    input: unknown;
    outcome: ProbeOutcome;
}>, recordedAt: string): ReplayTape;
/** Freezes exact matched simulator observations into a bounded proof replay. */
export declare function calibratedReplayTape(profileValue: CalibrationProfile, sourceValue: ProbeAttestation, captured: Array<{
    caseId: string;
    kind: CalibrationCaseKind;
    input: unknown;
    outcome: ProbeOutcome;
}>, recordedAt: string): ReplayTape;
export declare function validateReplayTape(value: ReplayTape, profileValue?: CalibrationProfile): ReplayTape;
export declare function replayOutcome(tapeValue: ReplayTape, input: unknown): ProbeOutcome;
export declare function replayAttestation(tapeValue: ReplayTape): ProbeAttestation;
export declare function replayInputDigest(input: unknown): string;
export declare function calibrationReplayInput(item: CalibrationCase): unknown;
export declare function compareCalibrationCase(id: string, kind: CalibrationCaseKind, real: ProbeOutcome, first: ProbeOutcome, second: ProbeOutcome): CalibrationCaseResult;
