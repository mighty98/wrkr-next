import type { BoundaryInventoryV1, BoundaryAdapterIdentityV1, StorageEngine } from "../../../worlds-contracts/src/boundary-inventory.mjs";
export declare const STORAGE_CAPABILITIES: readonly string[];
/** Identity of the trusted storage discovery: its implementation (with the pinned engine profiles) and golden-vector digests. */
export declare const STORAGE_BOUNDARY_ADAPTER: Readonly<BoundaryAdapterIdentityV1>;
export interface StorageBindingRole { env: string; role: "dsn" | "host" | "port" | "user" | "password" | "database" | "brokers" | "other" }
export interface StorageMigrations { tool: string; applier: "application-image" | "engine-client" | "tool-image"; files: string[]; digest: string; directory?: string; command?: string[]; location?: string }
export interface StorageCandidateFacts {
  engine: StorageEngine; dsnEnv: string;
  declared: { product: string | null; version: string | null } | null;
  declarations: Array<{ product: string; version: string | null; path: string; line: number }>;
  roles: StorageBindingRole[]; template: Record<string, unknown>; hosts: string[]; database: string; framework: string | null;
  migrations: StorageMigrations | null;
}
export declare function discoverStorageBoundaryCandidates(input: { repository: string; revision: string; roots?: string[]; files?: string[] }): { candidates: unknown[]; gaps: unknown[]; facts: Record<string, StorageCandidateFacts> };
export declare function discoverStorageBoundaryInventory(input: { repository: string; revision: string; entry: { path: string; symbol: string | null }; roots?: string[]; files?: string[]; repositoryName?: string }): BoundaryInventoryV1;
