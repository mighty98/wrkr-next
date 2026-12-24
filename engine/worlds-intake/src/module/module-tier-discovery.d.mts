import type { BoundaryInventoryV1, ModuleLanguage } from "../../../worlds-contracts/src/boundary-inventory.mjs";
import type { ModuleAdapterManifestV1, ModuleAdapterMechanism, ModuleAdapterRegistry } from "../../../worlds-contracts/src/module-adapter.mjs";
import type { ProcessDiscoverySource } from "@thewrkr/worlds-intake/core/process-boundary-discovery";
export interface ModuleTierDiscoveryV1 {
    kind: "WorldsModuleTierDiscovery";
    version: 1;
    language: ModuleLanguage;
    inventory: BoundaryInventoryV1;
    mechanisms: { module: ModuleAdapterMechanism };
    manifest: ModuleAdapterManifestV1;
    planSchema: Readonly<Record<string, unknown>>;
}
export declare function moduleTierLanguages(): ModuleLanguage[];
export declare function discoverModuleTierBoundaries(input: { repository: string; revision: string; entryPath: string; source: ProcessDiscoverySource; registry?: ModuleAdapterRegistry }): Readonly<{ inventory: BoundaryInventoryV1; mechanisms: { module: ModuleAdapterMechanism }; language: ModuleLanguage; manifest: ModuleAdapterManifestV1; closure: readonly string[] }>;
export declare function discoverRepositoryModuleTierBoundaries(input: { source: { repository: string; revision: string; repositoryId?: string }; entryPath: string }): ReturnType<typeof discoverModuleTierBoundaries>;
export declare function moduleTierDiscovery(source: { repository: string; revision: string; repositoryId?: string }, input: { entryPath: string }): Readonly<ModuleTierDiscoveryV1> | null;
