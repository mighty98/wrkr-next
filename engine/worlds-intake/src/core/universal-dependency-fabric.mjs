import { createHash } from 'node:crypto';
import { compileDependencyResolution } from '@thewrkr/worlds-boundary/core/dependency-resolution';
import { admitGrpcReplayModel } from '@thewrkr/worlds-boundary/grpc/grpc-replay-gateway';
import { admitOpaqueTlsReplayModel } from '@thewrkr/worlds-boundary/core/opaque-tls-replay';
import { persistGrpcReplayCheckpoint } from '@thewrkr/worlds-boundary/grpc/grpc-replay-checkpoint-store';
import { persistOpaqueTlsReplayCheckpoint } from '@thewrkr/worlds-boundary/core/opaque-tls-replay-checkpoint-store';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const id = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/.test(value);
// Discovery identifiers may contain a scoped package name (for example
// `unmodelled-protocol:pkg:@scope/sdk`), so `@` is a source identity token,
// not an unsafe path escape.
const boundaryId = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:@/-]{0,511}$/.test(value) && !value.split('/').includes('..');
const runtimeId = value => typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);
const serviceId = value => String(value).toLowerCase().replace(/^@[^/]+\//, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 96) || 'dependency';
const hostname = value => typeof value === 'string' && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value) ? value.toLowerCase() : null;
const envName = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
const observationId = value => `fabric-${sha(value).slice(7, 47)}`;

function sourceCoordinate(value) {
  return plain(value) && /^[a-f0-9]{40,64}$/i.test(value.commit) && /^[a-f0-9]{40,64}$/i.test(value.tree);
}

/** Discovery adapters may reach one literal call through more than one AST
 * traversal (for example a test helper and its direct expression).  Collapse
 * byte-identical boundary records before planning, retaining every distinct
 * evidence item.  A repeated identity with different non-evidence meaning is
 * a real ambiguity and remains a refusal. */
function normalizeScopedBoundaries(boundaries) {
  const byId = new Map();
  for (const boundary of boundaries) {
    if (!plain(boundary) || !boundaryId(boundary.id)) throw new Error('Invalid repository boundary candidate');
    const {evidence = [], ...identity} = boundary;
    if (!Array.isArray(evidence)) throw new Error('Invalid repository boundary evidence');
    const existing = byId.get(boundary.id);
    if (!existing) {
      byId.set(boundary.id, {identity, evidence: [...evidence]});
      continue;
    }
    if (sha(existing.identity) !== sha(identity)) throw new Error(`Conflicting repository boundary identity: ${boundary.id}`);
    existing.evidence.push(...evidence);
  }
  return [...byId.values()].map(({identity, evidence}) => {
    const unique = new Map(evidence.map(entry => [sha(entry), entry]));
    return Object.freeze({...identity, evidence: [...unique.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, entry]) => entry)});
  }).sort((left, right) => left.id.localeCompare(right.id));
}

/** Verify a portable plan before it is allowed to select a capture or model.
 * The plan may cross a queue or object store, so a digest-shaped string is not
 * evidence of integrity.  Requests are independently sealed as well: this
 * prevents a valid outer object from being spliced with a stale request. */
export function verifyUniversalDependencyFabricPlan(plan) {
  if (!plain(plan) || plan.kind !== 'WorldsUniversalDependencyFabricPlan' || plan.version !== 1 || plan.status !== 'classification-required' || !hash(plan.digest) || !sourceCoordinate(plan.source) || !hash(plan.discoveryDigest) || !plain(plan.target) || !runtimeId(plan.target.runtimeId) || !hash(plan.resolutionDigest) || !Array.isArray(plan.requests) || !plain(plan.policy)) throw new Error('Universal dependency fabric plan is malformed');
  const { digest: planDigest, ...body } = plan;
  if (sha(body) !== planDigest) throw new Error('Universal dependency fabric plan digest mismatch');
  const seen = new Set();
  for (const request of plan.requests) {
    if (!plain(request) || request.kind !== 'WorldsDependencyClassificationRequest' || request.version !== 1 || !hash(request.digest) || !sourceCoordinate(request.source) || request.source.commit !== plan.source.commit || request.source.tree !== plan.source.tree || request.discoveryDigest !== plan.discoveryDigest || request.targetRuntimeId !== plan.target.runtimeId || !boundaryId(request.boundaryId) || typeof request.serviceId !== 'string' || !request.serviceId || request.serviceId.length > 96 || typeof request.candidateKind !== 'string' || !request.candidateKind || typeof request.semantics !== 'string' || !request.semantics || typeof request.transport !== 'string' || !request.transport || !plain(request.policy)) throw new Error('Universal dependency fabric request is malformed or outside its plan');
    const { digest: requestDigest, ...requestBody } = request;
    if (sha(requestBody) !== requestDigest || seen.has(request.boundaryId)) throw new Error('Universal dependency fabric request digest mismatch or duplicate boundary');
    seen.add(request.boundaryId);
  }
  return Object.freeze(plan);
}

