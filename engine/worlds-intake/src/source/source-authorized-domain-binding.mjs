import { createHash } from 'node:crypto';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const revision = value => typeof value === 'string' && /^[a-f0-9]{40,64}$/i.test(value);
const hostname = value => typeof value === 'string' && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value) && !/(^|\.)(?:localhost|local|internal)(?:\.|$)/i.test(value) ? value.toLowerCase() : null;

function refusal(plan, code, message) {
  const body = { kind: 'SourceAuthorizedDomainBindingPlan', version: 1, status: 'discovery-required', source: plan?.source ?? null, providerOperationPlanDigest: plan?.digest ?? null, refusal: { code, message } };
  return Object.freeze({ ...body, digest: sha(body) });
}

/** Turns one already-proven literal provider operation into the exact DNS/TLS
 * identity a private simulator may impersonate. Dynamic endpoints deliberately
 * remain discovery-required: an environment override or SDK name cannot
 * nominate a simulator hostname. */
export function compileSourceAuthorizedDomainBinding({ providerOperationPlan, contractDigest, evidencePlanDigest } = {}) {
  const plan = providerOperationPlan;
  if (!plan || typeof plan !== 'object' || plan.kind !== 'ProviderOperationEvidencePlan' || plan.version !== 1 || !hash(plan.digest)) throw new Error('A content-bound ProviderOperationEvidencePlan is required');
  const { digest: planDigest, ...planBody } = plan;
  if (sha(planBody) !== planDigest) throw new Error('Provider operation plan digest mismatch');
  if (plan.status !== 'contract-discovery-required') return refusal(plan, 'PROVIDER_OPERATION_NOT_LITERAL', 'A source-authorized simulator DNS identity requires one exact literal HTTP operation.');
  const operation = plan.collector?.operation, source = plan.source;
  if (!revision(source?.commit) || !revision(source?.tree) || !hash(contractDigest) || !hash(evidencePlanDigest) || typeof plan.boundary?.id !== 'string' || !plan.boundary.id || typeof operation?.origin !== 'string') throw new Error('Literal provider operation, pinned source, contract, and evidence-plan identities are required');
  let parsed; try { parsed = new URL(operation.origin); } catch { return refusal(plan, 'PROVIDER_OPERATION_ORIGIN_INVALID', 'The exact literal operation has no valid HTTPS origin.'); }
  const host = parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.port ? hostname(parsed.hostname) : null;
  if (!host) return refusal(plan, 'PROVIDER_OPERATION_ORIGIN_NOT_PRIVATE_GATEWAY_ELIGIBLE', 'Only a literal HTTPS origin with one DNS hostname and no custom port may enter the private TLS simulator path.');
  const body = { kind: 'SourceAuthorizedDomainBinding', version: 1, source: { commit: source.commit, tree: source.tree }, boundaryId: plan.boundary.id, hostname: host, transport: 'dns-tls-simulator-v1', contractDigest, evidencePlanDigest };
  return Object.freeze({ ...body, digest: sha(body) });
}

/**
 * Dynamic endpoints use a separate bootstrap path. The source process first
 * runs with a worker-issued, non-customer HTTPS override on a private network
 * whose public egress is denied. Only its authenticated raw observation may
 * then authorize that exact hostname for the normal simulator gateway. This
 * never turns an environment variable or a guessed provider domain into a
 * binding.
 */
export function compileObservedSourceAuthorizedDomainBinding({ endpointObservation, contractDigest, evidencePlanDigest } = {}) {
  const observation = endpointObservation;
  if (!observation || typeof observation !== 'object' || observation.kind !== 'ProviderEndpointOverrideObservation' || observation.version !== 1 || !hash(observation.digest)) throw new Error('A content-bound private provider endpoint observation is required');
  const { digest: observationDigest, ...body } = observation;
  if (sha(body) !== observationDigest) throw new Error('Provider endpoint observation digest mismatch');
  const source = observation.source;
  if (!revision(source?.commit) || !revision(source?.tree) || typeof source.path !== 'string' || !source.path || !hash(source.digest) || typeof observation.boundaryId !== 'string' || !observation.boundaryId || !hash(observation.rawRequestSha256) || !hash(contractDigest) || !hash(evidencePlanDigest)) throw new Error('Observed endpoint binding lacks exact source, boundary, raw request, contract, or evidence-plan identities');
  const configured = hostname(observation.configuredHostname), observed = hostname(observation.observedHostname);
  if (!configured || configured !== observed || observation.protocol !== 'https' || observation.privateNetwork !== true || observation.publicEgressDenied !== true || observation.simulatorCredential !== 'non-customer-only' || observation.cleanupVerified !== true) throw new Error('Dynamic provider endpoint was not observed through a sealed private simulator bootstrap');
  const binding = { kind: 'SourceAuthorizedDomainBinding', version: 1, source: { commit: source.commit, tree: source.tree }, boundaryId: observation.boundaryId, hostname: observed, transport: 'dns-tls-simulator-v1', contractDigest, evidencePlanDigest };
  return Object.freeze({ ...binding, digest: sha(binding) });
}
