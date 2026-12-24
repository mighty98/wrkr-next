import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { CommandEvidence, SemanticOracle } from "../contracts.js";
import type { MappedDebuggerReturn } from "./debugger-source-mapping.js";
import { verifyNodeDebuggerObservationReceipt, type NodeDebuggerObservationReceipt } from "./node-debugger-observation.js";
import { verifyNodeExecutionIsolationReceipt } from "./execution-isolation.js";

export type SourceReturnValues = Record<string, Omit<MappedDebuggerReturn, "observationIndex" | "value"> & {
  count: number; values: MappedDebuggerReturn["value"][];
}>;
export interface SourceReturnAttestation {
  schemaVersion: 1;
  issuer: "resolve-source-return-values@1";
  commandId: string;
  boundaryReceiptSha256: string;
  observationReceiptSha256: string;
  valuesSha256: string;
  hmacSha256: string;
}

/** Stable identity excludes the root statement index (unrelated imports may
 * move it), but retains exact syntax ownership inside its named graph symbol.
 * Source/version coordinates remain in every value and the signed command. */
export function projectSourceReturns(mapped: readonly MappedDebuggerReturn[]): SourceReturnValues {
  const result: SourceReturnValues = {};
  for (const item of mapped) {
    const id = `RETURN-${hash(JSON.stringify([item.path, item.symbol, item.callable.syntaxPath.slice(1)])).slice(0, 24)}`;
    const { observationIndex: _, value, ...coordinate } = item;
    const existing = result[id];
    if (existing) {
      const { values: __, count: ___, ...prior } = existing;
      if (JSON.stringify(prior) !== JSON.stringify(coordinate)) throw new Error("Distinct source callables collided in a return observation identity.");
      existing.values.push(value); existing.count++;
    } else result[id] = { ...coordinate, count: 1, values: [value] };
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

export function issueSourceReturnAttestation(command: CommandEvidence, observation: NodeDebuggerObservationReceipt, key: Uint8Array): SourceReturnAttestation {
  verifyNodeDebuggerObservationReceipt(command, observation, key);
  if (!observation.sourceMapping) throw new Error("Source return values require authenticated source mappings.");
  const values = projectSourceReturns(observation.sourceMapping.mapped);
  if (JSON.stringify(values) !== JSON.stringify(readValues(command))) throw new Error("Source return values differ from the actual authenticated observation.");
  const body = { schemaVersion: 1 as const, issuer: "resolve-source-return-values@1" as const, commandId: command.id,
    boundaryReceiptSha256: command.boundaryProvenance!.receiptSha256, observationReceiptSha256: command.sourceObservation!.sha256,
    valuesSha256: hash(JSON.stringify(values)) };
  return { ...body, hmacSha256: sign(body, key) };
}

export function verifySourceReturnValues(command: CommandEvidence, key: Uint8Array): SourceReturnValues {
  verifyNodeExecutionIsolationReceipt(command, key);
  const receipt = command.sourceReturnAttestation;
  if (!receipt) throw new Error("Command has no authenticated source-return values.");
  const { hmacSha256, ...body } = receipt;
  const values = readValues(command);
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-source-return-values@1" || receipt.commandId !== command.id
    || receipt.boundaryReceiptSha256 !== command.boundaryProvenance?.receiptSha256 || receipt.observationReceiptSha256 !== command.sourceObservation?.sha256
    || receipt.valuesSha256 !== hash(JSON.stringify(values)) || !/^[a-f0-9]{64}$/u.test(hmacSha256)
    || !timingSafeEqual(Buffer.from(hmacSha256, "hex"), Buffer.from(sign(body, key), "hex"))) throw new Error("Source return values failed authentication or belong to a different command.");
  return values;
}

/** Checks oracle coverage, not truth. Expected values must come from the
 * independently supplied contract; the failing baseline need not satisfy them.
 * Authentication and exact graph/callable matching are separate requirements. */
export function hasSourceReturnOracle(semantic: SemanticOracle | undefined, id: string, entry: SourceReturnValues[string]): boolean {
  if (!semantic || !/^RETURN-[a-f0-9]{24}$/u.test(id) || entry.count < 1 || entry.count !== entry.values.length) return false;
  const prefix = `/sourceReturns/${id}`;
  const equals = (pointer: string) => semantic.assertions.filter(assertion => assertion.kind === "json" && assertion.channel === "stdout"
    && assertion.pointer === pointer && assertion.operator === "equals");
  const exact = (pointer: string, value: unknown) => {
    const assertions = equals(pointer);
    return assertions.length === 1 && assertions[0]!.value === value;
  };
  if (!exact(`${prefix}/count`, entry.count) || !exact(`${prefix}/values/length`, entry.count)) return false;
  return entry.values.every((value, index) => {
    if (value.kind === "unavailable" || !exact(`${prefix}/values/${index}/kind`, value.kind)) return false;
    if (value.kind === "undefined") return true;
    const assertions = equals(`${prefix}/values/${index}/value`);
    return assertions.length === 1; // Evaluation against the fixed run checks the expected value.
  });
}
function readValues(command: CommandEvidence): SourceReturnValues {
  const value = JSON.parse(command.stdout)?.sourceReturns;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Command omitted its source-return value projection.");
  return value as SourceReturnValues;
}
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function sign(value: object, key: Uint8Array): string {
  if (key.byteLength < 32) throw new Error("Source return key must contain at least 32 bytes.");
  return createHmac("sha256", key).update("resolve-source-return-values@1\0").update(JSON.stringify(value)).digest("hex");
}
