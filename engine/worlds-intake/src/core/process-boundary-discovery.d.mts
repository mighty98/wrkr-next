import type { BoundaryAdapterIdentityV1, BoundaryInventoryV1, CoordinateKind } from "../../../worlds-contracts/src/boundary-inventory.mjs";
import type { CutMechanism } from "../../../worlds-contracts/src/world-plan.mjs";
export type ProcessEntryLanguage = "container" | "dotnet" | "ecmascript" | "go" | "jvm" | "php" | "python" | "ruby" | "rust";
export interface ProcessDiscoverySource { files: string[]; read(file: string): Buffer }
export interface ProcessWorldDiscoveryV1 {
    kind: "WorldsProcessWorldDiscovery";
    version: 1;
    language: ProcessEntryLanguage;
    inventory: BoundaryInventoryV1;
    mechanisms: Partial<Record<CoordinateKind, CutMechanism>>;
    planSchema: Readonly<Record<string, unknown>>;
}
export declare const PROCESS_DISCOVERY_VERSION: string;
export declare function processEntryLanguage(entryPath: string): ProcessEntryLanguage | null;
export declare function processWorldMechanisms(language: ProcessEntryLanguage, candidates?: ReadonlyArray<{ coordinate: { kind: string }; operations: readonly string[] }>): Readonly<Partial<Record<CoordinateKind, CutMechanism>>>;
export declare function gitProcessSource(repository: string, revision: string): ProcessDiscoverySource;
export declare function discoverProcessBoundaries(input: { repository: string; revision: string; entryPath: string; source: ProcessDiscoverySource; adapter: BoundaryAdapterIdentityV1 }): Readonly<{ inventory: BoundaryInventoryV1; mechanisms: Partial<Record<CoordinateKind, CutMechanism>>; language: ProcessEntryLanguage; closure: readonly string[] }>;
export declare function processWorldAdapterIdentity(input: { implementationFiles: string[]; conformanceDirectory: string }): Readonly<BoundaryAdapterIdentityV1>;
/** The process-world adapter identity of this installation, computed from its own code. */
export declare function processWorldAdapter(): Readonly<BoundaryAdapterIdentityV1>;
export declare function discoverRepositoryProcessBoundaries(input: { source: { repository: string; revision: string; repositoryId?: string }; entryPath: string }): ReturnType<typeof discoverProcessBoundaries>;
export declare function processWorldDiscovery(source: { repository: string; revision: string; repositoryId?: string }, input: { entryPath: string }): Readonly<ProcessWorldDiscoveryV1>;
