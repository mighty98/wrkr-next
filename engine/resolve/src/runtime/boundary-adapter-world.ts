import { createHmac } from "node:crypto";
import {
  validateBoundaryAdapterContract,
  verifyBoundaryAdapterRunReceipt,
  type BoundaryAdapterControlsV1,
  type BoundaryAdapterManifestV1,
  type BoundaryAdapterRunReceiptV1,
  type BoundarySemanticPlanV1,
} from "./boundary-adapter-registry.js";

/** Host-facing request for one executable protocol adapter. Environment names
 * expose only the loopback endpoint; the plan, state, key and receipt remain
 * in the world provider's private namespace. */
export interface ExecutionBoundaryAdapterRequestV1 {
  plan: BoundarySemanticPlanV1;
  manifest: BoundaryAdapterManifestV1;
  controls: BoundaryAdapterControlsV1;
  clientEnvironment: string[];
}

export interface ExecutionBoundaryAdapterObservationV1 {
  receipt: BoundaryAdapterRunReceiptV1;
  receiptSha256: string;
  frontendImplementationSha256: string;
  initialStateOwnerSha256: string;
}

export function validateExecutionBoundaryAdapterRequest(value: ExecutionBoundaryAdapterRequestV1, now = new Date()): void {
  if (!value || new Set(value.clientEnvironment).size !== value.clientEnvironment.length || value.clientEnvironment.some((name) => !/^[A-Z][A-Z0-9_]{0,127}$/u.test(name) || name.startsWith("RESOLVE_"))) throw new Error("Execution Boundary Adapter endpoint environment is invalid or reserved.");
  validateBoundaryAdapterContract(value.plan, value.manifest, value.controls, now);
}

/** Per-attempt derivation keeps a compromised receipt key scoped to one fresh
 * process and distinct from the legacy HTTP Boundary Fabric domain. */
export function deriveExecutionBoundaryAdapterKey(hostKey: Uint8Array, attemptId: string): Buffer {
  if (hostKey.byteLength < 32 || !attemptId.trim()) throw new Error("Execution Boundary Adapter key coordinate is invalid.");
  return createHmac("sha256", hostKey).update("resolve:boundary-adapter-run-key:v1\0").update(attemptId).digest();
}

export function verifyExecutionBoundaryAdapterObservation(input: {
  request: ExecutionBoundaryAdapterRequestV1;
  observation: ExecutionBoundaryAdapterObservationV1;
  runKey: Uint8Array;
  expectedRunId: string;
  expectedConnectionId: string;
}): string {
  validateExecutionBoundaryAdapterRequest(input.request, new Date(input.observation.receipt.issuedAt));
  const { observation, request } = input;
  if (observation.receipt.runId !== input.expectedRunId || observation.receipt.connectionId !== input.expectedConnectionId) throw new Error("Execution Boundary Adapter receipt belongs to another run or connection.");
  if (observation.frontendImplementationSha256 !== request.manifest.implementationSha256 || observation.receipt.adapter.implementationSha256 !== observation.frontendImplementationSha256) throw new Error("Execution Boundary Adapter frontend drifted from its measured manifest.");
  const receiptSha256 = verifyBoundaryAdapterRunReceipt(observation.receipt, request.plan, request.manifest, request.controls, input.runKey);
  if (receiptSha256 !== observation.receiptSha256) throw new Error("Execution Boundary Adapter receipt digest changed after host verification.");
  return receiptSha256;
}