/** Verify a learned fabric before it is composed into a private world. */
export function verifyUniversalDependencyFabricResolution(fabric) {
  if (!plain(fabric) || fabric.kind !== 'WorldsUniversalDependencyFabricResolution' || fabric.version !== 1 || !['partial', 'resolved'].includes(fabric.status) || !hash(fabric.digest) || !hash(fabric.planDigest) || !sourceCoordinate(fabric.source) || !Array.isArray(fabric.resolved) || !Array.isArray(fabric.pending) || !plain(fabric.policy)) throw new Error('Universal dependency fabric resolution is malformed');
  const { digest: fabricDigest, ...body } = fabric;
  if (sha(body) !== fabricDigest) throw new Error('Universal dependency fabric resolution digest mismatch');
  const ids = [...fabric.resolved, ...fabric.pending].map(item => item?.boundaryId);
  if (ids.some(value => !boundaryId(value)) || new Set(ids).size !== ids.length || (fabric.status === 'resolved' && fabric.pending.length !== 0)) throw new Error('Universal dependency fabric resolution coverage is invalid');
  return Object.freeze(fabric);
}

/**
 * Turns repository discovery into a target-bound dependency fabric plan.
 * This is deliberately protocol-neutral: a package, import, URL, or service
 * name is only a candidate. Every candidate starts with public egress denied
 * and must be satisfied by a private service, a validated simulator model, or
 * a bounded owned observation which can be cached for the exact source target.
 */
