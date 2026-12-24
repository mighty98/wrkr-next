/** Clock observations originate in the measured, root-owned guest supervisor,
 * never in target stdout. Decimal nanoseconds preserve monotonic coordinates. */
export interface GuestExecutionTiming {
  schemaVersion: 1;
  issuer: "resolve-guest-execution@1";
  clock: "CLOCK_MONOTONIC";
  allowanceMs: number;
  startedNs: string;
  finishedNs: string;
  deadlineExceeded: boolean;
  tracerReturnCode: number;
  liveTracees: number;
}

export function validateGuestExecutionTiming(value: unknown, expectedAllowanceMs?: number): GuestExecutionTiming {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Guest execution timing is missing.");
  const timing = value as GuestExecutionTiming;
  if (Object.keys(timing).sort().join(",") !== "allowanceMs,clock,deadlineExceeded,finishedNs,issuer,liveTracees,schemaVersion,startedNs,tracerReturnCode" || timing.schemaVersion !== 1 || timing.issuer !== "resolve-guest-execution@1" || timing.clock !== "CLOCK_MONOTONIC"
    || !Number.isSafeInteger(timing.allowanceMs) || timing.allowanceMs < 1 || timing.allowanceMs > 900_000
    || expectedAllowanceMs !== undefined && timing.allowanceMs !== expectedAllowanceMs
    || !decimal(timing.startedNs) || !decimal(timing.finishedNs) || BigInt(timing.finishedNs) < BigInt(timing.startedNs)
    || typeof timing.deadlineExceeded !== "boolean" || !Number.isInteger(timing.tracerReturnCode) || timing.tracerReturnCode < -64 || timing.tracerReturnCode > 255
    || !Number.isSafeInteger(timing.liveTracees) || timing.liveTracees < 0 || timing.liveTracees > 512) throw new Error("Guest execution timing has invalid or mismatched coordinates.");
  const elapsedNs = BigInt(timing.finishedNs) - BigInt(timing.startedNs);
  if (!timing.deadlineExceeded && elapsedNs >= BigInt(timing.allowanceMs) * 1_000_000n) throw new Error("Guest execution exceeded its allowance without a timeout classification.");
  if (timing.deadlineExceeded && elapsedNs < BigInt(timing.allowanceMs) * 1_000_000n) throw new Error("Guest timeout predates its execution deadline.");
  if (!timing.deadlineExceeded && timing.liveTracees !== 0) throw new Error("Guest execution still has live target processes.");
  return timing;
}

export function guestExecutionElapsedMs(timing: GuestExecutionTiming): number {
  validateGuestExecutionTiming(timing);
  return Number(BigInt(timing.finishedNs) - BigInt(timing.startedNs)) / 1_000_000;
}

function decimal(value: unknown): value is string { return typeof value === "string" && /^(?:0|[1-9]\d{0,23})$/u.test(value); }
