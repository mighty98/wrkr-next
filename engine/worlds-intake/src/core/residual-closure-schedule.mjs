import { createHash, sign as signDetached, verify as verifyDetached } from 'node:crypto';
import { canonicalJson } from '@thewrkr/worlds-core/core/kernel';

const hash = value => typeof value === 'string' && /^(?:sha256:)?[a-f0-9]{64}$/i.test(value);
const norm = value => value.startsWith('sha256:') ? value.toLowerCase() : `sha256:${value.toLowerCase()}`;
const revision = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/i.test(value);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => `sha256:${createHash('sha256').update(canonicalJson(value)).digest('hex')}`;
const instant = value => typeof value === 'string' && Number.isFinite(new Date(value).getTime());
const publicKey = value => value && (typeof value === 'string' || Buffer.isBuffer(value) || typeof value === 'object');
const safePath = value => typeof value === 'string' && value && !value.startsWith('/') && !value.split('/').some(x => !x || x === '.' || x === '..');
const mechanisms = new Set(['static-adapter', 'import-resolver', 'external-semantic-effects']);

function entry(value) {
  if (!plain(value) || typeof value.gapId !== 'string' || !value.gapId || !mechanisms.has(value.mechanism) || !plain(value.evidence) || !safePath(value.evidence.path) || !hash(value.evidence.sourceSha256) || !hash(value.reasonSha256) || typeof value.requirement !== 'string' || !value.requirement) throw Error('Residual closure work needs an exact supported Nerve gap and current source evidence');
  return { gapId: value.gapId, mechanism: value.mechanism, requirement: value.requirement, evidence: { path: value.evidence.path, sourceSha256: norm(value.evidence.sourceSha256) }, reasonSha256: norm(value.reasonSha256) };
}

function mechanismEvidence(target, value) {
  if (!plain(value) || typeof value.kind !== 'string') throw Error('Residual closure evidence is malformed');
  if (target.mechanism === 'static-adapter') {
    if (value.kind !== 'capability-pack-source-semantics' || typeof value.adapterId !== 'string' || !value.adapterId || !hash(value.adapterDigest) || !hash(value.semanticSummaryDigest)) throw Error('Static-adapter closure needs a pinned capability pack and source-semantics summary');
    return { kind: value.kind, adapterId: value.adapterId, adapterDigest: norm(value.adapterDigest), semanticSummaryDigest: norm(value.semanticSummaryDigest) };
  }
  if (target.mechanism === 'import-resolver') {
    if (value.kind !== 'deterministic-resolver' || typeof value.resolverId !== 'string' || !value.resolverId || !hash(value.resolverDigest) || !hash(value.configurationDigest) || !hash(value.resolutionDigest)) throw Error('Import-resolver closure needs a pinned resolver, configuration, and resolution result');
    return { kind: value.kind, resolverId: value.resolverId, resolverDigest: norm(value.resolverDigest), configurationDigest: norm(value.configurationDigest), resolutionDigest: norm(value.resolutionDigest) };
  }
  if (value.kind !== 'authenticated-semantic-effects' || !hash(value.artifactDigest) || !hash(value.sourceRangeCoverageDigest) || !hash(value.semanticEffectsDigest)) throw Error('External semantic-effect closure needs immutable artifact, source-range coverage, and semantic-effects evidence');
  return { kind: value.kind, artifactDigest: norm(value.artifactDigest), sourceRangeCoverageDigest: norm(value.sourceRangeCoverageDigest), semanticEffectsDigest: norm(value.semanticEffectsDigest) };
}

function targetObservation(value, expected) {
  if (!plain(value) || !plain(value.target) || canonicalJson(entry(value.target)) !== canonicalJson(expected) || !['satisfied', 'unresolved'].includes(value.status)) throw Error('Residual closure observation is outside its scheduled target or malformed');
  if (value.status === 'unresolved') {
    if (!hash(value.blockerDigest)) throw Error('An unresolved residual closure observation needs an immutable blocker digest');
    return { target: expected, status: 'unresolved', blockerDigest: norm(value.blockerDigest) };
  }
  return { target: expected, status: 'satisfied', evidence: mechanismEvidence(expected, value.evidence) };
}

