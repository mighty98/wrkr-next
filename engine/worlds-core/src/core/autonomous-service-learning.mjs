import { createHash } from 'node:crypto';
import { generateServiceCandidate } from '@thewrkr/worlds-boundary/service/service-candidate-generator';
import { resolveUniversalDependencyFabricPlan } from '@thewrkr/worlds-intake/core/universal-dependency-fabric';

const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const sha = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const safePath = value => typeof value === 'string' && /^\/[A-Za-z0-9_.\/~%-]*$/.test(value) && !value.includes('//') && !value.includes('..');
const identifier = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(value);
const operationMethods = new Set(['GET', 'POST', 'PUT', 'PATCH']);
const jsonValue = value => { try { const encoded = JSON.stringify(value); return encoded !== undefined && Buffer.byteLength(encoded) <= 1048576; } catch { return false; } };

function sourceOperation(request, discovery) {
  const boundary = discovery?.boundaryCandidates?.find(value => value?.id === request.boundaryId);
  const evidence = boundary?.evidence?.find(value => plain(value) && typeof value.path === 'string' && typeof value.digest === 'string');
  if (!boundary || boundary.semantics !== 'static-literal-http-request' || !evidence || !operationMethods.has(evidence.method) || !safePath(evidence.pathTemplate) || evidence.pathTemplate.includes('{')) throw new Error('Autonomous semantic learning requires one pinned literal HTTP operation; dynamic routes remain bounded-observation candidates');
  return Object.freeze({ method: evidence.method, path: evidence.pathTemplate, sourcePath: evidence.path, sourceDigest: evidence.digest });
}

function candidateFor({ request, discovery, exchange }) {
  if (!plain(exchange) || Object.keys(exchange).some(key => !['request', 'response'].includes(key)) || !plain(exchange.request) || !plain(exchange.response)) throw new Error('A bounded owned request and response observation is required');
  if (Object.keys(exchange.request).some(key => !['method', 'path', 'bodyBytes'].includes(key)) || Object.keys(exchange.response).some(key => !['status', 'body'].includes(key))) throw new Error('Unexpected learning observation field');
  const operation = sourceOperation(request, discovery);
  if (exchange.request.method !== operation.method || exchange.request.path !== operation.path || exchange.request.bodyBytes !== 0) throw new Error('Learning observation does not match the pinned literal source operation');
  // A static response model is sound only for a response whose full JSON value
  // was collected by an owned bounded observer.  State-changing/body-sensitive
  // services take the state-machine candidate path instead of guessing.
  if (!Number.isInteger(exchange.response.status) || exchange.response.status < 200 || exchange.response.status > 599 || !jsonValue(exchange.response.body)) throw new Error('Only complete bounded JSON HTTP observations can seed a static autonomous model');
  const providerId = request.serviceId;
  if (!identifier(providerId)) throw new Error('Planned service identity cannot be represented by the bounded candidate DSL');
  const suffix = sha({ boundaryId: request.boundaryId, source: operation, response: exchange.response.body }).slice(7, 19);
  const semantics = {
    providerId,
    name: `learned.${suffix}`,
    entity: 'bootstrap',
    seed: { bootstrap: {} },
    operations: [{ id: `op.${suffix}`, method: operation.method, path: operation.path, action: 'static', status: exchange.response.status, value: exchange.response.body }],
    checks: [{ id: `check.${suffix}`, providerId, method: operation.method, path: operation.path, expect: { status: exchange.response.status, body: exchange.response.body } }],
  };
  return Object.freeze({ candidate: generateServiceCandidate(semantics), operation, synthesisDigest: sha({ requestDigest: request.digest, operation, response: exchange.response.body }) });
}

/**
 * The generic semantic-learning loop for simple, fully observed HTTP calls.
 * It is deliberately evidence-bound: source chooses the route, an owned
 * private observer supplies the finite response, the caller executes an owned
 * application-flow validation, and only then ServiceResolver publishes the
 * model for content-addressed reuse.  No provider names, SDKs, credentials,
 * or developer images participate in the decision.
 */
export async function learnAutonomousServiceModels({ plan, discovery, resolver, observations = [] } = {}) {
  if (!plain(plan) || plan.kind !== 'WorldsUniversalDependencyFabricPlan' || !plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || discovery.capsule?.source?.commit !== plan.source?.commit || discovery.capsule?.source?.tree !== plan.source?.tree || !resolver || typeof resolver.resolve !== 'function' || !Array.isArray(observations)) throw new Error('Pinned discovery, fabric plan, resolver, and observations are required');
  const requests = new Map(plan.requests.map(request => [request.boundaryId, request]));
  const seen = new Set(), learned = [], resolverObservations = [];
  for (const observation of observations) {
    if (!plain(observation) || Object.keys(observation).some(key => !['boundaryId', 'worldId', 'artifactDigest', 'requestDigest', 'exchange', 'validateApplicationFlow'].includes(key)) || typeof observation.boundaryId !== 'string' || !requests.has(observation.boundaryId) || seen.has(observation.boundaryId) || typeof observation.worldId !== 'string' || !hash(observation.artifactDigest) || !hash(observation.requestDigest) || typeof observation.validateApplicationFlow !== 'function') throw new Error('Invalid autonomous service-learning observation');
    seen.add(observation.boundaryId);
    const request = requests.get(observation.boundaryId);
    const built = candidateFor({ request, discovery, exchange: observation.exchange });
    resolverObservations.push({ boundaryId: observation.boundaryId, worldId: observation.worldId, artifactDigest: observation.artifactDigest, requestDigest: observation.requestDigest, candidate: built.candidate,
      validateCandidate: async input => observation.validateApplicationFlow({ ...input, operation: built.operation, synthesisDigest: built.synthesisDigest }), });
    learned.push(Object.freeze({ boundaryId: observation.boundaryId, requestDigest: request.digest, operation: built.operation, synthesisDigest: built.synthesisDigest }));
  }
  const fabric = await resolveUniversalDependencyFabricPlan({ plan, resolver, observations: resolverObservations });
  const body = { kind: 'WorldsAutonomousServiceLearningReceipt', version: 1, status: fabric.status === 'resolved' ? 'resolved' : 'partial', source: plan.source, planDigest: plan.digest, fabricDigest: fabric.digest, learned: learned.sort((left, right) => left.boundaryId.localeCompare(right.boundaryId)), policy: { sourceRoute: 'pinned-literal-only', observation: 'owned-bounded-json', applicationValidation: 'required-before-publication', reuse: 'content-addressed' } };
  return Object.freeze({ ...body, digest: sha(body), fabric });
}
