import { createHash, sign as signDetached, verify as verifyDetached } from 'node:crypto';
import { canonicalJson } from '@thewrkr/worlds-core/core/kernel';

const hash = value => typeof value === 'string' && /^(?:sha256:)?[a-f0-9]{64}$/i.test(value);
const normalizedHash = value => value.startsWith('sha256:') ? value.toLowerCase() : `sha256:${value.toLowerCase()}`;
const revision = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/i.test(value);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
const isoInstant = value => typeof value === 'string' && Number.isFinite(new Date(value).getTime());
const publicKey = value => value && (typeof value === 'string' || Buffer.isBuffer(value) || typeof value === 'object');

/**
 * Split an analysis-owned exhaustive authority scope into immutable bounded
 * collector work. This creates no closure claim: every scheduled range must
 * later appear exactly once in an authenticated worker observation and the
 * analysis host remains the only issuer allowed to attest completeness.
 */
export function scheduleAuthorityCollection({ source, collector, requiredScope, batchSize = 256 } = {}) {
  if (!plain(source) || !revision(source.revision) || ![source.inventoryDigest, source.analysisDigest].every(hash)) throw new Error('Authority collection needs a pinned source revision and inventory/analysis digests');
  if (!plain(collector) || typeof collector.id !== 'string' || !collector.id || !hash(collector.implementationDigest)) throw new Error('Authority collection needs an immutable collector identity');
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1024) throw new Error('Authority collection batchSize must be between 1 and 1024');
  if (!Array.isArray(requiredScope) || !requiredScope.length) throw new Error('Authority collection needs a non-empty exhaustive scope');
  const seen = new Set();
  const scope = requiredScope.map(item => {
    if (!plain(item) || typeof item.kind !== 'string' || !item.kind || typeof item.name !== 'string' || !item.name || typeof item.sourcePath !== 'string' || !item.sourcePath || item.sourcePath.startsWith('/') || item.sourcePath.split('/').some(part => !part || part === '.' || part === '..') || !plain(item.access) || !hash(item.access.sourceSha256) || !Number.isSafeInteger(item.access.startOffset) || !Number.isSafeInteger(item.access.endOffset) || item.access.startOffset < 0 || item.access.endOffset <= item.access.startOffset || typeof item.access.operation !== 'string' || !item.access.operation) throw new Error('Authority scope has an invalid source range');
    const normalized = { kind: item.kind, name: item.name, sourcePath: item.sourcePath, access: { sourceSha256: normalizedHash(item.access.sourceSha256), startOffset: item.access.startOffset, endOffset: item.access.endOffset, operation: item.access.operation } };
    const identity = canonicalJson(normalized); if (seen.has(identity)) throw new Error('Authority scope repeats a source range'); seen.add(identity); return normalized;
  }).sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
  const scopeDigest = digest(scope);
  const batches = Array.from({ length: Math.ceil(scope.length / batchSize) }, (_, index) => {
    const entries = scope.slice(index * batchSize, (index + 1) * batchSize);
    const body = { index, scopeDigest, entries }; return { ...body, digest: digest(body) };
  });
  const body = { kind: 'WorldsAuthorityCollectionSchedule', version: 1, status: 'scheduled-not-evidence', source: { revision: source.revision.toLowerCase(), inventoryDigest: normalizedHash(source.inventoryDigest), analysisDigest: normalizedHash(source.analysisDigest) }, collector: { id: collector.id, implementationDigest: normalizedHash(collector.implementationDigest) }, scopeDigest, scopeCount: scope.length, batchSize, batches };
  return Object.freeze({ ...body, digest: digest(body) });
}

export function verifyAuthorityCollectionSchedule(schedule) {
  const { digest: actual, ...body } = schedule ?? {};
  if (!hash(actual)) throw new Error('Authority collection schedule lacks an integrity digest');
  const rebuilt = scheduleAuthorityCollection({ source: body.source, collector: body.collector, requiredScope: body.batches?.flatMap(batch => batch.entries), batchSize: body.batchSize });
  if (actual !== rebuilt.digest || canonicalJson(schedule) !== canonicalJson(rebuilt)) throw new Error('Authority collection schedule was altered or is incomplete');
  return rebuilt;
}

/**
 * Signs one exact scheduled batch after the collector has sealed its trace.
 * The signing key stays with the collector; the aggregate accepts only a
 * pinned public key and refuses unsigned, expired, or substituted batches.
 */
export function issueAuthorityCollectionBatchObservation({ schedule, batchDigest, sealedTraceDigest, bindings, issuer, issuedAt, expiresAt, privateKey } = {}) {
  const verified = verifyAuthorityCollectionSchedule(schedule);
  const batch = verified.batches.find(item => item.digest === batchDigest);
  if (!batch || !hash(sealedTraceDigest) || typeof issuer !== 'string' || !issuer || !isoInstant(issuedAt) || !isoInstant(expiresAt) || new Date(expiresAt) <= new Date(issuedAt) || !privateKey) throw new Error('Authority batch issuance needs a scheduled batch, sealed trace, issuer, validity interval, and signing key');
  const expected = new Set(batch.entries.map(canonicalJson)), seen = new Set();
  if (!Array.isArray(bindings) || bindings.length !== batch.entries.length) throw new Error('Authority batch issuance does not exhaust its scheduled source ranges');
  const normalizedBindings = bindings.map(binding => {
    if (!plain(binding) || !plain(binding.source) || typeof binding.runtimeEntityId !== 'string' || !binding.runtimeEntityId || typeof binding.authority !== 'string' || !binding.authority || !hash(binding.runtimeIdentityDigest)) throw new Error('Authority batch issuance lacks an authenticated runtime entity');
    const key = canonicalJson(binding.source); if (!expected.has(key) || seen.has(key)) throw new Error('Authority batch issuance has a duplicate or out-of-scope source range'); seen.add(key);
    return { source: JSON.parse(key), runtimeEntityId: binding.runtimeEntityId, authority: binding.authority, runtimeIdentityDigest: normalizedHash(binding.runtimeIdentityDigest) };
  }).sort((a, b) => canonicalJson(a.source).localeCompare(canonicalJson(b.source)));
  const body = { kind: 'WorldsAuthorityCollectionBatchObservation', version: 2, signatureAlgorithm: 'ed25519', issuer, issuedAt, expiresAt, scheduleDigest: verified.digest, batchDigest: batch.digest, sealedTraceDigest: normalizedHash(sealedTraceDigest), bindings: normalizedBindings };
  const signature = signDetached(null, Buffer.from(canonicalJson(body)), privateKey).toString('base64url');
  return Object.freeze({ ...body, signature, digest: digest({ ...body, signature }) });
}

