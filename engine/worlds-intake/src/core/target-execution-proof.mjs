import { createHash } from 'node:crypto';
import { compileDeployStallEscalation } from '@thewrkr/worlds-intake/core/deploy-stall-escalation';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const digest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,255}$/.test(value);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const exactKeys = (value, keys, name) => { if (!plain(value) || Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) throw new Error(`${name} has unsupported or missing fields`); return value; };
const unique = (items, select, name) => { const values = items.map(select); if (new Set(values).size !== values.length) throw new Error(`${name} has duplicate identities`); return items; };

function validateTopology(topology) {
  if (!plain(topology) || topology.kind !== 'SourceBoundTargetTopology' || topology.version !== 1 || topology.status !== 'route-ready' || !digest(topology.digest) || !plain(topology.source) || !digest(topology.discoveryDigest)) throw new Error('Exact route-ready target topology required');
  if (!plain(topology.route) || !plain(topology.route.runtime) || !plain(topology.route.start) || !id(topology.route.runtime.id) || !id(topology.route.start.id)) throw new Error('Target topology route is malformed');
  if (!Array.isArray(topology.states) || !Array.isArray(topology.providers)) throw new Error('Target topology dependencies are malformed');
  unique(topology.states, state => state?.id, 'Target topology states');
  unique(topology.providers, provider => provider?.boundaryId, 'Target topology providers');
  for (const state of topology.states) if (!plain(state) || !id(state.id) || typeof state.kind !== 'string' || typeof state.domain !== 'string' || typeof state.handle !== 'string' || !state.handle) throw new Error('Target topology owned state is malformed');
  for (const provider of topology.providers) if (!plain(provider) || !id(provider.boundaryId) || !id(provider.providerId) || !digest(provider.modelId) || !digest(provider.contractDigest)) throw new Error('Target topology provider contract is malformed');
  const body = { source: topology.source, discoveryDigest: topology.discoveryDigest, runtime: topology.route.runtime, start: topology.route.start, states: topology.states, providers: topology.providers };
  if (sha(body) !== topology.digest) throw new Error('Target topology identity mismatch');
  return topology;
}
function refusal(topology, code, message, evidence = []) {
  const body = { kind: 'TargetExecutionProofPrerequisitePlan', version: 1, status: 'insufficient-evidence', source: topology?.source ?? null, topologyDigest: topology?.digest ?? null, refusal: { code, message, evidence } };
  return Object.freeze({ ...body, digest: sha(body) });
}
function stateKey(value) { return `${value.stateId}\u0000${value.handle}`; }
function providerKey(value) { return `${value.boundaryId}\u0000${value.providerId}\u0000${value.modelId}\u0000${value.contractDigest}`; }
function validateObservations(topology, observations) {
  if (!plain(observations) || observations.kind !== 'OwnedExecutionObservationRequirements' || observations.version !== 1 || observations.topologyDigest !== topology.digest) return { code: 'TARGET_EXECUTION_OBSERVATIONS_MISSING', message: 'Exact owned execution-observation requirements bound to this topology are required.' };
  if (!plain(observations.route) || !Array.isArray(observations.states) || !Array.isArray(observations.providers)) return { code: 'TARGET_EXECUTION_OBSERVATIONS_MALFORMED', message: 'Execution observations must describe route, state, and provider requirements.' };
  try {
    exactKeys(observations.route, ['kind', 'transport', 'capture', 'cleanup'], 'Route observation');
    if (observations.route.kind !== 'host-owned-route-transcript' || observations.route.transport !== 'private-runtime-network' || observations.route.capture !== 'raw' || observations.route.cleanup !== 'verified') return { code: 'TARGET_ROUTE_OBSERVATION_UNSAFE', message: 'Route proof needs raw capture on a host-owned private runtime network and verified cleanup.' };
    unique(observations.states, stateKey, 'State observations'); unique(observations.providers, providerKey, 'Provider observations');
    const expectedStates = topology.states.map(state => `${state.id}\u0000${state.handle}`).sort(); const actualStates = observations.states.map(stateKey).sort();
    if (JSON.stringify(actualStates) !== JSON.stringify(expectedStates)) return { code: 'TARGET_STATE_OBSERVATION_MISSING', message: 'Every owned state handle needs one exact raw restoration observation.' };
    for (const state of observations.states) { exactKeys(state, ['stateId', 'handle', 'kind', 'capture', 'restoration'], 'State observation'); if (!id(state.stateId) || typeof state.handle !== 'string' || state.kind !== 'owned-state-transcript' || state.capture !== 'raw' || state.restoration !== 'verified') return { code: 'TARGET_STATE_OBSERVATION_UNSAFE', message: 'State observation must be raw, restoration-verified, and bound to an owned handle.' }; }
    const expectedProviders = topology.providers.map(provider => `${provider.boundaryId}\u0000${provider.providerId}\u0000${provider.modelId}\u0000${provider.contractDigest}`).sort(); const actualProviders = observations.providers.map(providerKey).sort();
    if (JSON.stringify(actualProviders) !== JSON.stringify(expectedProviders)) return { code: 'TARGET_PROVIDER_OBSERVATION_MISSING', message: 'Every selected provider contract needs one exact contract-bound operation observation.' };
    for (const provider of observations.providers) { exactKeys(provider, ['boundaryId', 'providerId', 'modelId', 'contractDigest', 'kind', 'capture', 'simulator'], 'Provider observation'); if (!id(provider.boundaryId) || !id(provider.providerId) || !digest(provider.modelId) || !digest(provider.contractDigest) || provider.kind !== 'contract-bound-provider-transcript' || provider.capture !== 'raw' || provider.simulator !== 'contract-bound') return { code: 'TARGET_PROVIDER_OBSERVATION_UNSAFE', message: 'Provider observation must use raw capture through a matching contract-bound simulator handle.' }; }
  } catch (error) { return { code: 'TARGET_EXECUTION_OBSERVATIONS_MALFORMED', message: error.message }; }
  return null;
}

