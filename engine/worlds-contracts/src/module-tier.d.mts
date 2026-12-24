import type { ModuleProviderV1 } from "./module-world.mjs";
export { validateModuleProvider } from "./module-world.mjs";
import type { WorldComposition, WorldTierEntry, WorldTierInput } from "./world-composition.mjs";
import type { BoundaryCoordinateV1, BoundaryInventoryV1 } from "./boundary-inventory.mjs";
import type { ControlPlan } from "./control.mjs";
import type { ProcessWorldEvidenceV1 } from "./process-world.mjs";
import type { AdmittedWorldPlan, CutMechanism } from "./world-plan.mjs";
import type { ModuleAdapterRegistry, ModuleAdapterRegistryEntryV1 } from "./module-adapter.mjs";
import type { WorldExecutionReceiptV1 } from "./world-receipt.mjs";
export interface ModuleGuestPlanCutV1 {
    candidateId: string;
    controlId: string;
    operations: string[];
    coordinate: Extract<BoundaryCoordinateV1, { kind: "module" }>;
    anchors: Array<{ path: string; startLine: number; endLine: number }>;
}
export interface ModuleGuestPlanV1 {
    kind: "WorldsModuleGuestPlan";
    version: 1;
    planDigest: string;
    mechanism: CutMechanism | null;
    controls: ControlPlan;
    cuts: ModuleGuestPlanCutV1[];
}
/** The control-runtime audit exactly as the conformance vectors define it. */
export interface ControlRuntimeAuditV1 {
    events: Array<Record<string, unknown> & { controlId: string; operation: string; callSequence: number; completionSequence: number | null; attempt: number; outcome: string; calibration: null | { profileId: string; receiptDigest: string; inputDigest: string; validUntil: string } }>;
    unused: Array<{ controlId: string; operation: string; remainingOutcomes: number }>;
    unexpected: Array<Record<string, unknown> & { controlId: string; operation: string; error: string }>;
    pending: Array<{ controlId: string; operation: string; attempt: number; stageId: string; callSequence: number }>;
}
export interface ModuleGuestAuditV1 {
    kind: "WorldsModuleGuestAudit";
    version: 1;
    planDigest: string;
    guest: { language: string; mechanism: string; runtime: string };
    installed: Array<{ candidateId: string; sites: number; method: string; provider?: ModuleProviderV1 }>;
    refused: Array<{ candidateId: string; reason: string }>;
    audit: ControlRuntimeAuditV1;
    escapes: Array<{ coordinate: BoundaryCoordinateV1; attempts: number }>;
}
export interface ModuleTierEvidenceV1 {
    kind: "WorldsModuleTierEvidence";
    version: 1;
    inventory: BoundaryInventoryV1;
    plan: AdmittedWorldPlan["plan"];
    receipt: WorldExecutionReceiptV1;
    guestAudit: ModuleGuestAuditV1;
}
/** A peer tier of a module tier world: a tier input of the one world composition. */
export type ModuleTierPeerV1 = WorldTierInput;
export interface ModuleTierWorldAdmission {
    module: AdmittedWorldPlan;
    peers: WorldTierEntry[]; composition: WorldComposition;
    body: { kind: "WorldsModuleTierWorldAdmission"; version: 1; source: { repository: string; revision: string }; entry: string; tiers: Array<{ tier: string; planDigest: string; inventoryDigest: string; adapter: BoundaryInventoryV1["adapter"] }> };
    digest: string;
}
export interface ModuleTierWorldSetV1 { kind: "WorldsModuleTierWorldEvidence"; version: 1; admissionDigest: string; receipts: Array<{ tier: string; planDigest: string; digest: string }> }
export interface ModuleTierWorldGap { tier: string; code: string; coordinate: BoundaryCoordinateV1; attempts: number }
export interface VerifiedModuleTierPeer { tier: string; admission: AdmittedWorldPlan; inventory: BoundaryInventoryV1; receipt: WorldExecutionReceiptV1; gaps?: Array<{ code: string; coordinate: BoundaryCoordinateV1; attempts: number }> }
export declare const MODULE_GUEST_PLAN_PATH: string;
export declare const MODULE_GUEST_AUDIT_PATH: string;
export declare const MODULE_GUEST_ENV: Readonly<{ WORLDS_MODULE_PLAN: string; WORLDS_MODULE_AUDIT: string }>;
export declare const MODULE_GUEST_LIMITS: Readonly<{ sites: number; escapes: number; bytes: number }>;
export declare function admitModuleTierPlan(plan: unknown, inventory: BoundaryInventoryV1, registry: ModuleAdapterRegistry): AdmittedWorldPlan;
export declare function moduleTierPlanJsonSchema(inventory: BoundaryInventoryV1, registry: ModuleAdapterRegistry): Readonly<Record<string, unknown>>;
export declare function moduleGuestPlan(admission: AdmittedWorldPlan, inventory: BoundaryInventoryV1): Readonly<ModuleGuestPlanV1>;
export declare function validateModuleGuestAudit(value: unknown): Readonly<ModuleGuestAuditV1>;
/** The module world receipt the guest audit proves. */
export declare function sealModuleTierReceipt(input: { admission: AdmittedWorldPlan; inventory: BoundaryInventoryV1; guestAudit: unknown }): Readonly<WorldExecutionReceiptV1>;
export declare function validateModuleTierEvidence(value: unknown, registry: ModuleAdapterRegistry): Readonly<{ inventory: BoundaryInventoryV1; admission: AdmittedWorldPlan; receipt: WorldExecutionReceiptV1; guestAudit: ModuleGuestAuditV1; entry: ModuleAdapterRegistryEntryV1 }>;
export declare function moduleTierPeer(tier: string, admission: AdmittedWorldPlan, inventory: BoundaryInventoryV1): Readonly<ModuleTierPeerV1>;
export declare function admitModuleTierWorld(input: { module: { inventory: BoundaryInventoryV1; plan: unknown }; peers?: ModuleTierPeerV1[] }, registry: ModuleAdapterRegistry): Readonly<ModuleTierWorldAdmission>;
export declare function moduleTierWorldEvidence(input: { admission: ModuleTierWorldAdmission; moduleReceipt: WorldExecutionReceiptV1; peerReceipts?: Record<string, WorldExecutionReceiptV1> }): Readonly<ModuleTierWorldSetV1>;
export declare function validateModuleTierWorldEvidence(execution: { moduleTier: ModuleTierEvidenceV1; moduleTierSet: ModuleTierWorldSetV1; processWorld?: ProcessWorldEvidenceV1; networkWorld?: unknown }, registry: ModuleAdapterRegistry, options?: { networkPlan?: unknown; networkInventory?: unknown; storageWorld?: unknown; peers?: VerifiedModuleTierPeer[]; now?: number }): Readonly<{ admission: ModuleTierWorldAdmission; module: ReturnType<typeof validateModuleTierEvidence>; process: ReturnType<typeof import("./process-world.mjs").validateProcessWorldEvidence> | null; network: unknown; receipts: ModuleTierWorldSetV1["receipts"]; gaps: ModuleTierWorldGap[]; digest: string }>;
/** The module tier as a tier input of a world another tier leads (a service world). */
export declare function moduleTierInput(input: { inventory: unknown; plan: unknown }, registry: ModuleAdapterRegistry): WorldTierInput<AdmittedWorldPlan>;
