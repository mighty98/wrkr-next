import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { CommandEvidence } from "../contracts.js";
import { validateOwnedProcessBoundaryReceipt } from "../evidence/boundary.js";
import { verifyCausalSessionReceipt, type CausalSessionReceiptContextV1, type CausalSessionReceiptV1, type CausalSessionV1 } from "./causal-session.js";
import { CAUSAL_PROTOCOL_PREFIX, type CausalAdapterManifestV1 } from "./causal-protocol.js";
import { executionWorldOpenRuntimeEffectKinds, verifyExecutionWorldRunReceipt, type ExecutionWorldRunReceipt } from "./execution-world-provider.js";
import { hostCausalProbeEvidence, verifyHostCausalProbeIdentity, type HostCausalProbeIdentityV1 } from "./host-causal-probe.js";
import { buildProcessCausalSession, processHostCausalAuthorities } from "./process-causal-bridge.js";
import { MAX_ENCRYPTED_RAW_ARTIFACT_BYTES, verifyLinuxRawTraceArtifactBytes } from "./raw-trace-artifact.js";
import { verifyRuntimeApiVirtualizationCapture, type LinuxProcessSupervisorCapture } from "./linux-process-supervisor.js";

export interface ProcessWorldAdmissionReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-process-world-admission@1";
  commandId: string;
  treeDigest: string;
  invocationSha256: string;
  observationSha256: string;
  executionWorld: NonNullable<CommandEvidence["executionWorld"]>;
  causalSession: Required<NonNullable<CommandEvidence["causalSession"]>>;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export function issueProcessWorldAdmission(command: CommandEvidence, key: Uint8Array, evidenceRoot: string, issuedAt = new Date().toISOString()): ProcessWorldAdmissionReceiptV1 {
  requireKey(key);
  const provenance = validateOwnedProcessBoundaryReceipt(command), world = command.executionWorld, causal = command.causalSession;
  if (!world || !causal || !causal.bounded || causal.openFrontierIds.length || !causal.receiptArtifactPath || !causal.receiptSha256) throw new Error("Only a bounded process world with a causal receipt can be admitted.");
  requireRequiredCausalClosure(world.proofCoordinate.causalClosure ?? null);
  const requiredCausal = { ...causal, receiptArtifactPath: causal.receiptArtifactPath, receiptSha256: causal.receiptSha256 };
  validateBindings(world, requiredCausal);
  verifyArtifactBundle(command, key, evidenceRoot);
  const unsigned = { schemaVersion: 1 as const, issuer: "resolve-process-world-admission@1" as const, commandId: command.id, treeDigest: provenance.treeDigest, invocationSha256: provenance.invocationSha256, observationSha256: provenance.observationSha256, executionWorld: structuredClone(world), causalSession: structuredClone(requiredCausal), nonce: randomUUID(), issuedAt };
  return { ...unsigned, hmacSha256: sign(unsigned, key) };
}

export function verifyProcessWorldAdmission(command: CommandEvidence, receipt: ProcessWorldAdmissionReceiptV1, key: Uint8Array, evidenceRoot: string): string {
  requireKey(key);
  const provenance = validateOwnedProcessBoundaryReceipt(command), { hmacSha256, ...unsigned } = receipt;
  requireRequiredCausalClosure(command.executionWorld?.proofCoordinate.causalClosure ?? null);
  validateBindings(receipt.executionWorld, receipt.causalSession);
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-process-world-admission@1" || !hex(hmacSha256) || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt)) || receipt.commandId !== command.id || receipt.treeDigest !== provenance.treeDigest || receipt.invocationSha256 !== provenance.invocationSha256 || receipt.observationSha256 !== provenance.observationSha256 || canonical(receipt.executionWorld) !== canonical(command.executionWorld) || canonical(receipt.causalSession) !== canonical(command.causalSession) || !safeEqual(hmacSha256, sign(unsigned, key))) throw new Error("Process-world admission is malformed, unauthenticated, or belongs to different evidence.");
  verifyArtifactBundle(command, key, evidenceRoot);
  return sha(canonical(receipt));
}

interface CausalReceiptArtifactV1 {
  schemaVersion: 1;
  origin: "target-diagnostic" | "authenticated-host-probe";
  adapter: string;
  adapterManifest: CausalAdapterManifestV1;
  sourceInventory: Record<string, string>;
  hostProbeIdentity?: HostCausalProbeIdentityV1;
  controlValues?: Record<string, string>;
  receipt: CausalSessionReceiptV1;
  protocolSha256: string;
}

