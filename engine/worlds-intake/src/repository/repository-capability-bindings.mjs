import { createHash } from 'node:crypto';
const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
// Provider contracts permit dotted provider identities (for example a literal
// external host such as `api.acme.test`). Keep intake binding compatible with
// that contract surface; normalization below still gives deterministic joins.
const identifier = value => typeof value === 'string' && /^[a-z][a-z0-9_.-]{0,127}$/i.test(value) && !['__proto__', 'prototype', 'constructor'].includes(value);
const normalize = value => value.toLowerCase().replace(/^@[^/]+\//, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
/**
 * Join repository discovery to previously validated provider models. This is a
 * deterministic name binding only: it never manufactures a model, a request,
 * or an assertion for an unknown boundary.
 */
export function bindRepositoryCapabilities({ discovery, models } = {}) {
  if (!discovery || discovery.kind !== 'RepositoryDiscovery' || discovery.status !== 'proposed' || !Array.isArray(discovery.boundaryCandidates) || !Array.isArray(models)) throw new Error('Repository discovery and validated models required');
  const available = new Map();
  for (const model of models) {
    if (!model || typeof model.modelId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(model.modelId) || !model.contract || !Array.isArray(model.contract.providers)) throw new Error('Invalid validated model');
    for (const provider of model.contract.providers) {
      if (!identifier(provider.id)) throw new Error('Invalid model provider id');
      const key = normalize(provider.id); if (available.has(key)) throw new Error('Ambiguous validated provider binding');
      available.set(key, { modelId: model.modelId, providerId: provider.id, contractDigest: model.contract.digest, operations: provider.operations });
    }
  }
  const bindings = discovery.boundaryCandidates.map(boundary => {
    if (!boundary || typeof boundary.id !== 'string') throw new Error('Invalid discovery boundary');
    // Redacted/non-literal boundary coordinates are valid discovery evidence,
    // but cannot select a provider model. Keep them explicitly unresolved so
    // one protected Compose reference never aborts unrelated exact bindings.
    if (typeof boundary.target !== 'string') return { boundaryId: boundary.id, status: 'discovery-required', reason: 'non-literal-target' };
    const match = available.get(normalize(boundary.target));
    // Dependency metadata identifies a possible boundary but not a protocol.
    // Bind only a validated model to literal repository request evidence; all
    // other targets stay pending discovery instead of receiving a plausible
    // but unsupported simulation.
    const request = boundary.evidence?.[0];
    const covered = match && request && typeof request.method === 'string' && typeof request.pathTemplate === 'string' && match.operations.some(operation => operation.method === request.method && operation.path === request.pathTemplate);
    const { operations, ...binding } = match ?? {};
    return covered && boundary.semantics === 'static-literal-http-request'
      ? { boundaryId: boundary.id, target: boundary.target, status: 'model-bound', ...binding }
      : { boundaryId: boundary.id, target: boundary.target, status: 'discovery-required' };
  }).sort((a, b) => a.boundaryId.localeCompare(b.boundaryId));
  const body = { kind: 'RepositoryCapabilityBindings', version: 1, discoveryDigest: discovery.capsule?.discoveryDigest, bindings };
  return Object.freeze({ ...body, digest: sha(body) });
}
