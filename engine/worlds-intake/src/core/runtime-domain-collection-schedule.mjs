import { createHash, sign as signDetached, verify as verifyDetached } from 'node:crypto';
import { canonicalJson } from '@thewrkr/worlds-core/core/kernel';

const hash = value => typeof value === 'string' && /^(?:sha256:)?[a-f0-9]{64}$/i.test(value);
const normalizedHash = value => value.startsWith('sha256:') ? value.toLowerCase() : `sha256:${value.toLowerCase()}`;
const revision = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/i.test(value);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
const instant = value => typeof value === 'string' && Number.isFinite(new Date(value).getTime());
const publicKey = value => value && (typeof value === 'string' || Buffer.isBuffer(value) || typeof value === 'object');
const path = value => typeof value === 'string' && value && !value.startsWith('/') && !value.split('/').some(part => !part || part === '.' || part === '..');

function target(value) {
  if (!plain(value) || typeof value.uncertaintyId !== 'string' || !value.uncertaintyId || value.uncertaintyKind !== 'dynamic-resource' || !plain(value.evidence) || !path(value.evidence.path) || !hash(value.evidence.sourceSha256) || !hash(value.reasonSha256)) throw new Error('Runtime-domain scope needs an exact dynamic Nerve uncertainty and current source evidence');
  return { uncertaintyId: value.uncertaintyId, uncertaintyKind: 'dynamic-resource', evidence: { path: value.evidence.path, sourceSha256: normalizedHash(value.evidence.sourceSha256) }, reasonSha256: normalizedHash(value.reasonSha256) };
}
function finiteDomain(value, expectedTarget) {
  if (!plain(value) || !hash(value.domainInstanceDigest) || !Array.isArray(value.axes) || !Array.isArray(value.unsupportedConstructs) || !Array.isArray(value.openAxes) || value.completeness !== 'complete' || value.unsupportedConstructs.length || value.openAxes.length || !hash(value.controlDomainDigest) || !Number.isSafeInteger(value.expectedControlCount) || value.expectedControlCount < 1) throw new Error('A runtime-domain observation needs a complete finite domain with no unsupported or open axes');
  const axes = value.axes.map(axis => {
    if (!plain(axis) || typeof axis.id !== 'string' || !axis.id || !['runtime-schema', 'closed-type-system', 'provider-enumerator'].includes(axis.origin) || !Array.isArray(axis.values) || !axis.values.length || axis.values.some(item => typeof item !== 'string' || !item) || new Set(axis.values).size !== axis.values.length || !Array.isArray(axis.evidence) || !axis.evidence.length || axis.evidence.some(item => !plain(item) || !path(item.path) || !hash(item.sourceSha256)) || !hash(axis.enforcementEvidenceDigest)) throw new Error('A finite domain axis is malformed or lacks source-bound enforcement evidence');
    return { id: axis.id, origin: axis.origin, values: [...axis.values].sort(), evidence: axis.evidence.map(item => ({ path: item.path, sourceSha256: normalizedHash(item.sourceSha256) })).sort((a,b) => canonicalJson(a).localeCompare(canonicalJson(b))), enforcementEvidenceDigest: normalizedHash(axis.enforcementEvidenceDigest) };
  }).sort((a,b) => a.id.localeCompare(b.id));
  if (new Set(axes.map(axis => axis.id)).size !== axes.length) throw new Error('A finite domain repeats an axis');
  const cardinality = axes.reduce((total, axis) => total * axis.values.length, 1);
  if (!Number.isSafeInteger(cardinality) || cardinality !== value.expectedControlCount) throw new Error('Finite domain axis cardinality does not match its declared exhaustive control count');
  return { target: expectedTarget, domainInstanceDigest: normalizedHash(value.domainInstanceDigest), axes, unsupportedConstructs: [], openAxes: [], completeness: 'complete', controlDomainDigest: normalizedHash(value.controlDomainDigest), expectedControlCount: value.expectedControlCount };
}

/**
 * A Worlds-owned work ledger for dynamic Nerve frontiers. The schedule is
 * intentionally not evidence: it pins every exact source gap that must be
 * enumerated by an immutable finite-domain collector before Resolve may issue
 * its separate topology closure receipt.
 */
