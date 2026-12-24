import { createHash } from "node:crypto";
import type { AnyOwnedBoundaryProvenance, CommandEvidence, OwnedBoundaryProvenance, OwnedProcessBoundaryProvenance } from "../contracts.js";
import { parseAmbientWorld } from "../simulation/ambient-world.js";
import { parseInvocationPlan } from "../simulation/module-world.js";

export const OWNED_NODE_BOUNDARY_PREFIX = "resolve:node-export";
export const OWNED_PROCESS_BOUNDARY_PREFIX = "resolve:process-entrypoint";

/** Validate the immutable part of a host-issued production-boundary receipt.
 * Filesystem freshness is checked by the runtime that owns the worktree. */
export function validateOwnedBoundaryReceipt(command: CommandEvidence): AnyOwnedBoundaryProvenance {
  const provenance = command.boundaryProvenance;
  if (!provenance) throw new Error("The cited command lacks host-owned product boundary provenance; arbitrary harness output, fixture text, source grep, or echo cannot certify product behavior.");
  if (provenance.adapter === "process-entrypoint") return validateOwnedProcessBoundaryReceipt(command);
  return validateOwnedNodeBoundaryReceipt(command);
}

export function validateOwnedNodeBoundaryReceipt(command: CommandEvidence): OwnedBoundaryProvenance {
  const provenance = command.boundaryProvenance;
  if (!provenance || provenance.adapter !== "node-export") throw new Error("The cited command is not an owned Node export boundary.");
  if (provenance.schemaVersion !== 1 || provenance.adapter !== "node-export" || ![1, 2, 3, 4, 5].includes(provenance.adapterVersion)) throw new Error("The cited command has an unsupported owned-boundary receipt.");
  if (provenance.valueEncoding !== undefined && provenance.valueEncoding !== "resolve-data-observation@1") throw new Error("The cited command has an unsupported data observation encoding.");
  let observedEncoding: unknown;
  try { observedEncoding = (JSON.parse(command.stdout) as { valueEncoding?: unknown })?.valueEncoding; }
  catch { throw new Error("The cited command has an invalid data observation payload."); }
  if (observedEncoding !== provenance.valueEncoding) throw new Error("The cited command's data observation encoding is not bound to its observed bytes.");
  if (provenance.adapterVersion === 1 && (provenance.moduleMocksJson !== undefined || provenance.moduleClosure !== undefined)
    || provenance.adapterVersion === 2 && (!provenance.moduleMocksJson || provenance.moduleClosure !== undefined)
    || [3, 4].includes(provenance.adapterVersion) && (!provenance.moduleMocksJson || !provenance.moduleClosure)
    || provenance.adapterVersion === 5 && Boolean(provenance.moduleMocksJson) !== Boolean(provenance.moduleClosure)
    || provenance.adapterVersion === 4 && provenance.moduleClosure?.schemaVersion !== 2) throw new Error("The cited command's module-world version and payload disagree.");
  if (provenance.ambientJson !== undefined) {
    if (provenance.adapterVersion !== 5) throw new Error("Owned ambient state is valid only for a lifecycle scenario receipt.");
    let raw: unknown;
    try { raw = JSON.parse(provenance.ambientJson); } catch { throw new Error("The cited command's ambient-world payload is invalid."); }
    if (parseAmbientWorld(raw).canonicalJson !== provenance.ambientJson) throw new Error("The cited command's ambient-world payload is not canonical.");
  }
  if (provenance.adapterVersion === 5) {
    const calls = parseInvocationPlan(JSON.parse(provenance.argumentsJson)).plan.steps.flatMap(step => step.op === "parallel" ? step.lanes : [step]);
    const ids = [...new Set(calls.flatMap(step => step.op === "call-trpc" ? [step.contractId] : []))].sort();
    const authorities = provenance.protocolInvocations ?? [];
    if (JSON.stringify(ids) !== JSON.stringify(authorities.map(authority => authority.id).sort()) || authorities.some(({ invocation }) => invocation.kind !== "trpc-caller"
      || !["query", "mutation"].includes(invocation.operation) || !invocation.route.length || !/^[a-f0-9]{64}$/u.test(invocation.artifactSha256))) throw new Error("Scenario route invocation evidence does not cover its exact controlled calls.");
  } else if (provenance.protocolInvocations !== undefined) throw new Error("Route invocation evidence requires a v2 lifecycle scenario.");
  if (provenance.moduleClosure) {
    const { sha256, ...closureBody } = provenance.moduleClosure;
    if (!/^[a-f0-9]{64}$/u.test(sha256) || createHash("sha256").update(JSON.stringify(closureBody)).digest("hex") !== sha256) throw new Error("The cited command's transitive module closure receipt is invalid.");
  }
  const expectedArgv = [OWNED_NODE_BOUNDARY_PREFIX, provenance.boundaryPath, provenance.exportName, provenance.argumentsJson, ...(provenance.moduleMocksJson ? [provenance.moduleMocksJson] : []), ...(provenance.ambientJson ? [`ambient:${provenance.ambientJson}`] : [])];
  const unsigned = { ...provenance }; delete (unsigned as Partial<OwnedBoundaryProvenance>).receiptSha256;
  const receipt = createHash("sha256").update(JSON.stringify({ commandId: command.id, ...unsigned })).digest("hex");
  if (JSON.stringify(command.argv) !== JSON.stringify(expectedArgv) || command.cwd !== "." || command.treeBefore !== command.treeAfter || command.treeBefore !== provenance.treeDigest
    || provenance.invocationSha256 !== createHash("sha256").update(JSON.stringify(expectedArgv)).digest("hex")
    || provenance.observationSha256 !== createHash("sha256").update(command.stdout).digest("hex") || provenance.receiptSha256 !== receipt) {
    throw new Error("The cited command's owned-boundary provenance receipt does not match its invocation, observation, or code revision.");
  }
  return provenance;
}