/** Authenticate the bytes behind every sidecar reference. Artifact names are
 * deliberately root-level: this gives Node an openat-like safety property with
 * O_NOFOLLOW without trusting any caller-selected intermediate directory. */
function verifyArtifactBundle(command: CommandEvidence, key: Uint8Array, evidenceRoot: string): void {
  const worldBinding = command.executionWorld, causalBinding = command.causalSession;
  if (!worldBinding || !causalBinding?.receiptArtifactPath || !causalBinding.receiptSha256) throw new Error("Process-world evidence bindings are incomplete.");
  const paths = [worldBinding.artifactPath, causalBinding.artifactPath, causalBinding.receiptArtifactPath];
  if (new Set(paths).size !== paths.length) throw new Error("Process-world evidence artifacts must be distinct regular files.");
  const openedPaths = new Set(paths);
  const worldBytes = readArtifact(evidenceRoot, worldBinding.artifactPath), causalBytes = readArtifact(evidenceRoot, causalBinding.artifactPath), receiptBytes = readArtifact(evidenceRoot, causalBinding.receiptArtifactPath);
  if (sha(worldBytes) !== worldBinding.sha256 || sha(causalBytes) !== causalBinding.sha256 || sha(receiptBytes) !== causalBinding.receiptSha256) throw new Error("Process-world evidence artifact bytes do not match their content-addressed bindings.");
  const world = parseArtifact<ExecutionWorldRunReceipt>(worldBytes, "execution world"), session = parseArtifact<CausalSessionV1>(causalBytes, "causal session"), wrapped = parseArtifact<CausalReceiptArtifactV1>(receiptBytes, "causal receipt");
  const executionWorldSha256 = verifyExecutionWorldRunReceipt(world, key);
  requireRequiredCausalClosure(world.causalClosure);
  const isolation = command.executionIsolation;
  if (!isolation || isolation.schemaVersion !== 3) throw new Error("Process-world admission requires the command's authenticated effective-execution closure.");
  const sourceRoot = isolation.effectiveExecution.workspace.rootSha256;
  const accessObservation = world.accessObservation, rawBinding = accessObservation?.rawArtifact;
  if (!accessObservation || !rawBinding || openedPaths.has(rawBinding.artifactPath)) throw new Error("Execution-world artifact lacks a distinct persisted raw trace bundle.");
  openedPaths.add(rawBinding.artifactPath);
  const rawBytes = readArtifact(evidenceRoot, rawBinding.artifactPath, MAX_ENCRYPTED_RAW_ARTIFACT_BYTES);
  const rawCapture = verifyLinuxRawTraceArtifactBytes(rawBytes, rawBinding, key, accessObservation, sourceRoot);
  if (world.attemptId !== worldBinding.attemptId || world.selection.selection.selected.id !== worldBinding.providerId) throw new Error("Execution-world artifact belongs to a different attempt or provider.");
  if (world.reset.resetPolicySha256 !== worldBinding.proofCoordinate.resetPolicySha256 || world.scheduleSha256 !== worldBinding.proofCoordinate.schedulePolicySha256 || canonical(world.causalClosure) !== canonical(worldBinding.proofCoordinate.causalClosure ?? null) || canonical(world.claims) !== canonical({ universal: false, freshProcess: true, deterministicState: worldBinding.proofCoordinate.claims.deterministicState, egress: world.claims.egress, deterministicTime: worldBinding.proofCoordinate.claims.deterministicTime, deterministicRandomness: worldBinding.proofCoordinate.claims.deterministicRandomness, deterministicScheduling: worldBinding.proofCoordinate.claims.deterministicScheduling, limitations: world.claims.limitations })) throw new Error("Execution-world artifact does not match its signed proof coordinate.");
  const observedOpenKinds = executionWorldOpenRuntimeEffectKinds(world);
  if (canonical(observedOpenKinds) !== canonical(worldBinding.proofCoordinate.openRuntimeEffectKinds)) throw new Error("Execution-world runtime effects do not match the signed proof coordinate.");
  const provenance = validateOwnedProcessBoundaryReceipt(command);
  if (world.execution.exitCode !== provenance.observation.exitCode || world.execution.signal !== provenance.observation.signal || world.execution.stdout !== provenance.observation.stdout || stripProtocol(world.execution.stderr) !== stripProtocol(provenance.observation.stderr)) throw new Error("Execution-world artifact does not reproduce the admitted boundary observation.");
  const expectedParentState = sha(canonical({ source: sourceRoot }));
  if (world.reset.parentStateRootSha256 !== expectedParentState || canonical(world.reset.owners.map(({ ownerId, kind, targetSha256, observedSha256 }) => ({ ownerId, kind, targetSha256, observedSha256 }))) !== canonical([{ ownerId: "source-tree", kind: "filesystem", targetSha256: sourceRoot, observedSha256: sourceRoot }])) throw new Error("Execution-world artifact reset does not match the admitted command's complete source world.");
  if (session.sessionId !== causalBinding.sessionId || session.completeness.bounded !== causalBinding.bounded || canonical(session.completeness.openFrontierIds) !== canonical(causalBinding.openFrontierIds) || session.sourceCoordinate.revision !== provenance.treeDigest || session.bounds.resetPolicySha256 !== world.reset.resetPolicySha256 || session.bounds.schedulePolicySha256 !== world.scheduleSha256) throw new Error("Causal-session artifact does not match its admitted world, source, or completeness binding.");
  if (wrapped.schemaVersion !== 1 || !["target-diagnostic", "authenticated-host-probe"].includes(wrapped.origin) || !wrapped.adapter?.trim() || !wrapped.adapterManifest || wrapped.adapter !== wrapped.adapterManifest.id || !hex(wrapped.protocolSha256) || wrapped.receipt.sessionId !== session.sessionId) throw new Error("Causal receipt artifact is malformed or belongs to another session.");
  const sourceInventory = validateSourceInventory(wrapped.sourceInventory);
  if (sha(canonical(wrapped.adapterManifest)) !== wrapped.receipt.adapterManifestSha256 || sha(canonical(sourceInventory)) !== wrapped.receipt.sourceInventorySha256) throw new Error("Causal receipt artifact omitted or changed its adapter manifest or source inventory.");
  const runtimeVirtualization = runtimeVirtualizationKind(rawCapture);
  const runtimeVirtualizationCapabilities = ["runtime-api-time-virtualization", "runtime-api-random-virtualization", "runtime-api-concurrency-rejected"].every((capability) => world.selection.selection.selected.capabilities.includes(capability as typeof world.selection.selection.selected.capabilities[number]));
  if (runtimeVirtualizationCapabilities !== Boolean(runtimeVirtualization)) throw new Error("Execution-world runtime API capabilities do not match an OS-observed adapter marker.");
  if (runtimeVirtualization && !wrapped.controlValues) throw new Error("Runtime API virtualization evidence lacks its host-selected control coordinate.");
  if (runtimeVirtualization) verifyRuntimeApiVirtualizationCapture(rawCapture, runtimeVirtualization, provenance.boundaryPath);
  const instrumentation = runtimeVirtualization ? { kind: runtimeVirtualization === "node" ? "node-runtime-hook" as const : "python-runtime-hook" as const, entrypoint: provenance.boundaryPath, operationId: provenance.invocationSha256, controlValues: wrapped.controlValues!, mode: "runtime-api-virtualization-v1" as const } : null;
  if (wrapped.adapterManifest.entrypoint !== provenance.boundaryPath || world.fixtureSha256 !== processFixtureSha256(provenance.boundaryPath, provenance.argumentsJson, instrumentation, world.causalClosure)) throw new Error("Execution-world artifact traced a different process invocation than the admitted command.");
  if (wrapped.origin === "target-diagnostic") throw new Error("Target-authored FD3 causal protocol is diagnostic-only and cannot mint process-world admission.");
  if (!wrapped.hostProbeIdentity || !wrapped.controlValues || wrapped.adapter !== "resolve-host-process-probe@1" || wrapped.adapterManifest.sourceMapping !== "host-probe") throw new Error("Certified causal evidence lacks its authenticated host-probe identity and coordinate.");
  const hostAuthorities = processHostCausalAuthorities();
  if (canonical(wrapped.adapterManifest.permittedAuthorities) !== canonical(hostAuthorities)
    || canonical(session.bounds.permittedAuthorities) !== canonical(hostAuthorities)
    || canonical({ entrypoints: [wrapped.adapterManifest.entrypoint], controlDomain: wrapped.adapterManifest.controlDomain, resetPolicySha256: wrapped.adapterManifest.resetPolicySha256, schedulePolicySha256: wrapped.adapterManifest.schedulePolicySha256, sealedEgress: wrapped.adapterManifest.sealedEgress }) !== canonical({ entrypoints: session.bounds.entrypoints, controlDomain: session.bounds.controlDomain, resetPolicySha256: session.bounds.resetPolicySha256, schedulePolicySha256: session.bounds.schedulePolicySha256, sealedEgress: session.bounds.sealedEgress })) throw new Error("Host causal adapter manifest does not match the immutable host ABI or reconstructed session bounds.");
  const hostBinding = command.hostCausalProbe;
  if (!hostBinding || hostBinding.probeId !== wrapped.hostProbeIdentity.probeId || hostBinding.channel !== wrapped.hostProbeIdentity.channel || openedPaths.has(hostBinding.artifactPath)) throw new Error("Certified causal evidence lacks a distinct command-bound host-probe artifact.");
  const hostProbeBytes = readArtifact(evidenceRoot, hostBinding.artifactPath);
  if (sha(hostProbeBytes) !== hostBinding.sha256 || canonical(parseArtifact<HostCausalProbeIdentityV1>(hostProbeBytes, "host causal probe")) !== canonical(wrapped.hostProbeIdentity)) throw new Error("Host causal probe artifact is absent, changed, or belongs to another command.");
  verifyHostCausalProbeIdentity(wrapped.hostProbeIdentity, world, key, session.sourceCoordinate);
  const reconstructed = buildProcessCausalSession({ receipt: world, hostProbeIdentity: wrapped.hostProbeIdentity, hostProbeKey: key, sourceCoordinate: session.sourceCoordinate, entrypoint: { path: provenance.boundaryPath, sha256: provenance.boundarySha256 }, controlValues: wrapped.controlValues });
  if (canonical(reconstructed) !== canonical(session)) throw new Error("Causal-session artifact does not reconstruct from its persisted protocol, manifest, inventory, and OS observation.");
  const rawEvidence = hostCausalProbeEvidence(world, wrapped.hostProbeIdentity);
  if (sha(rawEvidence) !== wrapped.protocolSha256) throw new Error("Causal receipt protocol transcript is absent or changed.");
  const context: CausalSessionReceiptContextV1 = {
    executionWorldSha256,
    collectorRawSha256: world.accessObservation?.rawSha256 ?? "",
    adapterManifestSha256: sha(canonical(wrapped.adapterManifest)),
    sourceInventorySha256: sha(canonical(sourceInventory)),
    executionObservationSha256: sha(canonical(world.execution)),
  };
  verifyCausalSessionReceipt(wrapped.receipt, session, rawEvidence, key, sourceInventory, context, { identity: wrapped.hostProbeIdentity, executionWorld: world });
}

