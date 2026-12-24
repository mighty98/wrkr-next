import type { BoundaryAdapterIdentityV1, BoundaryCapability, BoundaryInventoryV1, CoordinateKind, RandomSource } from "./boundary-inventory.mjs";
import type { ControlPlan } from "./control.mjs";
export type CutMechanism = "build-overlay" | "bytecode-redirect" | "cargo-patch" | "dns-gateway" | "engine-container" | "filesystem-overlay" | "module-loader"
    | "preload-clock" | "preload-random" | "process-input" | "runtime-clock" | "runtime-internal-random" | "runtime-random" | "startup-hook";
export type NetworkModelKind = "emulator" | "replay" | "state-machine";
export interface WorldCutV1 {
    candidateId: string;
    operations: string[];
    capabilities: BoundaryCapability[];
    /** A control port id for module cuts, a network model id for network cuts, null otherwise. */
    controlId: string | null;
}
export interface WorldInputsV1 {
    arguments: unknown[];
    argv: string[];
    env: Record<string, string>;
    stdin: string | null;
    files: Array<{ path: string; content: string }>;
}
export interface NetworkModelV1 {
    id: string;
    kind: NetworkModelKind;
    /** Emulator catalog id, replay capture digest, or state-machine definition digest. */
    reference: string;
}
export interface WorldClockV1 {
    start: string;
    /** 0 freezes the clock; otherwise each read advances by stepMs. */
    stepMs: number;
    /** The declared stepping range: the most reads of each controlled clock the world answers (1 to 1000000). */
    reads?: number;
}
export interface WorldPlanV1 {
    kind: "WorldsWorldPlan";
    version: 1;
    inventoryDigest: string;
    inputs: WorldInputsV1;
    cuts: WorldCutV1[];
    controls: ControlPlan | null;
    networkModels: NetworkModelV1[];
    clock: WorldClockV1 | null;
    randomSeed: number | null;
}
export interface AdmittedWorldPlan {
    readonly plan: WorldPlanV1;
    readonly planDigest: string;
    readonly inventoryDigest: string;
    readonly adapter: BoundaryAdapterIdentityV1;
    /** Chosen from the adapter's declaration, keyed by candidate id. */
    readonly mechanisms: Readonly<Record<string, CutMechanism>>;
}
export declare const CUT_MECHANISMS: readonly CutMechanism[];
export declare const MECHANISMS_BY_COORDINATE: Readonly<Record<CoordinateKind, readonly CutMechanism[]>>;
export declare const NETWORK_MODEL_KINDS: readonly NetworkModelKind[];
export declare const WORLD_PLAN_LIMITS: Readonly<{ cuts: number; networkModels: number; arguments: number; argv: number; env: number; files: number; textBytes: number; bytes: number }>;
/** Admits a model-authored plan; mechanisms come from `adapterMechanisms`, never from the plan. */
/** A coordinate kind, or one source of it with its own mechanism ("random:runtime"). */
export type AdapterMechanismKey = CoordinateKind | `random:${RandomSource}`;
export declare function admitWorldPlan(plan: unknown, inventory: BoundaryInventoryV1, adapterMechanisms: Partial<Record<AdapterMechanismKey, CutMechanism>>): AdmittedWorldPlan;
/** JSON schema for the AI world author: candidate ids, operations and capabilities are inventory enums. */
export declare function worldPlanJsonSchema(inventory: BoundaryInventoryV1): Readonly<Record<string, unknown>>;
