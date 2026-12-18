import {createHash} from 'node:crypto';
import {sealGrpcProtocolObservation, compileGrpcModelRequirement} from '@thewrkr/worlds-boundary/grpc/grpc-protocol-observation';
import {createGrpcReplayCheckpoint} from '@thewrkr/worlds-boundary/grpc/grpc-replay-gateway';
import {sealOpaqueTlsProtocolObservation, createOpaqueTlsReplayCheckpoint} from '@thewrkr/worlds-boundary/core/opaque-tls-replay';
import {resolveUniversalDependencyFabricPlan} from '@thewrkr/worlds-intake/core/universal-dependency-fabric';

const canonical = value => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const sha = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value);
const plain = value => value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const source = value => plain(value) && /^[a-f0-9]{40,64}$/i.test(value.commit) && /^[a-f0-9]{40,64}$/i.test(value.tree);
const boundaryId = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.:@/-]{0,511}$/.test(value) && !value.split('/').includes('..');
const hostname = value => typeof value === 'string' && /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(value);
const base64 = value => typeof value === 'string' && value.length > 0 && value.length <= 4 * 1024 * 1024 && Buffer.from(value, 'base64').toString('base64') === value;
const protocol = value => ['grpc', 'http', 'binary', 'queue', 'streaming'].includes(value);
const method = value => typeof value === 'string' && /^\/[A-Za-z][A-Za-z0-9_.]*(?:\/[A-Za-z][A-Za-z0-9_]*)$/.test(value);

/**
 * Admit a bounded exchange emitted by a Worlds-owned private boundary
 * collector. This is the single learning ingress for protocol families: it
 * does not recognize vendors, read production credentials, or infer formats
 * from package names. Capture bytes are accepted only long enough to create
 * the private immutable replay checkpoint; portable receipts carry digests.
 */
export function admitPrivateProtocolCapture(capture = {}, {key, opaqueKey} = {}) {
  const {digest, ...body} = capture;
  if (!plain(capture) || Object.keys(capture).some(key => !['kind', 'version', 'status', 'source', 'boundaryId', 'transport', 'authority', 'requestBase64', 'responseBase64', 'collector', 'network', 'cleanup', 'grpc', 'digest'].includes(key)) || capture.kind !== 'WorldsPrivateProtocolCapture' || capture.version !== 1 || capture.status !== 'captured' || !hash(digest) || sha(body) !== digest || !source(capture.source) || !boundaryId(capture.boundaryId) || !protocol(capture.transport) || !hostname(capture.authority) || !base64(capture.requestBase64) || !base64(capture.responseBase64) || !plain(capture.collector) || Object.keys(capture.collector).sort().join(',') !== 'executionDigest,implementationDigest,kind' || capture.collector.kind !== 'WorldsOwnedPrivateBoundaryCollector' || !hash(capture.collector.executionDigest) || !hash(capture.collector.implementationDigest) || !plain(capture.network) || Object.keys(capture.network).sort().join(',') !== 'privateNetwork,publicEgressDenied,tls' || capture.network.privateNetwork !== true || capture.network.publicEgressDenied !== true || capture.network.tls !== true || !plain(capture.cleanup) || Object.keys(capture.cleanup).join(',') !== 'verified' || capture.cleanup.verified !== true) throw new Error('A sealed bounded private protocol capture from an owned collector is required');
  const request = Buffer.from(capture.requestBase64, 'base64'), response = Buffer.from(capture.responseBase64, 'base64');
  if (request.length > 1024 * 1024 || response.length > 1024 * 1024) throw new Error('Private protocol capture exceeds byte ceiling');
  if (capture.transport === 'grpc') {
    if (!plain(capture.grpc) || Object.keys(capture.grpc).sort().join(',') !== 'method,stream' || !method(capture.grpc.method) || !plain(capture.grpc.stream)) throw new Error('gRPC private capture needs a bounded method and stream shape');
    const observation = sealGrpcProtocolObservation({source: capture.source, boundaryId: capture.boundaryId, authority: capture.authority, method: capture.grpc.method, request: {frameDigests: [`sha256:${createHash('sha256').update(request).digest('hex')}`], bytes: request.length}, response: {frameDigests: [`sha256:${createHash('sha256').update(response).digest('hex')}`], bytes: response.length}, stream: capture.grpc.stream, network: {...capture.network, httpVersion: '2'}, cleanup: capture.cleanup});
    const requirement = compileGrpcModelRequirement({observation});
    const checkpoint = createGrpcReplayCheckpoint({observation, requestBase64: capture.requestBase64, responseBase64: capture.responseBase64, key});
    return Object.freeze({kind: 'WorldsPrivateProtocolCaptureAdmission', version: 1, status: 'admitted', captureDigest: capture.digest, boundaryId: capture.boundaryId, transport: capture.transport, observation, requirement, checkpoint, digest: sha({captureDigest: capture.digest, observationDigest: observation.digest, requirementDigest: requirement.digest, checkpointDigest: checkpoint.digest})});
  }
  if (capture.grpc !== undefined) throw new Error('Only gRPC captures may contain stream metadata');
  const observation = sealOpaqueTlsProtocolObservation({source: capture.source, boundaryId: capture.boundaryId, protocol: capture.transport, authority: capture.authority, request: {digest: `sha256:${createHash('sha256').update(request).digest('hex')}`, bytes: request.length}, response: {digest: `sha256:${createHash('sha256').update(response).digest('hex')}`, bytes: response.length}, network: capture.network, cleanup: capture.cleanup});
  const checkpoint = createOpaqueTlsReplayCheckpoint({observation, requestBase64: capture.requestBase64, responseBase64: capture.responseBase64, key: opaqueKey});
  return Object.freeze({kind: 'WorldsPrivateProtocolCaptureAdmission', version: 1, status: 'admitted', captureDigest: capture.digest, boundaryId: capture.boundaryId, transport: capture.transport, observation, checkpoint, digest: sha({captureDigest: capture.digest, observationDigest: observation.digest, checkpointDigest: checkpoint.digest})});
}

/** Convert owned private captures directly into cached replay models. `key`
 * and `opaqueKey` are the host gRPC and opaque TLS replay admission keys that
 * seal and re-verify checkpoints. */
export async function learnUniversalDependencyFabricFromPrivateCaptures({plan, captures = [], checkpointDirectory, key, opaqueKey} = {}) {
  if (!plain(plan) || plan.kind !== 'WorldsUniversalDependencyFabricPlan' || !Array.isArray(captures)) throw new Error('Universal fabric plan and private captures are required');
  const requests = new Map((plan.requests ?? []).map(request => [request.boundaryId, request]));
  const observations = captures.map(capture => {
    const admitted = admitPrivateProtocolCapture(capture, {key, opaqueKey}), request = requests.get(admitted.boundaryId);
    if (!request || request.transport !== admitted.transport || request.boundaryId !== admitted.boundaryId) throw new Error('Private protocol capture does not match a planned dependency boundary');
    return admitted.transport === 'grpc' ? {boundaryId: admitted.boundaryId, requirement: admitted.requirement, checkpoint: admitted.checkpoint} : {boundaryId: admitted.boundaryId, protocolObservation: admitted.observation, checkpoint: admitted.checkpoint};
  });
  return resolveUniversalDependencyFabricPlan({plan, observations, checkpointDirectory, key, opaqueKey});
}