export function scheduleRuntimeDomainCollection({ source, collector, enumerator, requiredScope, batchSize = 64 } = {}) {
  if (!plain(source) || !revision(source.revision) || ![source.inventoryDigest, source.analysisDigest].every(hash)) throw new Error('Runtime-domain collection needs a pinned source revision and inventory/analysis digests');
  if (!plain(collector) || typeof collector.id !== 'string' || !collector.id || !hash(collector.implementationDigest) || !plain(enumerator) || typeof enumerator.id !== 'string' || !enumerator.id || !hash(enumerator.implementationDigest) || !hash(enumerator.conformanceDigest)) throw new Error('Runtime-domain collection needs immutable collector and conformant enumerator identities');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 256 || !Array.isArray(requiredScope) || !requiredScope.length) throw new Error('Runtime-domain collection needs a non-empty bounded scope');
  const entries = requiredScope.map(target).sort((a,b) => canonicalJson(a).localeCompare(canonicalJson(b)));
  if (new Set(entries.map(canonicalJson)).size !== entries.length) throw new Error('Runtime-domain collection repeats a Nerve gap');
  const scopeDigest = digest(entries);
  const batches = Array.from({length: Math.ceil(entries.length / batchSize)}, (_, index) => {
    const batchEntries = entries.slice(index * batchSize, (index + 1) * batchSize);
    const body = { index, scopeDigest, entries: batchEntries };
    return { ...body, digest: digest(body) };
  });
  const body = { kind: 'WorldsRuntimeDomainCollectionSchedule', version: 1, status: 'scheduled-not-evidence', source: { revision: source.revision.toLowerCase(), inventoryDigest: normalizedHash(source.inventoryDigest), analysisDigest: normalizedHash(source.analysisDigest) }, collector: { id: collector.id, implementationDigest: normalizedHash(collector.implementationDigest) }, enumerator: { id: enumerator.id, implementationDigest: normalizedHash(enumerator.implementationDigest), conformanceDigest: normalizedHash(enumerator.conformanceDigest) }, scopeDigest, scopeCount: entries.length, batchSize, batches };
  return Object.freeze({ ...body, digest: digest(body) });
}
export function verifyRuntimeDomainCollectionSchedule(schedule) {
  const {digest: actual, ...body} = schedule ?? {};
  if (!hash(actual)) throw new Error('Runtime-domain collection schedule lacks an integrity digest');
  const rebuilt = scheduleRuntimeDomainCollection({ source: body.source, collector: body.collector, enumerator: body.enumerator, requiredScope: body.batches?.flatMap(batch => batch.entries), batchSize: body.batchSize });
  if (actual !== rebuilt.digest || canonicalJson(schedule) !== canonicalJson(rebuilt)) throw new Error('Runtime-domain collection schedule was altered or incomplete');
  return rebuilt;
}
/** Sign one collector batch only after every finite control has been exercised in a sealed world. */
export function issueRuntimeDomainCollectionBatchObservation({ schedule, batchDigest, sealedTraceDigest, observations, issuer, issuedAt, expiresAt, privateKey } = {}) {
  const verified = verifyRuntimeDomainCollectionSchedule(schedule), batch = verified.batches.find(item => item.digest === batchDigest);
  if (!batch || !hash(sealedTraceDigest) || typeof issuer !== 'string' || !issuer || !instant(issuedAt) || !instant(expiresAt) || new Date(expiresAt) <= new Date(issuedAt) || !privateKey || !Array.isArray(observations) || observations.length !== batch.entries.length) throw new Error('Runtime-domain batch issuance needs an exact scheduled batch, sealed trace, full observations, validity interval, and key');
  const expected = new Map(batch.entries.map(entry => [canonicalJson(entry), entry]));
  const normalized = observations.map(observation => {
    if (!plain(observation) || !plain(observation.target) || !expected.has(canonicalJson(target(observation.target)))) throw new Error('Runtime-domain observation is outside the scheduled scope');
    const expectedTarget = expected.get(canonicalJson(target(observation.target)));
    if (!expectedTarget) throw new Error('Runtime-domain observation target is unknown');
    const domain = finiteDomain(observation.domain, expectedTarget);
    if (!hash(observation.branchMapDigest) || !Array.isArray(observation.semanticCorrelationDigests) || observation.semanticCorrelationDigests.length !== domain.expectedControlCount || observation.semanticCorrelationDigests.some(item => !hash(item)) || new Set(observation.semanticCorrelationDigests).size !== observation.semanticCorrelationDigests.length || observation.observedControlCount !== domain.expectedControlCount) throw new Error('Runtime-domain observation lacks one semantic correlation and branch outcome per finite control');
    return { target: expectedTarget, domain, branchMapDigest: normalizedHash(observation.branchMapDigest), semanticCorrelationDigests: observation.semanticCorrelationDigests.map(normalizedHash).sort(), observedControlCount: domain.expectedControlCount };
  }).sort((a,b) => canonicalJson(a.target).localeCompare(canonicalJson(b.target)));
  if (new Set(normalized.map(item => canonicalJson(item.target))).size !== batch.entries.length) throw new Error('Runtime-domain batch does not exhaust scheduled targets');
  const body = { kind: 'WorldsRuntimeDomainCollectionBatchObservation', version: 1, signatureAlgorithm: 'ed25519', issuer, issuedAt, expiresAt, scheduleDigest: verified.digest, batchDigest: batch.digest, sealedTraceDigest: normalizedHash(sealedTraceDigest), observations: normalized };
  const signature = signDetached(null, Buffer.from(canonicalJson(body)), privateKey).toString('base64url');
  return Object.freeze({ ...body, signature, digest: digest({ ...body, signature }) });
}
export function verifyRuntimeDomainCollectionBatchObservation({ schedule, observation, trust } = {}) {
  const verified = verifyRuntimeDomainCollectionSchedule(schedule), now = trust?.now === undefined ? new Date() : new Date(trust.now);
  if (!plain(trust) || !publicKey(trust.publicKey) || typeof trust.issuer !== 'string' || !trust.issuer || !Number.isFinite(now.getTime()) || !plain(observation) || observation.kind !== 'WorldsRuntimeDomainCollectionBatchObservation' || observation.version !== 1 || observation.signatureAlgorithm !== 'ed25519' || observation.issuer !== trust.issuer || !instant(observation.issuedAt) || !instant(observation.expiresAt) || new Date(observation.expiresAt) <= new Date(observation.issuedAt) || now < new Date(observation.issuedAt) || now > new Date(observation.expiresAt) || observation.scheduleDigest !== verified.digest || !hash(observation.batchDigest) || !hash(observation.sealedTraceDigest) || typeof observation.signature !== 'string' || !Array.isArray(observation.observations)) throw new Error('Runtime-domain batch observation is malformed, untrusted, or outside its validity interval');
  const batch = verified.batches.find(item => item.digest === observation.batchDigest);
  if (!batch) throw new Error('Runtime-domain batch observation is not scheduled');
  const body = { kind: observation.kind, version: observation.version, signatureAlgorithm: observation.signatureAlgorithm, issuer: observation.issuer, issuedAt: observation.issuedAt, expiresAt: observation.expiresAt, scheduleDigest: observation.scheduleDigest, batchDigest: observation.batchDigest, sealedTraceDigest: normalizedHash(observation.sealedTraceDigest), observations: observation.observations };
  if (observation.digest !== digest({...body, signature: observation.signature})) throw new Error('Runtime-domain batch observation integrity failed');
  let signature; try { signature = Buffer.from(observation.signature, 'base64url'); } catch { throw new Error('Runtime-domain batch signature is malformed'); }
  if (!signature.length || !verifyDetached(null, Buffer.from(canonicalJson(body)), trust.publicKey, signature)) throw new Error('Runtime-domain batch signature failed');
  // Rebuild via issuance validation so the signed body must cover every exact
  // target and one correlation for every declared finite control.
  const expected = new Set(batch.entries.map(canonicalJson)), seen = new Set();
  if (body.observations.length !== batch.entries.length) throw new Error('Runtime-domain batch does not exhaust scheduled targets');
  for (const item of body.observations) { const itemTarget = target(item?.target); const key = canonicalJson(itemTarget); if (!expected.has(key) || seen.has(key)) throw new Error('Runtime-domain batch has a duplicate or out-of-scope target'); seen.add(key); const domain = finiteDomain(item.domain, itemTarget); if (!hash(item.branchMapDigest) || !Array.isArray(item.semanticCorrelationDigests) || item.semanticCorrelationDigests.length !== domain.expectedControlCount || item.semanticCorrelationDigests.some(value => !hash(value)) || new Set(item.semanticCorrelationDigests).size !== domain.expectedControlCount || item.observedControlCount !== domain.expectedControlCount) throw new Error('Runtime-domain batch lacks exhaustive control evidence'); }
  return Object.freeze({...body, digest: observation.digest});
}
export function aggregateRuntimeDomainCollection({ schedule, observations, trust } = {}) {
  const verified = verifyRuntimeDomainCollectionSchedule(schedule);
  if (!Array.isArray(observations) || observations.length !== verified.batches.length) throw new Error('Runtime-domain aggregation needs exactly one observation per scheduled batch');
  const pending = new Map(verified.batches.map(batch => [batch.digest, batch]));
  const batches = observations.map(raw => { const observation = verifyRuntimeDomainCollectionBatchObservation({schedule: verified, observation: raw, trust}); if (!pending.delete(observation.batchDigest)) throw new Error('Runtime-domain observation is duplicate or unscheduled'); return observation; }).sort((a,b) => a.batchDigest.localeCompare(b.batchDigest));
  if (pending.size) throw new Error('Runtime-domain aggregation omitted a scheduled batch');
  const body = { kind: 'WorldsRuntimeDomainCollectionAggregate', version: 1, status: 'host-topology-attestation-required', scheduleDigest: verified.digest, source: verified.source, collector: verified.collector, enumerator: verified.enumerator, scopeDigest: verified.scopeDigest, scopeCount: verified.scopeCount, batchObservations: batches, closureClaim: false };
  return Object.freeze({...body, digest: digest(body)});
}