function readArtifact(root: string, name: string, maxBytes = 128 * 1024 * 1024): Buffer {
  if (!isAbsolute(root) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,240}\.json$/u.test(name)) throw new Error("Process-world artifact path is not a safe root-level JSON file.");
  const rootInfo = lstatSync(root);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Process-world evidence root must be an explicit non-symlink directory.");
  // Resolve children from the canonical directory after checking that the
  // directory entry itself is not a symlink. This permits macOS's system-level
  // /tmp -> /private/tmp alias without permitting a caller-selected root link.
  const canonicalRoot = realpathSync(root);
  const path = resolve(canonicalRoot, name), descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size < 2 || info.size > maxBytes) throw new Error("Process-world artifact is not a bounded regular file.");
    return readFileSync(descriptor);
  } finally { closeSync(descriptor); }
}
function parseArtifact<T>(bytes: Buffer, label: string): T {
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { throw new Error(`Process-world ${label} artifact is not valid JSON.`); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Process-world ${label} artifact is not an object.`);
  return value as T;
}
function validateSourceInventory(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Causal receipt artifact has no reconstructable source inventory.");
  const entries = Object.entries(value as Record<string, unknown>);
  if (!entries.length || entries.some(([path, digest]) => !path || isAbsolute(path) || path.includes("\\") || path.split("/").some((part) => !part || part === "." || part === "..") || typeof digest !== "string" || !hex(digest))) throw new Error("Causal receipt artifact has a malformed source inventory.");
  return Object.fromEntries(entries.sort(([left], [right]) => left.localeCompare(right))) as Record<string, string>;
}
function processFixtureSha256(entrypoint: string, argumentsJson: string, instrumentation: { kind: "node-runtime-hook" | "python-runtime-hook"; entrypoint: string; operationId: string; controlValues: Record<string, string>; mode: "runtime-api-virtualization-v1" } | null, causalClosure: NonNullable<ExecutionWorldRunReceipt["causalClosure"]>): string {
  let args: unknown;
  try { args = JSON.parse(argumentsJson); } catch { throw new Error("Owned process arguments are not reconstructable JSON."); }
  if (!Array.isArray(args) || args.some((item) => typeof item !== "string" || item.includes("\0"))) throw new Error("Owned process arguments are not a safe string vector.");
  return sha(canonical({ argv: [entrypoint, ...args], entrypointRoot: "workspace", cwd: ".", environment: {}, instrumentation, boundaryFabric: null, boundaryAdapter: null, causalClosure }));
}
function runtimeVirtualizationKind(capture: LinuxProcessSupervisorCapture): "node" | "python" | null {
  const lines = (capture.raw.files.find(({ name }) => name === "causal-events")?.body ?? "").split(/\r?\n/u).filter((line) => line.startsWith("@@RESOLVE_RUNTIME_V1@@ "));
  if (!lines.length) return null;
  if (lines.length !== 1) throw new Error("Execution-world raw evidence contains ambiguous runtime API virtualization markers.");
  try { const value = JSON.parse(lines[0]!.slice("@@RESOLVE_RUNTIME_V1@@ ".length)) as { runtime?: unknown }; return value.runtime === "node" || value.runtime === "python" ? value.runtime : null; }
  catch { throw new Error("Execution-world runtime API virtualization marker is malformed."); }
}
function stripProtocol(stderr: string): string { return stderr.split(/\r?\n/u).filter((line) => !line.startsWith(CAUSAL_PROTOCOL_PREFIX)).join("\n"); }
function validateBindings(world: NonNullable<CommandEvidence["executionWorld"]>, causal: Required<NonNullable<CommandEvidence["causalSession"]>>): void {
  const coordinate = world.proofCoordinate;
  const runtimeKinds = new Set(["state", "clock", "random", "synchronize", "signal"]);
  if (!world.attemptId.trim() || !world.providerId.trim() || !world.artifactPath.trim() || !hex(world.sha256)
    || !coordinate || !hex(coordinate.resetPolicySha256) || !hex(coordinate.schedulePolicySha256)
    || Object.values(coordinate.claims).some((value) => typeof value !== "boolean")
    || new Set(coordinate.openRuntimeEffectKinds).size !== coordinate.openRuntimeEffectKinds.length
    || coordinate.openRuntimeEffectKinds.some((kind) => !runtimeKinds.has(kind))
    || canonical(coordinate.openRuntimeEffectKinds) !== canonical([...coordinate.openRuntimeEffectKinds].sort())
    || coordinate.causalClosure !== undefined && (coordinate.causalClosure !== null && ((coordinate.causalClosure.mode !== "optional" && coordinate.causalClosure.mode !== "required") || !hex(coordinate.causalClosure.digest)))
    || !causal.sessionId.trim() || !causal.bounded || causal.openFrontierIds.length || !causal.artifactPath.trim() || !causal.receiptArtifactPath.trim() || ![causal.sha256, causal.receiptSha256].every(hex)) throw new Error("Process-world admission sidecar bindings are incomplete or malformed.");
}
function requireRequiredCausalClosure(value: { mode: "optional" | "required"; scope: "global"; digest: string } | null): asserts value is { mode: "required"; scope: "global"; digest: string } {
  if (!value || value.mode !== "required" || value.scope !== "global" || !hex(value.digest)) throw new Error("Certifying process-world admission requires a required global Nerve → Worlds causal closure binding.");
}
function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:process-world-admission:v1\0").update(canonical(value)).digest("hex"); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Process-world admission key must contain at least 32 bytes."); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([name, item]) => [name, stable(item)])); return value; }
