export declare const PROCESS_CONTROL_ENV: Readonly<{ state: string; wallStart: string; monotonic: string; step: string; seed: string; runtimeRandom: string }>;
export declare const PROCESS_CONTROL_STATE: Readonly<{ bytes: number; magic: string; fields: Readonly<Record<"version" | "loads" | "wallSequence" | "monotonicSequence" | "monotonicBase" | "wallReads" | "monotonicReads" | "randomCalls" | "randomOffset" | "randomBytes" | "randomDeviceOpens" | "runtimeLoads" | "runtimeRandomLoads" | "runtimeRandomDraws" | "runtimeRandomAnswers" | "wallShift", number>> }>;
export interface ProcessClockV1 { start: string; stepMs: number; reads?: number }
/** Bytes [offset, offset + length) of the seeded world random stream (splitmix64, little-endian). */
export declare function processRandomBytes(seed: number, offset: number, length: number): Buffer;
/** Wall-clock nanoseconds of the n-th controlled read: start + n * step + shift. */
export declare function processWallClockReading(clock: ProcessClockV1, sequence: number, shiftNs?: bigint): bigint;
/** The wall shift that makes the read at `sequence` return `instant`. */
export declare function processWallShift(clock: ProcessClockV1, sequence: number, instant: string): bigint;
/** The signed wall shift a state file holds, in nanoseconds. */
export declare function readProcessWallShift(bytes: Buffer): bigint;
/** The first and (with a declared `reads`) last wall instant a controlled clock answers. */
export declare function processWallClockRange(clock: ProcessClockV1): { first: string; last: string; bounded: boolean };
export declare const PROCESS_MONOTONIC_ORIGIN_NS: bigint;
/** Monotonic nanoseconds of the n-th controlled monotonic read: one second + n * step. */
export declare function processMonotonicClockReading(clock: ProcessClockV1, sequence: number): bigint;
export declare function processControlEnvironment(input: { statePath: string; clock: ProcessClockV1 | null; wall: boolean; monotonic: boolean; randomSeed: number | null; monotonicGuest?: "preload" | "runtime"; runtimeRandom?: boolean }): Readonly<Record<string, string>>;
export declare function initialProcessControlState(): Buffer;
export declare function parseProcessControlState(bytes: Buffer): Readonly<{ loads: number; wallReads: number; monotonicReads: number; randomCalls: number; randomBytes: number; randomDeviceOpens: number; runtimeLoads: number; wallAnswers: number; monotonicAnswers: number; runtimeRandomLoads: number; runtimeRandomDraws: number; runtimeRandomAnswers: number }>;
