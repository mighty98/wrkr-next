import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const HASH = /^sha256:[a-f0-9]{64}$/i;
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,255}$/.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const canonical = value => JSON.stringify(stable(value));
const stable = value => Array.isArray(value) ? value.map(stable) : record(value) ? Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value;
const sha = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
// TargetExecutionProofPrerequisitePlan predates canonical receipt hashing and
// deliberately uses its source compiler's JSON field order for identity. Do
// not silently reinterpret that existing plan identity when sealing its run.
const prerequisiteSha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const mac = (key, value) => createHmac('sha256', key).update(canonical(value)).digest('hex');
const same = (left, right) => {
  const a = Buffer.from(left, 'hex'), b = Buffer.from(right, 'hex');
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
};
const exact = (value, keys, label) => { if (!record(value) || Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) throw new Error(`Invalid ${label}`); };

function validPrerequisites(value) {
  const { digest, ...body } = value ?? {};
  return value?.kind === 'TargetExecutionProofPrerequisitePlan' && value.version === 1 && value.status === 'ready' && value.execution === 'not-executed' && HASH.test(digest ?? '') && prerequisiteSha(body) === digest && Array.isArray(value.states) && Array.isArray(value.providers);
}
function validKey(key) { return key instanceof Uint8Array && key.byteLength >= 32; }
function validTime(value) { return typeof value === 'string' && Number.isFinite(new Date(value).getTime()); }

/**
 * Turns raw host-owned transcripts from a complete private-world run into an
 * authenticated coverage receipt.  This function deliberately has no route,
 * database, or provider client: execution belongs to the worker.  It binds
 * that worker's immutable transcript digests to the exact source-derived
 * prerequisite plan and rejects a missing state/provider instead of filling
 * it with a plausible success value.
 */
export function sealExecutionCoverageObservation({ prerequisites, execution, key, observedAt = new Date().toISOString() } = {}) {
  if (!validPrerequisites(prerequisites) || !validKey(key) || !validTime(observedAt)) throw new Error('Exact ready prerequisites, host key, and observation time required');
  validateExecution(prerequisites, execution);
  const coverage = {
    route: true,
    states: prerequisites.states.map(state => state.stateId).sort(),
    providers: prerequisites.providers.map(provider => provider.boundaryId).sort(),
  };
  const evidence = normalizedEvidence(prerequisites, execution);
  const unsigned = { kind: 'SealedExecutionCoverageObservation', version: 2, prerequisiteDigest: prerequisites.digest, coverage, sealed: true, evidence, observedAt };
  const authenticated = { ...unsigned, hmacSha256: mac(key, unsigned) };
  return Object.freeze({ ...authenticated, digest: sha(authenticated) });
}

/** Verify both the source-plan binding and the host authentication.  A v1
 * coverage shape is intentionally not accepted here: it contains no raw
 * transcript identity or host signature and cannot support a product claim. */
export function verifySealedExecutionCoverageObservation({ prerequisites, observation, key } = {}) {
  if (!validPrerequisites(prerequisites) || !validKey(key)) throw new Error('Exact ready prerequisites and host key required');
  exact(observation, ['kind', 'version', 'prerequisiteDigest', 'coverage', 'sealed', 'evidence', 'observedAt', 'hmacSha256', 'digest'], 'sealed execution coverage observation');
  const { digest, hmacSha256, ...unsigned } = observation;
  if (observation.kind !== 'SealedExecutionCoverageObservation' || observation.version !== 2 || observation.prerequisiteDigest !== prerequisites.digest || observation.sealed !== true || !validTime(observation.observedAt) || !/^[a-f0-9]{64}$/i.test(hmacSha256) || !HASH.test(digest) || sha({ ...unsigned, hmacSha256 }) !== digest || !same(mac(key, unsigned), hmacSha256)) throw new Error('Execution coverage receipt is malformed or not authenticated by the host.');
  validateEvidence(prerequisites, observation.evidence, observation.coverage);
  return Object.freeze(observation);
}

