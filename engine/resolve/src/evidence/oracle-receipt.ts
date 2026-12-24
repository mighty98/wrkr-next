import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CommandEvidence, OwnedBoundaryProvenance, ReproductionOracle, SemanticOracle } from "../contracts.js";
import { validateOwnedBoundaryReceipt } from "./boundary.js";
import { evaluateOracle } from "./oracle.js";

export interface FrozenOracleReceipt {
  schemaVersion: 1;
  sourceKey: string;
  commandId: string;
  observedPhase: "buggy" | "fixed";
  boundary: Pick<OwnedBoundaryProvenance, "boundaryPath" | "exportName" | "receiptSha256" | "observationSha256">;
  buggyOracle: ReproductionOracle;
  fixedOracle: ReproductionOracle;
  semanticOracle: SemanticOracle;
  oracleSha256: string;
  issuer: string;
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export function issueFrozenOracleReceipt(input: { sourceKey: string; command: CommandEvidence; buggyOracle: ReproductionOracle; fixedOracle: ReproductionOracle; observedPhase?: "buggy" | "fixed"; issuer: string; issuedAt?: string }, key: Uint8Array): FrozenOracleReceipt {
  requireKey(key); const boundary = validateOwnedBoundaryReceipt(input.command), observedPhase = input.observedPhase ?? "buggy", semanticOracle = validatePair(input.command, input.buggyOracle, input.fixedOracle, observedPhase);
  const unsigned = {
    schemaVersion: 1 as const, sourceKey: required(input.sourceKey, "source key"), commandId: input.command.id, observedPhase,
    boundary: { boundaryPath: boundary.boundaryPath, exportName: boundary.exportName, receiptSha256: boundary.receiptSha256, observationSha256: boundary.observationSha256 },
    buggyOracle: structuredClone(input.buggyOracle), fixedOracle: structuredClone(input.fixedOracle), semanticOracle: structuredClone(semanticOracle),
    oracleSha256: sha256(canonical({ buggyOracle: input.buggyOracle, fixedOracle: input.fixedOracle })), issuer: required(input.issuer, "issuer"),
    nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString(),
  };
  return { ...unsigned, hmacSha256: sign(unsigned, key) };
}

export function verifyFrozenOracleReceipt(receipt: FrozenOracleReceipt, key: Uint8Array, trustedIssuers: ReadonlySet<string>, command?: CommandEvidence): FrozenOracleReceipt {
  requireKey(key);
  if (receipt.schemaVersion !== 1 || !receipt.sourceKey.trim() || !receipt.commandId.trim() || !["buggy", "fixed"].includes(receipt.observedPhase) || !trustedIssuers.has(receipt.issuer) || !hex(receipt.oracleSha256) || !hex(receipt.boundary.receiptSha256) || !hex(receipt.boundary.observationSha256) || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt)) || !hex(receipt.hmacSha256)) throw new Error("Frozen oracle receipt is malformed or has an untrusted issuer.");
  const { hmacSha256, ...unsigned } = receipt;
  if (!safeEqual(hmacSha256, sign(unsigned, key)) || receipt.oracleSha256 !== sha256(canonical({ buggyOracle: receipt.buggyOracle, fixedOracle: receipt.fixedOracle }))) throw new Error("Frozen oracle receipt failed host authentication.");
  validateSemanticPair(receipt.buggyOracle, receipt.fixedOracle);
  if (command) {
    const boundary = validateOwnedBoundaryReceipt(command);
    if (command.id !== receipt.commandId || boundary.boundaryPath !== receipt.boundary.boundaryPath || boundary.exportName !== receipt.boundary.exportName || boundary.receiptSha256 !== receipt.boundary.receiptSha256 || boundary.observationSha256 !== receipt.boundary.observationSha256) throw new Error("Frozen oracle receipt belongs to another product observation.");
    validatePair(command, receipt.buggyOracle, receipt.fixedOracle, receipt.observedPhase);
  }
  return structuredClone(receipt);
}

function validatePair(command: CommandEvidence, buggy: ReproductionOracle, fixed: ReproductionOracle, phase: "buggy" | "fixed"): SemanticOracle {
  const semantic = validateSemanticPair(buggy, fixed);
  const correct = phase === "buggy" ? evaluateOracle(command, buggy) && !evaluateOracle(command, fixed) : evaluateOracle(command, fixed) && !evaluateOracle(command, buggy);
  if (!correct) throw new Error("Frozen oracle does not distinguish the cited product observation at its declared phase.");
  return semantic;
}

function validateSemanticPair(buggy: ReproductionOracle, fixed: ReproductionOracle): SemanticOracle {
  const left = buggy.semantic, right = fixed.semantic;
  if (!left || !right || left.schemaVersion !== 1 || right.schemaVersion !== 1 || canonical(left.contract) !== canonical(right.contract)) throw new Error("Graph certification requires buggy and fixed semantic oracles for one exact product contract.");
  for (const oracle of [left, right]) {
    if (!oracle.contract.statement.trim() || !oracle.contract.evidencePaths.length || oracle.assertions.length < 2 || new Set(oracle.assertions.map(canonical)).size !== oracle.assertions.length) throw new Error("Semantic oracle needs a source-grounded contract and at least two distinct assertions.");
  }
  if (canonical(left.assertions) === canonical(right.assertions)) throw new Error("Buggy and fixed semantic oracles must make different assertions.");
  return right;
}

function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:frozen-oracle:v1\0").update(canonical(value)).digest("hex"); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Frozen oracle key must contain at least 32 bytes."); }
function required(value: string, label: string): string { if (!value.trim()) throw new Error(`Frozen oracle ${label} is empty.`); return value; }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])); return value; }
