import { createHash } from "node:crypto";
import { arch, cpus, platform, release } from "node:os";

/**
 * Capabilities describe observable proof properties, not products.  Docker,
 * bubblewrap, gVisor, WASI and a microVM may each provide a different subset.
 * The proof kernel asks for properties and never asks for a brand name.
 */
export const EXECUTION_CAPABILITIES = [
  "arbitrary-native-code",
  "fresh-process",
  "immutable-source",
  "immutable-toolchain",
  "evidence-hidden",
  "sealed-egress",
  "read-only-root",
  "privilege-restricted",
  "resource-limits",
  "syscall-observation",
  "syscall-intervention",
  "host-owned-boundary-fabric",
  "deterministic-time",
  "deterministic-randomness",
  "deterministic-scheduling",
  "runtime-api-time-virtualization",
  "runtime-api-random-virtualization",
  "runtime-api-concurrency-rejected",
  "process-checkpoint",
  "host-kernel-shield",
  "browser",
] as const;

export type ExecutionCapability = typeof EXECUTION_CAPABILITIES[number];
export type ExecutionSubstrateKind = "linux-native" | "docker" | "wasi" | "gvisor" | "microvm";
export type HostPlatform = "linux" | "darwin" | "win32";

export interface SubstrateBenchmarkReceipt {
  schemaVersion: 1;
  substrateId: string;
  implementationSha256: string;
  hostFingerprint: string;
  measuredAt: string;
  samples: number;
  coldStartP95Ms: number | null;
  warmStartP95Ms: number | null;
  runOverheadP95Ms: number | null;
  peakRssBytes: number | null;
  privateStorageBytes: number | null;
  /** Actual fresh-namespace lifecycle samples; not cold/warm or isolated overhead. */
  freshRun?: { durationsMs: number[]; scope: "prepare-execute-capture-cleanup"; scheduling: "concurrent" | "serial" };
  benchmarkSha256: string;
}

export interface SubstrateConformanceReceipt {
  schemaVersion: 1;
  substrateId: string;
  implementationSha256: string;
  hostFingerprint: string;
  testedAt: string;
  expiresAt: string;
  results: Array<{ capability: ExecutionCapability; testId: string; passed: boolean; evidenceSha256: string }>;
  conformanceSha256: string;
}

export interface ExecutionSubstrateOffer {
  id: string;
  kind: ExecutionSubstrateKind;
  implementationSha256: string;
  platforms: HostPlatform[];
  capabilities: ExecutionCapability[];
  benchmark: SubstrateBenchmarkReceipt | null;
  conformance: SubstrateConformanceReceipt | null;
}

export interface ExecutionRequirements {
  requiredCapabilities: ExecutionCapability[];
  platform: HostPlatform;
  hostFingerprint: string;
  expectedAttempts: number;
  warmAvailable: boolean;
  /** Untrusted input must not share the host kernel attack surface directly. */
  trust: "trusted-product" | "untrusted";
  objective: "latency" | "memory" | "storage";
}

export interface SubstrateSelection {
  selected: ExecutionSubstrateOffer;
  selectionSha256: string;
  rejected: Array<{ id: string; reasons: string[] }>;
  costCoordinates: { latencyP95Ms: number; peakRssBytes: number | null; privateStorageBytes: number | null };
}

export const OWNED_BOUNDARY_REQUIRED_CAPABILITIES: readonly ExecutionCapability[] = [
  "arbitrary-native-code",
  "fresh-process",
  "immutable-source",
  "immutable-toolchain",
  "evidence-hidden",
  "sealed-egress",
  "read-only-root",
  "privilege-restricted",
  "resource-limits",
];

