// Builders for the models a network world serves, shared by the gateway,
// worker and Docker end-to-end tests. Every artifact goes through the real
// sealing function its production path uses; nothing here is a mock.
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { compileProviderContract } from '@thewrkr/worlds-contracts/provider-contract';
import { sealGrpcProtocolObservation } from '../../src/grpc/grpc-protocol-observation.mjs';
import { createGrpcReplayCheckpoint } from '../../src/grpc/grpc-replay-gateway.mjs';
import { sealOpaqueTlsProtocolObservation, createOpaqueTlsReplayCheckpoint } from '../../src/core/opaque-tls-replay.mjs';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const bytes = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const seal = body => ({ ...body, digest: sha(body) });
export const SOURCE = Object.freeze({ commit: 'a'.repeat(40), tree: 'b'.repeat(40) });

/** A model-authored state machine: one provider answering GET /v1/rates. */
export function ratesContract({ name = 'rates-world', path = '/v1/rates', body = { base: 'EUR', quote: 'USD', rate: 1.1 } } = {}) {
  return compileProviderContract({ apiVersion: 'worlds.dev/v1alpha1', kind: 'ProviderContract', metadata: { name }, fidelity: 'contract-mock', entities: [], providers: [{ id: 'rates', operations: [{ id: 'quote', method: 'GET', path, response: { status: 200, body: { $literal: body } } }] }], claims: [{ id: 'quote', requiresOperations: ['rates.quote'] }], seed: {} });
}

/** A unary gRPC request/response pair as length-prefixed frames. */
export const grpcFrame = text => { const payload = Buffer.from(text); return Buffer.concat([Buffer.from([0, 0, 0, 0, payload.length]), payload]); };
export function grpcCheckpoint({ key, authority, method, request, response, boundaryId = 'ledger' }) {
  const observation = sealGrpcProtocolObservation({ source: SOURCE, boundaryId, authority, method,
    request: { frameDigests: [bytes(request)], bytes: request.length }, response: { frameDigests: [bytes(response)], bytes: response.length },
    stream: { kind: 'unary', requestMessages: 1, responseMessages: 1 }, network: { privateNetwork: true, publicEgressDenied: true, tls: true, httpVersion: '2' }, cleanup: { verified: true } });
  return createGrpcReplayCheckpoint({ observation, requestBase64: request.toString('base64'), responseBase64: response.toString('base64'), key });
}

export function opaqueCheckpoint({ key, authority, request, response, boundaryId = 'queue' }) {
  const observation = sealOpaqueTlsProtocolObservation({ source: SOURCE, boundaryId, protocol: 'queue', authority,
    request: { digest: bytes(request), bytes: request.length }, response: { digest: bytes(response), bytes: response.length },
    network: { privateNetwork: true, publicEgressDenied: true, tls: true }, cleanup: { verified: true } });
  return createOpaqueTlsReplayCheckpoint({ observation, requestBase64: request.toString('base64'), responseBase64: response.toString('base64'), key });
}

/** One recorded HTTP(S) exchange in the immutable checkpoint layout the domain-preserving gateway replays. */
export async function httpCheckpoint({ directory, hostname, origin = `https://${hostname}`, method = 'POST', path = '/v1/charges', requestBody = '{"amount":5}', status = 201, responseBody = '{"id":"ch_1","status":"succeeded"}', boundaryId = 'payments' }) {
  const requestBase64 = Buffer.from(requestBody).toString('base64'), responseBase64 = Buffer.from(responseBody).toString('base64');
  const checkpoint = seal({ kind: 'ContractBoundSimulatorCheckpoint', version: 1, modelId: sha('model'), contractDigest: sha('contract'), evidencePlanDigest: sha('plan'), boundaryId, providerId: 'payments-provider',
    operation: { client: 'fetch', origin, method, pathTemplate: path, line: 1, source: { path: 'src/pay.js', digest: sha('file'), line: 1, client: 'fetch' } },
    request: { method, path, bodyBase64: requestBase64, bodyDigest: bytes(Buffer.from(requestBody)) },
    response: { status, headers: { 'content-type': 'application/json' }, bodyBase64: responseBase64, bodyDigest: bytes(Buffer.from(responseBody)) },
    replay: 'offline-exact-request-v1' });
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `provider-simulator-${checkpoint.digest.slice(7)}.json`), JSON.stringify(checkpoint));
  return checkpoint;
}
