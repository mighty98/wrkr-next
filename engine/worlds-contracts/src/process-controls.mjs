/**
 * The process control runtime: the language-neutral guest that installs clock
 * and randomness cuts below any language runtime (an LD_PRELOAD shim, or a
 * runtime-native equivalent). This module is its reference implementation.
 * Every guest must reproduce these values exactly; the vectors in
 * conformance/process-controls are the gate.
 *
 * Clock: the n-th controlled read of a clock (0-based, counted separately for
 * the wall and the monotonic clock across every process of the world)
 * returns start + n * step. A wall cut starts at the plan start; a monotonic
 * cut starts at a fixed one-second origin. Both make absolute values
 * deterministic (runtimes fold monotonic readings into hash seeds and DRBG
 * nonces); the origin lies below any real uptime, so absolute kernel
 * deadlines expire early rather than hang.
 *
 * Randomness: one seeded byte stream per world. Byte o of the stream is byte
 * (o mod 8), little-endian, of splitmix64(seed + (floor(o / 8) + 1) * golden).
 * Each request takes the next bytes of the stream.
 *
 * Runtime guests: where a runtime reads a coordinate around the preloaded
 * guest (Go's vDSO clock, the JVM's service threads, an OpenSSL DRBG), a
 * runtime-native guest installs the cut instead and shares the same state
 * file, counters and stream. Each one that installs itself counts a runtime
 * load. The .NET application-GUID guest uses a separately namespaced seeded
 * stream and shared counter, so framework diagnostic entropy cannot shift it;
 * its adapter identity binds that algorithm. A monotonic cut answered by a runtime guest is announced as
 * WORLDS_CLOCK_MONOTONIC=runtime, so the preloaded guest only counts the
 * runtime's own reads. A guest that answers a read counts it as an answer:
 * the wall and monotonic sequences are the answers of each clock.
 *
 * Runtime randomness: a runtime that seeds its own internals (Go's map
 * hashes and iteration order, select choices, hash/maphash seeds) takes the
 * world seed when the world cuts it, announced as
 * WORLDS_RANDOM_RUNTIME=1. Its guest records itself, counts every draw a
 * program goroutine makes and the draws it answered deterministically; the
 * rest are unanswered.
 *
 * Wall shift: a long-running world (a service) may move its wall clock
 * between requests. The host writes a signed nanosecond shift into the state
 * file while the world runs; every guest adds it to each wall reading, so the
 * n-th wall read returns start + n * step + shift. A shift is chosen so that
 * the next read returns the instant a request is cut to; it starts at zero.
 * It lies past the first 128 bytes, so guests that never answer the wall
 * clock keep mapping only those.
 */
export const PROCESS_CONTROL_ENV = Object.freeze({
  state: "WORLDS_PROCESS_STATE",
  wallStart: "WORLDS_CLOCK_WALL",
  monotonic: "WORLDS_CLOCK_MONOTONIC",
  step: "WORLDS_CLOCK_STEP",
  seed: "WORLDS_RANDOM_SEED",
  runtimeRandom: "WORLDS_RANDOM_RUNTIME",
});
/** Little-endian u64 fields of the shared state file, by byte offset. */
export const PROCESS_CONTROL_STATE = Object.freeze({
  bytes: 136,
  magic: "PWPROC01",
  fields: Object.freeze({
    version: 8, loads: 16, wallSequence: 24, monotonicBase: 32, wallReads: 40,
    monotonicReads: 48, randomCalls: 56, randomOffset: 64, randomBytes: 72, randomDeviceOpens: 80, monotonicSequence: 88, runtimeLoads: 96,
    runtimeRandomLoads: 104, runtimeRandomDraws: 112, runtimeRandomAnswers: 120, wallShift: 128,
  }),
});
const GOLDEN = 0x9e3779b97f4a7c15n;
const MASK = (1n << 64n) - 1n;