/** Minimum properties required by the current graph-bound owned-export proof. */
export function ownedBoundaryRequirements(platform: HostPlatform, hostFingerprint: string, expectedAttempts = 4): ExecutionRequirements {
  return {
    platform, hostFingerprint,
    expectedAttempts,
    warmAvailable: true,
    trust: "trusted-product",
    objective: "latency",
    requiredCapabilities: [...OWNED_BOUNDARY_REQUIRED_CAPABILITIES],
  };
}

/**
 * Select the cheapest measured substrate only after all proof requirements are
 * satisfied.  Missing benchmark data is not silently replaced with marketing
 * estimates: an unmeasured backend cannot win automatic selection.
 */
export function selectExecutionSubstrate(requirements: ExecutionRequirements, rawOffers: readonly ExecutionSubstrateOffer[]): SubstrateSelection {
  validateRequirements(requirements);
  if (!rawOffers.length) throw new Error("No execution substrates were offered.");
  const ids = new Set<string>(), rejected: SubstrateSelection["rejected"] = [], eligible: Array<{ offer: ExecutionSubstrateOffer; coordinates: SubstrateSelection["costCoordinates"] }> = [];
  for (const raw of rawOffers) {
    const offer = normalizeOffer(raw);
    if (ids.has(offer.id)) throw new Error(`Duplicate execution substrate '${offer.id}'.`);
    ids.add(offer.id);
    const reasons: string[] = [];
    if (!offer.platforms.includes(requirements.platform)) reasons.push(`unsupported-platform:${requirements.platform}`);
    const provided = new Set(offer.capabilities);
    for (const capability of requirements.requiredCapabilities) if (!provided.has(capability)) reasons.push(`missing-capability:${capability}`);
    if (requirements.trust === "untrusted" && !provided.has("host-kernel-shield")) reasons.push("missing-capability:host-kernel-shield");
    if (!offer.benchmark) reasons.push("missing-host-benchmark");
    if (!offer.conformance) reasons.push("missing-host-conformance");
    if (offer.benchmark && (offer.benchmark.substrateId !== offer.id || offer.benchmark.implementationSha256 !== offer.implementationSha256 || offer.benchmark.hostFingerprint !== requirements.hostFingerprint)) reasons.push("benchmark-identity-mismatch");
    if (offer.benchmark && requirements.objective === "memory" && offer.benchmark.peakRssBytes === null) reasons.push("unmeasured-objective:memory");
    if (offer.benchmark && requirements.objective === "storage" && offer.benchmark.privateStorageBytes === null) reasons.push("unmeasured-objective:storage");
    if (offer.conformance && (offer.conformance.substrateId !== offer.id || offer.conformance.implementationSha256 !== offer.implementationSha256 || offer.conformance.hostFingerprint !== requirements.hostFingerprint)) reasons.push("conformance-identity-mismatch");
    if (reasons.length) rejected.push({ id: offer.id, reasons: [...new Set(reasons)].sort() });
    else eligible.push({ offer, coordinates: costCoordinates(offer.benchmark!, requirements) });
  }
  if (!eligible.length) throw new Error(`No measured execution substrate satisfies the proof requirements: ${rejected.map(({ id, reasons }) => `${id}[${reasons.join(",")}]`).join("; ")}`);
  eligible.sort((left, right) => compareCoordinates(left.coordinates, right.coordinates, requirements.objective) || left.offer.id.localeCompare(right.offer.id));
  const winner = eligible[0]!;
  const selectionBody = { requirements: normalizeRequirements(requirements), selectedId: winner.offer.id, selectedImplementationSha256: winner.offer.implementationSha256, benchmarkSha256: winner.offer.benchmark!.benchmarkSha256, conformanceSha256: winner.offer.conformance!.conformanceSha256, rejected };
  return { selected: winner.offer, selectionSha256: sha256(canonical(selectionBody)), rejected, costCoordinates: winner.coordinates };
}

