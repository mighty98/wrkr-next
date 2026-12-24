import type { BoundaryInventoryV1, CoordinateKind } from "./boundary-inventory.mjs";
import type { AdapterMechanismKey, AdmittedWorldPlan, CutMechanism } from "./world-plan.mjs";
import type { WorldExecutionReceiptV1 } from "./world-receipt.mjs";
export type WriteChange = "added" | "deleted" | "modified";
export interface ProcessWriteV1 {
    /** Absolute path inside the world. */
    path: string;
    change: WriteChange;
    digest: string | null;
    bytes: number | null;
    /** The exact file text when it is small UTF-8 text, otherwise null. */
    content: string | null;
}
export interface ProcessObservationV1 {
    exitCode: number;
    stdout: string;
    stderr: string;
    writes: ProcessWriteV1[];
    terminal?: TerminalObservationV1;
}
export interface TerminalPlanV1 {
    kind: "WorldsTerminalPlan";
    version: 1;
    columns: number;
    rows: number;
    steps: Array<{ waitFor: string; send: string }>;
}
export interface TerminalObservationV1 {
    kind: "WorldsTerminalObservation";
    version: 1;
    planDigest: string;
    outputDigest: string;
    steps: Array<{ matchedStart: number; matchedEnd: number; outputAtSend: number; sendDigest: string }>;
}
export interface ProcessControlCountersV1 {
    loads: number;
    wallReads: number;
    monotonicReads: number;
    randomCalls: number;
    randomBytes: number;
    randomDeviceOpens: number;
    /** Runtime-native guests that installed themselves; absent in evidence sealed before runtime guests. */
    runtimeLoads?: number;
    /** Wall and monotonic reads a guest answered from the cut. */
    wallAnswers?: number;
    monotonicAnswers?: number;
    /** The runtime randomness guest: installs, user-goroutine draws, and the draws it answered; absent before it existed. */
    runtimeRandomLoads?: number;
    runtimeRandomDraws?: number;
    runtimeRandomAnswers?: number;
}
export interface ProcessWorldEvidenceV1 {
    kind: "WorldsProcessWorldEvidence";
    version: 1;
    inventory: BoundaryInventoryV1;
    plan: AdmittedWorldPlan["plan"];
    mechanisms: Partial<Record<AdapterMechanismKey, CutMechanism>>;
    receipt: WorldExecutionReceiptV1;
    observation: ProcessObservationV1;
    observationDigest: string;
    /** Null when the control guest could not be loaded into the process at all. */
    control: ProcessControlCountersV1 | null;
    terminalPlan?: TerminalPlanV1;
}
export declare const PROCESS_WORLD_LIMITS: Readonly<{ stream: number; writes: number; writeContent: number }>;
export declare const TERMINAL_LIMITS: Readonly<{ steps: number; planBytes: number; columns: number; rows: number }>;
export declare const WRITE_CHANGES: readonly WriteChange[];
/** World-plan admission plus the rule that every supplied input is a declared cut. */
export declare function admitProcessWorldPlan(plan: unknown, inventory: BoundaryInventoryV1, adapterMechanisms: Partial<Record<AdapterMechanismKey, CutMechanism>>): AdmittedWorldPlan;
export declare function admitTerminalPlan(plan: unknown, processAdmission: AdmittedWorldPlan): Readonly<TerminalPlanV1>;
export declare function admitOwnerTerminalPlan(plan: unknown, ownerDelivery: import('./owner-container-delivery.mjs').OwnerContainerDelivery): Readonly<TerminalPlanV1>;
/** World-author schema restricted to installable exact process boundaries. */
export declare function processWorldPlanJsonSchema(inventory: BoundaryInventoryV1, adapterMechanisms: Partial<Record<AdapterMechanismKey, CutMechanism>>): Readonly<Record<string, unknown>>;
export declare function validateProcessObservation(value: unknown): Readonly<ProcessObservationV1>;
/** Re-admits the plan and validates receipt and observation against it. */
export declare function validateProcessWorldEvidence(value: unknown, options?:{ownerDelivery?:import('./owner-container-delivery.mjs').OwnerContainerDelivery}): Readonly<{ admission: AdmittedWorldPlan; receipt: WorldExecutionReceiptV1; observation: ProcessObservationV1; observationDigest: string; control: ProcessControlCountersV1 | null; terminalPlan?: TerminalPlanV1 }>;
