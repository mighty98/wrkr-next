export type CutBasis = "live" | "engine" | "replay" | "synthetic" | "emulator";
export type FidelityBoundary = "simulated" | "seeded" | "real";
export type FidelityLabel = "simulated" | "calibrated" | "live";
export interface CutFidelity {
    readonly boundary: FidelityBoundary;
    readonly label: FidelityLabel;
}
export interface CutCalibrationReference {
    receiptDigest: string;
    validUntil: string;
}
export declare const CUT_BASES: readonly CutBasis[];
export declare const FIDELITY_BOUNDARIES: readonly FidelityBoundary[];
export declare const FIDELITY_LABELS: readonly FidelityLabel[];
/** `current`: calibration present and validUntil > now. `uncalibrated`: absent or expired. */
export declare const CUT_FIDELITY_TABLE: Readonly<Record<CutBasis, Readonly<{ current: CutFidelity; uncalibrated: CutFidelity }>>>;
/** Fidelity of one cut, derived only from its execution receipt and a caller-supplied time. */
export declare function cutFidelity(cutReceipt: { basis: CutBasis; calibration: CutCalibrationReference | null }, now: Date | string | number): CutFidelity;
/** Customer label for an assurance-node boundary fidelity, from the same table. */
export declare function fidelityLabel(boundary: FidelityBoundary): FidelityLabel;
/** True when `boundary` is at least as strong as `minimum` (simulated < seeded < real). */
export declare function fidelityAtLeast(boundary: FidelityBoundary, minimum: FidelityBoundary): boolean;
/** The weakest of one or more boundary fidelities. */
export declare function weakestFidelity(boundaries: readonly FidelityBoundary[]): FidelityBoundary;