export function compileUniversalDependencyFabricPlan({ discovery, targetRuntimeId } = {}) {
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || !plain(discovery.capsule) || !Array.isArray(discovery.runtimeCandidates) || !Array.isArray(discovery.boundaryCandidates)) throw new Error('Pinned repository discovery required');
  if (!runtimeId(targetRuntimeId) || !discovery.runtimeCandidates.some(candidate => candidate?.id === targetRuntimeId)) throw new Error('An exact discovered target runtime is required');
  const target = discovery.runtimeCandidates.find(candidate => candidate.id === targetRuntimeId);
  const evidencePaths = new Set((target.evidence ?? []).map(entry => entry?.path).filter(path => typeof path === 'string'));
  const dockerfile = /^container:(.+)$/.exec(targetRuntimeId)?.[1];
  // Runtime candidates are usually anchored by a manifest rather than every
  // executable source file. Scope source boundaries to that manifest's
  // directory, so a Node/Go/Python target sees its own entrypoint traffic
  // without absorbing sibling applications in a monorepo.
  const targetRoots = new Set([
    ...(dockerfile === undefined ? [] : [dockerfile.includes('/') ? dockerfile.slice(0, dockerfile.lastIndexOf('/')) : '']),
    ...(target.evidence ?? []).map(entry => typeof entry?.path === 'string' ? (entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '') : null).filter(value => value !== null),
  ]);
  // SDK manifest dependencies belong to their manifest target. Other source
  // boundaries are retained conservatively for runtime classification because
  // their call graph may cross an entrypoint through dynamic dispatch.
  const runtimeRoots = discovery.runtimeCandidates.flatMap(candidate => {
    const candidateDockerfile = /^container:(.+)$/.exec(candidate?.id ?? '')?.[1];
    const paths = [
      ...(candidateDockerfile === undefined ? [] : [candidateDockerfile]),
      ...((candidate?.evidence ?? []).map(entry => entry?.path).filter(value => typeof value === 'string')),
    ];
    return paths.map(value => value.includes('/') ? value.slice(0, value.lastIndexOf('/')) : '');
  });
  const boundaries = discovery.boundaryCandidates.filter(boundary => boundary?.id && (boundary.evidence ?? []).some(entry => {
    const candidatePath = entry?.path;
    if (typeof candidatePath !== 'string') return false;
    if (evidencePaths.has(candidatePath)) return true;
    // Assign a source boundary to its nearest declared runtime root. A root
    // module owns shared/root code, but must not absorb a nested frontend,
    // worker, or service merely because its path prefix is empty.
    const owner = runtimeRoots.filter(root => root === '' || candidatePath === root || candidatePath.startsWith(`${root}/`)).sort((left, right) => right.length - left.length)[0];
    return owner !== undefined && targetRoots.has(owner);
  }));
  const scopedDiscovery = { ...discovery, boundaryCandidates: normalizeScopedBoundaries(boundaries) };
  const resolution = compileDependencyResolution({ discovery: scopedDiscovery });
  const requests = resolution.entries.map(entry => {
    const boundary = entry.boundary, sourceEvidence = boundary.evidence?.[0] ?? null;
    const body = {
      kind: 'WorldsDependencyClassificationRequest', version: 1,
      source: discovery.capsule.source, discoveryDigest: discovery.capsule.discoveryDigest,
      // Some discovery adapters retain a structured target coordinate. Never
      // stringify it into the accidental service identity "object-object";
      // the stable boundary identity is the universal fallback.
      targetRuntimeId, boundaryId: boundary.id, serviceId: serviceId(typeof boundary.target === 'string' ? boundary.target : boundary.id),
      candidateKind: boundary.kind, semantics: boundary.semantics ?? 'runtime-classification-required',
      transport: typeof boundary.protocol === 'string' ? boundary.protocol : /^static-(?:literal|dynamic)-http-(?:request|origin)$/.test(boundary.semantics ?? '') ? 'http' : 'runtime-classification-required',
      evidence: sourceEvidence,
      policy: { publicEgress: 'denied', observation: 'owned-bounded', simulation: 'stateful-model-or-private-service', reuse: 'content-addressed' },
    };
    return Object.freeze({ ...body, digest: sha(body) });
  }).sort((left, right) => left.boundaryId.localeCompare(right.boundaryId));
  if (new Set(requests.map(request => request.boundaryId)).size !== requests.length || requests.some(request => !hash(request.digest))) throw new Error('Dependency fabric request identity is invalid');
  const body = {
    kind: 'WorldsUniversalDependencyFabricPlan', version: 1, status: 'classification-required',
    source: discovery.capsule.source, discoveryDigest: discovery.capsule.discoveryDigest,
    target: { runtimeId: targetRuntimeId, runtime: target.runtime },
    resolutionDigest: resolution.digest, requests,
    policy: { developerSuppliedImages: 'forbidden', productionCredentials: 'forbidden', publicEgress: 'denied-until-explicit-canary', unknownProtocol: 'owned-bounded-observation-then-model' },
  };
  return Object.freeze({ ...body, digest: sha(body) });
}

/**
 * Plan the entire executable surface of one pinned repository.  This is the
 * repository-level entry point: callers cannot accidentally choose one
 * convenient runtime from a monorepo and present that as full coverage.  The
 * individual plans retain their target-local boundary scope and are suitable
 * for independent materialization and scheduling.
 */
export function compileUniversalDependencyFabricPlans({discovery} = {}) {
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || !plain(discovery.capsule) || !Array.isArray(discovery.runtimeCandidates) || !discovery.runtimeCandidates.length) throw new Error('Pinned discovery with executable runtime candidates is required');
  const targetRuntimeIds = discovery.runtimeCandidates.map(candidate => candidate?.id);
  if (targetRuntimeIds.some(candidate => !runtimeId(candidate)) || new Set(targetRuntimeIds).size !== targetRuntimeIds.length) throw new Error('Discovery runtime candidates must have unique exact identities');
  const plans = targetRuntimeIds.sort().map(targetRuntimeId => compileUniversalDependencyFabricPlan({discovery, targetRuntimeId}));
  const body = {kind: 'WorldsUniversalDependencyFabricPlanSet', version: 1, status: 'planned', source: discovery.capsule.source, discoveryDigest: discovery.capsule.discoveryDigest, targetRuntimeIds: Object.freeze(targetRuntimeIds.sort()), plans: Object.freeze(plans), coverage: {discoveredExecutableTargets: targetRuntimeIds.length, plannedExecutableTargets: plans.length, complete: plans.length === targetRuntimeIds.length}};
  return Object.freeze({...body, digest: sha(body)});
}