/** Compile, but never execute, the full evidence prerequisites for a route.
 * It has no provider implementation input: only previously validated contract
 * handles can enter this plan, so a plausible mock cannot become proof. */
export function compileTargetExecutionProofPrerequisites({ topology, observations, deployFallback } = {}) {
  if (topology?.kind === 'SourceBoundTargetTopology' && topology.status !== 'route-ready') return refusal(topology, 'TARGET_TOPOLOGY_NOT_ROUTE_READY', 'Target topology must be route-ready before execution can be planned.', [{ status: topology.status, ...(topology.refusal?.code ? { refusalCode: topology.refusal.code } : {}), ...(topology.resolutionRequest?.digest ? { resolutionRequestDigest: topology.resolutionRequest.digest } : {}) }]);
  const ready = validateTopology(topology); if (deployFallback !== undefined) { const escalation=compileDeployStallEscalation({fallback:deployFallback}); return refusal(ready, 'TARGET_DEPLOYMENT_STALLED', 'Target runtime is blocked on the exact deployment-closure escalation.', [{ escalationDigest: escalation.digest, paths: escalation.paths }]); } const problem = validateObservations(ready, observations); if (problem) return refusal(ready, problem.code, problem.message);
  const route = { kind: 'host-owned-route-transcript', runtimeId: ready.route.runtime.id, startCandidateId: ready.route.start.id, transport: 'private-runtime-network', capture: 'raw', cleanup: 'verified' };
  const states = ready.states.map(state => ({ kind: 'owned-state-transcript', stateId: state.id, handle: state.handle, capture: 'raw', restoration: 'verified' })).sort((a, b) => a.stateId.localeCompare(b.stateId));
  const providers = ready.providers.map(provider => ({ kind: 'contract-bound-provider-transcript', boundaryId: provider.boundaryId, providerId: provider.providerId, modelId: provider.modelId, contractDigest: provider.contractDigest, capture: 'raw', simulator: 'contract-bound' })).sort((a, b) => a.boundaryId.localeCompare(b.boundaryId));
  const body = { kind: 'TargetExecutionProofPrerequisitePlan', version: 1, status: 'ready', source: ready.source, discoveryDigest: ready.discoveryDigest, topologyDigest: ready.digest, route, states, providers, execution: 'not-executed' };
  return Object.freeze({ ...body, digest: sha(body) });
}

/** Bind an already-admitted database route receipt to a route-ready topology.
 * This supplies only route/state evidence; provider observations remain a
 * separate exact requirement and no execution claim is synthesized. */
export function bindDatabaseRouteExecutionObservationToTarget({topology,databaseRoutePlan,receipt}={}) {
  const ready=validateTopology(topology); const {digest:planDigest,...planBody}=databaseRoutePlan??{}; const {digest:receiptDigest,...receiptBody}=receipt??{};
  if(databaseRoutePlan?.kind!=='DatabaseRouteOperationEvidencePlan'||databaseRoutePlan.status!=='observation-required'||!digest(planDigest)||sha(planBody)!==planDigest||databaseRoutePlan.source?.commit!==ready.source.commit)throw new Error('Exact source-bound database route plan required');
  if(receipt?.kind!=='AdmittedDatabaseRouteExecutionObservation'||receipt.status!=='observed'||!digest(receiptDigest)||sha(receiptBody)!==receiptDigest||receipt.routePlanDigest!==planDigest)throw new Error('Exact admitted database route observation required');
  const requirement=databaseRoutePlan.collector?.links?.find(link=>link.id===receipt.routeRequirementId);if(!requirement||receipt.query?.requirementId!==requirement.id||receipt.query?.operationId!==requirement.operation?.id)throw new Error('Database observation requirement mismatch');
  if(receipt.route?.runtimeId!==ready.route.runtime.id||receipt.route?.kind!=='host-owned-route-transcript'||receipt.route.capture!=='raw'||receipt.route.transport!=='private-runtime-network'||receipt.cleanup?.status!=='verified')throw new Error('Database route receipt does not satisfy target route identity');
  const state=ready.states.find(value=>value.id===receipt.state?.stateId&&value.handle===receipt.state?.handle);if(!state||receipt.state.kind!=='owned-database-state-transcript'||receipt.state.restoration!=='verified')throw new Error('Database route receipt does not satisfy target owned state identity');
  const body={kind:'TargetDatabaseRouteExecutionBinding',version:1,status:'bound',topologyDigest:ready.digest,databaseRoutePlanDigest:planDigest,receiptDigest,route:{kind:'host-owned-route-transcript',runtimeId:receipt.route.runtimeId,transport:'private-runtime-network',capture:'raw',cleanup:'verified'},state:{kind:'owned-state-transcript',stateId:state.id,handle:state.handle,capture:'raw',restoration:'verified'}};return Object.freeze({...body,digest:sha(body)});
}
