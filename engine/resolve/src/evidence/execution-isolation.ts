import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AnyOwnedBoundaryProvenance, CommandEvidence, DockerExecutionIsolationReceiptV1, EffectiveExecutionClosureV1, ExecutionIsolationReceipt, ExecutionIsolationReceiptV2, ExecutionIsolationReceiptV3, ExecutionTreeCommitmentV1, OwnedBoundaryProvenance } from "../contracts.js";
import { EXECUTION_CAPABILITIES, OWNED_BOUNDARY_REQUIRED_CAPABILITIES } from "../runtime/execution-substrate.js";
import { validateOwnedBoundaryReceipt, validateOwnedNodeBoundaryReceipt } from "./boundary.js";
import { composeEffectiveExecutionClosure } from "./execution-closure.js";

export const EXECUTION_ISOLATION_IMPLEMENTATION_SHA256 = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");

export function issueExecutionIsolationReceipt(input: Omit<ExecutionIsolationReceiptV3, "schemaVersion" | "issuer" | "nonce" | "issuedAt" | "hmacSha256"> & { issuedAt?: string }, key: Uint8Array): ExecutionIsolationReceiptV3 {
  requireKey(key);
  const unsigned = {
    schemaVersion: 3 as const,
    issuer: "resolve-execution-boundary@3" as const,
    commandId: input.commandId,
    invocationSha256: input.invocationSha256,
    observationSha256: input.observationSha256,
    treeDigest: input.treeDigest,
    boundarySha256: input.boundarySha256,
    substrate: input.substrate,
    capabilities: [...new Set(input.capabilities)].sort(),
    enforcement: input.enforcement,
    sourceSnapshotSha256: input.sourceSnapshotSha256,
    supportBundleSha256: input.supportBundleSha256,
    effectiveExecution: input.effectiveExecution,
    toolchainDigest: input.toolchainDigest,
    processIdentity: input.processIdentity,
    nonce: randomUUID(),
    issuedAt: input.issuedAt ?? new Date().toISOString(),
  } satisfies Omit<ExecutionIsolationReceiptV3, "hmacSha256">;
  validateShapeV3(unsigned);
  return { ...unsigned, hmacSha256: signV3(unsigned, key) };
}

export function verifyExecutionIsolationReceipt(command: CommandEvidence, key: Uint8Array): { provenance: AnyOwnedBoundaryProvenance; isolationReceiptSha256: string; toolchainDigest: string; processIdentity: string; sourceSnapshotSha256: string; effectiveExecutionSha256: string | null; auxiliaryWorkspaceSha256: string | null; sealedEgress: true } {
  requireKey(key); const receipt = command.executionIsolation, provenance = validateOwnedBoundaryReceipt(command);
  if (!receipt) throw new Error("Owned boundary attempt lacks an execution isolation receipt.");
  if (receipt.schemaVersion === 1) {
    validateShapeV1(receipt); const { hmacSha256, ...unsigned } = receipt;
    if (!safeEqual(hmacSha256, signV1(unsigned, key))) throw new Error("Legacy Docker isolation receipt failed host authentication.");
  } else if (receipt.schemaVersion === 2) {
    validateShapeV2(receipt); const { hmacSha256, ...unsigned } = receipt;
    if (!safeEqual(hmacSha256, signV2(unsigned, key))) throw new Error("Execution isolation receipt failed host authentication.");
    const capabilities = new Set(receipt.capabilities);
    const missing = OWNED_BOUNDARY_REQUIRED_CAPABILITIES.filter((capability) => !capabilities.has(capability));
    if (missing.length) throw new Error(`Execution isolation receipt lacks required proof capabilities: ${missing.join(", ")}.`);
  } else {
    validateShapeV3(receipt); const { hmacSha256, ...unsigned } = receipt;
    if (!safeEqual(hmacSha256, signV3(unsigned, key))) throw new Error("Effective execution isolation receipt failed host authentication.");
    const capabilities = new Set(receipt.capabilities);
    const missing = OWNED_BOUNDARY_REQUIRED_CAPABILITIES.filter((capability) => !capabilities.has(capability));
    if (missing.length) throw new Error(`Execution isolation receipt lacks required proof capabilities: ${missing.join(", ")}.`);
  }
  if (receipt.commandId !== command.id || receipt.invocationSha256 !== provenance.invocationSha256 || receipt.observationSha256 !== provenance.observationSha256 || receipt.treeDigest !== provenance.treeDigest || receipt.boundarySha256 !== provenance.boundarySha256) throw new Error("Execution isolation receipt belongs to another command, tree, boundary, or observation.");
  return { provenance, isolationReceiptSha256: sha256(canonical(receipt)), toolchainDigest: receipt.toolchainDigest, processIdentity: receipt.processIdentity, sourceSnapshotSha256: receipt.sourceSnapshotSha256, effectiveExecutionSha256: receipt.schemaVersion === 3 ? receipt.effectiveExecution.compositionSha256 : null, auxiliaryWorkspaceSha256: receipt.schemaVersion === 3 ? receipt.effectiveExecution.workspace.auxiliarySha256 : null, sealedEgress: true };
}

