import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import {
  PROCESS_CONTROL_ENV, PROCESS_CONTROL_STATE, initialProcessControlState, parseProcessControlState,
  processControlEnvironment, processMonotonicClockReading, processWallClockRange, processRandomBytes, processWallClockReading, processWallShift, readProcessWallShift,
} from "../src/process-controls.mjs";

const directory = new URL("../conformance/process-controls/", import.meta.url);
const vectors = readdirSync(directory).filter((name) => name.endsWith(".json")).sort().map((name) => ({ name, vector: JSON.parse(readFileSync(new URL(name, directory), "utf8")) }));

test("the process-control vectors cover the random stream, both clock modes and a host wall shift", () => {
  assert.ok(vectors.some(({ vector }) => vector.kind === "random"));
  assert.ok(vectors.some(({ vector }) => vector.kind === "clock" && vector.shifts?.length));
  assert.ok(vectors.some(({ vector }) => vector.kind === "clock" && vector.clock.stepMs === 0));
  assert.ok(vectors.some(({ vector }) => vector.kind === "clock" && vector.clock.stepMs > 0));
});

for (const { name, vector } of vectors) {
  test(`process-control vector ${name} matches the reference runtime`, () => {
    assert.equal(vector.format, "worlds-process-control-vector/v1");
    assert.equal(`${vector.name}.json`, name);
    if (vector.kind === "random") {
      assert.deepEqual(Object.keys(vector).sort(), ["description", "expected", "format", "kind", "name", "requests", "seed"]);
      let offset = 0;
      const actual = vector.requests.map((length) => { const bytes = processRandomBytes(vector.seed, offset, length).toString("hex"); offset += length; return bytes; });
      assert.deepEqual(actual, vector.expected);
    } else {
      assert.equal(vector.kind, "clock");
      assert.deepEqual(Object.keys(vector).sort(), ["clock", "description", "expectedWallNs", "format", "kind", "name", "reads", ...(vector.shifts ? ["shifts"] : [])].sort());
      // A shift is written by the host before a read and holds for every later read.
      const shiftAt = (index) => (vector.shifts ?? []).filter((shift) => shift.beforeRead <= index).at(-1);
      const shiftOf = (shift) => shift ? processWallShift(vector.clock, shift.beforeRead, shift.to) : 0n;
      assert.deepEqual(Array.from({ length: vector.reads }, (_, index) => String(processWallClockReading(vector.clock, index, shiftOf(shiftAt(index))))), vector.expectedWallNs);
    }
  });
}

test("the stream is the standard splitmix64 sequence and is addressable at any offset", () => {
  assert.equal(processRandomBytes(0, 0, 8).toString("hex"), "afcd1d7b39a820e2");
  const whole = processRandomBytes(7, 0, 40);
  assert.deepEqual(processRandomBytes(7, 13, 11), whole.subarray(13, 24));
  assert.notDeepEqual(processRandomBytes(8, 0, 16), processRandomBytes(7, 0, 16));
  assert.throws(() => processRandomBytes(-1, 0, 1), /seed/);
  assert.throws(() => processRandomBytes(2 ** 32, 0, 1), /seed/);
  assert.throws(() => processRandomBytes(1, -1, 1), /range/);
});

test("monotonic reads start at the fixed origin and advance one step per read", () => {
  const clock = { start: "2024-01-01T00:00:00.000Z", stepMs: 5 };
  assert.equal(processMonotonicClockReading(clock, 0), 1_000_000_000n);
  assert.equal(processMonotonicClockReading(clock, 3), 1_015_000_000n);
  assert.throws(() => processWallClockReading({ start: "1969-12-31T23:59:59.000Z", stepMs: 0 }, 0), /epoch/);
});

test("the guest environment installs exactly the admitted clock and random cuts", () => {
  const clock = { start: "2024-01-01T00:00:00.000Z", stepMs: 2 };
  assert.deepEqual(processControlEnvironment({ statePath: "/w/state", clock: null, wall: false, monotonic: false, randomSeed: null }), { [PROCESS_CONTROL_ENV.state]: "/w/state" });
  assert.deepEqual(processControlEnvironment({ statePath: "/w/state", clock, wall: true, monotonic: true, randomSeed: 9 }), {
    WORLDS_PROCESS_STATE: "/w/state", WORLDS_CLOCK_STEP: "2000000", WORLDS_CLOCK_WALL: "1704067200000000000",
    WORLDS_CLOCK_MONOTONIC: "1", WORLDS_RANDOM_SEED: "9",
  });
  assert.equal(processControlEnvironment({ statePath: "/w/state", clock, wall: false, monotonic: true, randomSeed: null, monotonicGuest: "runtime" }).WORLDS_CLOCK_MONOTONIC, "runtime",
    "a runtime guest answers the monotonic cut; the preloaded guest only counts");
  assert.throws(() => processControlEnvironment({ statePath: "/w/state", clock, wall: false, monotonic: true, randomSeed: null, monotonicGuest: "agent" }), /preloaded or the runtime/);
  assert.throws(() => processControlEnvironment({ statePath: "/w/state", clock, wall: false, monotonic: false, randomSeed: null }), /clock/);
  assert.equal(processControlEnvironment({ statePath: "/w/state", clock: null, wall: false, monotonic: false, randomSeed: 9, runtimeRandom: true }).WORLDS_RANDOM_RUNTIME, "1",
    "a runtime randomness cut is announced to the runtime guest");
  assert.equal(processControlEnvironment({ statePath: "/w/state", clock: null, wall: false, monotonic: false, randomSeed: 9 }).WORLDS_RANDOM_RUNTIME, undefined);
  assert.throws(() => processControlEnvironment({ statePath: "/w/state", clock: null, wall: false, monotonic: false, randomSeed: null, runtimeRandom: true }), /runtime randomness cut needs the world seed/);
  assert.throws(() => processControlEnvironment({ statePath: "/w/state", clock: null, wall: true, monotonic: false, randomSeed: null }), /clock/);
  assert.throws(() => processControlEnvironment({ statePath: "/w/state", clock: { ...clock, stepMs: 0 }, wall: false, monotonic: true, randomSeed: null }), /frozen monotonic/);
  assert.throws(() => processControlEnvironment({ statePath: "w/state", clock: null, wall: false, monotonic: false, randomSeed: null }), /absolute/);
});

