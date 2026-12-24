import type { BoundaryInventoryV1, BoundaryAdapterIdentityV1 } from "../../../worlds-contracts/src/boundary-inventory.mjs";
export declare const NETWORK_CAPABILITIES: readonly string[];
export declare const NETWORK_SOURCE_EXTENSIONS: readonly string[];
/** Identity of the trusted network discovery: its implementation and golden-vector digests. */
export declare const NETWORK_BOUNDARY_ADAPTER: Readonly<BoundaryAdapterIdentityV1>;
/** A refused call of a previous run a reviewer accepted to cut, naming the unproven endpoint sites that made it. */
export interface ReviewedNetworkObservation { protocol: "grpc" | "http" | "https" | "tls"; authority: string; receiptDigest: string; attempts: number; callers: { path: string; line: number }[] }
export declare function reviewedObservations(value: unknown): ReviewedNetworkObservation[];
export declare function discoverNetworkBoundaryCandidates(input: { repository: string; revision: string; roots?: string[]; files?: string[]; observed?: ReviewedNetworkObservation[] }): { candidates: unknown[]; gaps: unknown[] };
export declare function discoverNetworkBoundaryInventory(input: { repository: string; revision: string; entry: { path: string; symbol: string | null }; roots?: string[]; files?: string[]; repositoryName?: string; observed?: ReviewedNetworkObservation[] }): BoundaryInventoryV1;
/** The reserved domain of world-owned names for bound configuration keys without a public default. */
export declare const NETWORK_BINDING_DOMAIN: string;