/** Bytes [offset, offset + length) of the seeded world random stream. */
export function processRandomBytes(seed, offset, length) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 4_294_967_295) throw new Error("Process random seed must be an unsigned 32-bit integer.");
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 || length > 1024 * 1024) throw new Error("Process random range is invalid.");
  const output = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    const at = offset + index;
    output[index] = Number((splitmix64(BigInt(seed), BigInt(Math.floor(at / 8))) >> BigInt((at % 8) * 8)) & 0xffn);
  }
  return output;
}

/** Wall-clock nanoseconds since the epoch returned by the n-th controlled wall read, under a wall shift in nanoseconds. */
export function processWallClockReading(clock, sequence, shiftNs = 0n) {
  const { startNs, stepNs } = clockNanoseconds(clock);
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Clock read sequence must be a non-negative integer.");
  if (typeof shiftNs !== "bigint" || shiftNs < -(1n << 63n) || shiftNs >= 1n << 63n) throw new Error("Wall shift must be a signed 64-bit nanosecond count.");
  return startNs + BigInt(sequence) * stepNs + shiftNs;
}

/** The wall shift that makes the read at `sequence` return `instant` (an ISO time at or after the epoch). */
export function processWallShift(clock, sequence, instant) {
  if (typeof instant !== "string" || Number.isNaN(Date.parse(instant)) || Date.parse(instant) < 0) throw new Error("A wall instant must be an ISO time at or after the Unix epoch.");
  return BigInt(Date.parse(instant)) * 1_000_000n - processWallClockReading(clock, sequence);
}

/** The wall shift a state file holds. */
export function readProcessWallShift(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== PROCESS_CONTROL_STATE.bytes || bytes.toString("latin1", 0, 8) !== PROCESS_CONTROL_STATE.magic) throw new Error("Process control state is not a version 1 state file.");
  return bytes.readBigInt64LE(PROCESS_CONTROL_STATE.fields.wallShift);
}

/**
 * The wall instants a controlled clock answers: its start and, when the plan
 * declares how many reads it answers, the last of them. An undeclared range is
 * not bounded; only its start is known before the run.
 */
export function processWallClockRange(clock) {
  clockNanoseconds(clock);
  if (clock.reads !== undefined && (!Number.isInteger(clock.reads) || clock.reads < 1 || clock.reads > 1_000_000)) throw new Error("Process clock reads must be an integer from 1 to 1000000.");
  const first = Date.parse(clock.start), bounded = clock.reads !== undefined;
  return { first: new Date(first).toISOString(), last: new Date(first + (bounded ? (clock.reads - 1) * clock.stepMs : 0)).toISOString(), bounded };
}

/** The fixed origin of a controlled monotonic clock, in nanoseconds. */
export const PROCESS_MONOTONIC_ORIGIN_NS = 1_000_000_000n;
/** Monotonic nanoseconds returned by the n-th controlled monotonic read. */
export function processMonotonicClockReading(clock, sequence) {
  const { stepNs } = clockNanoseconds(clock);
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Clock read sequence must be a non-negative integer.");
  return PROCESS_MONOTONIC_ORIGIN_NS + BigInt(sequence) * stepNs;
}

/**
 * The environment that installs the cuts in the guest. `wall`/`monotonic`
 * say which clock coordinates the world cuts; `randomSeed` is null when no
 * random cut is installed, and `runtimeRandom` says the runtime's internal
 * randomness is cut too. Without a cut the guest only counts reads.
 */
