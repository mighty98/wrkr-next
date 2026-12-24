import type { BoundaryAdapterIdentityV1, BoundaryCoordinateV1 } from "./boundary-inventory.mjs";
import type { CutBasis, CutCalibrationReference } from "./world-fidelity.mjs";
import type { AdmittedWorldPlan, CutMechanism } from "./world-plan.mjs";
export type EscapeDisposition = "denied" | "uncontrolled";
export interface CutReceiptV1 {
    candidateId: string;
    mechanism: CutMechanism;
    basis: CutBasis;
    /** For replay, the calibration receipt that attested the capture. */
    calibration: CutCalibrationReference | null;
    installed: boolean;
    calls: number;
    unused: Array<{ operation: string; remaining: number }>;
    unexpected: Array<{ operation: string; reason: string; count: number }>;
    evidenceDigest: string | null;
}
/** A boundary crossing the world did not model. Resolve turns each into a gap. */
export interface EscapeV1 {
    coordinate: BoundaryCoordinateV1;
    disposition: EscapeDisposition;
    attempts: number;
    evidenceDigest: string | null;
}
export interface WorldExecutionReceiptV1 {
    kind: "WorldsWorldExecutionReceipt";
    version: 1;
    planDigest: string;
    inventoryDigest: string;
    adapter: BoundaryAdapterIdentityV1;
    cuts: CutReceiptV1[];
    escapes: EscapeV1[];
    digest: string;
}
export type WorldExecutionReceiptBody = Pick<WorldExecutionReceiptV1, "planDigest" | "inventoryDigest" | "adapter" | "cuts" | "escapes">;
export declare const ESCAPE_DISPOSITIONS: readonly EscapeDisposition[];
export declare const WORLD_RECEIPT_LIMITS: Readonly<{ cuts: number; entries: number; escapes: number; count: number; bytes: number }>;
/** Sorts into canonical order, computes the digest and validates. */
export declare function sealWorldExecutionReceipt(body: WorldExecutionReceiptBody, admission: AdmittedWorldPlan): Readonly<WorldExecutionReceiptV1>;
/** Validates digest, adapter, and exactly one receipt per admitted cut. */
export declare function validateWorldExecutionReceipt(value: unknown, admission: AdmittedWorldPlan): Readonly<WorldExecutionReceiptV1>;
