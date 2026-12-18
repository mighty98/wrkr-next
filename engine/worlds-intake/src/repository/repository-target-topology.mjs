import { createHash } from 'node:crypto';
import { compilePrivateRegistryEscalation } from '@thewrkr/worlds-intake/core/private-registry-escalation';
const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const list = (value, name) => { if (!Array.isArray(value) || new Set(value).size !== value.length || value.some(item => !id(item))) throw new Error(`${name} must be unique identifiers`); return [...value].sort(); };
const evidencePaths = item => new Set((item?.evidence ?? []).map(entry => entry?.path).filter(path => typeof path === 'string'));
const find = (items, key, value, name) => { const item = items?.find(item => item?.[key] === value); if (!item) throw new Error(`${name} is not a discovered candidate`); return item; };
function refusal(discovery, code, message, evidence = []) { return Object.freeze({ kind: 'SourceBoundTargetTopology', version: 1, status: 'insufficient-evidence', source: discovery.source, discoveryDigest: discovery.capsule?.discoveryDigest, refusal: { code, message, evidence }, digest: sha({ code, discoveryDigest: discovery.capsule?.discoveryDigest, evidence }) }); }
/** Derives an owned route topology only from exact discovery coordinates plus
 * declared state handles and prevalidated provider-contract bindings. It never
 * treats environment values, image names, or a plausible simulator as proof. */
