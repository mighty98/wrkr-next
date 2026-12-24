import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { replaceFile } from "../host-platform.js";
import { join } from "node:path";
import type { ExecutionTreeEntry } from "../evidence/execution-closure.js";
import type { ProcessAccessObservation } from "./execution-world-provider.js";
import { normalizeLinuxProcessAccessObservationSync, verifyLinuxRawTraceAccounting, type LinuxProcessSupervisorCapture } from "./linux-process-supervisor.js";

export type RawTraceArtifactBindingV1 = NonNullable<ProcessAccessObservation["rawArtifact"]>;
export const MAX_ENCRYPTED_RAW_ARTIFACT_BYTES = 96 * 1024 * 1024;

/** Diagnostic-only retention deliberately has a different envelope and key
 * domain from proof-bearing raw observations. No invented normalizer output. */
export async function persistLinuxDiagnosticCapture(input: { evidenceRoot: string; capture: LinuxProcessSupervisorCapture; key: Uint8Array }): Promise<{ artifactPath: string; artifactSha256: string }> {
  requireKey(input.key);
  const plaintext = Buffer.from(canonical({ schemaVersion: 1, issuer: "resolve-diagnostic-capture@1", certifies: false, capture: input.capture }));
  if (plaintext.byteLength > MAX_ENCRYPTED_RAW_ARTIFACT_BYTES / 4 * 3 - 4096) throw new Error("Diagnostic capture exceeds its retention bound.");
  const nonce = randomBytes(12), aad = Buffer.from("resolve-diagnostic-capture@1");
  const cipher = createCipheriv("aes-256-gcm", createHmac("sha256", input.key).update(aad).digest(), nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const bytes = Buffer.from(canonical({ schemaVersion: 1, issuer: "resolve-encrypted-diagnostic-capture@1", certifies: false, nonceBase64: nonce.toString("base64"), authenticationTagBase64: cipher.getAuthTag().toString("base64"), ciphertextBase64: ciphertext.toString("base64") }));
  const artifactSha256 = sha(bytes), artifactPath = `raw-diagnostic-${artifactSha256}.json`;
  await atomicPrivateWrite(input.evidenceRoot, artifactPath, bytes);
  return { artifactPath, artifactSha256 };
}

export function verifyLinuxDiagnosticCapture(bytes: Uint8Array, key: Uint8Array): LinuxProcessSupervisorCapture {
  requireKey(key);
  if (bytes.byteLength > MAX_ENCRYPTED_RAW_ARTIFACT_BYTES) throw new Error("Diagnostic capture exceeds its retention bound.");
  const envelope = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (envelope?.schemaVersion !== 1 || envelope.issuer !== "resolve-encrypted-diagnostic-capture@1" || envelope.certifies !== false) throw new Error("Not a diagnostic capture envelope.");
  const aad = Buffer.from("resolve-diagnostic-capture@1");
  const decipher = createDecipheriv("aes-256-gcm", createHmac("sha256", key).update(aad).digest(), exactBase64(envelope.nonceBase64, 12, "nonce"));
  decipher.setAAD(aad); decipher.setAuthTag(exactBase64(envelope.authenticationTagBase64, 16, "authentication tag"));
  const value = JSON.parse(Buffer.concat([decipher.update(exactBase64(envelope.ciphertextBase64, null, "ciphertext")), decipher.final()]).toString("utf8"));
  if (value.schemaVersion !== 1 || value.issuer !== "resolve-diagnostic-capture@1" || value.certifies !== false || !value.capture) throw new Error("Invalid diagnostic capture body.");
  return value.capture as LinuxProcessSupervisorCapture;
}

interface EncryptedRawTraceArtifactV1 {
  schemaVersion: 1;
  issuer: "resolve-encrypted-raw-trace@1";
  encryption: "aes-256-gcm@1";
  aad: { rawSha256: string; plaintextSha256: string; observationSha256: string };
  nonceBase64: string;
  authenticationTagBase64: string;
  ciphertextBase64: string;
}

interface RawTracePlaintextV1 {
  schemaVersion: 1;
  issuer: "resolve-raw-trace-bundle@1";
  observationSha256: string;
  workspaceInventory: { rootSha256: string; entries: ExecutionTreeEntry[] };
  capture: LinuxProcessSupervisorCapture;
}

/** Persist the exact collector bundle before its namespace is destroyed. Raw
 * strace can contain target payload fragments, so the content-addressed JSON
 * is AEAD-encrypted with a host-only key and written atomically at mode 0600. */
export async function persistLinuxRawTraceArtifact(input: {
  evidenceRoot: string;
  capture: LinuxProcessSupervisorCapture;
  observation: ProcessAccessObservation;
  workspaceInventory: { rootSha256: string; entries: ExecutionTreeEntry[] };
  key: Uint8Array;
}): Promise<RawTraceArtifactBindingV1> {
  requireKey(input.key);
  if (input.observation.rawArtifact !== null) throw new Error("Linux raw trace observation already has an artifact binding.");
  verifyLinuxRawTraceAccounting(input.capture, input.observation);
  validateWorkspaceInventory(input.workspaceInventory);
  verifyStatefulReplay(input.capture, input.observation, input.workspaceInventory);
  const observationSha256 = observationCoordinate(input.observation);
  const plaintext: RawTracePlaintextV1 = { schemaVersion: 1, issuer: "resolve-raw-trace-bundle@1", observationSha256, workspaceInventory: input.workspaceInventory, capture: input.capture };
  const plaintextBytes = Buffer.from(canonical(plaintext)), plaintextSha256 = sha(plaintextBytes);
  const aad = { rawSha256: input.capture.raw.sha256, plaintextSha256, observationSha256 }, nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", artifactKey(input.key), nonce); cipher.setAAD(Buffer.from(canonical(aad)));
  const ciphertext = Buffer.concat([cipher.update(plaintextBytes), cipher.final()]);
  const envelope: EncryptedRawTraceArtifactV1 = { schemaVersion: 1, issuer: "resolve-encrypted-raw-trace@1", encryption: "aes-256-gcm@1", aad, nonceBase64: nonce.toString("base64"), authenticationTagBase64: cipher.getAuthTag().toString("base64"), ciphertextBase64: ciphertext.toString("base64") };
  const artifactBytes = Buffer.from(canonical(envelope)), artifactSha256 = sha(artifactBytes), artifactPath = `raw-trace-${artifactSha256}.json`;
  if (artifactBytes.byteLength > MAX_ENCRYPTED_RAW_ARTIFACT_BYTES) throw new Error("Encrypted raw trace artifact exceeds the admission evidence bound.");
  await atomicPrivateWrite(input.evidenceRoot, artifactPath, artifactBytes);
  return { schemaVersion: 1, artifactPath, artifactSha256, plaintextSha256, rawSha256: input.capture.raw.sha256, observationSha256, encryption: "aes-256-gcm@1" };
}

/** Admission-time independent audit: authenticate/decrypt the retained bytes,
 * restore the exact collector bundle, and reconstruct every line-accounting
 * coordinate against the signed observation. */
export function verifyLinuxRawTraceArtifactBytes(bytes: Uint8Array, binding: RawTraceArtifactBindingV1, key: Uint8Array, observation: ProcessAccessObservation, expectedWorkspaceRootSha256: string): LinuxProcessSupervisorCapture {
  requireKey(key); validateBinding(binding);
  if (bytes.byteLength < 2 || bytes.byteLength > MAX_ENCRYPTED_RAW_ARTIFACT_BYTES) throw new Error("Encrypted raw trace artifact is outside its admission evidence bound.");
  if (sha(bytes) !== binding.artifactSha256 || binding.artifactPath !== `raw-trace-${binding.artifactSha256}.json`) throw new Error("Encrypted raw trace artifact bytes do not match their content address.");
  let envelope: EncryptedRawTraceArtifactV1;
  try { envelope = JSON.parse(Buffer.from(bytes).toString("utf8")) as EncryptedRawTraceArtifactV1; } catch { throw new Error("Encrypted raw trace artifact is not valid JSON."); }
  if (!envelope || envelope.schemaVersion !== 1 || envelope.issuer !== "resolve-encrypted-raw-trace@1" || envelope.encryption !== "aes-256-gcm@1" || canonical(envelope.aad) !== canonical({ rawSha256: binding.rawSha256, plaintextSha256: binding.plaintextSha256, observationSha256: binding.observationSha256 })) throw new Error("Encrypted raw trace artifact has different authenticated coordinates.");
  const nonce = exactBase64(envelope.nonceBase64, 12, "nonce"), tag = exactBase64(envelope.authenticationTagBase64, 16, "authentication tag"), ciphertext = exactBase64(envelope.ciphertextBase64, null, "ciphertext");
  let plaintextBytes: Buffer;
  try { const decipher = createDecipheriv("aes-256-gcm", artifactKey(key), nonce); decipher.setAAD(Buffer.from(canonical(envelope.aad))); decipher.setAuthTag(tag); plaintextBytes = Buffer.concat([decipher.update(ciphertext), decipher.final()]); }
  catch { throw new Error("Encrypted raw trace artifact failed host authentication."); }
  if (sha(plaintextBytes) !== binding.plaintextSha256 || observationCoordinate(observation) !== binding.observationSha256 || observation.rawSha256 !== binding.rawSha256) throw new Error("Decrypted raw trace artifact belongs to a different observation.");
  let plaintext: RawTracePlaintextV1;
  try { plaintext = JSON.parse(plaintextBytes.toString("utf8")) as RawTracePlaintextV1; } catch { throw new Error("Decrypted raw trace artifact is not valid JSON."); }
  if (!plaintext || plaintext.schemaVersion !== 1 || plaintext.issuer !== "resolve-raw-trace-bundle@1" || plaintext.observationSha256 !== binding.observationSha256 || plaintext.capture.raw.sha256 !== binding.rawSha256) throw new Error("Decrypted raw trace artifact has different collector coordinates.");
  validateWorkspaceInventory(plaintext.workspaceInventory);
  if (!hex(expectedWorkspaceRootSha256) || plaintext.workspaceInventory.rootSha256 !== expectedWorkspaceRootSha256) throw new Error("Decrypted raw trace workspace inventory belongs to a different immutable source root.");
  verifyLinuxRawTraceAccounting(plaintext.capture, observation);
  verifyStatefulReplay(plaintext.capture, observation, plaintext.workspaceInventory);
  return plaintext.capture;
}

export async function readAndVerifyLinuxRawTraceArtifact(evidenceRoot: string, binding: RawTraceArtifactBindingV1, key: Uint8Array, observation: ProcessAccessObservation, expectedWorkspaceRootSha256: string): Promise<LinuxProcessSupervisorCapture> {
  validateBinding(binding);
  const root = await safeEvidenceRoot(evidenceRoot), path = join(root, binding.artifactPath), info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 2 || info.size > MAX_ENCRYPTED_RAW_ARTIFACT_BYTES) throw new Error("Encrypted raw trace artifact is absent, linked, or outside its evidence bound.");
  return verifyLinuxRawTraceArtifactBytes(await readFile(path), binding, key, observation, expectedWorkspaceRootSha256);
}