export function processControlEnvironment({ statePath, clock, wall, monotonic, randomSeed, monotonicGuest = "preload", runtimeRandom = false }) {
  if (typeof statePath !== "string" || !statePath.startsWith("/") || statePath.includes("\0")) throw new Error("Process control state path must be absolute.");
  if (typeof wall !== "boolean" || typeof monotonic !== "boolean") throw new Error("Process control clock selection must be explicit.");
  if ((wall || monotonic) !== (clock !== null)) throw new Error("A clock setting requires a clock cut, and a clock cut requires a clock setting.");
  if (monotonicGuest !== "preload" && monotonicGuest !== "runtime") throw new Error("A monotonic cut is answered by the preloaded or the runtime guest.");
  const env = { [PROCESS_CONTROL_ENV.state]: statePath };
  if (clock !== null) {
    const { startNs, stepNs } = clockNanoseconds(clock);
    if (monotonic && stepNs === 0n) throw new Error("A monotonic clock cut needs a positive step: a frozen monotonic clock stalls every timer.");
    env[PROCESS_CONTROL_ENV.step] = String(stepNs);
    if (wall) env[PROCESS_CONTROL_ENV.wallStart] = String(startNs);
    if (monotonic) env[PROCESS_CONTROL_ENV.monotonic] = monotonicGuest === "runtime" ? "runtime" : "1";
  }
  if (randomSeed !== null) {
    if (!Number.isInteger(randomSeed) || randomSeed < 0 || randomSeed > 4_294_967_295) throw new Error("Process random seed must be an unsigned 32-bit integer.");
    env[PROCESS_CONTROL_ENV.seed] = String(randomSeed);
  }
  if (typeof runtimeRandom !== "boolean") throw new Error("Process control runtime randomness selection must be explicit.");
  if (runtimeRandom) {
    if (randomSeed === null) throw new Error("A runtime randomness cut needs the world seed.");
    env[PROCESS_CONTROL_ENV.runtimeRandom] = "1";
  }
  return Object.freeze(env);
}

/** A fresh state file the host places in the world before the process starts. */
export function initialProcessControlState() {
  const state = Buffer.alloc(PROCESS_CONTROL_STATE.bytes);
  state.write(PROCESS_CONTROL_STATE.magic, 0, "latin1");
  state.writeBigUInt64LE(1n, PROCESS_CONTROL_STATE.fields.version);
  return state;
}

/** Reads the counters a guest left in the state file after the world exited. */
export function parseProcessControlState(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length !== PROCESS_CONTROL_STATE.bytes || bytes.toString("latin1", 0, 8) !== PROCESS_CONTROL_STATE.magic)
    throw new Error("Process control state is not a version 1 state file.");
  const read = (offset) => {
    const value = bytes.readBigUInt64LE(offset);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Process control counter is out of range.");
    return Number(value);
  };
  const fields = PROCESS_CONTROL_STATE.fields;
  if (read(fields.version) !== 1) throw new Error("Process control state version is unsupported.");
  return Object.freeze({
    loads: read(fields.loads), wallReads: read(fields.wallReads),
    monotonicReads: read(fields.monotonicReads), randomCalls: read(fields.randomCalls), randomBytes: read(fields.randomBytes),
    randomDeviceOpens: read(fields.randomDeviceOpens), runtimeLoads: read(fields.runtimeLoads),
    wallAnswers: read(fields.wallSequence), monotonicAnswers: read(fields.monotonicSequence),
    runtimeRandomLoads: read(fields.runtimeRandomLoads), runtimeRandomDraws: read(fields.runtimeRandomDraws), runtimeRandomAnswers: read(fields.runtimeRandomAnswers),
  });
}

function splitmix64(seed, index) {
  let z = (seed + (index + 1n) * GOLDEN) & MASK;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return z ^ (z >> 31n);
}
function clockNanoseconds(clock) {
  if (!clock || typeof clock !== "object" || typeof clock.start !== "string" || Number.isNaN(Date.parse(clock.start)) || !Number.isInteger(clock.stepMs) || clock.stepMs < 0 || clock.stepMs > 86_400_000)
    throw new Error("Process clock needs an ISO start and a stepMs between 0 and one day.");
  if (Date.parse(clock.start) < 0) throw new Error("Process clock start must not precede the Unix epoch.");
  return { startNs: BigInt(Date.parse(clock.start)) * 1_000_000n, stepNs: BigInt(clock.stepMs) * 1_000_000n };
}
