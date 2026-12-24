import type { CommandEvidence, ReproductionOracle, SemanticOracleAssertion } from "../contracts.js";
import { cleanEvidencePath } from "./path.js";

export function evaluateOracle(command: CommandEvidence, oracle: ReproductionOracle): boolean {
  if (oracle.semantic) return oracle.semantic.assertions.every((assertion) => evaluateAssertion(command, assertion));
  return (oracle.exitCode === undefined || command.exitCode === oracle.exitCode)
    && (oracle.stdoutContains === undefined || command.stdout.includes(oracle.stdoutContains))
    && (oracle.stderrContains === undefined || command.stderr.includes(oracle.stderrContains))
    && (oracle.combinedContains === undefined || `${command.stdout}\n${command.stderr}`.includes(oracle.combinedContains));
}

export function validateSemanticOracle(oracle: ReproductionOracle, readPaths: Set<string>): void {
  const semantic = oracle.semantic;
  if (!semantic || semantic.schemaVersion !== 1) throw new Error("New reproduction evidence requires a typed semantic oracle.");
  if (!semantic.contract.statement.trim() || !semantic.contract.evidencePaths.length) throw new Error("Semantic oracle lacks a source-grounded product contract.");
  const unread = semantic.contract.evidencePaths.filter((path) => !readPaths.has(clean(path)));
  if (unread.length) throw new Error(`Semantic oracle cites unread contract evidence: ${unread.join(", ")}`);
  if (semantic.assertions.length < 2) throw new Error("Semantic oracle needs at least two independent host-evaluated assertions.");
  if (!semantic.assertions.some(({ kind }) => kind !== "process")) throw new Error("Process status alone cannot certify a product symptom; add text or structured-state evidence.");
  for (const assertion of semantic.assertions) if (assertion.kind === "text" && assertion.operator === "matches") {
    if (assertion.value.length > 500) throw new Error("Semantic oracle regex is too large.");
    try { new RegExp(assertion.value, "u"); } catch { throw new Error("Semantic oracle contains an invalid regex."); }
  }
}

function evaluateAssertion(command: CommandEvidence, assertion: SemanticOracleAssertion): boolean {
  if (assertion.kind === "process") return assertion.field === "exitCode" ? command.exitCode === assertion.value : command.signal === assertion.value;
  const body = assertion.channel === "stdout" ? command.stdout : assertion.channel === "stderr" ? command.stderr : `${command.stdout}\n${command.stderr}`;
  if (assertion.kind === "text") return assertion.operator === "contains" ? body.includes(assertion.value) : assertion.operator === "equals" ? body === assertion.value : new RegExp(assertion.value, "u").test(body);
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch { return false; }
  const value = jsonPointer(parsed, assertion.pointer);
  return assertion.operator === "exists" ? value.found === assertion.value : value.found && deepEqual(value.value, assertion.value);
}

function jsonPointer(value: unknown, pointer: string): { found: boolean; value?: unknown } {
  if (pointer === "") return { found: true, value };
  if (!pointer.startsWith("/")) return { found: false };
  let current = value;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replace(/~1/gu, "/").replace(/~0/gu, "~");
    if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, key)) return { found: false };
    current = (current as Record<string, unknown>)[key];
  }
  return { found: true, value: current };
}

const clean = cleanEvidencePath;
function deepEqual(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b); }
