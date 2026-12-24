import type { BoundaryAdapterIdentityV1, BoundaryInventoryV1, ModuleLanguage } from "./boundary-inventory.mjs";
import type { ControlKind, ControlMode } from "./control.mjs";
import type { AdmittedWorldPlan, CutMechanism } from "./world-plan.mjs";
export type ModuleAdapterMechanism = Extract<CutMechanism, "build-overlay" | "bytecode-redirect" | "cargo-patch" | "module-loader" | "startup-hook">;
export type ModuleConformanceSuite = "control-runtime";
export interface ModuleAdapterDescribedCodeV1 {
    /** Lower-case slug. */
    code: string;
    detail: string;
}
export interface ModuleAdapterManifestV1 {
    kind: "WorldsModuleAdapterManifest";
    version: 1;
    /** Equals the boundary identity id of every inventory the adapter discovers. */
    id: string;
    /** MAJOR.MINOR.PATCH; equals the boundary identity version. */
    adapterVersion: string;
    language: ModuleLanguage;
    /** The only mechanism that installs this adapter's cuts. */
    mechanism: ModuleAdapterMechanism;
    /** Lower-case, dot-prefixed. No two registered adapters share one. */
    sourceExtensions: string[];
    /** How the installer reaches a process, e.g. `sitecustomize` or `rubyopt`. */
    entryHooks: string[];
    /** Source binding forms discovery proves and the installer cuts exactly. */
    bindingForms: ModuleAdapterDescribedCodeV1[];
    /** Operation modes the guest can answer; admission refuses any other. */
    operationModes: ControlMode[];
    portKinds: ControlKind[];
    /** Every code discovery may give an open candidate. */
    openFindings: ModuleAdapterDescribedCodeV1[];
    conformance: ModuleConformanceSuite[];
}
export interface ModuleAdapterFileV1 {
    name: string;
    bytes: Uint8Array | string;
}
export interface ModuleAdapterRegistryEntryV1 {
    readonly manifest: Readonly<ModuleAdapterManifestV1>;
    readonly identity: Readonly<BoundaryAdapterIdentityV1>;
}
export interface ModuleAdapterRegistry {
    readonly languages: readonly ModuleLanguage[];
    readonly entries: readonly ModuleAdapterRegistryEntryV1[];
    forLanguage(language: ModuleLanguage): ModuleAdapterRegistryEntryV1 | null;
    forPath(path: string): ModuleAdapterRegistryEntryV1 | null;
    /** The registered adapter with exactly this identity, or null. */
    trusted(identity: unknown): ModuleAdapterRegistryEntryV1 | null;
}
export declare const MODULE_ADAPTER_MECHANISMS: readonly ModuleAdapterMechanism[];
export declare const MODULE_OPERATION_MODES: readonly ControlMode[];
export declare const MODULE_PORT_KINDS: readonly ControlKind[];
export declare const MODULE_CONFORMANCE_SUITES: readonly ModuleConformanceSuite[];
export declare const MODULE_ADAPTER_LIMITS: Readonly<{ extensions: number; bindingForms: number; openFindings: number; entryHooks: number; files: number; text: number }>;
export declare function validateModuleAdapterManifest(value: unknown): Readonly<ModuleAdapterManifestV1>;
/** Identity whose digests cover the manifest plus implementation files, and the conformance files. */
export declare function moduleAdapterIdentity(manifest: unknown, files: { implementation: ModuleAdapterFileV1[]; conformance: ModuleAdapterFileV1[] }): Readonly<BoundaryAdapterIdentityV1>;
export declare function createModuleAdapterRegistry(entries: Array<{ manifest: unknown; identity: unknown }>): ModuleAdapterRegistry;
export declare function moduleInventoryAdapter(inventory: unknown, registry: ModuleAdapterRegistry): { inventory: Readonly<BoundaryInventoryV1>; entry: ModuleAdapterRegistryEntryV1 };
export declare function moduleAdapterMechanisms(manifest: unknown): Readonly<{ module: ModuleAdapterMechanism }>;
/** World-plan admission for a trusted module inventory, limited to the guest's modes and port kinds. */
export declare function admitModuleWorldPlan(plan: unknown, inventory: unknown, registry: ModuleAdapterRegistry): AdmittedWorldPlan;
export declare function moduleWorldPlanJsonSchema(inventory: unknown, registry: ModuleAdapterRegistry): Readonly<Record<string, unknown>>;
export declare function moduleAdapterManifestDigest(manifest: unknown): string;
