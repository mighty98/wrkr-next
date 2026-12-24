import { createHash } from "node:crypto";
import type { NerveGraph } from "./nerve-graph.js";
import { issuePythonAttributeDomainCorrelation, type PythonAttributeDomainCorrelationReceiptV1 } from "./python-attribute-domain-correlation.js";
import { issueRuntimeTopologyDomainAuthority, issueRuntimeTopologyReceipt, type RuntimeTopologyClosureClaim, type RuntimeTopologyDomainAuthorityReceipt, type RuntimeTopologyReceipt } from "./runtime-topology.js";

/** The host implementation that turns an admitted, complete observer packet
 * into a bounded topology authority. It has no authority to infer domains
 * from source alone or to close a plugin registry/caller behavior. */
export const PYTHON_ATTRIBUTE_DOMAIN_ENUMERATOR_ID = "resolve-worlds-python-attribute-domain@1" as const;
export const PYTHON_ATTRIBUTE_DOMAIN_ENUMERATOR_IMPLEMENTATION_SHA256 = sha("resolve:worlds-python-attribute-domain:collector:v1");
export const PYTHON_ATTRIBUTE_DOMAIN_ENUMERATOR_CONFORMANCE_SHA256 = sha("resolve:worlds-python-attribute-domain:conformance:complete-observed-hasattr-plus-getattr:v1");

export interface PythonFiniteAttributeDomain {
  path: string;
  sourceDigest: string;
  candidates: string[];
  present: string[];
  absent: string[];
  resolutions: string[];
}

/** A retained repository-runtime node is the execution authority for this
 * capability probe.  It is intentionally smaller than CommandEvidence: this
 * closure makes no claim about a user command, boundary fabric, or effects. */
export interface PythonAttributeExecutionCoordinate {
  id: string;
  revision: string;
  attemptId: string;
}

export function issuePythonAttributeDomainClosure(input: {
  graph: NerveGraph;
  execution: PythonAttributeExecutionCoordinate;
  uncertaintyId: string;
  domain: PythonFiniteAttributeDomain;
  observationSha256: string;
  key: Uint8Array;
  issuedAt?: string;
  expiresAt?: string;
}): { authority: RuntimeTopologyDomainAuthorityReceipt; correlations: PythonAttributeDomainCorrelationReceiptV1[]; claim: RuntimeTopologyClosureClaim } {
  if (input.key.byteLength < 32 || input.graph.sourceCoordinate.revision !== input.execution.revision || !text(input.execution.id) || !text(input.execution.attemptId) || !hex(input.observationSha256)) throw new Error("Python attribute closure has no exact authenticated source, execution, or observation coordinate.");
  const uncertainty = input.graph.uncertainties.find((item) => item.id === input.uncertaintyId);
  if (!uncertainty || uncertainty.kind !== "dynamic-resource" || uncertainty.evidencePath !== input.domain.path || !validDomain(input.domain)) throw new Error("Python attribute closure does not bind one complete dynamic-resource frontier and retained execution.");
  const evidence = { path: uncertainty.evidencePath, sourceSha256: stripDigest(input.domain.sourceDigest) };
  const receipt = input.graph.fileReceipts.find((item) => item.path === uncertainty.evidencePath && item.disposition === "analyzed");
  if (!receipt || receipt.sha256 !== evidence.sourceSha256) throw new Error("Python attribute closure source bytes differ from the current frontier.");
  const reasonSha256 = sha(uncertainty.reason);
  const candidates = [...input.domain.candidates].sort();
  const controlDomainSha256 = sha(canonical(candidates));
  const domainInstanceSha256 = sha(canonical({ path: input.domain.path, sourceDigest: input.domain.sourceDigest, candidates, present: [...input.domain.present].sort(), absent: [...input.domain.absent].sort(), resolutions: [...input.domain.resolutions].sort(), observationSha256: input.observationSha256 }));
  const issuedAt = input.issuedAt ?? new Date().toISOString();
  const expiresAt = input.expiresAt ?? new Date(Date.parse(issuedAt) + 24 * 60 * 60_000).toISOString();
  const authority = issueRuntimeTopologyDomainAuthority({
    // This is the existing Resolve-owned frontier authority. Callers must
    // still supply an explicit matching trust binding before it can close.
    issuer: "resolve-owned-module-world-frontier@1", sourceKey: input.graph.sourceCoordinate.revision, graphId: input.graph.graphId,
    uncertaintyId: uncertainty.id, uncertaintyKind: "dynamic-resource", evidence, reasonSha256,
    enumerator: { id: PYTHON_ATTRIBUTE_DOMAIN_ENUMERATOR_ID, implementationSha256: PYTHON_ATTRIBUTE_DOMAIN_ENUMERATOR_IMPLEMENTATION_SHA256, conformanceSha256: PYTHON_ATTRIBUTE_DOMAIN_ENUMERATOR_CONFORMANCE_SHA256 },
    domainInstanceSha256, axes: [{ id: "python-attribute", origin: "provider-enumerator", values: candidates, evidence: [evidence], enforcementEvidenceSha256: input.observationSha256 }], unsupportedConstructs: [], openAxes: [], completeness: "complete", controlDomainSha256, expectedControlCount: candidates.length, issuedAt, expiresAt,
  }, input.key);
  const present = new Set(input.domain.present), resolved = new Set(input.domain.resolutions);
  const correlations = candidates.map((candidate) => issuePythonAttributeDomainCorrelation({ commandId: input.execution.id, attemptId: input.execution.attemptId, treeDigest: input.execution.revision, boundarySha256: evidence.sourceSha256, domainInstanceSha256, sourcePath: input.domain.path, sourceSha256: evidence.sourceSha256, candidate, present: present.has(candidate), resolved: resolved.has(candidate), observationSha256: input.observationSha256, issuedAt }, input.key));
  const branchMapSha256 = sha(canonical(correlations.map(({ candidate, present, resolved, observationSha256 }) => ({ candidate, present, resolved, observationSha256 })).sort((left, right) => left.candidate.localeCompare(right.candidate))));
  return { authority, correlations, claim: { uncertaintyId: uncertainty.id, uncertaintyKind: "dynamic-resource", criterion: "exhaustive-finite-domain", evidence, reasonSha256, domainAuthoritySha256: sha(canonical(authority)), semanticCorrelationSha256s: correlations.map((item) => sha(canonical(item))), controlDomainSha256, branchMapSha256, observedControlCount: candidates.length, expectedControlCount: candidates.length } };
}

