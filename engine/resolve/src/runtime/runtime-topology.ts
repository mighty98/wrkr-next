import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { NerveEdgeKind, NerveNodeKind } from "./nerve-graph.js";
import { verifyAsyncModuleBoundaryCorrelation, type AsyncModuleBoundaryCorrelationReceiptV1 } from "./async-module-boundary.js";
import { verifyPythonAttributeDomainCorrelation, type PythonAttributeDomainCorrelationReceiptV1 } from "./python-attribute-domain-correlation.js";

export type RuntimeSemanticCorrelationReceiptV1 = AsyncModuleBoundaryCorrelationReceiptV1 | PythonAttributeDomainCorrelationReceiptV1;

export interface RuntimeSourceEvidence {
  path: string;
  sourceSha256: string;
  symbol?: string;
  line?: number;
}

export interface RuntimeTopologyEntity {
  id: string;
  kind: NerveNodeKind;
  name: string;
  owner: string | null;
  authority: string | null;
  sourceEvidence: RuntimeSourceEvidence[];
}

export interface RuntimeTopologyEdge {
  id: string;
  kind: NerveEdgeKind;
  from: string;
  to: string;
  eventIds: string[];
  sourceEvidence: RuntimeSourceEvidence[];
}

/** Independent finite-domain authority. A topology collector cannot create
 * closure merely by placing an opaque digest in its own receipt. */
export interface RuntimeTopologyDomainAuthorityReceipt {
  schemaVersion: 1;
  issuer: string;
  sourceKey: string;
  graphId: string;
  uncertaintyId: string;
  uncertaintyKind: "dynamic-resource" | "unresolved-import" | "analysis-incomplete";
  evidence: RuntimeSourceEvidence;
  reasonSha256: string;
  enumerator: { id: string; implementationSha256: string; conformanceSha256: string };
  /** Source/boundary-specific result from the conformant enumerator binary. */
  domainInstanceSha256: string;
  axes: Array<{ id: string; origin: "runtime-schema" | "closed-type-system" | "provider-enumerator"; values: string[]; evidence: RuntimeSourceEvidence[]; enforcementEvidenceSha256: string }>;
  unsupportedConstructs: Array<{ kind: string; path: string; reason: string }>;
  openAxes: Array<{ id: string; reason: string }>;
  completeness: "complete" | "open";
  controlDomainSha256: string;
  expectedControlCount: number;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  hmacSha256: string;
}

export interface RuntimeTopologyDomainAuthorityTrust {
  key: Uint8Array;
  trustedIssuers: ReadonlySet<string>;
  conformantEnumerators: ReadonlyMap<string, { implementationSha256: string; conformanceSha256: string }>;
}

/**
 * A normal runtime trace proves that a path exists; it cannot prove that an
 * unobserved path does not exist.  A closure claim is deliberately stronger:
 * the host must have enumerated a finite control domain and bound its complete
 * branch map to the exact static uncertainty and source bytes.  This lets a
 * MicroWorld/property harness close one dynamic frontier without granting a
 * trace authority over unrelated gaps.
 */
interface RuntimeTopologyClosureBase {
  uncertaintyId: string;
  evidence: RuntimeSourceEvidence;
  reasonSha256: string;
}
export type RuntimeTopologyClosureClaim = RuntimeTopologyClosureBase & ({
  uncertaintyKind: "dynamic-resource" | "unresolved-import" | "analysis-incomplete";
  criterion: "exhaustive-finite-domain";
  /** Digest of the authenticated host enumerator receipt which established
   * the exact finite axes. Model-authored fixture domains are never authority. */
  domainAuthoritySha256: string;
  semanticCorrelationSha256s: string[];
  controlDomainSha256: string;
  branchMapSha256: string;
  observedControlCount: number;
  expectedControlCount: number;
} | {
  uncertaintyKind: "resource-authority";
  /** Legacy envelope name: this records an observed identity, not static
   * closure. Source-wide identity requires a host topology binding. */
  criterion: "observed-resource-authority";
  runtimeEntityId: string;
});