test("the state file round-trips the guest counters and rejects foreign bytes", () => {
  const state = initialProcessControlState();
  assert.equal(state.length, PROCESS_CONTROL_STATE.bytes);
  const none = { loads: 0, wallReads: 0, monotonicReads: 0, randomCalls: 0, randomBytes: 0, randomDeviceOpens: 0, runtimeLoads: 0, wallAnswers: 0, monotonicAnswers: 0, runtimeRandomLoads: 0, runtimeRandomDraws: 0, runtimeRandomAnswers: 0 };
  assert.deepEqual(parseProcessControlState(state), none);
  state.writeBigUInt64LE(2n, PROCESS_CONTROL_STATE.fields.loads);
  state.writeBigUInt64LE(5n, PROCESS_CONTROL_STATE.fields.wallReads);
  state.writeBigUInt64LE(64n, PROCESS_CONTROL_STATE.fields.randomBytes);
  state.writeBigUInt64LE(1n, PROCESS_CONTROL_STATE.fields.runtimeLoads);
  state.writeBigUInt64LE(3n, PROCESS_CONTROL_STATE.fields.wallSequence);
  state.writeBigUInt64LE(4n, PROCESS_CONTROL_STATE.fields.monotonicSequence);
  state.writeBigUInt64LE(1n, PROCESS_CONTROL_STATE.fields.runtimeRandomLoads);
  state.writeBigUInt64LE(9n, PROCESS_CONTROL_STATE.fields.runtimeRandomDraws);
  state.writeBigUInt64LE(7n, PROCESS_CONTROL_STATE.fields.runtimeRandomAnswers);
  assert.deepEqual(parseProcessControlState(state), { ...none, loads: 2, wallReads: 5, randomBytes: 64, runtimeLoads: 1, wallAnswers: 3, monotonicAnswers: 4, runtimeRandomLoads: 1, runtimeRandomDraws: 9, runtimeRandomAnswers: 7 });
  assert.ok(Object.values(PROCESS_CONTROL_STATE.fields).every((offset) => offset + 8 <= PROCESS_CONTROL_STATE.bytes), "every counter fits the state file");
  assert.throws(() => parseProcessControlState(Buffer.alloc(128)), /state file/);
  assert.throws(() => parseProcessControlState(state.subarray(0, 64)), /state file/);
});

test("a host wall shift moves the next wall read to the requested instant and is read back from the state file", () => {
  const frozen = { start: "2024-01-01T00:00:00.000Z", stepMs: 0 };
  const shift = processWallShift(frozen, 7, "2024-03-01T00:00:00.000Z");
  assert.equal(processWallClockReading(frozen, 7, shift), BigInt(Date.parse("2024-03-01T00:00:00.000Z")) * 1_000_000n);
  assert.equal(processWallClockReading(frozen, 99, shift), processWallClockReading(frozen, 7, shift), "a frozen clock stays at the instant");
  // Earlier instants are a negative shift.
  assert.ok(processWallShift(frozen, 0, "2023-01-01T00:00:00.000Z") < 0n);
  const state = initialProcessControlState();
  assert.equal(readProcessWallShift(state), 0n);
  state.writeBigInt64LE(-5n, PROCESS_CONTROL_STATE.fields.wallShift);
  assert.equal(readProcessWallShift(state), -5n);
  assert.throws(() => processWallShift(frozen, 0, "yesterday"), /ISO/);
  assert.throws(() => processWallClockReading(frozen, 0, 1), /signed 64-bit/);
});

test("a declared stepping clock spans its first to its last answered read", () => {
  assert.deepEqual(processWallClockRange({ start: "2024-01-01T00:00:00.000Z", stepMs: 86_400_000, reads: 41 }), { first: "2024-01-01T00:00:00.000Z", last: "2024-02-10T00:00:00.000Z", bounded: true });
  assert.deepEqual(processWallClockRange({ start: "2024-01-01T00:00:00.000Z", stepMs: 1000 }), { first: "2024-01-01T00:00:00.000Z", last: "2024-01-01T00:00:00.000Z", bounded: false });
  assert.deepEqual(processWallClockRange({ start: "2024-01-01T00:00:00.000Z", stepMs: 0, reads: 9 }).last, "2024-01-01T00:00:00.000Z");
  assert.throws(() => processWallClockRange({ start: "2024-01-01T00:00:00.000Z", stepMs: 1, reads: 0 }), /reads/);
});
