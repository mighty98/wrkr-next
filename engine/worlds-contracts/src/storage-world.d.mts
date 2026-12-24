import type { CutBasis, CutFidelity } from "./world-fidelity.mjs";
import type { BoundaryInventoryV1, StorageEngine } from "./boundary-inventory.mjs";
import type { AdmittedWorldPlan } from "./world-plan.mjs";

export type StorageDatasetKind = "sql-rows" | "redis-keys" | "documents" | "objects" | "messages";
export type StorageObservation = "commands" | "state";
export type StorageProfileMatch = "declared-version" | "declared-product" | "default";
export type SchemaApplier = "application-image" | "engine-client" | "tool-image";
export interface StorageEngineProfile {
  readonly id: string; readonly engine: StorageEngine; readonly product: string; readonly version: string; readonly line: string;
  /** `name:tag@sha256:…`; the digest is the pin. */
  readonly image: string; readonly observation: StorageObservation;
}
export declare const STORAGE_WORLD_MECHANISMS: Readonly<{ storage: "engine-container" }>;
export declare const STORAGE_ENGINE_CLOCK: Readonly<{ mechanism: "engine-preload-guest"; products: readonly string[] }>;
export interface StorageEngineClock { mechanism: "engine-preload-guest"; wall: "frozen"; instants: string[]; guestDigest: string; installed: boolean }
export declare const STORAGE_DATASET_KINDS: Readonly<Record<StorageEngine, StorageDatasetKind>>;
export declare const STORAGE_CANONICAL_PRODUCTS: Readonly<Record<StorageEngine, string>>;
export declare const STORAGE_DEFAULT_PRODUCTS: Readonly<Record<StorageEngine, string>>;
export declare const STORAGE_OBSERVATIONS: readonly StorageObservation[];
export declare const SCHEMA_APPLIERS: readonly SchemaApplier[];
export declare const STORAGE_ENGINE_PROFILES: readonly StorageEngineProfile[];
export declare const STORAGE_TOOL_IMAGES: Readonly<{ flyway: string; liquibase: string; helper: string }>;
export declare const STORAGE_WORLD_LIMITS: Readonly<{ cuts: number; groups: number; records: number; totalRecords: number; datasetBytes: number; columns: number; tables: number; runs: number; aliases: number; env: number }>;

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type StorageDataset =
  | { kind: "sql-rows"; tables: Array<{ name: string; rows: Array<Record<string, JsonValue>> }> }
  | { kind: "redis-keys"; keys: Array<{ key: string; type: "string"; value: string } | { key: string; type: "list" | "set"; value: string[] } | { key: string; type: "hash"; value: Record<string, string> } | { key: string; type: "zset"; value: Array<{ member: string; score: number }> }> }
  | { kind: "documents"; database: string; collections: Array<{ name: string; documents: Array<Record<string, JsonValue>> }> }
  | { kind: "objects"; buckets: Array<{ name: string; objects: Array<{ key: string; content: string; contentType: string }> }> }
  | { kind: "messages"; channels: Array<{ name: string; messages: Array<{ key: string | null; value: string }> }> };
export interface StorageSchemaColumn { name: string; type: string; nullable: boolean; hasDefault: boolean; generated: boolean }
export type StorageSchema = { kind: "schemaless" } | { kind: "sql"; tables: Array<{ name: string; columns: StorageSchemaColumn[] }> };
export interface StorageWorldInput { inventory: BoundaryInventoryV1; plan: unknown; datasets: Record<string, StorageDataset> }
export interface AdmittedStorageWorld {
  readonly admission: AdmittedWorldPlan;
  readonly inventory: BoundaryInventoryV1;
  readonly datasets: ReadonlyArray<{ candidateId: string; engine: StorageEngine; dsnEnv: string; dataset: StorageDataset; digest: string; records: number }>;
  readonly digest: string;
}
export interface StorageStateDiff { added: number; removed: number; groups: Array<{ name: string; added: number; removed: number }> }
export interface StorageWorldEngine {
  cutId: string; engine: StorageEngine; profile: StorageEngineProfile; declared: { product: string | null; version: string | null } | null; match: StorageProfileMatch;
  binding: { env: string[]; hosts: string[] };
  schema: { tool: string | null; applier: SchemaApplier | null; migrationsDigest: string | null; digest: string; definition: StorageSchema };
  seed: { datasetDigest: string; records: number };
  runs: Array<{ startDigest: string; finalDigest: string; commands: number | null; commandsDigest: string | null; diff: StorageStateDiff }>;
  observation: StorageObservation;
  clock: StorageEngineClock | null;
}
export interface ValidatedStorageWorld {
  readonly admission: AdmittedWorldPlan;
  readonly admitted: AdmittedStorageWorld;
  readonly receipt: { readonly digest: string; readonly cuts: readonly unknown[]; readonly escapes: readonly unknown[] };
  readonly engines: readonly StorageWorldEngine[];
  readonly digest: string;
}
export interface StorageCutOutcome {
  readonly candidateId: string; readonly engine: StorageEngine; readonly product: string; readonly version: string; readonly image: string; readonly match: StorageProfileMatch;
  readonly basis: CutBasis; readonly fidelity: CutFidelity; readonly calls: number; readonly observation: StorageObservation;
  readonly schema: { tool: string | null; applier: SchemaApplier | null; digest: string };
  readonly seed: { datasetDigest: string; records: number }; readonly diff: StorageStateDiff; readonly clock: StorageEngineClock | null; readonly satisfied: boolean; readonly reasons: readonly string[];
}
export interface StorageWorldGap { readonly code: "storage-commands-unobserved" | "storage-version-undeclared" | "storage-schema-unmigrated" | "storage-engine-clock-uncut" | "storage-escape"; readonly cutId: string | null; readonly detail: string }

/** Whether a seeded record's field holds a synthetic hashed credential (a hashed-credential column holding a well-formed one-way hash). */
export declare function syntheticCredentialHash(column: string, value: unknown): boolean;
/** The rows and documents of every storage dataset inside a JSON value. */
export declare function storageSeedRecords(root: unknown): Set<object>;
export declare function selectStorageEngineProfile(engine: StorageEngine, declared?: { product: string | null; version: string | null } | null): { profile: StorageEngineProfile; match: StorageProfileMatch } | null;
export declare function storageProfileBasis(profile: StorageEngineProfile, declaredProduct?: string | null): CutBasis;
export declare function validateStorageDataset(engine: StorageEngine, value: unknown): StorageDataset;
export declare function storageDatasetRecords(dataset: StorageDataset): number;
export declare function validateStorageSchema(value: unknown): StorageSchema;
export declare function validateDatasetAgainstSchema(dataset: StorageDataset, schema: unknown): { records: number };
export declare function sqlTypeFamily(type: string): "boolean" | "integer" | "number" | "json" | "uuid" | "temporal" | "binary" | "text" | "other";
/** World plan admission with the engine mechanism only, refusing other tiers' inputs. */
export declare function admitStorageWorldPlan(plan: unknown, inventory: unknown): AdmittedWorldPlan;
export declare function admitStorageWorld(world: unknown): AdmittedStorageWorld;
export declare function validateStorageWorldEvidence(evidence: unknown, world: unknown): ValidatedStorageWorld;
export declare function storageCutOutcomes(validated: ValidatedStorageWorld, now: Date | string | number): { readonly cuts: readonly StorageCutOutcome[]; readonly gaps: readonly StorageWorldGap[] };
