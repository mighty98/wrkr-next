import { createHash } from 'node:crypto';
import { verifySealedExecutionCoverageObservation } from '@thewrkr/worlds-intake/core/sealed-execution-coverage';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const hash = /^sha256:[a-f0-9]{64}$/;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exact = (value, keys, name) => { if (!plain(value) || Object.keys(value).some(key => !keys.includes(key))) throw Error(`Invalid ${name}`); };
function valid(plan) { const { digest, ...body } = plan ?? {}; return plan?.kind === 'TargetExecutionProofPrerequisitePlan' && plan.status === 'ready' && plan.execution === 'not-executed' && hash.test(digest ?? '') && sha(body) === digest && Array.isArray(plan.states) && Array.isArray(plan.providers); }

/**
 * Release completeness accepts only v2 host-authenticated coverage receipts.
 * Earlier v1 records named coverage but could not bind raw route/state/provider
 * transcripts or prove the host that observed them. This verifier receives
 * the operator key rather than treating a digest-shaped declaration as proof.
 */
export function verifyFullProductExecutionCompleteness({ prerequisites, observations, buildClosure, key } = {}) {
  if (!valid(prerequisites) || !(key instanceof Uint8Array) || key.byteLength < 32 || !buildClosure || buildClosure.kind !== 'TargetBuildClosureEvidence' || !hash.test(buildClosure.digest ?? '') || buildClosure.execution !== 'runtime-not-executed' || !Array.isArray(observations) || observations.length < 1 || observations.length > 10000) throw Error('Exact ready prerequisites, host key, and bounded v2 observations required');
  if (buildClosure.status === 'build-closed-deployment-stalled') throw Object.assign(Error('Build closure is deployment-stalled; runtime certification cannot proceed'), { code: 'FULL_PRODUCT_BUILD_DEPLOYMENT_STALLED' });
  const seen = new Set();
  for (const item of observations) {
    exact(item, ['kind', 'version', 'prerequisiteDigest', 'coverage', 'sealed', 'evidence', 'observedAt', 'hmacSha256', 'digest'], 'sealed execution observation');
    if (item.version !== 2) throw Error('Release completeness requires v2 host-authenticated execution coverage.');
    verifySealedExecutionCoverageObservation({ prerequisites, observation: item, key });
    for (const state of item.coverage.states) seen.add(`state:${state}`);
    for (const provider of item.coverage.providers) seen.add(`provider:${provider}`);
    seen.add('route');
  }
  const required = ['route', ...prerequisites.states.map(value => `state:${value.stateId}`), ...prerequisites.providers.map(value => `provider:${value.boundaryId}`)];
  const missing = required.filter(value => !seen.has(value));
  if (missing.length) throw Object.assign(Error('Full product execution coverage incomplete'), { code: 'FULL_PRODUCT_EXECUTION_COVERAGE_MISSING', missing });
  const body = { kind: 'FullProductExecutionCompletenessReceipt', version: 2, status: 'complete', prerequisiteDigest: prerequisites.digest, buildClosureDigest: buildClosure.digest, sourceRevision: prerequisites.source?.commit ?? null, providerContractDigests: Object.fromEntries(prerequisites.providers.map(value => [value.boundaryId, value.contractDigest]).sort(([a], [b]) => a.localeCompare(b))), observations: observations.map(value => value.digest).sort(), coverage: { route: true, states: prerequisites.states.map(value => value.stateId).sort(), providers: prerequisites.providers.map(value => value.boundaryId).sort() } };
  return Object.freeze({ ...body, digest: sha(body) });
}