/** Verify the repository-wide coverage statement independently of the
 * individual plans. This is the admission boundary for a scheduler: it may
 * fan targets out in parallel only after it knows none were silently omitted. */
export function verifyUniversalDependencyFabricPlanSet(planSet) {
  if (!plain(planSet) || planSet.kind !== 'WorldsUniversalDependencyFabricPlanSet' || planSet.version !== 1 || planSet.status !== 'planned' || !hash(planSet.digest) || !sourceCoordinate(planSet.source) || !hash(planSet.discoveryDigest) || !Array.isArray(planSet.targetRuntimeIds) || !Array.isArray(planSet.plans) || !plain(planSet.coverage)) throw new Error('Universal dependency fabric plan set is malformed');
  const { digest: setDigest, ...body } = planSet;
  if (sha(body) !== setDigest) throw new Error('Universal dependency fabric plan set digest mismatch');
  const targetIds = [...planSet.targetRuntimeIds];
  if (targetIds.some(value => !runtimeId(value)) || new Set(targetIds).size !== targetIds.length || targetIds.length !== planSet.plans.length || planSet.coverage.discoveredExecutableTargets !== targetIds.length || planSet.coverage.plannedExecutableTargets !== targetIds.length || planSet.coverage.complete !== true) throw new Error('Universal dependency fabric plan set coverage is incomplete');
  const planned = planSet.plans.map(verifyUniversalDependencyFabricPlan);
  if (planned.some(plan => plan.source.commit !== planSet.source.commit || plan.source.tree !== planSet.source.tree || plan.discoveryDigest !== planSet.discoveryDigest) || new Set(planned.map(plan => plan.target.runtimeId)).size !== planned.length || planned.some(plan => !targetIds.includes(plan.target.runtimeId))) throw new Error('Universal dependency fabric plan set has mismatched target coverage');
  return Object.freeze(planSet);
}

/**
 * Turn discovery into a complete, worker-owned capture queue.  This is the
 * handoff from static intake to isolated execution: callers provide neither a
 * provider list nor an emulator image.  Protocol-aware lanes use a private
 * recorder; every other boundary receives a sealed bounded-observation lane.
 */
export function compileUniversalDependencyCaptureSchedule({discovery, planSet} = {}) {
  const verified = verifyUniversalDependencyFabricPlanSet(planSet);
  if (!plain(discovery) || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || !plain(discovery.capsule) || !sourceCoordinate(discovery.capsule.source) || discovery.capsule.source.commit !== verified.source.commit || discovery.capsule.source.tree !== verified.source.tree || discovery.capsule.discoveryDigest !== verified.discoveryDigest) throw new Error('Pinned discovery does not match the dependency fabric plan set');
  const protocol = new Set(['grpc', 'http', 'binary', 'queue', 'streaming']);
  const jobs = verified.plans.flatMap(plan => plan.requests.map(request => Object.freeze({
    id: `capture-${sha({planDigest: plan.digest, boundaryId: request.boundaryId}).slice(7, 31)}`,
    targetRuntimeId: plan.target.runtimeId,
    boundaryId: request.boundaryId,
    requestDigest: request.digest,
    transport: request.transport,
    lane: protocol.has(request.transport) ? 'private-protocol-capture' : 'bounded-runtime-classification',
    prerequisites: ['worker-materialized-source', 'private-egress-denied', 'worker-owned-observer'],
    completion: protocol.has(request.transport) ? 'content-addressed-replay-model-or-explicit-frontier' : 'validated-stateful-model-or-explicit-frontier',
  }))).sort((left, right) => left.id.localeCompare(right.id));
  if (new Set(jobs.map(job => job.id)).size !== jobs.length || new Set(jobs.map(job => `${job.targetRuntimeId}\0${job.boundaryId}`)).size !== jobs.length) throw new Error('Dependency capture schedule has duplicate target-bound jobs');
  const targets = verified.plans.map(plan => ({runtimeId: plan.target.runtimeId, jobCount: jobs.filter(job => job.targetRuntimeId === plan.target.runtimeId).length})).sort((left, right) => left.runtimeId.localeCompare(right.runtimeId));
  const body = {kind: 'WorldsUniversalDependencyCaptureSchedule', version: 1, status: 'scheduled', source: verified.source, discoveryDigest: verified.discoveryDigest, planSetDigest: verified.digest, targets, jobs, policy: {developerSuppliedProviderConfiguration: 'forbidden', publicEgress: 'denied', unknownDependency: 'bounded-private-observation', reuse: 'content-addressed-model-or-checkpoint'}};
  return Object.freeze({...body, digest: sha(body)});
}

