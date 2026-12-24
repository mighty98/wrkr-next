import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CommandEvidence, PureEcmaBoundaryReceiptV1 } from "../contracts.js";
import type { EcmaPureSourceEnvelopeV1 } from "../simulation/ecma-pure-universe.js";
import { verifyNodeExecutionIsolationReceipt } from "./execution-isolation.js";
import { validateOwnedNodeBoundaryReceipt } from "./boundary.js";

export interface PureEcmaBoundaryAuthorityInput {
  command: CommandEvidence;
  sourceEnvelope: EcmaPureSourceEnvelopeV1;
  key: Uint8Array;
  hostSnapshot?: {
    sourceSnapshotSha256: string;
    executionTreeSha256: string;
    supportTreeSha256: string;
    effectiveExecutionSha256: string;
  };
  issuedAt?: string;
}

export function pureEcmaExecutionEnvironmentSha256(): string {
  return sha256(canonical({ imageEnvironmentBoundByDigest: true, explicit: ["CI=1", "NO_COLOR=1", "RESOLVE_SIMULATION=1", "TURBO_CACHE_DIR=/tmp/resolve-turbo-cache", "NODE_OPTIONS=--require=/resolve-support/fs-cp-bind-fallback.cjs"] }));
}

/** Issue only after the command has received its independently authenticated
 * immutable execution receipt.  The target never receives this key. */
export function issuePureEcmaBoundaryReceipt(input: PureEcmaBoundaryAuthorityInput): PureEcmaBoundaryReceiptV1 {
  requireKey(input.key);
  const provenance = validateOwnedNodeBoundaryReceipt(input.command);
  const isolation = input.command.executionIsolation;
  const verified = isolation ? verifyNodeExecutionIsolationReceipt(input.command, input.key) : null;
  if (isolation && (isolation.schemaVersion !== 3 || !verified?.effectiveExecutionSha256 || !verified.auxiliaryWorkspaceSha256)) throw new Error("Pure ECMAScript Docker boundary requires an Effective Execution Closure v3.");
  if (!isolation && !input.hostSnapshot) throw new Error("Pure ECMAScript host boundary requires an immutable host snapshot authority.");
  if (input.sourceEnvelope.entryPaths.length !== 1 || input.sourceEnvelope.entryPaths[0] !== provenance.boundaryPath) throw new Error("Pure ECMAScript boundary source envelope belongs to another entrypoint.");
  const source = input.sourceEnvelope.sources.find(({ path }) => path === provenance.boundaryPath);
  if (!source || source.sha256 !== provenance.boundarySha256) throw new Error("Pure ECMAScript boundary bytes differ from its source envelope.");
  const unsigned = {
    schemaVersion: 1 as const,
    issuer: "resolve-pure-ecma-boundary@1" as const,
    executionMode: isolation ? "isolated-docker" as const : "host-pure-snapshot" as const,
    commandId: input.command.id,
    treeDigest: provenance.treeDigest,
    boundaryPath: provenance.boundaryPath,
    boundarySha256: provenance.boundarySha256,
    invocationSha256: provenance.invocationSha256,
    observationSha256: provenance.observationSha256,
    sourceEnvelope: input.sourceEnvelope,
    sourceSnapshotSha256: verified?.sourceSnapshotSha256 ?? input.hostSnapshot!.sourceSnapshotSha256,
    executionTreeSha256: isolation?.effectiveExecution.workspace.rootSha256 ?? input.hostSnapshot!.executionTreeSha256,
    supportTreeSha256: isolation?.effectiveExecution.support.rootSha256 ?? input.hostSnapshot!.supportTreeSha256,
    effectiveExecutionSha256: verified?.effectiveExecutionSha256 ?? input.hostSnapshot!.effectiveExecutionSha256,
    isolationReceiptSha256: verified?.isolationReceiptSha256 ?? null,
    nonce: randomUUID(),
    issuedAt: input.issuedAt ?? new Date().toISOString(),
  } satisfies Omit<PureEcmaBoundaryReceiptV1, "hmacSha256">;
  validateShape(unsigned);
  return { ...unsigned, hmacSha256: sign(unsigned, input.key) };
}