export interface RuntimeTopologyReceipt {
  schemaVersion: 1;
  issuer: string;
  sourceKey: string;
  runId: string;
  collector: { id: string; implementationSha256: string };
  scope: {
    fixtureSha256: string;
    processTreeComplete: boolean;
    filesystemObserved: boolean;
    networkObserved: boolean;
    ipcObserved: boolean;
    schedulingObserved: boolean;
    egressSealed: boolean;
  };
  artifactSha256: string;
  entities: RuntimeTopologyEntity[];
  edges: RuntimeTopologyEdge[];
  domainAuthorities?: RuntimeTopologyDomainAuthorityReceipt[];
  semanticCorrelations?: RuntimeSemanticCorrelationReceiptV1[];
  closureClaims?: RuntimeTopologyClosureClaim[];
  gaps: Array<{ kind: "unmapped-runtime-entity" | "collector-loss" | "encrypted-protocol" | "unsupported-os-event"; reason: string; eventIds: string[] }>;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  hmacSha256: string;
}

export type RuntimeTopologyReceiptInput = Omit<RuntimeTopologyReceipt, "schemaVersion" | "nonce" | "issuedAt" | "hmacSha256"> & { issuedAt?: string };

/** Sign normalized collector output; raw trace bytes remain bound by artifactSha256. */
export function issueRuntimeTopologyReceipt(input: RuntimeTopologyReceiptInput, key: Uint8Array): RuntimeTopologyReceipt {
  requireKey(key);
  const unsigned = {
    schemaVersion: 1 as const,
    issuer: input.issuer,
    sourceKey: input.sourceKey,
    runId: input.runId,
    collector: input.collector,
    scope: input.scope,
    artifactSha256: input.artifactSha256,
    entities: [...input.entities].sort((left, right) => left.id.localeCompare(right.id)).map(normalizeEntity),
    edges: [...input.edges].sort((left, right) => left.id.localeCompare(right.id)).map(normalizeEdge),
    ...(input.domainAuthorities?.length ? { domainAuthorities: [...input.domainAuthorities].sort((left, right) => `${left.issuer}:${left.uncertaintyId}`.localeCompare(`${right.issuer}:${right.uncertaintyId}`)) } : {}),
    ...(input.semanticCorrelations?.length ? { semanticCorrelations: [...input.semanticCorrelations].sort((left, right) => semanticCorrelationKey(left).localeCompare(semanticCorrelationKey(right))) } : {}),
    ...(input.closureClaims?.length ? { closureClaims: [...input.closureClaims].sort((left, right) => left.uncertaintyId.localeCompare(right.uncertaintyId)).map(normalizeClosureClaim) } : {}),
    gaps: [...input.gaps].sort((left, right) => `${left.kind}:${left.reason}`.localeCompare(`${right.kind}:${right.reason}`)).map((gap) => ({ ...gap, eventIds: unique(gap.eventIds) })),
    nonce: randomUUID(),
    issuedAt: input.issuedAt ?? new Date().toISOString(),
    expiresAt: input.expiresAt,
  };
  validate(unsigned);
  return { ...unsigned, hmacSha256: sign(unsigned, key) };
}

export function verifyRuntimeTopologyReceipt(receipt: RuntimeTopologyReceipt, input: { sourceKey: string; key: Uint8Array; trustedIssuers: ReadonlySet<string>; domainAuthorityTrust?: readonly RuntimeTopologyDomainAuthorityTrust[]; now?: Date }): string {
  requireKey(input.key); validate(receipt);
  if (!input.trustedIssuers.has(receipt.issuer) || receipt.sourceKey !== input.sourceKey || Date.parse(receipt.expiresAt) <= (input.now ?? new Date()).getTime()) throw new Error("Runtime topology receipt is untrusted, stale, or belongs to another source universe.");
  const { hmacSha256, ...unsigned } = receipt;
  if (!safeEqual(hmacSha256, sign(unsigned, input.key))) throw new Error("Runtime topology receipt failed host authentication.");
  verifyNestedDomainAuthorities(receipt, input.domainAuthorityTrust ?? [], input.now ?? new Date());
  verifySemanticCorrelations(receipt, input.key);
  return sha256(canonical(receipt));
}

export type RuntimeTopologyDomainAuthorityInput = Omit<RuntimeTopologyDomainAuthorityReceipt, "schemaVersion" | "nonce" | "issuedAt" | "hmacSha256"> & { issuedAt?: string };