export function verifyUniversalDependencyCaptureSchedule({schedule, discovery, planSet} = {}) {
  if (!plain(schedule) || schedule.kind !== 'WorldsUniversalDependencyCaptureSchedule' || schedule.version !== 1 || schedule.status !== 'scheduled' || !hash(schedule.digest)) throw new Error('Universal dependency capture schedule is malformed');
  const expected = compileUniversalDependencyCaptureSchedule({discovery, planSet});
  if (JSON.stringify(schedule) !== JSON.stringify(expected)) throw new Error('Universal dependency capture schedule is not the complete pinned plan-set handoff');
  return expected;
}

/**
 * Feed only worker-owned, bounded protocol observations into the shared model
 * resolver.  The resolver validates and persists models atomically, so a
 * later target on another stack can reuse the exact model without a provider
 * credential or a caller-supplied image.  Missing observations stay pending;
 * this function never fabricates a protocol from an SDK name.
 */
export async function resolveUniversalDependencyFabricPlan({ plan, resolver, observations = [], checkpointDirectory, key, opaqueKey } = {}) {
  plan = verifyUniversalDependencyFabricPlan(plan);
  if (!Array.isArray(observations)) throw new Error('Dependency observations must be an array');
  if (checkpointDirectory !== undefined && (typeof checkpointDirectory !== 'string' || !checkpointDirectory)) throw new Error('Protocol checkpoint cache directory must be an owned directory path');
  const requests = new Map(plan.requests.map(request => [request.boundaryId, request]));
  const seen = new Set(), resolved = [], pending = [], checkpointArtifacts = {};
  for (const observation of observations) {
    if (!plain(observation) || !boundaryId(observation.boundaryId) || !requests.has(observation.boundaryId) || seen.has(observation.boundaryId)) throw new Error('Invalid or unrelated dependency observation');
    seen.add(observation.boundaryId);
    const request = requests.get(observation.boundaryId);
    // A semantic candidate may satisfy an HTTP boundary as well as an
    // unclassified one.  Protocol replay remains available below for byte
    // exact traffic, but it must not prevent a learned stateful model from
    // being selected and reused across stacks.
    if (observation.candidate !== undefined) {
      if (!['http', 'runtime-classification-required'].includes(request.transport) || !resolver || typeof resolver.resolve !== 'function' || !resolver.catalog || typeof resolver.catalog.describe !== 'function') throw new Error('Owned service resolver and catalog required for semantic dependency observation');
      if (Object.keys(observation).some(key => !['boundaryId', 'worldId', 'artifactDigest', 'requestDigest', 'candidate', 'validateCandidate'].includes(key)) || !id(observation.worldId) || !hash(observation.artifactDigest) || !hash(observation.requestDigest) || !plain(observation.candidate) || observation.validateCandidate !== undefined && typeof observation.validateCandidate !== 'function') throw new Error('Invalid semantic dependency observation');
      const evidenceDigest = resolver.catalog.describe(observation.candidate).inputDigest;
      const result = await resolver.resolve({
        requestKey: observationId({ planDigest: plan.digest, boundaryId: request.boundaryId, worldId: observation.worldId, requestDigest: observation.requestDigest }),
        serviceId: request.serviceId,
        evidenceDigest,
        observation: { worldId: observation.worldId, artifactDigest: observation.artifactDigest, requestDigest: observation.requestDigest },
      }, { resolveEvidence: async () => observation.candidate, validateCandidate: observation.validateCandidate });
      resolved.push({ boundaryId: request.boundaryId, requestDigest: request.digest, result });
      continue;
    }
    if (request.transport === 'grpc') {
      if (Object.keys(observation).some(key => !['boundaryId', 'requirement', 'checkpoint'].includes(key))) throw new Error('Invalid gRPC dependency observation');
      const model = admitGrpcReplayModel({ requirement: observation.requirement, checkpoint: observation.checkpoint, key });
      if (model.source.commit !== plan.source.commit || model.source.tree !== plan.source.tree || model.boundaryId !== request.boundaryId) throw new Error('gRPC model is not bound to this source dependency request');
      if (checkpointDirectory !== undefined) checkpointArtifacts[request.boundaryId] = persistGrpcReplayCheckpoint({ directory: checkpointDirectory, checkpoint: observation.checkpoint, key });
      resolved.push({ boundaryId: request.boundaryId, requestDigest: request.digest, result: { resolved: true, modelId: model.digest, model } });
      continue;
    }
    if (['http', 'binary', 'queue', 'streaming'].includes(request.transport)) {
      if (Object.keys(observation).some(key => !['boundaryId', 'protocolObservation', 'checkpoint'].includes(key))) throw new Error('Invalid opaque protocol dependency observation');
      const model = admitOpaqueTlsReplayModel({ observation: observation.protocolObservation, checkpoint: observation.checkpoint, key: opaqueKey });
      if (model.source.commit !== plan.source.commit || model.source.tree !== plan.source.tree || model.boundaryId !== request.boundaryId || model.protocol !== request.transport) throw new Error('Opaque protocol model is not bound to this source dependency request');
      if (checkpointDirectory !== undefined) checkpointArtifacts[request.boundaryId] = persistOpaqueTlsReplayCheckpoint({ directory: checkpointDirectory, checkpoint: observation.checkpoint, key: opaqueKey });
      resolved.push({ boundaryId: request.boundaryId, requestDigest: request.digest, result: { resolved: true, modelId: model.digest, model } });
      continue;
    }
    if (request.transport !== 'runtime-classification-required') throw new Error(`Protocol-specific resolver required for ${request.transport} boundary ${request.boundaryId}`);
    if (!resolver || typeof resolver.resolve !== 'function' || !resolver.catalog || typeof resolver.catalog.describe !== 'function') throw new Error('Owned service resolver and catalog required for generic dependency observation');
    if (Object.keys(observation).some(key => !['boundaryId', 'worldId', 'artifactDigest', 'requestDigest', 'candidate'].includes(key)) || !id(observation.worldId) || !hash(observation.artifactDigest) || !hash(observation.requestDigest) || !plain(observation.candidate)) throw new Error('Invalid generic dependency observation');
    const evidenceDigest = resolver.catalog.describe(observation.candidate).inputDigest;
    const result = await resolver.resolve({
      requestKey: observationId({ planDigest: plan.digest, boundaryId: request.boundaryId, worldId: observation.worldId, requestDigest: observation.requestDigest }),
      serviceId: request.serviceId,
      evidenceDigest,
      observation: { worldId: observation.worldId, artifactDigest: observation.artifactDigest, requestDigest: observation.requestDigest },
    }, { resolveEvidence: async () => observation.candidate });
    resolved.push({ boundaryId: request.boundaryId, requestDigest: request.digest, result });
  }
  for (const request of plan.requests) if (!seen.has(request.boundaryId)) pending.push({ boundaryId: request.boundaryId, requestDigest: request.digest, transport: request.transport, nextAction: request.transport === 'runtime-classification-required' ? 'owned-bounded-observation' : `owned-${request.transport}-observation-and-protocol-resolver` });
  const body = { kind: 'WorldsUniversalDependencyFabricResolution', version: 1, planDigest: plan.digest, source: plan.source, status: pending.length ? 'partial' : 'resolved', resolved: resolved.sort((a, b) => a.boundaryId.localeCompare(b.boundaryId)), pending: pending.sort((a, b) => a.boundaryId.localeCompare(b.boundaryId)), policy: plan.policy };
  // Cache paths are deliberately non-enumerable: they are engine-local
  // delivery handles, never part of a portable fabric/world identity.
  const resolution = { ...body, digest: sha(body) };
  Object.defineProperty(resolution, 'checkpointArtifacts', { value: Object.freeze(checkpointArtifacts), enumerable: false, writable: false, configurable: false });
  return Object.freeze(resolution);
}