export function synthesizeSourceBoundTargetTopology({ discovery, route, stateBindings = [], providerBindings, serviceBindings = [], registryCredentialStatus = 'missing' } = {}) {
  if (!discovery || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || !discovery.source || !Array.isArray(discovery.runtimeCandidates) || !Array.isArray(discovery.startCandidates)) throw new Error('Proposed repository discovery required');
  if (!route || typeof route !== 'object' || !id(route.runtimeId) || !id(route.startCandidateId)) throw new Error('Exact route runtime and start candidates required');
  const runtime = find(discovery.runtimeCandidates, 'id', route.runtimeId, 'Route runtime'); const start = find(discovery.startCandidates, 'id', route.startCandidateId, 'Route start');
  const routePaths = new Set([...evidencePaths(runtime), ...evidencePaths(start)]);
  const relatedUncertainty = (discovery.uncertainties ?? []).filter(item => (item.evidence ?? []).some(entry => routePaths.has(entry?.path)));
  if (relatedUncertainty.length) {
    const base = relatedUncertainty.filter(item => item.code === 'DOCKERFILE_BASE_RESOLUTION_REQUIRED');
    if (base.length === relatedUncertainty.length) {
      const bases = base.flatMap(item => item.evidence ?? []).map(item => ({ path: item.path, digest: item.digest, line: item.line, image: item.image })).sort((a,b) => `${a.path}:${a.line}:${a.image}`.localeCompare(`${b.path}:${b.line}:${b.image}`));
      if (!bases.length || bases.some(item => typeof item.path !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(item.digest ?? '') || !Number.isSafeInteger(item.line) || item.line < 1 || typeof item.image !== 'string' || !item.image || /@sha256:/i.test(item.image))) throw new Error('Dockerfile base-resolution evidence is malformed');
      const requestBody = { kind: 'DockerfileBaseResolutionRequest', version: 1, source: discovery.source, discoveryDigest: discovery.capsule?.discoveryDigest, runtimeId: runtime.id, bases };
      const request = { ...requestBody, digest: sha(requestBody) };
      const registryEscalations=bases.filter(base=>/^[^/]+\.[^/]+\//.test(base.image)).map(base=>compilePrivateRegistryEscalation({source:{commit:discovery.source.commit,path:base.path,digest:base.digest,line:base.line},reference:base.image,credentialStatus:registryCredentialStatus}));
      return Object.freeze({ kind: 'SourceBoundTargetTopology', version: 1, status: 'base-resolution-required', source: discovery.source, discoveryDigest: discovery.capsule?.discoveryDigest, resolutionRequest: request, registryEscalations, digest: sha({request,registryEscalations}) });
    }
    return refusal(discovery, 'TARGET_TOPOLOGY_UNCERTAIN', 'Selected route has unresolved source topology evidence.', relatedUncertainty);
  }
  const services=Array.isArray(route.serviceDependencies)?route.serviceDependencies:[];
  if(services.some(item=>!item||typeof item.id!=='string'||typeof item.hostname!=='string'||!item.source||typeof item.source.path!=='string'||!/^sha256:[a-f0-9]{64}$/.test(item.source.digest??'')||!Number.isSafeInteger(item.source.line)))throw new Error('Selected service dependencies need exact source coordinates');
  if(!Array.isArray(serviceBindings)||serviceBindings.some(item=>!item||typeof item.id!=='string'||!['simulator','owned-service','observed-private-route'].includes(item.mode)||typeof item.handle!=='string'||!item.handle))throw new Error('Service bindings require accepted mode and handle');
  const missingService=services.find(service=>!serviceBindings.some(binding=>binding.id===service.id));if(missingService)return refusal(discovery,'TARGET_SERVICE_BINDING_MISSING','Selected service dependency needs an accepted simulator, owned binding, or private-route observation.',[missingService]);
  const stateIds = list(route.stateIds ?? [], 'route.stateIds'); const boundaryIds = list(route.boundaryIds ?? [], 'route.boundaryIds');
  if (!Array.isArray(stateBindings) || stateBindings.some(binding => !binding || !id(binding.id) || binding.mode !== 'owned-state' || typeof binding.handle !== 'string' || !binding.handle)) throw new Error('State bindings require discovered id and owned-state handle');
  if (stateBindings.length !== stateIds.length || stateBindings.some(binding => !stateIds.includes(binding.id))) return refusal(discovery, 'TARGET_STATE_BINDING_MISSING', 'Every selected state candidate needs an owned state handle.');
  const stateCandidates = stateIds.map(stateId => find(discovery.stateCandidates, 'id', stateId, 'Route state')); const unresolvedState = stateCandidates.find(candidate => candidate.restoration === 'unresolved'); if (unresolvedState) return refusal(discovery, 'TARGET_STATE_RESTORATION_UNRESOLVED', 'Selected state has no owned restoration contract.', [unresolvedState]); const states = stateIds.map((stateId, index) => { const candidate = stateCandidates[index]; const binding = stateBindings.find(item => item.id === stateId); return { id: stateId, kind: candidate.kind, domain: candidate.domain, handle: binding.handle }; });
  if (!providerBindings || providerBindings.kind !== 'RepositoryCapabilityBindings' || providerBindings.discoveryDigest !== discovery.capsule?.discoveryDigest) return refusal(discovery, 'TARGET_PROVIDER_BINDINGS_MISSING', 'Selected provider boundaries need bindings from this exact discovery.');
  try {
    const providers = boundaryIds.map(boundaryId => { find(discovery.boundaryCandidates, 'id', boundaryId, 'Route boundary'); const binding = providerBindings.bindings?.find(item => item.boundaryId === boundaryId); if (!binding || binding.status !== 'model-bound') throw Object.assign(new Error('provider boundary unresolved'), { boundaryId }); return { boundaryId, target: binding.target, modelId: binding.modelId, providerId: binding.providerId, contractDigest: binding.contractDigest }; });
    return Object.freeze({ kind: 'SourceBoundTargetTopology', version: 1, status: 'route-ready', source: discovery.source, discoveryDigest: discovery.capsule?.discoveryDigest, route: { runtime, start }, states, providers, digest: sha({ source: discovery.source, discoveryDigest: discovery.capsule?.discoveryDigest, runtime, start, states, providers }) });
  }
  catch (error) { if (error?.boundaryId) return refusal(discovery, 'TARGET_PROVIDER_CONTRACT_UNRESOLVED', 'Selected provider boundary lacks a matching validated contract.', [{ boundaryId: error.boundaryId }]); throw error; }
}
/** Validate a worker-supplied immutable resolution without fetching or building.
 * The next stage may use this plan only after independently obtaining digests. */
export function admitDockerfileBaseResolution({ request, resolutions } = {}) {
  if (!request || request.kind !== 'DockerfileBaseResolutionRequest' || request.version !== 1 || !Array.isArray(request.bases) || !/^sha256:[a-f0-9]{64}$/.test(request.digest ?? '')) throw new Error('Exact Dockerfile base-resolution request required');
  const body = { kind: request.kind, version: request.version, source: request.source, discoveryDigest: request.discoveryDigest, runtimeId: request.runtimeId, bases: request.bases };
  if (sha(body) !== request.digest) throw new Error('Dockerfile base-resolution request identity mismatch');
  if (!Array.isArray(resolutions) || resolutions.length !== request.bases.length) throw new Error('Every requested Dockerfile base needs exactly one resolution');
  const key = item => `${item.path}:${item.line}:${item.image}`;
  const expected = request.bases.map(key).sort(), actual = resolutions.map(item => key(item)).sort();
  if (new Set(actual).size !== actual.length || JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Dockerfile base resolutions are missing, duplicated, or unrelated');
  for (const item of resolutions) if (!/^sha256:[a-f0-9]{64}$/.test(item?.resolvedDigest ?? '')) throw new Error('Dockerfile base resolution requires immutable digest');
  const plan = { kind: 'DockerfileBaseResolutionPlan', version: 1, requestDigest: request.digest, source: request.source, discoveryDigest: request.discoveryDigest, runtimeId: request.runtimeId, bases: resolutions.map(item => ({ path:item.path,line:item.line,image:item.image,resolvedDigest:item.resolvedDigest })).sort((a,b)=>key(a).localeCompare(key(b))) };
  return Object.freeze({ ...plan, digest: sha(plan) });
}

/** Admit a worker-owned image-frontier receipt as the exact fulfillment of a
 * prior Dockerfile target-topology request. This is intentionally separate from
 * the generic legacy array form: callers cannot turn an unbound digest list
 * into route authorization. */
export function admitDockerfileBaseResolutionReceipt({ request, receipt } = {}) {
  if (!receipt || receipt.kind !== 'WorldsImageFrontierResolution' || receipt.version !== 1 || receipt.status !== 'resolved' || receipt.topology?.kind !== 'dockerfile' || !Array.isArray(receipt.topology.resolutions) || !Array.isArray(receipt.topology.unresolved) || receipt.topology.unresolved.length || !/^sha256:[a-f0-9]{64}$/.test(receipt.digest ?? '')) throw new Error('Complete Dockerfile image-frontier resolution receipt required');
  const body = { kind: receipt.kind, version: receipt.version, status: receipt.status, source: receipt.source, discoveryDigest: receipt.discoveryDigest, observationDigest: receipt.observationDigest, backend: receipt.backend, policy: receipt.policy, topology: receipt.topology, topologyDigest: receipt.topologyDigest };
  if (sha(body) !== receipt.digest || receipt.policy?.execution !== 'not-authorized' || receipt.policy?.network !== 'explicit-owned-backend' || receipt.policy?.registryLookup !== true || receipt.policy?.daemonLookup !== true || receipt.backend?.kind !== 'docker-engine' || !id(receipt.backend.id)) throw new Error('Image-frontier receipt authenticity or authority mismatch');
  if (!request || request.source?.commit !== receipt.source?.commit || request.source?.tree !== receipt.source?.tree || request.discoveryDigest !== receipt.discoveryDigest) throw new Error('Image-frontier receipt is not for this pinned target topology');
  const resolutions = receipt.topology.resolutions.map(item => {
    if (item?.sourceDigest !== receipt.topology.digest || !item?.sourceRange || !Number.isSafeInteger(item.sourceRange.startLine) || item.sourceRange.startLine !== item.sourceRange.endLine || typeof item.reference !== 'string' || !/^.+@sha256:[a-f0-9]{64}$/i.test(item.resolvedReference ?? '') || !/^sha256:[a-f0-9]{64}$/i.test(item.imageId ?? '')) throw new Error('Image-frontier receipt has malformed coordinate or immutable identity');
    return { path: receipt.topology.path, line: item.sourceRange.startLine, image: item.reference, resolvedDigest: item.resolvedReference.slice(item.resolvedReference.lastIndexOf('@') + 1) };
  });
  return admitDockerfileBaseResolution({ request, resolutions });
}