export function issueRuntimeTopologyDomainAuthority(input: RuntimeTopologyDomainAuthorityInput, key: Uint8Array): RuntimeTopologyDomainAuthorityReceipt {
  requireKey(key);
  const unsigned = normalizeDomainAuthority({ ...input, schemaVersion: 1 as const, nonce: randomUUID(), issuedAt: input.issuedAt ?? new Date().toISOString() });
  validateDomainAuthority(unsigned);
  return { ...unsigned, hmacSha256: signDomainAuthority(unsigned, key) };
}

export function verifyRuntimeTopologyDomainAuthority(receipt: RuntimeTopologyDomainAuthorityReceipt, expected: { sourceKey: string; graphId?: string; uncertaintyId?: string }, trust: RuntimeTopologyDomainAuthorityTrust, now = new Date()): string {
  requireKey(trust.key); validateDomainAuthority(receipt);
  const conformant = trust.conformantEnumerators.get(receipt.enumerator.id);
  if (!trust.trustedIssuers.has(receipt.issuer) || receipt.sourceKey !== expected.sourceKey
    || expected.graphId !== undefined && receipt.graphId !== expected.graphId || expected.uncertaintyId !== undefined && receipt.uncertaintyId !== expected.uncertaintyId
    || !conformant || conformant.implementationSha256 !== receipt.enumerator.implementationSha256 || conformant.conformanceSha256 !== receipt.enumerator.conformanceSha256
    || Date.parse(receipt.issuedAt) > now.getTime() + 5 * 60_000 || Date.parse(receipt.expiresAt) <= now.getTime()) throw new Error("Runtime topology domain authority is untrusted, stale, unconformed, or belongs to another source graph/boundary.");
  const { hmacSha256, ...unsigned } = receipt;
  if (!safeEqual(hmacSha256, signDomainAuthority(unsigned, trust.key))) throw new Error("Runtime topology domain authority failed independent host authentication.");
  return sha256(canonical(receipt));
}

