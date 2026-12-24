import { createHash } from 'node:crypto';

const kinds = new Set(['local-service', 'validated-model', 'recording-boundary', 'scoped-real-canary', 'bounded-discovery']);
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : plain(value) ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value);
const hash = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const copy = value => JSON.parse(JSON.stringify(value));
// Discovery IDs preserve committed relative paths, which can legitimately
// contain scoped-package '@' characters. Forbid controls rather than changing
// their identity during dependency planning.
const id = value => typeof value === 'string' && value.length >= 1 && value.length <= 512 && !/[\u0000-\u001f\u007f]/.test(value);

/**
 * Converts repository-discovered boundary candidates into an egress-closed
 * plan. A caller may add an explicit route, but omitted/unknown semantics are
 * never silently sent to the network: they become a bounded discovery job.
 */
export function compileDependencyResolution({ discovery, routes = {} } = {}) {
  if (!plain(discovery) || !Array.isArray(discovery.boundaryCandidates)) throw new Error('Repository discovery boundary candidates required');
  if (!plain(routes)) throw new Error('Dependency routes must be an object keyed by boundary id');
  const seen = new Set();
  const entries = discovery.boundaryCandidates.map(boundary => {
    if (!plain(boundary) || !id(boundary.id) || seen.has(boundary.id)) throw new Error('Invalid or duplicate repository boundary');
    seen.add(boundary.id);
    const route = Object.hasOwn(routes, boundary.id) ? routes[boundary.id] : { kind: 'bounded-discovery', maximumRequests: 0, maximumBytes: 0 };
    if (!plain(route) || !kinds.has(route.kind)) throw new Error(`Invalid dependency route for ${boundary.id}`);
    const base = { boundary: copy(boundary), route: copy(route) };
    if (route.kind === 'local-service') {
      if (!id(route.serviceId) || route.allowNetwork !== false) throw new Error(`Local service route must name an internal service and deny external network: ${boundary.id}`);
      return { ...base, status: 'admitted', capability: 'local-service' };
    }
    if (route.kind === 'validated-model') {
      if (typeof route.modelDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(route.modelDigest) || route.validationPassed !== true) throw new Error(`Validated model needs a passing immutable model receipt: ${boundary.id}`);
      return { ...base, status: 'admitted', capability: 'validated-model' };
    }
    if (route.kind === 'recording-boundary') {
      if (typeof route.recordingDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(route.recordingDigest) || route.redacted !== true) throw new Error(`Recording route needs a redacted immutable recording: ${boundary.id}`);
      return { ...base, status: 'admitted', capability: 'recording-boundary' };
    }
    if (route.kind === 'scoped-real-canary') {
      if (!id(route.canaryId) || typeof route.receiptDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(route.receiptDigest) || route.mutating !== false || route.cleanupVerified !== true || route.allowlistedTls !== true) throw new Error(`Real canary must be scoped, receipted, TLS-allowlisted and cleanup-verified: ${boundary.id}`);
      return { ...base, status: 'admitted', capability: 'scoped-real-canary' };
    }
    if (!Number.isInteger(route.maximumRequests) || route.maximumRequests < 0 || route.maximumRequests > 8 || !Number.isInteger(route.maximumBytes) || route.maximumBytes < 0 || route.maximumBytes > 1048576) throw new Error(`Bounded discovery needs finite request and byte limits: ${boundary.id}`);
    return { ...base, status: 'needs-model', capability: 'bounded-discovery', egress: 'denied-until-admitted' };
  });
  const unknownRouteIds = Object.keys(routes).filter(key => !seen.has(key));
  if (unknownRouteIds.length) throw new Error(`Routes supplied for unknown boundaries: ${unknownRouteIds.sort().join(',')}`);
  const plan = { kind: 'DependencyResolutionPlan', version: 1, discoveryDigest: discovery.capsule?.digest ?? null, entries, summary: Object.groupBy(entries, entry => entry.capability) };
  return Object.freeze({ ...plan, digest: hash(plan), admitted: entries.filter(entry => entry.status === 'admitted').length, pending: entries.filter(entry => entry.status !== 'admitted').length });
}
