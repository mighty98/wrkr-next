import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { CommandEvidence } from "../contracts.js";
import type { NodeDebuggerObservation } from "../runtime/node-debugger-observer.js";
import { verifyNodeExecutionIsolationReceipt } from "./execution-isolation.js";
import type { mapDebuggerReturns } from "./debugger-source-mapping.js";
import { validateInspectorReturnData } from "./inspector-return-data.js";

export interface NodeDebuggerObservationReceipt {
  schemaVersion: 1;
  issuer: "resolve-node-debugger-observation@1";
  commandId: string;
  treeDigest: string;
  boundaryReceiptSha256: string;
  isolationReceiptSha256: string;
  supportBundleSha256: string;
  sourceTransformSha256: string | null;
  observation: NodeDebuggerObservation;
  sourceMapping?: ReturnType<typeof mapDebuggerReturns> & { claim: "source-coordinate-translation-only" };
  hmacSha256: string;
}

/** Sign only the host-collected, separate-UID observation after the command
 * has its real isolation receipt. This authenticates observations, not a
 * correctness oracle, graph target, or negative coverage conclusion. */
export function issueNodeDebuggerObservationReceipt(command: CommandEvidence, observation: NodeDebuggerObservation, key: Uint8Array, sourceMapping?: NodeDebuggerObservationReceipt["sourceMapping"]): NodeDebuggerObservationReceipt {
  const isolation = verifyNodeExecutionIsolationReceipt(command, key);
  if (!command.executionIsolation || command.treeBefore !== command.treeAfter || observation.exitCode !== 0
    || observation.collector !== "external-node-inspector@1" || observation.claim !== "invocation-window-callable-counts"
    || observation.processIsolation?.collectorUid !== 0 || !observation.processIsolation.targetUid || !observation.processIsolation.targetGid
    || observation.processIsolation.targetEffectiveCapabilities !== "0" || observation.processIsolation.noNewPrivileges !== true) throw new Error("Debugger observation requires an unchanged, protected owned execution.");
  const body = { schemaVersion: 1 as const, issuer: "resolve-node-debugger-observation@1" as const,
    commandId: command.id, treeDigest: command.treeBefore, boundaryReceiptSha256: command.boundaryProvenance!.receiptSha256,
    isolationReceiptSha256: isolation.isolationReceiptSha256, supportBundleSha256: command.executionIsolation.supportBundleSha256,
    sourceTransformSha256: command.sourceTransform?.sha256 ?? null, observation, ...(sourceMapping ? { sourceMapping } : {}) };
  return { ...body, hmacSha256: sign(body, key) };
}

