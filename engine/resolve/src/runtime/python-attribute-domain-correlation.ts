import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";

/**
 * A correlation for one member of a source-declared Python attribute domain.
 * It deliberately certifies only the capability probe and matching read at one
 * exact source location. It is not an application outcome or effect claim.
 */
export interface PythonAttributeDomainCorrelationReceiptV1 {
  schemaVersion: 1;
  issuer: "resolve-python-attribute-domain-correlation@1";
  commandId: string;
  attemptId: string;
  treeDigest: string;
  boundarySha256: string;
  domainInstanceSha256: string;
  sourcePath: string;
  sourceSha256: string;
  candidate: string;
  present: boolean;
  resolved: boolean;
  observationSha256: string;
  issuedAt: string;
  nonce: string;
  hmacSha256: string;
}

export function issuePythonAttributeDomainCorrelation(input: Omit<PythonAttributeDomainCorrelationReceiptV1, "schemaVersion" | "issuer" | "nonce" | "issuedAt" | "hmacSha256"> & { issuedAt?: string }, key: Uint8Array): PythonAttributeDomainCorrelationReceiptV1 {
  requireKey(key);
  const unsigned = { schemaVersion: 1 as const, issuer: "resolve-python-attribute-domain-correlation@1" as const, ...input, issuedAt: input.issuedAt ?? new Date().toISOString(), nonce: randomUUID() };
  validate(unsigned);
  return { ...unsigned, hmacSha256: sign(unsigned, key) };
}

export function verifyPythonAttributeDomainCorrelation(receipt: PythonAttributeDomainCorrelationReceiptV1, expected: { commandId: string; attemptId: string; treeDigest: string; boundarySha256: string; domainInstanceSha256: string }, key: Uint8Array): string {
  requireKey(key); validate(receipt);
  const { hmacSha256, ...unsigned } = receipt;
  if (receipt.commandId !== expected.commandId || receipt.attemptId !== expected.attemptId || receipt.treeDigest !== expected.treeDigest || receipt.boundarySha256 !== expected.boundarySha256 || receipt.domainInstanceSha256 !== expected.domainInstanceSha256 || !safe(hmacSha256, sign(unsigned, key))) throw new Error("Python attribute-domain correlation is unauthenticated or belongs to another command, source boundary, or finite domain.");
  return sha(canonical(receipt));
}

function validate(value: Omit<PythonAttributeDomainCorrelationReceiptV1, "hmacSha256"> | PythonAttributeDomainCorrelationReceiptV1): void {
  if (value.schemaVersion !== 1 || value.issuer !== "resolve-python-attribute-domain-correlation@1" || !text(value.commandId) || !text(value.attemptId) || !revision(value.treeDigest) || !hex(value.boundarySha256) || !hex(value.domainInstanceSha256) || !path(value.sourcePath) || !hex(value.sourceSha256) || !text(value.candidate) || typeof value.present !== "boolean" || typeof value.resolved !== "boolean" || value.resolved !== value.present || !hex(value.observationSha256) || !Number.isFinite(Date.parse(value.issuedAt)) || !text(value.nonce) || "hmacSha256" in value && !hex(value.hmacSha256)) throw new Error("Python attribute-domain correlation is malformed.");
}
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 4096 && !value.includes("\0"); }
function path(value: unknown): value is string { return text(value) && !value.startsWith("/") && !value.startsWith("./") && !value.includes("\\") && !value.split("/").some((part) => !part || part === "." || part === ".."); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Python attribute-domain correlation key must contain at least 32 bytes."); }
function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:python-attribute-domain-correlation:v1\0").update(canonical(value)).digest("hex"); }
function safe(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function hex(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value); }
function revision(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{40,64}$/iu.test(value); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