function normalizeEntity(value: RuntimeTopologyEntity): RuntimeTopologyEntity {
  return { ...value, sourceEvidence: normalizeEvidence(value.sourceEvidence) };
}
function normalizeEdge(value: RuntimeTopologyEdge): RuntimeTopologyEdge {
  return { ...value, eventIds: unique(value.eventIds), sourceEvidence: normalizeEvidence(value.sourceEvidence) };
}
function normalizeDomainAuthority<T extends Omit<RuntimeTopologyDomainAuthorityReceipt, "hmacSha256"> | RuntimeTopologyDomainAuthorityReceipt>(value: T): T {
  return { ...value, axes: [...value.axes].sort((left, right) => left.id.localeCompare(right.id)).map((axis) => ({ ...axis, values: unique(axis.values), evidence: normalizeEvidence(axis.evidence) })), unsupportedConstructs: [...value.unsupportedConstructs].sort((left, right) => `${left.path}:${left.kind}:${left.reason}`.localeCompare(`${right.path}:${right.kind}:${right.reason}`)), openAxes: [...value.openAxes].sort((left, right) => left.id.localeCompare(right.id)) };
}
function normalizeClosureClaim(value: RuntimeTopologyClosureClaim): RuntimeTopologyClosureClaim {
  return { ...value, evidence: { ...value.evidence } };
}
function normalizeEvidence(values: RuntimeSourceEvidence[]): RuntimeSourceEvidence[] {
  return [...values].sort((left, right) => `${left.path}:${left.symbol ?? ""}:${left.line ?? 0}`.localeCompare(`${right.path}:${right.symbol ?? ""}:${right.line ?? 0}`));
}
function validate(receipt: Omit<RuntimeTopologyReceipt, "hmacSha256"> | RuntimeTopologyReceipt): void {
  const entityIds = new Set(receipt.entities.map(({ id }) => id)), edgeIds = new Set(receipt.edges.map(({ id }) => id));
  const closureIds = new Set((receipt.closureClaims ?? []).map(({ uncertaintyId }) => uncertaintyId));
  const authorityIds = new Set((receipt.domainAuthorities ?? []).map((authority) => sha256(canonical(authority))));
  const correlationIds = new Set((receipt.semanticCorrelations ?? []).map((correlation) => sha256(canonical(correlation))));
  if (receipt.schemaVersion !== 1 || !receipt.issuer.trim() || !receipt.sourceKey.trim() || !receipt.runId.trim() || !receipt.collector.id.trim() || !hex(receipt.collector.implementationSha256)
    || !hex(receipt.scope.fixtureSha256) || !hex(receipt.artifactSha256) || !receipt.nonce.trim() || !Number.isFinite(Date.parse(receipt.issuedAt)) || !Number.isFinite(Date.parse(receipt.expiresAt)) || Date.parse(receipt.expiresAt) <= Date.parse(receipt.issuedAt)
    || entityIds.size !== receipt.entities.length || edgeIds.size !== receipt.edges.length || receipt.entities.some((entity) => !entity.id.trim() || !entity.name.trim() || !nodeKinds.has(entity.kind) || !validEvidence(entity.sourceEvidence))
    || receipt.edges.some((edge) => !edge.id.trim() || !edgeKinds.has(edge.kind) || !entityIds.has(edge.from) || !entityIds.has(edge.to) || !edge.eventIds.length || !validEvidence(edge.sourceEvidence))
    || (receipt.domainAuthorities !== undefined && (!Array.isArray(receipt.domainAuthorities) || authorityIds.size !== receipt.domainAuthorities.length || receipt.domainAuthorities.some((authority) => !validDomainAuthority(authority))))
    || (receipt.semanticCorrelations !== undefined && (!Array.isArray(receipt.semanticCorrelations) || correlationIds.size !== receipt.semanticCorrelations.length))
    || (receipt.closureClaims !== undefined && (!Array.isArray(receipt.closureClaims) || closureIds.size !== receipt.closureClaims.length || receipt.closureClaims.some((claim) => !validClosureClaim(claim))))
    || receipt.gaps.some((gap) => !gap.reason.trim() || !gap.eventIds.length)
    || ("hmacSha256" in receipt && !hex(receipt.hmacSha256))) throw new Error("Runtime topology receipt is malformed.");
}
function verifySemanticCorrelations(receipt: RuntimeTopologyReceipt, key: Uint8Array): void {
  const correlations = receipt.semanticCorrelations ?? [];
  for (const claim of receipt.closureClaims ?? []) {
    if (claim.uncertaintyKind === "resource-authority") continue;
    if (claim.semanticCorrelationSha256s.length !== claim.expectedControlCount || new Set(claim.semanticCorrelationSha256s).size !== claim.semanticCorrelationSha256s.length) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' does not bind one correlation per control value.`);
    const matches = claim.semanticCorrelationSha256s.map((digest) => correlations.filter((correlation) => sha256(canonical(correlation)) === digest));
    if (matches.some((items) => items.length !== 1)) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' lacks exact authenticated semantic correlations.`);
    const authority = (receipt.domainAuthorities ?? []).find((candidate) => sha256(canonical(candidate)) === claim.domainAuthoritySha256);
    const selected = matches.map(([correlation]) => correlation);
    if (selected.some((correlation) => !correlation)) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' lacks an exact semantic correlation.`);
    for (const correlation of selected as RuntimeSemanticCorrelationReceiptV1[]) {
      if (correlation.issuer === "resolve-async-module-correlation@1") verifyAsyncModuleBoundaryCorrelation(correlation, { commandId: correlation.commandId, attemptId: correlation.attemptId, treeDigest: receipt.sourceKey, boundarySha256: claim.evidence.sourceSha256, enumeratorSha256: authority?.domainInstanceSha256 ?? "" }, key);
      else if (correlation.issuer === "resolve-python-attribute-domain-correlation@1") verifyPythonAttributeDomainCorrelation(correlation, { commandId: correlation.commandId, attemptId: correlation.attemptId, treeDigest: receipt.sourceKey, boundarySha256: claim.evidence.sourceSha256, domainInstanceSha256: authority?.domainInstanceSha256 ?? "" }, key);
      else throw new Error("Runtime topology carries an unknown semantic correlation issuer.");
    }
    if (selected.every((correlation): correlation is PythonAttributeDomainCorrelationReceiptV1 => correlation?.issuer === "resolve-python-attribute-domain-correlation@1")) {
      const candidates = selected.map((correlation) => correlation.candidate).sort();
      const axisValues = authority?.axes.flatMap((axis) => axis.values).sort() ?? [];
      const observationDigests = new Set(selected.map((correlation) => correlation.observationSha256));
      const branchMap = selected.map(({ candidate, present, resolved, observationSha256 }) => ({ candidate, present, resolved, observationSha256 })).sort((left, right) => left.candidate.localeCompare(right.candidate));
      if (new Set(candidates).size !== candidates.length || canonical(candidates) !== canonical(axisValues) || observationDigests.size !== 1 || selected.some((correlation) => correlation.sourcePath !== claim.evidence.path || correlation.sourceSha256 !== claim.evidence.sourceSha256) || sha256(canonical(branchMap)) !== claim.branchMapSha256) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' has an incomplete or mismatched Python capability domain.`);
    }
  }
}
function semanticCorrelationKey(value: RuntimeSemanticCorrelationReceiptV1): string { return value.issuer === "resolve-async-module-correlation@1" ? `${value.issuer}:${value.commandId}:${value.callIndex}` : `${value.issuer}:${value.commandId}:${value.sourcePath}:${value.candidate}`; }
function verifyNestedDomainAuthorities(receipt: RuntimeTopologyReceipt, bindings: readonly RuntimeTopologyDomainAuthorityTrust[], now: Date): void {
  const authorities = receipt.domainAuthorities ?? [];
  for (const claim of receipt.closureClaims ?? []) {
    if (claim.uncertaintyKind === "resource-authority") continue;
    const matches = authorities.filter((authority) => sha256(canonical(authority)) === claim.domainAuthoritySha256);
    if (matches.length !== 1) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' lacks one exact nested domain authority receipt.`);
    const authority = matches[0]!;
    let verified = false;
    for (const trust of bindings) try {
      verifyRuntimeTopologyDomainAuthority(authority, { sourceKey: receipt.sourceKey, uncertaintyId: claim.uncertaintyId }, trust, now);
      verified = true; break;
    } catch { /* try another exact host trust binding */ }
    if (!verified) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' has no independently trusted conformant domain authority.`);
    if (authority.completeness !== "complete" || authority.unsupportedConstructs.length || authority.openAxes.length || !authority.axes.length
      || authority.uncertaintyKind !== claim.uncertaintyKind || canonical(authority.evidence) !== canonical(claim.evidence) || authority.reasonSha256 !== claim.reasonSha256
      || authority.controlDomainSha256 !== claim.controlDomainSha256 || authority.expectedControlCount !== claim.expectedControlCount) throw new Error(`Runtime topology closure claim '${claim.uncertaintyId}' does not match its complete nested domain authority.`);
  }
}
function validateDomainAuthority(value: Omit<RuntimeTopologyDomainAuthorityReceipt, "hmacSha256"> | RuntimeTopologyDomainAuthorityReceipt): void {
  if (!validDomainAuthority(value) || "hmacSha256" in value && !hex(value.hmacSha256)) throw new Error("Runtime topology domain authority is malformed or incomplete.");
}
function validDomainAuthority(value: Omit<RuntimeTopologyDomainAuthorityReceipt, "hmacSha256"> | RuntimeTopologyDomainAuthorityReceipt): boolean {
  return value.schemaVersion === 1 && Boolean(value.issuer.trim()) && Boolean(value.sourceKey.trim()) && Boolean(value.graphId.trim()) && Boolean(value.uncertaintyId.trim())
    && ["dynamic-resource", "unresolved-import", "analysis-incomplete"].includes(value.uncertaintyKind) && validEvidence([value.evidence]) && hex(value.reasonSha256)
    && Boolean(value.enumerator.id.trim()) && hex(value.enumerator.implementationSha256) && hex(value.enumerator.conformanceSha256) && hex(value.domainInstanceSha256)
    && value.axes.length > 0 && new Set(value.axes.map(({ id }) => id)).size === value.axes.length && canonical(value.axes) === canonical(normalizeDomainAuthority(value).axes)
    && value.axes.every((axis) => Boolean(axis.id.trim()) && ["runtime-schema", "closed-type-system", "provider-enumerator"].includes(axis.origin) && axis.values.length >= 2 && new Set(axis.values).size === axis.values.length && validEvidence(axis.evidence) && hex(axis.enforcementEvidenceSha256))
    && value.unsupportedConstructs.every((item) => Boolean(item.kind.trim()) && Boolean(item.path.trim()) && Boolean(item.reason.trim())) && value.openAxes.every((item) => Boolean(item.id.trim()) && Boolean(item.reason.trim()))
    && canonical(value.unsupportedConstructs) === canonical(normalizeDomainAuthority(value).unsupportedConstructs) && canonical(value.openAxes) === canonical(normalizeDomainAuthority(value).openAxes)
    && ["complete", "open"].includes(value.completeness) && (value.completeness !== "complete" || value.unsupportedConstructs.length === 0 && value.openAxes.length === 0)
    && hex(value.controlDomainSha256) && Number.isSafeInteger(value.expectedControlCount) && value.expectedControlCount > 0
    && Boolean(value.nonce.trim()) && Number.isFinite(Date.parse(value.issuedAt)) && Number.isFinite(Date.parse(value.expiresAt)) && Date.parse(value.expiresAt) > Date.parse(value.issuedAt);
}
function validClosureClaim(claim: RuntimeTopologyClosureClaim): boolean {
  const base = Boolean(claim.uncertaintyId)
    && validEvidence([claim.evidence])
    && hex(claim.reasonSha256);
  if (!base) return false;
  if (claim.uncertaintyKind === "resource-authority") return claim.criterion === "observed-resource-authority" && Boolean(claim.runtimeEntityId);
  return ["dynamic-resource", "unresolved-import", "analysis-incomplete"].includes(claim.uncertaintyKind)
    && claim.criterion === "exhaustive-finite-domain"
    && hex(claim.domainAuthoritySha256) && Array.isArray(claim.semanticCorrelationSha256s) && claim.semanticCorrelationSha256s.length > 0 && claim.semanticCorrelationSha256s.every(hex) && hex(claim.controlDomainSha256) && hex(claim.branchMapSha256)
    && Number.isSafeInteger(claim.observedControlCount) && Number.isSafeInteger(claim.expectedControlCount)
    && claim.expectedControlCount > 0 && claim.observedControlCount === claim.expectedControlCount;
}
const nodeKinds = new Set<NerveNodeKind>(["file", "symbol", "package", "process", "service", "filesystem", "dns", "ipc", "database", "cache", "queue", "endpoint", "schema", "external-system", "alias-set", "clock", "entropy", "synchronization"]);
const edgeKinds = new Set<NerveEdgeKind>(["owns", "declares", "contained-by", "references", "imports", "depends-on", "executes", "forks", "opens", "connects", "resolves", "signals", "synchronizes", "writes", "reads", "publishes", "subscribes", "serves", "receives", "calls", "returns", "generates", "may-alias", "overlaps", "declared"]);
function validEvidence(values: RuntimeSourceEvidence[]): boolean {
  return values.every(({ path, sourceSha256, line }) => Boolean(path) && !path.startsWith("/") && !path.startsWith("./") && !path.includes("\\") && !path.split("/").includes("..") && hex(sourceSha256) && (line === undefined || Number.isInteger(line) && line > 0));
}
function unique(values: string[]): string[] { return [...new Set(values)].sort(); }
function sign(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:runtime-topology:v1\0").update(canonical(value)).digest("hex"); }
function signDomainAuthority(value: object, key: Uint8Array): string { return createHmac("sha256", key).update("resolve:runtime-topology-domain-authority:v1\0").update(canonical(value)).digest("hex"); }
function requireKey(key: Uint8Array): void { if (key.byteLength < 32) throw new Error("Runtime topology key must contain at least 32 bytes."); }
function hex(value: string): boolean { return /^[a-f0-9]{64}$/iu.test(value); }
function safeEqual(left: string, right: string): boolean { return hex(left) && hex(right) && timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex")); }
function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function canonical(value: unknown): string { return JSON.stringify(stable(value)); }
function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, stable(item)]));
  return value;
}