export function benchmarkReceipt(input: Omit<SubstrateBenchmarkReceipt, "schemaVersion" | "benchmarkSha256">): SubstrateBenchmarkReceipt {
  if (!input.substrateId.trim() || !hex(input.implementationSha256) || !input.hostFingerprint.trim() || !Number.isFinite(Date.parse(input.measuredAt)) || !Number.isInteger(input.samples) || input.samples < 3) throw new Error("Substrate benchmark identity or sample count is invalid.");
  for (const [name, value] of [
    ["samples", input.samples],
    ["coldStartP95Ms", input.coldStartP95Ms],
    ["warmStartP95Ms", input.warmStartP95Ms],
    ["runOverheadP95Ms", input.runOverheadP95Ms],
    ["peakRssBytes", input.peakRssBytes],
    ["privateStorageBytes", input.privateStorageBytes],
  ] as const) if (value !== null && (!Number.isFinite(value) || value < 0)) throw new Error(`Substrate benchmark '${name}' is invalid.`);
  if (input.freshRun && (input.freshRun.scope !== "prepare-execute-capture-cleanup"
    || !["concurrent", "serial"].includes(input.freshRun.scheduling)
    || input.freshRun.durationsMs.length !== input.samples
    || input.freshRun.durationsMs.some(value => !Number.isFinite(value) || value <= 0))) throw new Error("Invalid fresh-run measurements.");
  if (!input.freshRun && [input.coldStartP95Ms, input.warmStartP95Ms, input.runOverheadP95Ms].some(value => value === null)) throw new Error("Substrate benchmark has no measured latency coordinate.");
  const body = { schemaVersion: 1 as const, ...input };
  return { ...body, benchmarkSha256: sha256(canonical(body)) };
}

export interface SubstrateBenchmarkProbeResult { peakRssBytes: number; privateStorageBytes: number }

/** Measure the same three lifecycle coordinates for every provider. The probe
 * owns provider-specific reset/warmup; Resolve owns the clock and aggregation. */
export async function measureExecutionSubstrate(input: {
  substrateId: string;
  implementationSha256: string;
  hostFingerprint: string;
  samples: number;
  probe: (phase: "cold-start" | "warm-start" | "run-overhead", sample: number) => Promise<SubstrateBenchmarkProbeResult>;
  measuredAt?: string;
}): Promise<SubstrateBenchmarkReceipt> {
  if (!Number.isInteger(input.samples) || input.samples < 3 || input.samples > 1000) throw new Error("Substrate benchmark sample count must be between 3 and 1000.");
  const durations = { "cold-start": [] as number[], "warm-start": [] as number[], "run-overhead": [] as number[] };
  let peakRssBytes = 0, privateStorageBytes = 0;
  for (const phase of ["cold-start", "warm-start", "run-overhead"] as const) for (let sample = 0; sample < input.samples; sample += 1) {
    const started = process.hrtime.bigint(), result = await input.probe(phase, sample), elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    if (!Number.isSafeInteger(result.peakRssBytes) || result.peakRssBytes < 0 || !Number.isSafeInteger(result.privateStorageBytes) || result.privateStorageBytes < 0) throw new Error("Substrate benchmark probe returned invalid resource measurements.");
    durations[phase].push(elapsedMs); peakRssBytes = Math.max(peakRssBytes, result.peakRssBytes); privateStorageBytes = Math.max(privateStorageBytes, result.privateStorageBytes);
  }
  return benchmarkReceipt({
    substrateId: input.substrateId, implementationSha256: input.implementationSha256, hostFingerprint: input.hostFingerprint,
    measuredAt: input.measuredAt ?? new Date().toISOString(), samples: input.samples,
    coldStartP95Ms: percentile95(durations["cold-start"]), warmStartP95Ms: percentile95(durations["warm-start"]), runOverheadP95Ms: percentile95(durations["run-overhead"]),
    peakRssBytes, privateStorageBytes,
  });
}

/** A capability is selectable only after a named conformance probe produced
 * content-addressed evidence on this exact host and implementation. */