/** Immutable non-closing worker partition for every source-only Nerve closure lane. */
export function scheduleResidualClosureWork({ source, worker, requiredScope, batchSize = 128 } = {}) {
  if (!plain(source) || !revision(source.revision) || ![source.inventoryDigest, source.analysisDigest].every(hash) || !plain(worker) || typeof worker.id !== 'string' || !worker.id || !hash(worker.implementationDigest) || !Array.isArray(requiredScope) || !requiredScope.length || !Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 512) throw Error('Residual closure collection needs pinned source, worker, non-empty scope, and bounded batches');
  const entries = requiredScope.map(entry).sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
  if (new Set(entries.map(canonicalJson)).size !== entries.length) throw Error('Residual closure collection repeats a gap');
  const scopeDigest = digest(entries), batches = Array.from({ length: Math.ceil(entries.length / batchSize) }, (_, index) => {
    const body = { index, scopeDigest, entries: entries.slice(index * batchSize, (index + 1) * batchSize) }; return { ...body, digest: digest(body) };
  });
  const body = { kind: 'WorldsResidualClosureSchedule', version: 1, status: 'scheduled-not-evidence', source: { revision: source.revision.toLowerCase(), inventoryDigest: norm(source.inventoryDigest), analysisDigest: norm(source.analysisDigest) }, worker: { id: worker.id, implementationDigest: norm(worker.implementationDigest) }, scopeDigest, scopeCount: entries.length, batchSize, batches };
  return Object.freeze({ ...body, digest: digest(body) });
}

export function verifyResidualClosureSchedule(schedule) {
  const { digest: actual, ...body } = schedule ?? {};
  if (!hash(actual)) throw Error('Residual closure schedule lacks integrity digest');
  const rebuilt = scheduleResidualClosureWork({ source: body.source, worker: body.worker, requiredScope: body.batches?.flatMap(batch => batch.entries), batchSize: body.batchSize });
  if (actual !== rebuilt.digest || canonicalJson(schedule) !== canonicalJson(rebuilt)) throw Error('Residual closure schedule was altered or incomplete');
  return rebuilt;
}

/** Sign exactly one completed worker batch. Unresolved targets remain visible. */
export function issueResidualClosureBatchObservation({ schedule, batchDigest, sealedTraceDigest, observations, issuer, issuedAt, expiresAt, privateKey } = {}) {
  const verified = verifyResidualClosureSchedule(schedule), batch = verified.batches.find(item => item.digest === batchDigest);
  if (!batch || !hash(sealedTraceDigest) || typeof issuer !== 'string' || !issuer || !instant(issuedAt) || !instant(expiresAt) || new Date(expiresAt) <= new Date(issuedAt) || !privateKey || !Array.isArray(observations) || observations.length !== batch.entries.length) throw Error('Residual batch issuance needs one scheduled batch, sealed trace, exhaustive observations, validity interval, and signing key');
  const expected = new Map(batch.entries.map(item => [canonicalJson(item), item])), seen = new Set();
  const normalized = observations.map(item => { const target = entry(item?.target), key = canonicalJson(target), required = expected.get(key); if (!required || seen.has(key)) throw Error('Residual batch issuance has a duplicate or out-of-scope target'); seen.add(key); return targetObservation(item, required); }).sort((a, b) => canonicalJson(a.target).localeCompare(canonicalJson(b.target)));
  if (seen.size !== batch.entries.length) throw Error('Residual batch issuance does not exhaust scheduled targets');
  const body = { kind: 'WorldsResidualClosureBatchObservation', version: 1, signatureAlgorithm: 'ed25519', issuer, issuedAt, expiresAt, scheduleDigest: verified.digest, batchDigest: batch.digest, sealedTraceDigest: norm(sealedTraceDigest), observations: normalized };
  const signature = signDetached(null, Buffer.from(canonicalJson(body)), privateKey).toString('base64url');
  return Object.freeze({ ...body, signature, digest: digest({ ...body, signature }) });
}

