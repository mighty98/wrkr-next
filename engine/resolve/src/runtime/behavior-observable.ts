import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FrozenOracleReceipt } from "../evidence/oracle-receipt.js";
import {
  BEHAVIOR_DELTA_DIMENSIONS,
  type BehaviorEntity,
  type BehaviorEvidence,
  type BehaviorGraph,
  type BehaviorRule,
} from "./behavior-graph.js";

export const BEHAVIOR_OBSERVABLE_ADAPTER_ID = "resolve-behavior-observable@1";
export const BEHAVIOR_OBSERVABLE_ADAPTER_SHA256 = createHash("sha256").update(readFileSync(fileURLToPath(import.meta.url))).digest("hex");

export interface AttachBehaviorObservableInput {
  graph: BehaviorGraph;
  oracleReceipt: FrozenOracleReceipt;
  verifyOracleReceipt: (receipt: FrozenOracleReceipt) => FrozenOracleReceipt;
}

/** Attach one frozen product contract to the exact return/error port of an
 * analyzed export. The overlay adds no inferred flow: it only makes an already
 * source-proven port product-observable. */
export function attachBehaviorObservable(input: AttachBehaviorObservableInput): BehaviorGraph {
  const receipt = input.verifyOracleReceipt(input.oracleReceipt);
  if (receipt.sourceKey !== input.graph.sourceKey) throw new Error("Behavior observable oracle belongs to another source universe.");
  const path = cleanPath(receipt.boundary.boundaryPath), exportName = receipt.boundary.exportName, statement = receipt.semanticOracle.contract.statement.trim();
  const dimensions = [...BEHAVIOR_DELTA_DIMENSIONS];
  const ports = (["return", "error"] as const).map((portKind) => {
    const candidates = input.graph.entities.filter((entity) => entity.kind === portKind && entity.name === `${exportName}.${portKind}` && entity.evidence.some(({ path: evidencePath }) => cleanPath(evidencePath) === path));
    if (candidates.length !== 1) throw new Error(`Behavior observable could not resolve exactly one ${portKind} port for '${exportName}' in '${path}'.`);
    return candidates[0]!;
  });
  const ownerIds = ports.map((port) => port.id.slice(port.kind.length + 1));
  if (new Set(ownerIds).size !== 1) throw new Error("Behavior observable return/error ports do not share one exact owner.");
  const ownerSymbolId = ownerIds[0]!;
  if (input.graph.entities.find(({ id, kind }) => id === ownerSymbolId && kind === "symbol") === undefined) throw new Error("Behavior observable port has no exact owning symbol.");
  const evidenceByPath = new Map<string, BehaviorEvidence>();
  for (const entity of input.graph.entities) for (const item of entity.evidence) evidenceByPath.set(cleanPath(item.path), item);
  const contractPaths = [...new Set(receipt.semanticOracle.contract.evidencePaths.map(cleanPath))].sort();
  if (!contractPaths.length) throw new Error("Behavior observable contract lacks source-grounded evidence paths.");
  const evidence = contractPaths.map((contractPath) => {
    const source = evidenceByPath.get(contractPath);
    if (!source) throw new Error(`Behavior observable contract cites source outside the analyzed graph: '${contractPath}'.`);
    return { path: contractPath, sourceSha256: source.sourceSha256, analyzerId: BEHAVIOR_OBSERVABLE_ADAPTER_ID, analyzerSha256: BEHAVIOR_OBSERVABLE_ADAPTER_SHA256 };
  });
  const frozenOracle = { ...receipt.semanticOracle, contract: { statement, evidencePaths: contractPaths } }, oracleSha256 = sha256(canonical(frozenOracle));
  const contractId = `contract:${oracleSha256}`;
  const observableId = `observable:${sha256(canonical({ sourceKey: input.graph.sourceKey, portIds: ports.map(({ id }) => id), contractId, observationReceiptSha256: receipt.boundary.receiptSha256 })).slice(0, 24)}`;
  const rules: BehaviorRule[] = ports.map((port) => ({
    id: `rule:observable:${sha256(canonical({ ownerSymbolId, portId: port.id, observableId, dimensions })).slice(0, 24)}`,
    ownerSymbolId, transfers: [{ from: port.id, to: observableId, dimensions, selectorMap: "identity" }],
    guard: "unknown", branch: port.kind === "return" ? "success" : "error", schedule: { kind: "sync" },
    transactionId: null, idempotencySelectors: null, certainty: "exact", evidence,
  }));
  if (input.graph.entities.some(({ id }) => id === observableId) || rules.some(({ id }) => input.graph.rules.some((rule) => rule.id === id))) throw new Error("Behavior observable is already attached.");
  const observable: BehaviorEntity = {
    id: observableId, kind: "observable", name: statement, authority: null, contractId,
    selectorSpace: [], identityDimensions: [], lifetime: "expression", evidence,
    observableBinding: { kind: "owned-node-export", boundaryPath: path, exportName, oracleSha256, observationReceiptSha256: receipt.boundary.receiptSha256 },
  };
  return {
    ...input.graph,
    entities: [...input.graph.entities, observable].sort(byId),
    rules: [...input.graph.rules, ...rules].sort(byId),
  };
}

function cleanPath(path: string): string {
  const clean = path.replace(/\\/gu, "/").replace(/^\.\//u, "");
  if (!clean || clean.startsWith("/") || clean.split("/").includes("..")) throw new Error("Behavior observable path is unsafe.");
  return clean;
}
function byId<T extends { id: string }>(left: T, right: T): number { return left.id.localeCompare(right.id); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)]));
  return value;
}
