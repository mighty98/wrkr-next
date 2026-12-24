import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { CausalSessionV1 } from "./causal-session.js";
import { verifyExecutionWorldRunReceipt, type ExecutionWorldRunReceipt } from "./execution-world-provider.js";

/**
 * Host authentication for causal observations collected outside the target's
 * descriptor table. A product process may emit useful diagnostics on FD3, but
 * only this receipt identifies bytes that came from the host-owned collector.
 */
export interface HostCausalProbeIdentityV1 {
  schemaVersion: 1;
  issuer: "resolve-host-causal-probe@1";
  channel: "host-private-execution-observation";
  probeId: string;
  executionWorldSha256: string;
  attemptId: string;
  providerId: string;
  processIdentity: string;
  collectorId: string;
  collectorImplementationSha256: string;
  collectorConformanceSha256: string;
  collectorRawSha256: string;
  sourceCoordinate: CausalSessionV1["sourceCoordinate"];
  nonce: string;
  issuedAt: string;
  hmacSha256: string;
}

export function issueHostCausalProbeIdentity(world: ExecutionWorldRunReceipt, key: Uint8Array, sourceCoordinate: CausalSessionV1["sourceCoordinate"], issuedAt = new Date().toISOString()): HostCausalProbeIdentityV1 {
  requireKey(key);
  const executionWorldSha256 = verifyExecutionWorldRunReceipt(world, key), observation = world.accessObservation;
  if (!observation || world.selection.observation !== "complete" || !observation.attachedBeforeExec || !observation.stoppedAfterTreeQuiescence || observation.lostEvents !== 0 || observation.unsupportedEvents.length) throw new Error("A host causal probe requires a complete, quiescent host-owned execution observation.");
  validateCoordinate(sourceCoordinate);
  const body = {
    schemaVersion: 1 as const, issuer: "resolve-host-causal-probe@1" as const, channel: "host-private-execution-observation" as const,
    executionWorldSha256, attemptId: world.attemptId, providerId: world.selection.selection.selected.id,
    processIdentity: world.execution.processIdentity, collectorId: observation.collector.id,
    collectorImplementationSha256: observation.collector.implementationSha256, collectorConformanceSha256: observation.collector.conformanceSha256,
    collectorRawSha256: observation.rawSha256, sourceCoordinate: structuredClone(sourceCoordinate), nonce: randomUUID(), issuedAt,
  };
  const probeId = `HOST-PROBE-${sha(canonical(body)).toUpperCase()}`, unsigned = { ...body, probeId };
  return { ...unsigned, hmacSha256: sign(unsigned, key) };
}

export function verifyHostCausalProbeIdentity(identity: HostCausalProbeIdentityV1, world: ExecutionWorldRunReceipt, key: Uint8Array, sourceCoordinate: CausalSessionV1["sourceCoordinate"]): string {
  requireKey(key); validateCoordinate(sourceCoordinate);
  const executionWorldSha256 = verifyExecutionWorldRunReceipt(world, key), observation = world.accessObservation;
  if (!observation || world.selection.observation !== "complete") throw new Error("Host causal probe has no complete execution observation.");
  const { hmacSha256, probeId, ...body } = identity;
  if (identity.schemaVersion !== 1 || identity.issuer !== "resolve-host-causal-probe@1" || identity.channel !== "host-private-execution-observation" || !hex(hmacSha256) || !Number.isFinite(Date.parse(identity.issuedAt)) || probeId !== `HOST-PROBE-${sha(canonical(body)).toUpperCase()}` || !safeEqual(hmacSha256, sign({ ...body, probeId }, key))) throw new Error("Host causal probe identity is malformed or unauthenticated.");
  const expected = {
    executionWorldSha256, attemptId: world.attemptId, providerId: world.selection.selection.selected.id,
    processIdentity: world.execution.processIdentity, collectorId: observation.collector.id,
    collectorImplementationSha256: observation.collector.implementationSha256, collectorConformanceSha256: observation.collector.conformanceSha256,
    collectorRawSha256: observation.rawSha256, sourceCoordinate,
  };
  const actual = { executionWorldSha256: identity.executionWorldSha256, attemptId: identity.attemptId, providerId: identity.providerId, processIdentity: identity.processIdentity, collectorId: identity.collectorId, collectorImplementationSha256: identity.collectorImplementationSha256, collectorConformanceSha256: identity.collectorConformanceSha256, collectorRawSha256: identity.collectorRawSha256, sourceCoordinate: identity.sourceCoordinate };
  if (canonical(actual) !== canonical(expected)) throw new Error("Host causal probe identity belongs to a different world, process, collector, or source coordinate.");
  return sha(canonical(identity));
}

export function hostCausalProbeEvidence(world: ExecutionWorldRunReceipt, identity: HostCausalProbeIdentityV1): string {
  return canonical({ identity, execution: world.execution, accessObservation: world.accessObservation });
}

function validateCoordinate(value: CausalSessionV1["sourceCoordinate"]): void { if (!value.revision.trim() || ![value.inventorySha256, value.analyzerSetSha256].every(hex)) throw new Error("Host causal probe source coordinate is invalid."); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Host causal probe key must contain at least 32 bytes."); }
function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:host-causal-probe:v1\0").update(canonical(value)).digest("hex"); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([name, item]) => [name, stable(item)])); return value; }