export function verifyNodeExecutionIsolationReceipt(command: CommandEvidence, key: Uint8Array): ReturnType<typeof verifyExecutionIsolationReceipt> & { provenance: OwnedBoundaryProvenance } {
  const provenance = validateOwnedNodeBoundaryReceipt(command), verified = verifyExecutionIsolationReceipt(command, key);
  if (verified.provenance.adapter !== "node-export") throw new Error("Execution isolation receipt is not attached to an owned Node boundary.");
  return { ...verified, provenance };
}

function validateShapeV1(receipt: Omit<DockerExecutionIsolationReceiptV1, "hmacSha256"> | DockerExecutionIsolationReceiptV1): void {
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-docker-boundary@1" || !receipt.commandId.trim() || ![receipt.invocationSha256, receipt.observationSha256, receipt.treeDigest, receipt.boundarySha256, receipt.sourceSnapshotSha256, receipt.supportBundleSha256, receipt.toolchainDigest].every(hex) || !/^sha256:[a-f0-9]{64}$/iu.test(receipt.imageDigest) || receipt.network !== "none" || receipt.workspaceMount !== "snapshot-ro" || receipt.evidenceMount !== "absent" || receipt.privateMount !== false || receipt.capabilitiesDropped !== true || receipt.noNewPrivileges !== true || receipt.readOnlyRoot !== true || !receipt.processIdentity.trim() || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt)) || ("hmacSha256" in receipt && !hex(receipt.hmacSha256))) throw new Error("Docker isolation receipt is malformed or not fail-closed.");
}
function validateShapeV2(receipt: Omit<ExecutionIsolationReceiptV2, "hmacSha256"> | ExecutionIsolationReceiptV2): void {
  const controls = receipt.enforcement, substrate = receipt.substrate;
  if (receipt.schemaVersion !== 2 || receipt.issuer !== "resolve-execution-boundary@2" || !receipt.commandId.trim()
    || ![receipt.invocationSha256, receipt.observationSha256, receipt.treeDigest, receipt.boundarySha256, receipt.sourceSnapshotSha256, receipt.supportBundleSha256, receipt.toolchainDigest].every(hex)
    || !substrate.id.trim() || !["linux-native", "docker", "wasi", "gvisor", "microvm"].includes(substrate.kind) || !hex(substrate.implementationSha256) || !/^sha256:[a-f0-9]{64}$/iu.test(substrate.artifactDigest)
    || !Array.isArray(receipt.capabilities) || !receipt.capabilities.length || new Set(receipt.capabilities).size !== receipt.capabilities.length || receipt.capabilities.some((value) => !EXECUTION_CAPABILITIES.includes(value)) || JSON.stringify(receipt.capabilities) !== JSON.stringify([...receipt.capabilities].sort())
    || controls.network !== "sealed" || controls.source !== "snapshot-read-only" || controls.evidence !== "absent" || controls.privateMount !== false || controls.root !== "read-only" || controls.privileges !== "restricted" || controls.process !== "fresh"
    || !receipt.processIdentity.trim() || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt)) || ("hmacSha256" in receipt && !hex(receipt.hmacSha256))) throw new Error("Execution isolation receipt is malformed or not fail-closed.");
}
function validateShapeV3(receipt: Omit<ExecutionIsolationReceiptV3, "hmacSha256"> | ExecutionIsolationReceiptV3): void {
  const controls = receipt.enforcement, substrate = receipt.substrate, execution = receipt.effectiveExecution;
  const { compositionSha256: _composition, ...composition } = execution;
  if (receipt.schemaVersion !== 3 || receipt.issuer !== "resolve-execution-boundary@3" || !receipt.commandId.trim()
    || ![receipt.invocationSha256, receipt.observationSha256, receipt.treeDigest, receipt.boundarySha256, receipt.sourceSnapshotSha256, receipt.supportBundleSha256, receipt.toolchainDigest].every(hex)
    || !substrate.id.trim() || !["linux-native", "docker", "wasi", "gvisor", "microvm"].includes(substrate.kind) || !hex(substrate.implementationSha256) || !/^sha256:[a-f0-9]{64}$/iu.test(substrate.artifactDigest)
    || !Array.isArray(receipt.capabilities) || !receipt.capabilities.length || new Set(receipt.capabilities).size !== receipt.capabilities.length || receipt.capabilities.some((value) => !EXECUTION_CAPABILITIES.includes(value)) || JSON.stringify(receipt.capabilities) !== JSON.stringify([...receipt.capabilities].sort())
    || controls.network !== "sealed" || controls.source !== "snapshot-read-only" || controls.evidence !== "absent" || controls.privateMount !== false || controls.root !== "read-only" || controls.privileges !== "restricted" || controls.process !== "fresh"
    || !validEffectiveExecution(execution) || composeEffectiveExecutionClosure(composition).compositionSha256 !== execution.compositionSha256 || receipt.supportBundleSha256 !== execution.support.rootSha256
    || !receipt.processIdentity.trim() || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt)) || ("hmacSha256" in receipt && !hex(receipt.hmacSha256))) throw new Error("Effective execution isolation receipt is malformed or not fail-closed.");
}
function validEffectiveExecution(value: EffectiveExecutionClosureV1): boolean {
  return value.schemaVersion === 1 && value.algorithm === "resolve-complete-mount-merkle@1" && validTree(value.workspace) && validTree(value.support)
    && Array.isArray(value.launch.argv) && value.launch.argv.length > 0 && value.launch.argv.every((item) => typeof item === "string" && item.length > 0)
    && value.launch.cwd.startsWith("/") && hex(value.launch.environmentSha256) && hex(value.launch.mountPlanSha256) && hex(value.compositionSha256);
}
function validTree(value: ExecutionTreeCommitmentV1): boolean { return ["complete-tree", "static-source-closure", "exact-support"].includes(value.inventoryMode) && hex(value.rootSha256) && hex(value.auxiliarySha256) && Number.isSafeInteger(value.entryCount) && value.entryCount >= 0 && Number.isSafeInteger(value.fileCount) && value.fileCount >= 0 && value.fileCount <= value.entryCount && Number.isSafeInteger(value.totalBytes) && value.totalBytes >= 0; }
function signV1(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:docker-isolation:v1\0").update(canonical(value)).digest("hex"); }
function signV2(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:execution-isolation:v2\0").update(canonical(value)).digest("hex"); }
function signV3(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:execution-isolation:v3\0").update(canonical(value)).digest("hex"); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Proof ledger key must contain at least 32 bytes."); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