export function verifyAuthorityCollectionBatchObservation({ schedule, observation, trust } = {}) {
  const verified = verifyAuthorityCollectionSchedule(schedule);
  if (!plain(trust) || !publicKey(trust.publicKey) || typeof trust.issuer !== 'string' || !trust.issuer) throw new Error('Authority batch verification needs a pinned collector issuer and public key');
  const now = trust.now === undefined ? new Date() : new Date(trust.now);
  if (!Number.isFinite(now.getTime())) throw new Error('Authority batch verification has an invalid clock');
  if (!plain(observation) || observation.kind !== 'WorldsAuthorityCollectionBatchObservation' || observation.version !== 2 || observation.signatureAlgorithm !== 'ed25519' || observation.issuer !== trust.issuer || !isoInstant(observation.issuedAt) || !isoInstant(observation.expiresAt) || new Date(observation.expiresAt) <= new Date(observation.issuedAt) || now < new Date(observation.issuedAt) || now > new Date(observation.expiresAt) || observation.scheduleDigest !== verified.digest || !hash(observation.batchDigest) || !hash(observation.sealedTraceDigest) || typeof observation.signature !== 'string' || !observation.signature || !Array.isArray(observation.bindings)) throw new Error('Authority batch observation is malformed, untrusted, or outside its validity interval');
  const batch = verified.batches.find(item => item.digest === observation.batchDigest); if (!batch) throw new Error('Authority batch observation is not scheduled');
  const body = { kind: observation.kind, version: observation.version, signatureAlgorithm: observation.signatureAlgorithm, issuer: observation.issuer, issuedAt: observation.issuedAt, expiresAt: observation.expiresAt, scheduleDigest: observation.scheduleDigest, batchDigest: observation.batchDigest, sealedTraceDigest: normalizedHash(observation.sealedTraceDigest), bindings: observation.bindings };
  if (observation.digest !== digest({ ...body, signature: observation.signature })) throw new Error('Authority batch observation integrity failed');
  let signature; try { signature = Buffer.from(observation.signature, 'base64url'); } catch { throw new Error('Authority batch observation signature is malformed'); }
  if (!signature.length || !verifyDetached(null, Buffer.from(canonicalJson(body)), trust.publicKey, signature)) throw new Error('Authority batch observation signature failed');
  // Reuse issuance validation against an inert keyless path by checking the
  // exact committed source set here; signature validity alone never grants
  // scope validity.
  const expected = new Set(batch.entries.map(canonicalJson)), seen = new Set();
  if (body.bindings.length !== batch.entries.length) throw new Error('Authority batch observation does not exhaust its scheduled source ranges');
  for (const binding of body.bindings) {
    if (!plain(binding) || !plain(binding.source) || typeof binding.runtimeEntityId !== 'string' || !binding.runtimeEntityId || typeof binding.authority !== 'string' || !binding.authority || !hash(binding.runtimeIdentityDigest)) throw new Error('Authority binding lacks an authenticated runtime entity');
    const key = canonicalJson(binding.source); if (!expected.has(key) || seen.has(key)) throw new Error('Authority binding is missing, duplicate, or outside its scheduled source range'); seen.add(key);
  }
  return Object.freeze({ ...body, digest: observation.digest });
}

/**
 * Combine worker-produced batch observations only when each committed batch is
 * present once and each committed source range maps once to an authenticated
 * runtime entity. The result deliberately remains host-attestation-required:
 * the wrkr cannot certify a causal graph on the analysis host's behalf.
 */
export function aggregateAuthorityCollection({ schedule, observations, trust } = {}) {
  const verified = verifyAuthorityCollectionSchedule(schedule);
  if (!Array.isArray(observations) || observations.length !== verified.batches.length) throw new Error('Authority collection needs exactly one observation for every scheduled batch');
  const pending = new Map(verified.batches.map(batch => [batch.digest, batch]));
  const normalized = observations.map(raw => {
    const observation = verifyAuthorityCollectionBatchObservation({ schedule: verified, observation: raw, trust });
    const batch = pending.get(observation.batchDigest); if (!batch) throw new Error('Authority batch observation is duplicate or not scheduled'); pending.delete(batch.digest);
    return observation;
  }).sort((a, b) => a.batchDigest.localeCompare(b.batchDigest));
  if (pending.size) throw new Error('Authority collection omitted scheduled batches');
  const body = { kind: 'WorldsAuthorityCollectionAggregate', version: 1, status: 'host-attestation-required', scheduleDigest: verified.digest, source: verified.source, collector: verified.collector, scopeDigest: verified.scopeDigest, scopeCount: verified.scopeCount, batchObservations: normalized, closureClaim: false };
  return Object.freeze({ ...body, digest: digest(body) });
}
