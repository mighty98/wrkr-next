import { createHash } from 'node:crypto';
import { verifyDomainPreservingSimulatorGatewayAdmission } from '@thewrkr/worlds-boundary/core/domain-preserving-simulator-gateway';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value, Object.keys(value ?? {}).sort())).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const secret = value => typeof value === 'string' && /^pwsecret:v1:[a-f0-9-]{36}$/i.test(value);
const image = value => typeof value === 'string' && /^(?:[A-Za-z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/i.test(value);
const hostname = value => typeof value === 'string' && /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value) ? value.toLowerCase() : null;

/** Build the owned workload declaration that an OCI worker passes to its
 * normal create path.  It deliberately starts nothing: creation, inspection,
 * request capture and cleanup are separate host-observed lifecycle stages.
 * `key` is the host gateway admission key
 * (`secretStore.admissionKey('domain-simulator-gateway')`): an admission that
 * this host did not seal never becomes a workload. */
export function prepareDomainSimulatorGatewayWorkload({ worldId, admission, key, observedSdkOperation, gatewayImage, providerContract, providerId, credentialSecretRef, stateVolume, caVolume, sourceComponentId } = {}) {
  verifyDomainPreservingSimulatorGatewayAdmission({ admission, key });
  if (typeof worldId !== 'string' || !worldId || !plain(admission) || admission.kind !== 'DomainPreservingSimulatorGatewayAdmission' || admission.version !== 1 || !hash(admission.digest) || admission.privateWorld?.networkId !== worldId || admission.privateWorld?.internal !== true || admission.egress !== 'deny-all-except-private-gateway' || admission.state !== 'checkpoint-bound' || !hostname(admission.hostname) || !image(gatewayImage) || !plain(providerContract) || providerContract.kind !== 'ProviderPlan' || !hash(providerContract.digest) || typeof providerId !== 'string' || !providerId || !secret(credentialSecretRef) || ![stateVolume, caVolume].every(value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(value)) || typeof sourceComponentId !== 'string' || !sourceComponentId) throw new Error('Exact private-world gateway admission, pinned provider-cell image, ProviderPlan, simulator credential reference, state/CA volumes and source component required');
  if (!plain(observedSdkOperation) || observedSdkOperation.kind !== 'LockedNodeSdkOperationCandidate' || observedSdkOperation.status !== 'observed' || !hash(observedSdkOperation.digest) || observedSdkOperation.operation?.hostname !== admission.hostname || observedSdkOperation.artifact === undefined) throw new Error('Gateway workload needs one source-and-artifact-bound SDK operation candidate for its admitted hostname');
  const selectedProvider = providerContract.providers?.find(value => value?.id === providerId);
  if (!selectedProvider || providerContract.digest !== admission.contractDigest) throw new Error('Provider-cell plan must select the exact admitted ProviderPlan and provider id');
  const secretRefs = [...new Set(selectedProvider.operations.flatMap(operation => operation.auth ? (Array.isArray(operation.auth) ? operation.auth : [operation.auth]).map(binding => binding.secretRef) : []))];
  if (secretRefs.length !== 1 || !secret(secretRefs[0])) throw new Error('Provider-cell gateway requires exactly one declared simulator-only contract credential reference');
  const component = { id: `provider-gateway-${admission.digest.slice(7, 19)}`, image: gatewayImage, command: ['node', 'packages/worlds-boundary/cells/provider-cell.mjs'], networkAliases: [admission.hostname], secretEnv: { WORLDS_SIMULATOR_CREDENTIAL: credentialSecretRef }, env: { WORLDS_PROVIDER_CONTRACT: JSON.stringify(providerContract), WORLDS_PROVIDER_HOSTS: JSON.stringify({ [providerId]: admission.hostname }), WORLDS_PROVIDER_SECRET_BINDINGS: JSON.stringify({ [secretRefs[0]]: 'WORLDS_SIMULATOR_CREDENTIAL' }), WORLDS_PROVIDER_CA_FILE: '/ca/provider-ca.pem', WORLDS_PROVIDER_DATA_HOST: '0.0.0.0', WORLDS_PROVIDER_TLS_PORT: '443', WORLDS_GATEWAY_ADMISSION_DIGEST: admission.digest, WORLDS_GATEWAY_EGRESS: 'private-only' }, volumes: [{ name: stateVolume, mountPath: '/data', readOnly: false }, { name: caVolume, mountPath: '/ca', readOnly: false }], resources: { memoryMb: 128, cpus: 0.25, pids: 64, tmpfsMb: 32 } };
  const sourceTrust = { componentId: sourceComponentId, caVolume: { name: caVolume, mountPath: '/worlds/provider-ca', readOnly: true }, environment: { NODE_EXTRA_CA_CERTS: '/worlds/provider-ca/provider-ca.pem' }, hostname: admission.hostname, mode: 'worker-owned-per-world-ca' };
  const body = { kind: 'DomainSimulatorGatewayWorkloadPlan', version: 2, status: 'ready', worldId, admissionDigest: admission.digest, operationCandidateDigest: observedSdkOperation.digest, hostname: admission.hostname, component, sourceTrust, route: { dnsAlias: admission.hostname, tlsIdentity: admission.hostname, customerEgress: 'denied', simulatorCredential: 'secret-reference-only' }, execution: 'not-started' };
  return Object.freeze({ ...body, digest: sha(body) });
}

/** Bind lifecycle facts emitted by the normal OCI create/inspect/destroy path.
 * Any incomplete teardown or alias mismatch fails rather than becoming a run. */
export function attestDomainSimulatorGatewayWorkload({ plan, lifecycle } = {}) {
  if (!plain(plan) || plan.kind !== 'DomainSimulatorGatewayWorkloadPlan' || plan.version !== 2 || plan.status !== 'ready' || !hash(plan.digest) || !plain(lifecycle) || lifecycle.worldId !== plan.worldId || lifecycle.componentId !== plan.component.id || lifecycle.networkAlias !== plan.hostname || lifecycle.privateNetwork !== true || lifecycle.publicPorts !== false || lifecycle.egressPublicDenied !== true || lifecycle.tlsHostname !== plan.hostname || lifecycle.credentialScope !== 'simulator-only' || lifecycle.sourceCaTrust?.componentId !== plan.sourceTrust.componentId || lifecycle.sourceCaTrust?.hostname !== plan.hostname || lifecycle.sourceCaTrust?.mountedReadOnly !== true || lifecycle.cleanupVerified !== true || !hash(lifecycle.containerSha256)) throw new Error('Gateway lifecycle lacks exact private alias, simulator-only credential, shared CA trust, TLS, or cleanup verification');
  const body = { kind: 'DomainSimulatorGatewayWorkloadReceipt', version: 2, status: 'destroyed', planDigest: plan.digest, worldId: plan.worldId, componentId: plan.component.id, hostname: plan.hostname, containerSha256: lifecycle.containerSha256, privateNetwork: true, publicPorts: false, egressPublicDenied: true, tlsHostname: plan.hostname, credentialScope: 'simulator-only', sourceCaTrust: { componentId: plan.sourceTrust.componentId, hostname: plan.hostname, mountedReadOnly: true }, cleanupVerified: true };
  return Object.freeze({ ...body, digest: sha(body) });
}
