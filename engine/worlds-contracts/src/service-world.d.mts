import type { BoundaryCoordinateV1, BoundaryInventoryV1, CoordinateKind } from "./boundary-inventory.mjs";
import type { AdmittedWorldPlan, CutMechanism } from "./world-plan.mjs";
import type { WorldExecutionReceiptV1 } from "./world-receipt.mjs";
import type { ProcessWriteV1 } from "./process-world.mjs";
import type { ValidatedNetworkWorld } from "./network-world.mjs";
import type { WorldComposition, WorldTierInput } from "./world-composition.mjs";
export declare const SERVICE_WORLD_LIMITS: Readonly<{ requests: number; instances: number; differences: number }>;
export type ServiceClockMode = "frozen" | "stepped";
export declare const SERVICE_CLOCK_MODES: readonly ServiceClockMode[];
export type RequestClock = ReadonlyArray<string | null>;
export interface ServiceObservationV1 { outputDigest: string; writes: ProcessWriteV1[] }
export interface ServiceSegmentV1 { phase: "startup" | "request"; index: number | null; clock: string | null; wallReads: number; wallAnswers: number; monotonicReads: number; monotonicAnswers: number; randomCalls: number; randomBytes: number }
export interface ServiceInstanceV1 { observationDigest: string; outsideDigest: string | null; digest: string }
export interface ServiceWorldEvidenceV1 {
  kind: "WorldsServiceWorldEvidence"; version: 1; admissionDigest: string;
  inventory: BoundaryInventoryV1; plan: AdmittedWorldPlan["plan"]; mechanisms: Partial<Record<CoordinateKind, CutMechanism>>; requestClock: RequestClock;
  receipt: WorldExecutionReceiptV1; observation: ServiceObservationV1; observationDigest: string; segments: ServiceSegmentV1[];
  control: Record<"loads" | "wallReads" | "monotonicReads" | "randomCalls" | "randomBytes" | "randomDeviceOpens" | "runtimeLoads" | "wallAnswers" | "monotonicAnswers" | "runtimeRandomLoads" | "runtimeRandomDraws" | "runtimeRandomAnswers", number>;
  instances: ServiceInstanceV1[]; receipts: Array<{ tier: string; planDigest: string; digest: string }>;
}
export interface ServiceWorldAdmission {
  readonly process: AdmittedWorldPlan; readonly admissions: WorldComposition["admissions"]; readonly composition: WorldComposition;
  readonly requestClock: RequestClock; readonly body: Readonly<Record<string, unknown>>; readonly digest: string;
}
export interface ServiceWorldGap { tier: string; code: string; coordinate: BoundaryCoordinateV1; attempts: number; detail: string }
export declare function admitServiceProcessWorldPlan(plan: unknown, inventory: unknown, adapterMechanisms: Partial<Record<CoordinateKind, CutMechanism>>): AdmittedWorldPlan;
export declare function admitRequestClock(requestClock: unknown, context: { plan: AdmittedWorldPlan["plan"]; inventory: BoundaryInventoryV1 }): RequestClock;
export declare function serviceClockMode(plan: AdmittedWorldPlan["plan"]): ServiceClockMode | null;
export declare function serviceWorldInputJsonSchema(inventory: unknown, adapterMechanisms: Partial<Record<CoordinateKind, CutMechanism>>, options: { requests: number }): Readonly<Record<string, unknown>>;
export declare function admitServiceWorld(input: { process: { inventory: unknown; plan: unknown; mechanisms: Partial<Record<CoordinateKind, CutMechanism>> }; requestClock: unknown; tiers?: readonly WorldTierInput[] }): ServiceWorldAdmission;
export declare function validateServiceObservation(value: unknown): Readonly<ServiceObservationV1>;
export declare function serviceInstanceDigest(instance: { observationDigest: string; outsideDigest: string | null }): string;
export declare function serviceWorldDifferences(left: unknown, right: unknown): readonly string[];
export declare function validateServiceWorldExecution(execution: unknown, context?: { networkPlan?: unknown; networkInventory?: unknown; storageWorld?: unknown; moduleRegistry?: unknown; tiers?: ReadonlyArray<WorldTierInput & { receipt: { digest: string } }>; now?: Date | string | number }): {
  readonly admission: ServiceWorldAdmission;
  readonly process: { admission: AdmittedWorldPlan; receipt: WorldExecutionReceiptV1; observation: ServiceObservationV1; observationDigest: string; control: ServiceWorldEvidenceV1["control"] };
  readonly network: ValidatedNetworkWorld | null; readonly storage: unknown; readonly module: unknown; readonly segments: readonly ServiceSegmentV1[]; readonly instances: readonly ServiceInstanceV1[];
  readonly receipts: ReadonlyArray<{ tier: string; planDigest: string; digest: string }>; readonly gaps: readonly ServiceWorldGap[]; readonly digest: string;
};
