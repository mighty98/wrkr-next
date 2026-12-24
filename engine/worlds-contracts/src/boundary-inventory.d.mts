export type BoundaryTier = "process" | "network" | "storage" | "filesystem" | "module";
/** observe | supply (static input) | respond (answer calls) | fail | delay | seed (randomness or storage) | time. */
export type BoundaryCapability = "delay" | "fail" | "observe" | "respond" | "seed" | "supply" | "time";
export type BoundaryCompleteness = "exact" | "open";
export type ProcessChannel = "argv" | "env" | "exit" | "stderr" | "stdin" | "stdout";
export type NetworkProtocol = "dns" | "grpc" | "http" | "https" | "tcp" | "tls" | "udp" | "icmp";
export type StorageEngine = "gcs" | "kafka" | "mongodb" | "mysql" | "postgres" | "rabbitmq" | "redis" | "s3" | "sqlite";
export type ModuleLanguage = "dotnet" | "ecmascript" | "go" | "jvm" | "php" | "python" | "ruby" | "rust";
/** A span of one repository file, bound to the sha256 digest of that file's bytes. */
export interface SourceAnchorV1 {
    path: string;
    startLine: number;
    endLine: number;
    sourceDigest: string;
}
export type BoundaryCoordinateV1 =
    /** `name` is the variable name for `env` and null for every other channel. */
    | { kind: "process"; channel: ProcessChannel; name: string | null }
    /** `path` is repository-relative, or absolute for paths outside the checkout. */
    | { kind: "filesystem"; path: string; access: "read" | "read-write" | "write" }
    | { kind: "clock"; source: "monotonic" | "wall" }
    | { kind: "random"; source: RandomSource }
    /** `authority` is lower-case `host:port` with an explicit port. */
    | { kind: "network"; protocol: NetworkProtocol; authority: string }
    /** The engine is reached through the DSN held in environment variable `dsnEnv`. */
    | { kind: "storage"; engine: StorageEngine; dsnEnv: string }
    /** One imported binding: `importer` imports `exportName` from `specifier`. */
    | { kind: "module"; language: ModuleLanguage; importer: string; specifier: string; exportName: string };
export type CoordinateKind = BoundaryCoordinateV1["kind"];
export interface OpenFindingV1 {
    code: string;
    detail: string;
}
/**
 * A configuration key the source proves is the endpoint of a network
 * candidate. The world sets environment variable `key` to `value`, which names
 * exactly the candidate's authority (a URL, `host:port` or `host`).
 */
export interface NetworkBindingV1 {
    source: "env";
    key: string;
    value: string;
}
export interface BoundaryCandidateV1 {
    /** `BND-` plus 32 hex characters of the digest of { coordinate, anchors }. */
    id: string;
    tier: BoundaryTier;
    coordinate: BoundaryCoordinateV1;
    anchors: SourceAnchorV1[];
    operations: string[];
    capabilities: BoundaryCapability[];
    completeness: BoundaryCompleteness;
    /** At least one when open; none when exact. */
    openFindings: OpenFindingV1[];
    /** Network candidates only, present only when non-empty, sorted by key. */
    bindings?: NetworkBindingV1[];
    /** Network candidates only: a refused call of a previous run that a reviewer accepted to cut, anchored at its caller sites. */
    observation?: { receiptDigest: string; attempts: number };
}
export interface InventoryGapV1 {
    code: string;
    detail: string;
    anchors: SourceAnchorV1[];
}
export interface BoundaryAdapterIdentityV1 {
    id: string;
    version: string;
    implementationDigest: string;
    conformanceDigest: string;
}
export interface BoundaryInventoryV1 {
    kind: "WorldsBoundaryInventory";
    version: 1;
    source: { repository: string; revision: string };
    /** `symbol` is the exported callable, or null when the entry is a process. */
    entry: { path: string; symbol: string | null };
    adapter: BoundaryAdapterIdentityV1;
    candidates: BoundaryCandidateV1[];
    gaps: InventoryGapV1[];
    digest: string;
}
export type BoundaryInventoryBody = Omit<BoundaryInventoryV1, "kind" | "version" | "candidates" | "digest"> & {
    candidates: Array<Omit<BoundaryCandidateV1, "id">>;
};
export declare const BOUNDARY_TIERS: readonly BoundaryTier[];
export declare const BOUNDARY_CAPABILITIES: readonly BoundaryCapability[];
export declare const COORDINATE_TIERS: Readonly<Record<CoordinateKind, BoundaryTier>>;
export declare const COORDINATE_KINDS: readonly CoordinateKind[];
export declare const PROCESS_CHANNELS: readonly ProcessChannel[];
export declare const NETWORK_PROTOCOLS: readonly NetworkProtocol[];
export declare const STORAGE_ENGINES: readonly StorageEngine[];
/** pseudo | runtime (the language runtime's internal generator) | secure. */
export type RandomSource = "pseudo" | "runtime" | "secure";
export declare const RANDOM_SOURCES: readonly RandomSource[];
export declare const MODULE_LANGUAGES: readonly ModuleLanguage[];
export declare const BOUNDARY_INVENTORY_LIMITS: Readonly<{ candidates: number; anchors: number; operations: number; openFindings: number; gaps: number; bindings: number; bytes: number }>;
export declare const NETWORK_BINDING_SOURCES: readonly "env"[];
export declare const NETWORK_BINDING_SCHEMES: Readonly<Record<"http" | "https" | "grpc" | "tls", readonly string[]>>;
/** The `host:port` a binding value makes its client call when served as `protocol`; throws when it names none. */
export declare function networkBindingAuthority(value: string, protocol: string): string;
/** Stable identity of one boundary: its coordinate plus the source anchors that prove it. */
export declare function boundaryCandidateId(coordinate: BoundaryCoordinateV1, anchors: SourceAnchorV1[]): string;
export declare function validateBoundaryCoordinate(value: unknown): Readonly<BoundaryCoordinateV1>;
export declare function validateBoundaryAdapter(value: unknown): Readonly<BoundaryAdapterIdentityV1>;
/** Computes candidate ids, canonical ordering and the digest, then validates the result. */
export declare function sealBoundaryInventory(body: BoundaryInventoryBody): Readonly<BoundaryInventoryV1>;
/** Strictly validates an inventory: canonical order, recomputed ids and digest, bounded sizes. */
export declare function validateBoundaryInventory(value: unknown): Readonly<BoundaryInventoryV1>;