export function conformanceReceipt(input: Omit<SubstrateConformanceReceipt, "schemaVersion" | "conformanceSha256">): SubstrateConformanceReceipt {
  if (!input.substrateId.trim() || !hex(input.implementationSha256) || !input.hostFingerprint.trim() || !Number.isFinite(Date.parse(input.testedAt)) || !Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= Date.parse(input.testedAt) || !input.results.length) throw new Error("Substrate conformance identity or lifetime is invalid.");
  const capabilities = new Set<ExecutionCapability>();
  for (const result of input.results) {
    if (!EXECUTION_CAPABILITIES.includes(result.capability) || !result.testId.trim() || typeof result.passed !== "boolean" || !hex(result.evidenceSha256) || capabilities.has(result.capability)) throw new Error("Substrate conformance result is malformed or duplicated.");
    capabilities.add(result.capability);
  }
  const body = { schemaVersion: 1 as const, ...input, results: [...input.results].sort((left, right) => left.capability.localeCompare(right.capability)) };
  return { ...body, conformanceSha256: sha256(canonical(body)) };
}

export async function executeConformanceSuite(input: {
  substrateId: string;
  implementationSha256: string;
  hostFingerprint: string;
  validityMs: number;
  tests: Array<{ capability: ExecutionCapability; testId: string; run: () => Promise<{ passed: boolean; evidence: unknown }> }>;
  testedAt?: string;
}): Promise<{ receipt: SubstrateConformanceReceipt; evidence: Array<{ capability: ExecutionCapability; testId: string; passed: boolean; body: unknown; sha256: string }> }> {
  if (!Number.isSafeInteger(input.validityMs) || input.validityMs < 1 || input.validityMs > 30 * 24 * 60 * 60_000) throw new Error("Substrate conformance validity must be between 1ms and 30 days.");
  const testedAt = input.testedAt ?? new Date().toISOString(), evidence: Array<{ capability: ExecutionCapability; testId: string; passed: boolean; body: unknown; sha256: string }> = [];
  for (const test of input.tests) {
    let result: { passed: boolean; evidence: unknown };
    try { result = await test.run(); }
    catch (error) { result = { passed: false, evidence: { error: error instanceof Error ? error.message : String(error) } }; }
    const body = { capability: test.capability, testId: test.testId, passed: result.passed, evidence: stable(result.evidence) }, digest = sha256(canonical(body));
    evidence.push({ capability: test.capability, testId: test.testId, passed: result.passed, body: result.evidence, sha256: digest });
  }
  const receipt = conformanceReceipt({
    substrateId: input.substrateId, implementationSha256: input.implementationSha256, hostFingerprint: input.hostFingerprint, testedAt,
    expiresAt: new Date(Date.parse(testedAt) + input.validityMs).toISOString(),
    results: evidence.map(({ capability, testId, passed, sha256: evidenceSha256 }) => ({ capability, testId, passed, evidenceSha256 })),
  });
  return { receipt, evidence };
}

/** Stable enough to prevent cross-host receipt reuse without exposing raw host
 * details in evidence or UI. */
export function executionHostFingerprint(extraIdentity = ""): string {
  const cpu = cpus()[0];
  return `host:${sha256(canonical({ platform: platform(), release: release(), arch: arch(), cpu: cpu ? { model: cpu.model, speed: cpu.speed } : null, node: process.versions.node, extraIdentity }))}`;
}

function costCoordinates(benchmark: SubstrateBenchmarkReceipt, requirements: ExecutionRequirements): SubstrateSelection["costCoordinates"] {
  verifyBenchmark(benchmark);
  const starts = requirements.warmAvailable ? benchmark.warmStartP95Ms : benchmark.coldStartP95Ms;
  const latency = benchmark.freshRun
    ? percentile95(benchmark.freshRun.durationsMs) * requirements.expectedAttempts
    : starts! + benchmark.runOverheadP95Ms! * requirements.expectedAttempts;
  return {
    latencyP95Ms: latency,
    peakRssBytes: benchmark.peakRssBytes,
    privateStorageBytes: benchmark.privateStorageBytes,
  };
}

