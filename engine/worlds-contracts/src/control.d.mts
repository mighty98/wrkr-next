import { type ReplayTape } from "./calibration.mjs";
export type ControlKind = "boundary" | "clock" | "identity" | "queue" | "state";
export type ControlMode = "async" | "sync";
export type ControlOutcome = {
    kind: "return";
    value: unknown;
    committed: boolean;
    ticks: number;
} | {
    kind: "throw";
    error: string;
    ambiguity: "clear-failure" | "commit-with-response-lost";
    ticks: number;
} | {
    kind: "state";
    action: "put";
    key: unknown;
    value: unknown;
    ticks: number;
} | {
    kind: "state";
    action: "get" | "delete";
    key: unknown;
    ticks: number;
} | {
    kind: "queue";
    action: "publish";
    channel: unknown;
    value: unknown;
    copies: number;
    ticks: number;
} | {
    kind: "queue";
    action: "consume";
    channel: unknown;
    ticks: number;
};
export interface ControlOperation {
    mode: ControlMode;
    outcomes: ControlOutcome[];
    replay?: CalibratedReplay;
}
export interface CalibratedReplay {
    tape: ReplayTape;
    receiptDigest: string;
    validUntil: string;
}
export interface ControlReplayBinding {
    controlId: string;
    operation: string;
    replay: CalibratedReplay;
}
export interface ControlPort {
    id: string;
    kind: ControlKind;
    operations: Record<string, ControlOperation>;
}
export interface ControlPlan {
    schemaVersion: 1;
    ports: ControlPort[];
}
/** Keeps the reserved marker structural: it is either the complete value or not a marker. */
export declare function normalizeControlMarkers(value: unknown): unknown;
export declare function normalizeControlPlan(value: ControlPlan): ControlPlan;
/** Validates the serializable control plane interpreted by the isolated runner. */
export declare function validateControlPlan(value: unknown, argumentsValue: unknown[], allowReplay?: boolean): ControlPlan;
/** Replaces only exact configured operations after the model-authored plan has validated. */
export declare function attachControlReplays(value: ControlPlan, argumentsValue: unknown[], bindings: ControlReplayBinding[]): ControlPlan;
export declare function controlReplays(plan: ControlPlan | null): CalibratedReplay[];