function observationCoordinate(observation: ProcessAccessObservation): string { return sha(canonical({ ...observation, rawArtifact: null })); }
function artifactKey(key: Uint8Array): Buffer { return createHmac("sha256", key).update("resolve:encrypted-raw-trace:key:v1\0").digest(); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Raw trace artifact key must contain at least 32 bytes."); }
function validateBinding(value: RawTraceArtifactBindingV1): void {
  if (!value || value.schemaVersion !== 1 || value.encryption !== "aes-256-gcm@1" || !/^raw-trace-[a-f0-9]{64}\.json$/u.test(value.artifactPath) || value.artifactPath !== `raw-trace-${value.artifactSha256}.json` || ![value.artifactSha256, value.plaintextSha256, value.rawSha256, value.observationSha256].every(hex)) throw new Error("Raw trace artifact binding is malformed.");
}
function validateWorkspaceInventory(value: RawTracePlaintextV1["workspaceInventory"]): void {
  if (!value || !hex(value.rootSha256) || !Array.isArray(value.entries) || value.rootSha256 !== sha(canonical(value.entries))) throw new Error("Raw trace workspace inventory is malformed or does not reconstruct its immutable root.");
  let previous = "";
  for (const entry of value.entries) {
    if (!entry || typeof entry.path !== "string" || !entry.path || entry.path <= previous || entry.path.startsWith("/") || entry.path.split("/").some((part) => !part || part === "." || part === "..") || !["directory", "file", "symlink"].includes(entry.kind) || !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o7777 || entry.kind === "file" && (!Number.isInteger(entry.bytes) || entry.bytes < 0 || !hex(entry.sha256)) || entry.kind === "symlink" && typeof entry.target !== "string") throw new Error("Raw trace workspace inventory contains an invalid or duplicate entry.");
    previous = entry.path;
  }
}
function verifyStatefulReplay(capture: LinuxProcessSupervisorCapture, observation: ProcessAccessObservation, inventory: RawTracePlaintextV1["workspaceInventory"]): void {
  const workspaceSha256ByPath = Object.fromEntries(inventory.entries.flatMap((entry) => entry.kind === "file" ? [[entry.path, entry.sha256]] : []));
  const replayed = normalizeLinuxProcessAccessObservationSync(capture, { workspace: "/resolve-admission-replay", implementationSha256: observation.collector.implementationSha256, conformanceSha256: observation.collector.conformanceSha256, workspaceSha256ByPath });
  if (canonical(replayed) !== canonical({ ...observation, rawArtifact: null })) throw new Error("Decrypted raw trace does not reconstruct the signed stateful access observation.");
}
function exactBase64(value: string, bytes: number | null, label: string): Buffer {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) throw new Error(`Encrypted raw trace ${label} is malformed.`);
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value || bytes !== null && decoded.byteLength !== bytes || bytes === null && !decoded.byteLength) throw new Error(`Encrypted raw trace ${label} is malformed.`);
  return decoded;
}
async function safeEvidenceRoot(root: string): Promise<string> {
  if (!root.startsWith("/")) throw new Error("Raw trace evidence root must be absolute.");
  const info = await lstat(root); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Raw trace evidence root must be a non-symlink directory.");
  return await realpath(root);
}
async function atomicPrivateWrite(root: string, name: string, bytes: Buffer): Promise<void> {
  const canonicalRoot = await safeEvidenceRoot(root), path = join(canonicalRoot, name), existing = await lstat(path).catch(() => null);
  if (existing) {
    if (!existing.isFile() || existing.isSymbolicLink() || existing.size !== bytes.byteLength || sha(await readFile(path)) !== sha(bytes)) throw new Error("Content-addressed raw trace artifact path already contains different bytes.");
    return;
  }
  const temporary = join(canonicalRoot, `.${name}.${process.pid}.${randomUUID()}.tmp`);
  try { await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 }); await replaceFile(temporary, path); }
  finally { await rm(temporary, { force: true }).catch(() => undefined); }
}
function hex(value: string): boolean { return /^[a-f0-9]{64}$/u.test(value); }
function sha(value: string | Uint8Array): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