/** Build a deliberately narrow topology receipt for an attribute capability
 * probe. This is not a host topology trace: only sealed egress and the exact
 * selected interpreter capability domain are asserted. */
export function issuePythonAttributeCapabilityTopology(input: Parameters<typeof issuePythonAttributeDomainClosure>[0] & { adapterEvidenceSha256:string; collectorSha256:string; runtimeId:string; network:"none" }): RuntimeTopologyReceipt {
  if(!hex(input.adapterEvidenceSha256)||!hex(input.collectorSha256)||!text(input.runtimeId)||input.network!=="none")throw Error('Python capability topology requires a sealed selected-interpreter execution.');
  const closure=issuePythonAttributeDomainClosure(input);
  const issuedAt=input.issuedAt??new Date().toISOString(),expiresAt=input.expiresAt??new Date(Date.parse(issuedAt)+24*60*60_000).toISOString();
  return issueRuntimeTopologyReceipt({
    issuer:'resolve-owned-module-world-frontier@1',sourceKey:input.graph.sourceCoordinate.revision,runId:`python-capability:${input.execution.attemptId}`,
    collector:{id:'resolve-worlds-python-attribute-capability@1',implementationSha256:input.collectorSha256},
    // Other host surfaces are intentionally marked unobserved. The matching
    // Nerve rule accepts this receipt only for Python capability correlations.
    scope:{fixtureSha256:input.adapterEvidenceSha256,processTreeComplete:false,filesystemObserved:false,networkObserved:false,ipcObserved:false,schedulingObserved:false,egressSealed:true},
    artifactSha256:input.adapterEvidenceSha256,entities:[],edges:[],domainAuthorities:[closure.authority],semanticCorrelations:closure.correlations,closureClaims:[closure.claim],gaps:[],issuedAt,expiresAt,
  },input.key);
}

function validDomain(value: PythonFiniteAttributeDomain): boolean {
  const candidates = [...value.candidates].sort(), present = [...value.present].sort(), absent = [...value.absent].sort(), resolutions = [...value.resolutions].sort();
  return path(value.path) && /^sha256:[a-f0-9]{64}$/iu.test(value.sourceDigest) && candidates.length >= 2 && candidates.length <= 64 && new Set(candidates).size === candidates.length && candidates.every(text)
    && new Set(present).size === present.length && new Set(absent).size === absent.length && new Set(resolutions).size === resolutions.length
    && present.every((item) => candidates.includes(item)) && absent.every((item) => candidates.includes(item)) && resolutions.every((item) => present.includes(item))
    && canonical([...present, ...absent].sort()) === canonical(candidates) && canonical(resolutions) === canonical(present);
}
function text(value: unknown): value is string { return typeof value === "string" && value.length > 0 && value.length <= 1024 && !value.includes("\0"); }
function path(value: unknown): value is string { return text(value) && !value.startsWith("/") && !value.startsWith("./") && !value.includes("\\") && !value.split("/").some((part) => !part || part === "." || part === ".."); }
function stripDigest(value: string): string { return value.slice("sha256:".length); }
function hex(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value); }
function sha(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown { if (Array.isArray(value)) return value.map(stable); if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)])); return value; }