export function verifyPureEcmaBoundaryReceipt(command: CommandEvidence, key: Uint8Array): PureEcmaBoundaryReceiptV1 {
  requireKey(key);
  const receipt = command.pureEcmaBoundary;
  if (!receipt) throw new Error("Node observation has no authenticated pure-ECMAScript execution authority.");
  validateShape(receipt);
  const { hmacSha256, ...unsigned } = receipt;
  if (!safeEqual(hmacSha256, sign(unsigned, key))) throw new Error("Pure ECMAScript boundary receipt failed host authentication.");
  const provenance = validateOwnedNodeBoundaryReceipt(command), isolation = command.executionIsolation;
  const verified = isolation ? verifyNodeExecutionIsolationReceipt(command, key) : null;
  if (receipt.executionMode === "isolated-docker" && (!isolation || isolation.schemaVersion !== 3 || !verified?.effectiveExecutionSha256)
    || receipt.executionMode === "host-pure-snapshot" && isolation) throw new Error("Pure ECMAScript boundary execution mode and isolation authority disagree.");
  if (
    receipt.executionMode === "isolated-docker" && (
      receipt.sourceSnapshotSha256 !== verified!.sourceSnapshotSha256
      || receipt.executionTreeSha256 !== (isolation as Extract<typeof isolation, { schemaVersion: 3 }>).effectiveExecution.workspace.rootSha256
      || receipt.supportTreeSha256 !== (isolation as Extract<typeof isolation, { schemaVersion: 3 }>).effectiveExecution.support.rootSha256
      || receipt.effectiveExecutionSha256 !== verified!.effectiveExecutionSha256
      || receipt.isolationReceiptSha256 !== verified!.isolationReceiptSha256
    )
    || receipt.commandId !== command.id || receipt.treeDigest !== command.treeBefore || receipt.treeDigest !== provenance.treeDigest
    || receipt.boundaryPath !== provenance.boundaryPath || receipt.boundarySha256 !== provenance.boundarySha256
    || receipt.invocationSha256 !== provenance.invocationSha256 || receipt.observationSha256 !== provenance.observationSha256
  ) throw new Error("Pure ECMAScript boundary authority belongs to another command, source, observation, or execution world.");
  if (receipt.executionMode === "isolated-docker" && isolation?.schemaVersion === 3 && (canonical(isolation.effectiveExecution.launch.argv) !== canonical(["node", "/resolve-support/runner.mjs"])
    || isolation.effectiveExecution.launch.cwd !== "/work"
    || isolation.effectiveExecution.launch.environmentSha256 !== pureEcmaExecutionEnvironmentSha256())) throw new Error("Pure ECMAScript boundary execution used an unapproved loader, environment, entrypoint, or working directory.");
  const source = receipt.sourceEnvelope.sources.find(({ path }) => path === receipt.boundaryPath);
  if (receipt.sourceEnvelope.entryPaths.length !== 1 || receipt.sourceEnvelope.entryPaths[0] !== receipt.boundaryPath || !source || source.sha256 !== receipt.boundarySha256) throw new Error("Pure ECMAScript boundary authority has an inconsistent source envelope.");
  const inventorySha256 = sha256(canonical({ entryPaths: receipt.sourceEnvelope.entryPaths, sources: receipt.sourceEnvelope.sources }));
  if (receipt.sourceEnvelope.inventorySha256 !== inventorySha256) throw new Error("Pure ECMAScript boundary source inventory digest is invalid.");
  return receipt;
}

function validateShape(receipt: Omit<PureEcmaBoundaryReceiptV1, "hmacSha256"> | PureEcmaBoundaryReceiptV1): void {
  const envelope = receipt.sourceEnvelope;
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-pure-ecma-boundary@1" || !["isolated-docker", "host-pure-snapshot"].includes(receipt.executionMode) || !receipt.commandId.trim()
    || !relativePath(receipt.boundaryPath) || ![receipt.treeDigest, receipt.boundarySha256, receipt.invocationSha256, receipt.observationSha256, receipt.sourceSnapshotSha256, receipt.executionTreeSha256, receipt.supportTreeSha256, receipt.effectiveExecutionSha256].every(hex) || receipt.isolationReceiptSha256 !== null && !hex(receipt.isolationReceiptSha256)
    || receipt.executionMode === "isolated-docker" && receipt.isolationReceiptSha256 === null || receipt.executionMode === "host-pure-snapshot" && receipt.isolationReceiptSha256 !== null
    || envelope.schemaVersion !== 1 || envelope.analyzer !== "resolve-ecma-pure-universe@1" || !hex(envelope.inventorySha256)
    || !envelope.entryPaths.length || envelope.entryPaths.some((path) => !relativePath(path)) || new Set(envelope.entryPaths).size !== envelope.entryPaths.length
    || !envelope.sources.length || envelope.sources.some(({ path, sha256, bytes }) => !relativePath(path) || !hex(sha256) || !Number.isSafeInteger(bytes) || bytes < 0) || new Set(envelope.sources.map(({ path }) => path)).size !== envelope.sources.length
    || JSON.stringify(envelope.entryPaths) !== JSON.stringify([...envelope.entryPaths].sort()) || JSON.stringify(envelope.sources.map(({ path }) => path)) !== JSON.stringify(envelope.sources.map(({ path }) => path).sort())
    || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt)) || ("hmacSha256" in receipt && !hex(receipt.hmacSha256))) throw new Error("Pure ECMAScript boundary receipt is malformed.");
}
function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:pure-ecma-boundary:v1\0").update(canonical(value)).digest("hex"); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Proof ledger key must contain at least 32 bytes."); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function relativePath(value: string): boolean { return Boolean(value) && !value.startsWith("/") && !value.includes("\\") && !value.split("/").some((part) => !part || part === "." || part === ".."); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([name, item]) => [name, stable(item)])); return value; }
