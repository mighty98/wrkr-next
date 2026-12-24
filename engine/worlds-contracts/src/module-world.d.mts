import type { BoundaryInventoryV1 } from "./boundary-inventory.mjs";
import type { ModuleAdapterRegistry, ModuleAdapterRegistryEntryV1 } from "./module-adapter.mjs";
import type { AdmittedWorldPlan } from "./world-plan.mjs";
import type { WorldExecutionReceiptV1 } from "./world-receipt.mjs";
export interface ModuleObservationV1 {
    completed: boolean;
    value: unknown;
    error: string | null;
}
/** The installed package that defines a cut binding, as the guest proved it at run time. */
export interface ModuleProviderV1 { package: string; version: string }
export declare function validateModuleProvider(value: unknown): ModuleProviderV1;
export interface ModuleGuestReportV1 {
    guest: string;
    loads: number;
    /** Candidate id to how often the stand-in was bound at its importer. */
    installed: Record<string, number>;
    /** Candidate id to how often the importer reached the cut module by another binding. */
    escapes: Record<string, number>;
    /** Candidate id to the installed package the guest proved defines the cut binding. */
    providers?: Record<string, ModuleProviderV1>;
}
export interface ControlAuditV1 {
    events: Array<Record<string, unknown> & { controlId: string; operation: string; attempt: number; argumentDigest: string; outcome: string; value: unknown }>;
    unused: Array<{ controlId: string; operation: string; remainingOutcomes: number }>;
    unexpected: Array<Record<string, unknown> & { controlId: string; operation: string; error: string }>;
    pending: Array<{ controlId: string; operation: string; attempt: number; stageId: string; callSequence: number }>;
}
export interface ModuleWorldEvidenceV1 {
    kind: "WorldsModuleWorldEvidence";
    version: 1;
    language: string;
    inventory: BoundaryInventoryV1;
    plan: AdmittedWorldPlan["plan"];
    receipt: WorldExecutionReceiptV1;
    observation: ModuleObservationV1;
    observationDigest: string;
    audit: ControlAuditV1;
    guest: ModuleGuestReportV1;
    determinismRuns: number;
}
export declare const MODULE_WORLD_LIMITS: Readonly<{ events: number; entries: number; value: number; error: number; runs: number }>;
export declare function validateModuleObservation(value: unknown): Readonly<ModuleObservationV1>;
export declare function validateModuleGuestReport(value: unknown): Readonly<ModuleGuestReportV1>;
export declare function validateControlAudit(value: unknown): Readonly<ControlAuditV1>;
/** Port id to the candidate id of the cut that owns it; argument ports are absent. */
export declare function moduleControlOwners(admission: AdmittedWorldPlan): Map<string, string>;
export declare function moduleWorldReceipt(admission: AdmittedWorldPlan, inventory: unknown, audit: unknown, guest: unknown): Readonly<WorldExecutionReceiptV1>;
export declare function validateModuleWorldEvidence(value: unknown, registry: ModuleAdapterRegistry): Readonly<{
    admission: AdmittedWorldPlan; inventory: BoundaryInventoryV1; receipt: WorldExecutionReceiptV1; observation: ModuleObservationV1; observationDigest: string;
    audit: ControlAuditV1; guest: ModuleGuestReportV1; language: string; determinismRuns: number; entry: ModuleAdapterRegistryEntryV1;
}>;
export interface ModuleWorldRebindingV1 {
    kind: "WorldsModuleWorldRebinding";
    version: 1;
    baseInventoryDigest: string;
    candidateInventoryDigest: string;
    basePlanDigest: string;
    candidatePlanDigest: string;
    cuts: Array<{ from: string; to: string; coordinate: import("./boundary-inventory.mjs").BoundaryCoordinateV1 }>;
    digest: string;
}
/** Moves an admitted module world to a candidate inventory of the same entry while every cut binding and its operations are unchanged. */
export declare function rebindModuleWorld(input: { base: { inventory: unknown; plan: unknown }; candidate: { inventory: BoundaryInventoryV1 }; registry: ModuleAdapterRegistry }): Readonly<{ plan: AdmittedWorldPlan["plan"]; admission: AdmittedWorldPlan; evidence: ModuleWorldRebindingV1 }>;