export function validateOwnedProcessBoundaryReceipt(command: CommandEvidence): OwnedProcessBoundaryProvenance {
  const provenance = command.boundaryProvenance;
  if (!provenance || provenance.adapter !== "process-entrypoint" || provenance.schemaVersion !== 1 || ![1, 2].includes(provenance.adapterVersion) || provenance.exportName !== "$process") throw new Error("The cited command has an unsupported owned-process receipt.");
  let args: unknown;
  try { args = JSON.parse(provenance.argumentsJson); } catch { throw new Error("The cited command's owned-process arguments are invalid."); }
  if (!Array.isArray(args) || args.some((item) => typeof item !== "string" || item.includes("\0")) || !relativePath(provenance.boundaryPath)) throw new Error("The cited command's owned-process entrypoint or arguments are invalid.");
  if (provenance.adapterVersion === 1 && (provenance.boundaryPlanSealed !== undefined || provenance.boundaryPlanSha256 !== undefined) || provenance.adapterVersion === 2 && (!hex(provenance.boundaryPlanSha256 ?? "") || !validSealedPlan(provenance.boundaryPlanSealed))) throw new Error("The cited command's Boundary Fabric binding is malformed.");
  const expectedArgv = [OWNED_PROCESS_BOUNDARY_PREFIX, provenance.boundaryPath, provenance.argumentsJson, ...(provenance.boundaryPlanSha256 ? [`boundary-plan:${provenance.boundaryPlanSha256}`] : [])];
  const observation = {
    schemaVersion: 1 as const,
    exitCode: command.exitCode,
    signal: command.signal,
    stdout: command.stdout,
    stderr: command.stderr,
    stdoutTruncated: false as const,
    stderrTruncated: false as const,
  };
  const unsigned = { ...provenance }; delete (unsigned as Partial<OwnedProcessBoundaryProvenance>).receiptSha256;
  const receipt = createHash("sha256").update(JSON.stringify({ commandId: command.id, ...unsigned })).digest("hex");
  if (JSON.stringify(provenance.observation) !== JSON.stringify(observation) || JSON.stringify(command.argv) !== JSON.stringify(expectedArgv) || command.cwd !== "." || command.treeBefore !== command.treeAfter || command.treeBefore !== provenance.treeDigest
    || ![provenance.boundarySha256, provenance.invocationSha256, provenance.observationSha256, provenance.receiptSha256].every(hex)
    || provenance.invocationSha256 !== createHash("sha256").update(JSON.stringify(expectedArgv)).digest("hex")
    || provenance.observationSha256 !== createHash("sha256").update(JSON.stringify(observation)).digest("hex") || provenance.receiptSha256 !== receipt) {
    throw new Error("The cited command's owned-process provenance receipt does not match its invocation, complete observation, or code revision.");
  }
  return provenance;
}

function relativePath(value: string): boolean { return Boolean(value) && !value.startsWith("/") && !value.startsWith("./") && !value.includes("\\") && !value.split("/").some((part) => !part || part === "." || part === ".."); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function validSealedPlan(value: OwnedProcessBoundaryProvenance["boundaryPlanSealed"]): boolean {
  if (!value || value.algorithm !== "aes-256-gcm") return false;
  try { return Buffer.from(value.ivBase64, "base64").byteLength === 12 && Buffer.from(value.tagBase64, "base64").byteLength === 16 && Buffer.from(value.ciphertextBase64, "base64").byteLength > 0; } catch { return false; }
}