export function verifyNodeDebuggerObservationReceipt(command: CommandEvidence, receipt: NodeDebuggerObservationReceipt, key: Uint8Array): NodeDebuggerObservationReceipt {
  const isolation = verifyNodeExecutionIsolationReceipt(command, key);
  const { hmacSha256, ...body } = receipt;
  if (!/^[a-f0-9]{64}$/u.test(hmacSha256) || !timingSafeEqual(Buffer.from(hmacSha256, "hex"), Buffer.from(sign(body, key), "hex"))) throw new Error("Debugger observation failed host authentication.");
  if (receipt.schemaVersion !== 1 || receipt.issuer !== "resolve-node-debugger-observation@1" || receipt.commandId !== command.id
    || receipt.treeDigest !== command.treeBefore || command.treeBefore !== command.treeAfter
    || receipt.boundaryReceiptSha256 !== command.boundaryProvenance?.receiptSha256
    || receipt.isolationReceiptSha256 !== isolation.isolationReceiptSha256 || receipt.supportBundleSha256 !== command.executionIsolation?.supportBundleSha256
    || receipt.sourceTransformSha256 !== (command.sourceTransform?.sha256 ?? null)
    || command.sourceObservation?.sha256 !== hash(JSON.stringify(receipt, null, 2))) throw new Error("Debugger observation belongs to another command, source, transform or execution bundle.");
  const rebuilt = issueNodeDebuggerObservationReceipt(command, receipt.observation, key, receipt.sourceMapping);
  if (JSON.stringify(rebuilt) !== JSON.stringify(receipt)) throw new Error("Debugger observation coordinates are inconsistent.");
  for (const script of receipt.observation.scripts) {
    if (!/^[a-f0-9]{64}$/u.test(script.sha256) || !Number.isSafeInteger(script.sourceLength) || script.sourceLength < 0) throw new Error("Debugger observed source has an invalid frozen digest or extent.");
    for (const fn of script.functions) for (const range of fn.ranges) {
      if (![range.startOffset, range.endOffset, range.count].every(value => Number.isSafeInteger(value) && value >= 0)
        || range.endOffset < range.startOffset || range.endOffset > script.sourceLength) throw new Error("Debugger callable range is outside its observed script.");
    }
  }
  const returns = receipt.observation.returnObservation;
  if (returns) {
    if (returns.claim !== "return-breakpoint-values" || returns.scopePaths.length > 64 || new Set(returns.scopePaths).size !== returns.scopePaths.length
      || returns.records.length > 2_000) throw new Error("Debugger return observation has an invalid scope or event bound.");
    let returnDataBytes = 0;
    for (const item of returns.records) {
      returnDataBytes += Buffer.byteLength(JSON.stringify(item.value));
      if (item.boundarySettlement) returnDataBytes += Buffer.byteLength(JSON.stringify(item.boundarySettlement));
      if (returnDataBytes > 2_000_000) throw new Error("Debugger return observations exceed the aggregate data limit.");
      const source = receipt.observation.scripts.find(script => script.path === item.path);
      if (!returns.scopePaths.includes(item.path) || !source || source.sha256 !== item.sourceSha256) throw new Error("Debugger return observation does not match its frozen source.");
      for (const location of [item.location, ...(item.functionLocation ? [item.functionLocation] : [])])
        if (![location.lineNumber, location.columnNumber].every(value => Number.isSafeInteger(value) && value >= 0 && value <= source.sourceLength)) throw new Error("Debugger return location is outside the observed source extent.");
      if (item.value.kind === "primitive") {
        const value = item.value.value;
        if (!(value === null || typeof value === "string" && value.length <= 65_536 || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value))) throw new Error("Debugger return value is not a supported primitive.");
      } else if (item.value.kind === "own-data" || item.value.kind === "fulfilled-promise") {
        validateInspectorReturnData(item.value.value, false);
      } else if (item.value.kind === "typed-own-data" || item.value.kind === "fulfilled-promise-typed") {
        validateInspectorReturnData(item.value.value, true);
      } else if (item.value.kind !== "undefined" && !(item.value.kind === "unavailable" && typeof item.value.type === "string")) throw new Error("Debugger return value omitted its observation limit.");
      // Settlement is a distinct invocation-end observation. It must never
      // replace the value captured at the exact return breakpoint above.
      if (item.boundarySettlement) {
        const settlement = item.boundarySettlement;
        if (settlement.claim !== "returned-promise-at-invocation-end"
          || !["pending", "fulfilled", "rejected", "unavailable"].includes(settlement.state)
          || settlement.reason !== undefined && typeof settlement.reason !== "string") throw new Error("Debugger promise settlement has an invalid observation boundary.");
        if (Object.hasOwn(settlement, "value")) {
          if (settlement.state !== "fulfilled" && settlement.state !== "rejected") throw new Error("Unsettled debugger promise cannot carry settled data.");
          validateInspectorReturnData(settlement.value, false);
        }
      }
    }
  }
  const mapping = receipt.sourceMapping;
  if (mapping) {
    if (mapping.claim !== "source-coordinate-translation-only" || !returns) throw new Error("Source return mapping requires explicit observed returns.");
    const indices = [...mapping.mapped, ...mapping.gaps].map(item => item.observationIndex).sort((a, b) => a - b);
    if (JSON.stringify(indices) !== JSON.stringify(returns.records.map((_, index) => index))) throw new Error("Source return mapping omitted or duplicated a return/gap.");
    for (const item of mapping.mapped) {
      const raw = returns.records[item.observationIndex]!;
      // Current public mapping scope is the actual boundary source only.
      // Cross-file mappings require their own frozen source-authority inputs.
      if (item.path !== command.boundaryProvenance?.boundaryPath || item.sourceSha256 !== command.boundaryProvenance.boundarySha256
        || item.path !== raw.path || item.emittedSha256 !== raw.sourceSha256 || JSON.stringify(item.value) !== JSON.stringify(raw.value)
        || !item.symbol || !item.callable.syntaxPath.every(index => Number.isSafeInteger(index) && index >= 0)
        || ![item.callable.startOffset, item.callable.endOffset, item.callable.startLine, item.callable.endLine].every(value => Number.isSafeInteger(value) && value >= 0)
        || !Number.isSafeInteger(item.callable.startColumn) || item.callable.startColumn < 1
        || item.callable.startLine < 1 || item.callable.endOffset <= item.callable.startOffset || item.callable.endLine < item.callable.startLine) throw new Error("Source return mapping does not belong to the exact boundary observation.");
    }
  }
  return receipt;
}

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function sign(value: object, key: Uint8Array): string {
  if (key.byteLength < 32) throw new Error("Debugger proof key must have at least 32 bytes.");
  return createHmac("sha256", key).update("resolve:node-debugger-observation:v1\0").update(JSON.stringify(value)).digest("hex");
}
