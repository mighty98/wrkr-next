import type { AdmittedWorldPlan, CutMechanism } from "./world-plan.mjs";
import type { BoundaryCoordinateV1, CoordinateKind } from "./boundary-inventory.mjs";
import type { ValidatedNetworkWorld } from "./network-world.mjs";
import type { AdmittedStorageWorld, StorageWorldInput, ValidatedStorageWorld } from "./storage-world.mjs";
export type ComposedTier = "process" | "network" | "storage";
export interface ComposedWorldAdmission {
  readonly process: AdmittedWorldPlan;
  /** Null when the world has no network tier. */
  readonly network: AdmittedWorldPlan | null;
  /** Null when the world has no storage tier. */
  readonly storage: AdmittedStorageWorld | null;
  readonly body: Readonly<Record<string, unknown>>;
  readonly digest: string;
}
export interface ComposedWorldReceiptSet {
  readonly kind: "WorldsComposedWorldEvidence"; readonly version: 1; readonly admissionDigest: string;
  readonly receipts: ReadonlyArray<{ tier: ComposedTier; planDigest: string; digest: string }>;
}
export interface ComposedWorldGap { tier: ComposedTier; code: string; coordinate: BoundaryCoordinateV1; attempts: number }
/** One admission binding a process world and a network world, a storage world or both, to the same source and entry. */
export declare function admitComposedWorld(input: { process: { inventory: unknown; plan: unknown; mechanisms: Partial<Record<CoordinateKind, CutMechanism>> }; network?: { inventory: unknown; plan: unknown }; storage?: StorageWorldInput }): ComposedWorldAdmission;
export declare function composedWorldEvidence(input: { admission: ComposedWorldAdmission; processReceipt: { digest: string }; networkReceipt?: { digest: string }; storageReceipt?: { digest: string } }): ComposedWorldReceiptSet;
/** Re-admits every tier, checks the receipt set and names every escape of any tier as a gap. */
export declare function validateComposedWorldEvidence(execution: unknown, context: { networkPlan?: unknown; networkInventory?: unknown; storageWorld?: unknown; now?: Date | string | number }): {
  readonly admission: ComposedWorldAdmission; readonly process: ReturnType<typeof import("./process-world.mjs").validateProcessWorldEvidence>;
  readonly network: ValidatedNetworkWorld | null; readonly storage: ValidatedStorageWorld | null;
  readonly receipts: ComposedWorldReceiptSet["receipts"]; readonly gaps: readonly ComposedWorldGap[]; readonly digest: string;
};