export function verifyResidualClosureBatchObservation({ schedule, observation: raw, trust } = {}) {
  const verified = verifyResidualClosureSchedule(schedule), now = trust?.now === undefined ? new Date() : new Date(trust.now);
  if (!plain(trust) || !publicKey(trust.publicKey) || typeof trust.issuer !== 'string' || !trust.issuer || !Number.isFinite(now.getTime()) || !plain(raw) || raw.kind !== 'WorldsResidualClosureBatchObservation' || raw.version !== 1 || raw.signatureAlgorithm !== 'ed25519' || raw.issuer !== trust.issuer || !instant(raw.issuedAt) || !instant(raw.expiresAt) || new Date(raw.expiresAt) <= new Date(raw.issuedAt) || now < new Date(raw.issuedAt) || now > new Date(raw.expiresAt) || raw.scheduleDigest !== verified.digest || !hash(raw.batchDigest) || !hash(raw.sealedTraceDigest) || typeof raw.signature !== 'string' || !Array.isArray(raw.observations)) throw Error('Residual batch observation is malformed, untrusted, or outside its validity interval');
  const batch = verified.batches.find(item => item.digest === raw.batchDigest); if (!batch) throw Error('Residual batch observation is not scheduled');
  const body = { kind: raw.kind, version: raw.version, signatureAlgorithm: raw.signatureAlgorithm, issuer: raw.issuer, issuedAt: raw.issuedAt, expiresAt: raw.expiresAt, scheduleDigest: raw.scheduleDigest, batchDigest: raw.batchDigest, sealedTraceDigest: norm(raw.sealedTraceDigest), observations: raw.observations };
  if (raw.digest !== digest({ ...body, signature: raw.signature })) throw Error('Residual batch observation integrity failed');
  let signature; try { signature = Buffer.from(raw.signature, 'base64url'); } catch { throw Error('Residual batch signature is malformed'); }
  if (!signature.length || !verifyDetached(null, Buffer.from(canonicalJson(body)), trust.publicKey, signature)) throw Error('Residual batch signature failed');
  if (body.observations.length !== batch.entries.length) throw Error('Residual batch observation does not exhaust scheduled targets');
  const expected = new Map(batch.entries.map(item => [canonicalJson(item), item])), seen = new Set();
  const observations = body.observations.map(item => { const target = entry(item?.target), key = canonicalJson(target), required = expected.get(key); if (!required || seen.has(key)) throw Error('Residual batch observation has a duplicate or out-of-scope target'); seen.add(key); return targetObservation(item, required); }).sort((a, b) => canonicalJson(a.target).localeCompare(canonicalJson(b.target)));
  return Object.freeze({ ...body, observations, digest: raw.digest });
}

/** Aggregate every signed batch. It remains non-closing: Resolve owns closure. */
export function aggregateResidualClosureWork({ schedule, observations, trust } = {}) {
  const verified = verifyResidualClosureSchedule(schedule);
  if (!Array.isArray(observations) || observations.length !== verified.batches.length) throw Error('Residual closure aggregation needs exactly one observation per scheduled batch');
  const pending = new Map(verified.batches.map(batch => [batch.digest, batch]));
  const batches = observations.map(raw => { const batch = verifyResidualClosureBatchObservation({ schedule: verified, observation: raw, trust }); if (!pending.delete(batch.batchDigest)) throw Error('Residual closure batch is duplicate or unscheduled'); return batch; }).sort((a, b) => a.batchDigest.localeCompare(b.batchDigest));
  if (pending.size) throw Error('Residual closure aggregation omitted scheduled batches');
  const unresolvedCount = batches.flatMap(batch => batch.observations).filter(item => item.status === 'unresolved').length;
  const body = { kind: 'WorldsResidualClosureAggregate', version: 1, status: unresolvedCount ? 'evidence-incomplete' : 'host-causal-attestation-required', scheduleDigest: verified.digest, source: verified.source, worker: verified.worker, scopeDigest: verified.scopeDigest, scopeCount: verified.scopeCount, batchObservations: batches, unresolvedCount, closureClaim: false };
  return Object.freeze({ ...body, digest: digest(body) });
}