/**
 * Convert sealed bootstrap observations into the only configuration bindings a
 * composed world accepts. Endpoint variables and CA locations are not guessed
 * from package names: each is tied to the exact fabric, source boundary,
 * private network, denied egress, and completed cleanup observation.
 */
export function deriveUniversalDependencyRuntimeBindings({ fabric, observations = [] } = {}) {
  fabric = verifyUniversalDependencyFabricResolution(fabric);
  if (fabric.status !== 'resolved' || !Array.isArray(observations)) throw new Error('Complete universal dependency fabric and binding observations required');
  const resolved = new Map(fabric.resolved.map(item => [item?.boundaryId, item]));
  if (resolved.size !== fabric.resolved.length || !resolved.size) throw new Error('Fabric resolution identities are invalid');
  const bound = new Set(), bindings = [];
  for (const observation of observations) {
    if (!plain(observation) || Object.keys(observation).some(key => !['kind', 'version', 'status', 'fabricDigest', 'source', 'boundaryId', 'providerId', 'hostname', 'configuration', 'trust', 'privateNetwork', 'publicEgressDenied', 'cleanupVerified', 'digest'].includes(key)) || observation.kind !== 'WorldsDependencyRuntimeBindingObservation' || observation.version !== 1 || observation.status !== 'observed' || observation.fabricDigest !== fabric.digest || !plain(observation.source) || observation.source.commit !== fabric.source.commit || observation.source.tree !== fabric.source.tree || !boundaryId(observation.boundaryId) || !resolved.has(observation.boundaryId) || bound.has(observation.boundaryId) || !id(observation.providerId) || !hostname(observation.hostname) || !plain(observation.configuration) || Object.keys(observation.configuration).sort().join(',') !== 'key,value' || !envName(observation.configuration.key) || observation.configuration.value !== `https://${observation.hostname}` || !plain(observation.trust) || Object.keys(observation.trust).sort().join(',') !== 'key,mountPath' || !envName(observation.trust.key) || typeof observation.trust.mountPath !== 'string' || !observation.trust.mountPath.startsWith('/') || observation.trust.mountPath.includes('..') || observation.privateNetwork !== true || observation.publicEgressDenied !== true || observation.cleanupVerified !== true || !hash(observation.digest)) throw new Error('Invalid sealed dependency runtime binding observation');
    const { digest, ...body } = observation;
    if (sha(body) !== digest) throw new Error('Dependency runtime binding observation digest mismatch');
    const model = resolved.get(observation.boundaryId)?.result?.model;
    const contract = model?.contract ?? resolved.get(observation.boundaryId)?.result?.contract;
    const selected = ['WorldsGrpcReplayModel', 'WorldsOpaqueTlsReplayModel'].includes(model?.kind)
      ? observation.providerId === model.runtime?.cell
      : plain(contract) && Array.isArray(contract.providers) && contract.providers.length === 1 && contract.providers[0]?.id === observation.providerId;
    if (!selected) throw new Error('Runtime binding observation does not select its resolved simulator provider');
    bound.add(observation.boundaryId);
    bindings.push(Object.freeze({ boundaryId: observation.boundaryId, hostname: observation.hostname, providerId: observation.providerId, configuration: structuredClone(observation.configuration), trust: { key: observation.trust.key, value: observation.trust.mountPath }, observationDigest: observation.digest }));
  }
  if (bound.size !== resolved.size) throw new Error('Every resolved dependency needs a sealed runtime binding observation');
  return Object.freeze(bindings.sort((a, b) => a.boundaryId.localeCompare(b.boundaryId)));
}