function validateExecution(prerequisites, execution) {
  exact(execution, ['route', 'states', 'providers', 'cleanup'], 'execution transcript');
  exact(execution.route, ['transcriptSha256'], 'route transcript');
  exact(execution.cleanup, ['verified', 'transcriptSha256'], 'cleanup transcript');
  if (!HASH.test(execution.route.transcriptSha256) || execution.cleanup.verified !== true || !HASH.test(execution.cleanup.transcriptSha256)) throw new Error('Raw route and verified cleanup transcripts are required.');
  if (!record(execution.states) || !record(execution.providers)) throw new Error('State and provider transcripts must be keyed records.');
  const states = prerequisites.states.map(value => value.stateId).sort(), providers = prerequisites.providers.map(value => value.boundaryId).sort();
  if (canonical(Object.keys(execution.states).sort()) !== canonical(states) || canonical(Object.keys(execution.providers).sort()) !== canonical(providers)) throw new Error('Execution transcript scope does not exactly match prerequisites.');
  for (const state of prerequisites.states) {
    const item = execution.states[state.stateId]; exact(item, ['handle', 'transcriptSha256', 'checkpointSha256', 'restored'], `state transcript ${state.stateId}`);
    if (item.handle !== state.handle || !HASH.test(item.transcriptSha256) || !HASH.test(item.checkpointSha256) || item.restored !== true) throw new Error(`State transcript ${state.stateId} is not raw, restored, and source-bound.`);
  }
  for (const provider of prerequisites.providers) {
    const item = execution.providers[provider.boundaryId]; exact(item, ['providerId', 'modelId', 'contractDigest', 'transcriptSha256', 'simulator'], `provider transcript ${provider.boundaryId}`);
    if (item.providerId !== provider.providerId || item.modelId !== provider.modelId || item.contractDigest !== provider.contractDigest || !HASH.test(item.transcriptSha256) || item.simulator !== 'contract-bound') throw new Error(`Provider transcript ${provider.boundaryId} is not contract-bound.`);
  }
}
function normalizedEvidence(prerequisites, execution) {
  return {
    routeTranscriptSha256: execution.route.transcriptSha256,
    stateTranscripts: Object.fromEntries(prerequisites.states.map(state => [state.stateId, { handle: state.handle, transcriptSha256: execution.states[state.stateId].transcriptSha256, checkpointSha256: execution.states[state.stateId].checkpointSha256, restored: true }])),
    providerTranscripts: Object.fromEntries(prerequisites.providers.map(provider => [provider.boundaryId, { providerId: provider.providerId, modelId: provider.modelId, contractDigest: provider.contractDigest, transcriptSha256: execution.providers[provider.boundaryId].transcriptSha256, simulator: 'contract-bound' }])),
    cleanupTranscriptSha256: execution.cleanup.transcriptSha256,
  };
}
function validateEvidence(prerequisites, evidence, coverage) {
  exact(coverage, ['route', 'states', 'providers'], 'coverage');
  const expectedStates = prerequisites.states.map(value => value.stateId).sort(), expectedProviders = prerequisites.providers.map(value => value.boundaryId).sort();
  if (coverage.route !== true || canonical([...coverage.states].sort()) !== canonical(expectedStates) || canonical([...coverage.providers].sort()) !== canonical(expectedProviders)) throw new Error('Coverage does not exactly exhaust prerequisites.');
  exact(evidence, ['routeTranscriptSha256', 'stateTranscripts', 'providerTranscripts', 'cleanupTranscriptSha256'], 'execution evidence');
  const execution = { route: { transcriptSha256: evidence.routeTranscriptSha256 }, states: Object.fromEntries(prerequisites.states.map(state => [state.stateId, evidence.stateTranscripts?.[state.stateId]])), providers: Object.fromEntries(prerequisites.providers.map(provider => [provider.boundaryId, evidence.providerTranscripts?.[provider.boundaryId]])), cleanup: { verified: true, transcriptSha256: evidence.cleanupTranscriptSha256 } };
  validateExecution(prerequisites, execution);
}
