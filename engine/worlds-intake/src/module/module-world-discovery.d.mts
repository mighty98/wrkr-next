import type { BoundaryInventoryV1, ModuleLanguage } from "@thewrkr/worlds-contracts/boundary-inventory";
import type { ModuleAdapterManifestV1, ModuleAdapterRegistry } from "@thewrkr/worlds-contracts/module-adapter";
export interface ModuleBindingInstallationV1 { form: string; local: string }
export interface ModuleWorldDiscoveryV1 {
    kind: "WorldsModuleWorldDiscovery";
    version: 1;
    language: ModuleLanguage;
    inventory: BoundaryInventoryV1;
    manifest: ModuleAdapterManifestV1;
    planSchema: Record<string, unknown>;
}
export declare const MODULE_ADAPTER_MANIFESTS: Readonly<Record<string, ModuleAdapterManifestV1>>;
export declare const MODULE_WORLD_LANGUAGES: readonly ModuleLanguage[];
/** The trusted module adapters of this installation. */
export declare function moduleAdapterRegistry(): ModuleAdapterRegistry;
export declare function discoverModuleBoundaries(input: { repository: string; revision: string; entryPath: string; symbol: string; source: { files: string[]; read(path: string): Buffer }; registry?: ModuleAdapterRegistry }): Readonly<{ inventory: BoundaryInventoryV1; language: ModuleLanguage; manifest: ModuleAdapterManifestV1; bindings: Record<string, ModuleBindingInstallationV1>; entryDigest: string }>;
export declare function moduleWorldDiscovery(source: unknown, input: { entryPath: string; symbol: string }): Readonly<ModuleWorldDiscoveryV1>;
export declare function moduleEntryLanguage(entryPath: string): ModuleLanguage | null;