function compareCoordinates(left: SubstrateSelection["costCoordinates"], right: SubstrateSelection["costCoordinates"], objective: ExecutionRequirements["objective"]): number {
  const order = objective === "latency" ? ["latencyP95Ms", "peakRssBytes", "privateStorageBytes"] as const
    : objective === "memory" ? ["peakRssBytes", "latencyP95Ms", "privateStorageBytes"] as const
      : ["privateStorageBytes", "latencyP95Ms", "peakRssBytes"] as const;
  // Unknown ancillary coordinates never win a tie by masquerading as zero.
  for (const key of order) if (left[key] !== null && right[key] !== null && left[key] !== right[key]) return left[key]! - right[key]!;
  return 0;
}

function percentile95(values: number[]): number {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.max(0, Math.ceil(ordered.length * 0.95) - 1)]!;
}

function normalizeOffer(raw: ExecutionSubstrateOffer): ExecutionSubstrateOffer {
  if (!raw.id.trim() || !/^[a-f0-9]{64}$/iu.test(raw.implementationSha256) || !["linux-native", "docker", "wasi", "gvisor", "microvm"].includes(raw.kind)) throw new Error("Execution substrate identity is invalid.");
  const platforms = [...new Set(raw.platforms)].sort(), capabilities = [...new Set(raw.capabilities)].sort();
  if (!platforms.length || platforms.some((value) => !["linux", "darwin", "win32"].includes(value))) throw new Error(`Execution substrate '${raw.id}' has invalid platforms.`);
  if (capabilities.some((value) => !EXECUTION_CAPABILITIES.includes(value))) throw new Error(`Execution substrate '${raw.id}' has unknown capabilities.`);
  if (raw.benchmark) verifyBenchmark(raw.benchmark);
  if (raw.conformance) verifyConformance(raw.conformance);
  if (raw.conformance) {
    const established = raw.conformance.results.filter(({ passed }) => passed).map(({ capability }) => capability).sort();
    if (canonical(established) !== canonical(capabilities)) throw new Error(`Execution substrate '${raw.id}' claims capabilities not established by its conformance receipt.`);
  }
  return { ...raw, platforms, capabilities };
}

function normalizeRequirements(raw: ExecutionRequirements): ExecutionRequirements {
  return { ...raw, requiredCapabilities: [...new Set(raw.requiredCapabilities)].sort() };
}

function validateRequirements(value: ExecutionRequirements): void {
  if (!["linux", "darwin", "win32"].includes(value.platform) || !value.hostFingerprint.trim() || !Number.isInteger(value.expectedAttempts) || value.expectedAttempts < 1 || value.requiredCapabilities.some((item) => !EXECUTION_CAPABILITIES.includes(item))) throw new Error("Execution requirements are invalid.");
}

function verifyBenchmark(value: SubstrateBenchmarkReceipt): void {
  const { benchmarkSha256, ...body } = value;
  if (!/^[a-f0-9]{64}$/iu.test(benchmarkSha256) || benchmarkSha256 !== sha256(canonical(body))) throw new Error("Execution substrate benchmark receipt is invalid or mutated.");
  const { schemaVersion, ...input } = body;
  if (schemaVersion !== 1) throw new Error("Unknown substrate benchmark schema.");
  benchmarkReceipt(input);
}
function verifyConformance(value: SubstrateConformanceReceipt): void {
  const { conformanceSha256, ...body } = value;
  if (!hex(conformanceSha256) || conformanceSha256 !== sha256(canonical(body)) || Date.parse(value.expiresAt) <= Date.now()) throw new Error("Execution substrate conformance receipt is invalid, mutated, or expired.");
}

function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)]));
  return value;
}
