import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { connect as http2Connect } from 'node:http2';
import { connect as tlsConnect } from 'node:tls';
import { createSocket } from 'node:dgram';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnedTlsMaterial } from '../src/core/owned-tls.mjs';
import { admitDomainPreservingSimulatorGateway } from '../src/core/domain-preserving-simulator-gateway.mjs';
import { startNetworkWorldGateway, clientHelloServerName, parseDnsQuery } from '../src/core/network-world-gateway.mjs';
import { ratesContract, grpcFrame, grpcCheckpoint, opaqueCheckpoint, httpCheckpoint, SOURCE } from './fixtures/network-world.mjs';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const seal = body => ({ ...body, digest: sha(body) });
const KEYS = { domain: randomBytes(32), grpc: randomBytes(32), opaque: randomBytes(32) };
const RATES = 'api.rates.example.com', LEDGER = 'ledger.example.com', QUEUE = 'queue.example.com', PAY = 'api.pay.example.com', LEGACY = 'legacy.example.net', ARCHIVE = 'archive.example.net';
const root = await mkdtemp(join(tmpdir(), 'pw-network-gateway-'));
test.after(() => rm(root, { recursive: true, force: true }));
const material = await createOwnedTlsMaterial({ directory: root, worldId: 'network-gateway', hostnames: [RATES, LEDGER, QUEUE, PAY] });
const tls = { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') }, ca = await readFile(material.caPath, 'utf8');
const LEDGER_METHOD = '/ledger.v1.Ledger/Post', LEDGER_REQUEST = grpcFrame('amount=5'), LEDGER_RESPONSE = grpcFrame('posted=1');
const QUEUE_REQUEST = Buffer.from('PUBLISH charges 5\n'), QUEUE_RESPONSE = Buffer.from('ACK 1\n');
const cut = n => `BND-${String(n).repeat(32)}`;

async function world(t) {
  const checkpointDirectory = join(root, 'http-checkpoints');
  const checkpoint = await httpCheckpoint({ directory: checkpointDirectory, hostname: PAY });
  const sourceBinding = seal({ kind: 'SourceAuthorizedDomainBinding', version: 1, source: SOURCE, boundaryId: checkpoint.boundaryId, hostname: PAY, transport: 'dns-tls-simulator-v1', contractDigest: checkpoint.contractDigest, evidencePlanDigest: checkpoint.evidencePlanDigest });
  const credential = seal({ kind: 'WorldsSimulatorCredential', version: 1, subjectDigest: sha('world'), sourceBindingDigest: sourceBinding.digest, scope: 'simulator-only', customer: false });
  const admission = admitDomainPreservingSimulatorGateway({ privateWorld: { networkId: 'pw-test', internal: true }, sourceBinding, checkpoint: { ...checkpoint, path: join(checkpointDirectory, 'x') }, credential, tls, key: KEYS.domain });
  // A plain-HTTP recording, sealed with the same host key and served under its Host identity.
  const plainCheckpoint = await httpCheckpoint({ directory: checkpointDirectory, hostname: ARCHIVE, origin: `http://${ARCHIVE}:8081`, method: 'GET', path: '/v1/archive', requestBody: '', status: 200, responseBody: '{"archived":3}', boundaryId: 'archive' });
  const plainBinding = seal({ kind: 'SourceAuthorizedDomainBinding', version: 1, source: SOURCE, boundaryId: plainCheckpoint.boundaryId, hostname: ARCHIVE, transport: 'dns-http-simulator-v1', contractDigest: plainCheckpoint.contractDigest, evidencePlanDigest: plainCheckpoint.evidencePlanDigest });
  const plainCredential = seal({ kind: 'WorldsSimulatorCredential', version: 1, subjectDigest: sha('world-plain'), sourceBindingDigest: plainBinding.digest, scope: 'simulator-only', customer: false });
  const plainAdmission = admitDomainPreservingSimulatorGateway({ privateWorld: { networkId: 'pw-test', internal: true }, sourceBinding: plainBinding, checkpoint: { ...plainCheckpoint, path: join(checkpointDirectory, 'x') }, credential: plainCredential, key: KEYS.domain });
  const config = { kind: 'WorldsNetworkWorldGatewayConfig', version: 1, worldId: 'world-test', tls, routes: [
    { cutId: cut(1), hostname: RATES, port: 443, protocol: 'https', operations: ['/v1/rates'], model: { kind: 'state-machine', contract: ratesContract(), providerId: 'rates' } },
    { cutId: cut(2), hostname: LEDGER, port: 443, protocol: 'grpc', operations: [LEDGER_METHOD], model: { kind: 'replay', transport: 'grpc', checkpoint: grpcCheckpoint({ key: KEYS.grpc, authority: LEDGER, method: LEDGER_METHOD, request: LEDGER_REQUEST, response: LEDGER_RESPONSE }) } },
    { cutId: cut(3), hostname: QUEUE, port: 443, protocol: 'tls', operations: ['*'], model: { kind: 'replay', transport: 'tls', checkpoint: opaqueCheckpoint({ key: KEYS.opaque, authority: QUEUE, request: QUEUE_REQUEST, response: QUEUE_RESPONSE }) } },
    { cutId: cut(4), hostname: PAY, port: 443, protocol: 'https', operations: ['/v1/charges'], model: { kind: 'replay', transport: 'http', admission, sourceBinding, credential, checkpointDirectory } },
    { cutId: cut(5), hostname: LEGACY, port: 8080, protocol: 'http', operations: ['/v1/rates'], model: { kind: 'state-machine', contract: ratesContract({ name: 'legacy-world' }), providerId: 'rates' } },
    { cutId: cut(6), hostname: ARCHIVE, port: 8081, protocol: 'http', operations: ['/v1/archive'], model: { kind: 'replay', transport: 'http', admission: plainAdmission, sourceBinding: plainBinding, credential: plainCredential, checkpointDirectory } },
  ] };
  const events = [];
  const gateway = await startNetworkWorldGateway({ config, keys: KEYS, host: '127.0.0.1', dnsPort: 0, address: '10.9.8.7', stateDirectory: join(root, `state-${randomBytes(4).toString('hex')}`), log: value => events.push(value), bind: () => 0 });
  t.after(() => gateway.close());
  return { gateway, events };
}
function https(port, { servername, path = '/', method = 'GET', body } = {}) {
  return new Promise((resolve, reject) => {
    const request = httpsRequest({ host: '127.0.0.1', port, servername, ca, path, method, headers: { host: servername, ...(body ? { 'content-type': 'application/json' } : {}) } }, response => {
      const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    request.on('error', reject); request.end(body);
  });
}

test('a network world routes each admitted authority to its model and records every crossing', async t => {
  const { gateway, events } = await world(t);
  const port = gateway.ports[443];
  const rates = await https(port, { servername: RATES, path: '/v1/rates?base=EUR' });
  assert.equal(rates.status, 200); assert.deepEqual(JSON.parse(rates.body), { base: 'EUR', quote: 'USD', rate: 1.1 });
  assert.equal((await https(port, { servername: RATES, path: '/v1/admin' })).status, 404);
  const pay = await https(port, { servername: PAY, path: '/v1/charges', method: 'POST', body: '{"amount":5}' });
  assert.equal(pay.status, 201); assert.equal(pay.body, '{"id":"ch_1","status":"succeeded"}');
  assert.equal((await https(port, { servername: PAY, path: '/v1/charges', method: 'POST', body: '{"amount":6}' })).status, 404);
  const ledger = await new Promise((resolve, reject) => {
    const client = http2Connect(`https://127.0.0.1:${port}`, { ca, servername: LEDGER }); client.on('error', reject);
    const stream = client.request({ ':method': 'POST', ':path': LEDGER_METHOD, ':authority': LEDGER, 'content-type': 'application/grpc' });
    const chunks = []; stream.on('data', chunk => chunks.push(chunk)); stream.on('end', () => { client.close(); resolve(Buffer.concat(chunks)); }); stream.on('error', reject);
    stream.end(LEDGER_REQUEST);
  });
  assert.deepEqual(ledger, LEDGER_RESPONSE);
  const queue = await new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: '127.0.0.1', port, servername: QUEUE, ca }, () => socket.write(QUEUE_REQUEST));
    const chunks = []; socket.on('data', chunk => chunks.push(chunk)); socket.on('close', () => resolve(Buffer.concat(chunks))); socket.on('error', reject);
  });
  assert.deepEqual(queue, QUEUE_RESPONSE);
  const legacy = await new Promise((resolve, reject) => httpRequest({ host: '127.0.0.1', port: gateway.ports[8080], path: '/v1/rates', headers: { host: `${LEGACY}:8080` } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); }).on('error', reject).end());
  assert.equal(legacy, 200);
  const archive = await new Promise((resolve, reject) => httpRequest({ host: '127.0.0.1', port: gateway.ports[8081], path: '/v1/archive', headers: { host: `${ARCHIVE}:8081` } }, response => { const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() })); }).on('error', reject).end());
  assert.deepEqual(archive, { status: 200, body: '{"archived":3}' });
  // Escapes: an authority with no cut is refused and recorded, never forwarded.
  await assert.rejects(https(port, { servername: 'api.unknown.example.com', path: '/x' }));
  const misdirected = await new Promise((resolve, reject) => httpRequest({ host: '127.0.0.1', port: gateway.ports[80], path: '/x', headers: { host: 'tracker.example.org' } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); }).on('error', reject).end());
  assert.equal(misdirected, 421);
  const answer = await new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    const query = Buffer.from([0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0, 3, ...Buffer.from('api'), 5, ...Buffer.from('rates'), 7, ...Buffer.from('example'), 3, ...Buffer.from('com'), 0, 0, 1, 0, 1]);
    socket.on('message', message => { socket.close(); resolve(message); }); socket.on('error', reject);
    socket.send(query, gateway.dnsPort, '127.0.0.1');
  });
  assert.equal(answer.readUInt16BE(0), 0x1234); assert.equal(answer.readUInt16BE(6), 1); assert.deepEqual([...answer.subarray(-4)], [10, 9, 8, 7]);
  await new Promise(resolve => setTimeout(resolve, 50));
  const ready = events.find(event => event.event === 'ready');
  assert.deepEqual(ready.routes.map(route => [route.cutId, route.authority, route.model]), [[cut(1), `${RATES}:443`, 'state-machine'], [cut(2), `${LEDGER}:443`, 'replay'], [cut(3), `${QUEUE}:443`, 'replay'], [cut(4), `${PAY}:443`, 'replay'], [cut(5), `${LEGACY}:8080`, 'state-machine'], [cut(6), `${ARCHIVE}:8081`, 'replay']]);
  const exchanges = events.filter(event => event.event === 'exchange').map(({ cutId, operation, matched, reason }) => ({ cutId, operation, matched, ...(reason ? { reason } : {}) }));
  assert.deepEqual(exchanges, [
    { cutId: cut(1), operation: '/v1/rates', matched: true },
    { cutId: cut(1), operation: '/v1/admin', matched: false, reason: 'operation-not-admitted' },
    { cutId: cut(4), operation: '/v1/charges', matched: true },
    { cutId: cut(4), operation: '/v1/charges', matched: false, reason: 'no-recorded-exchange' },
    { cutId: cut(2), operation: LEDGER_METHOD, matched: true },
    { cutId: cut(3), operation: '*', matched: true },
    { cutId: cut(5), operation: '/v1/rates', matched: true },
    { cutId: cut(6), operation: '/v1/archive', matched: true },
  ]);
  const escapes = events.filter(event => event.event === 'escape').map(({ protocol, authority, reason }) => ({ protocol, authority, reason }));
  assert.deepEqual(escapes, [{ protocol: 'tls', authority: 'api.unknown.example.com:443', reason: 'authority-not-admitted' }, { protocol: 'http', authority: 'tracker.example.org:80', reason: 'authority-not-admitted' }]);
  assert.deepEqual(events.filter(event => event.event === 'dns').map(event => [event.name, event.type]), [[RATES, 1]]);
});

test('a gateway refuses a replay its host key did not seal', async () => {
  const config = { kind: 'WorldsNetworkWorldGatewayConfig', version: 1, worldId: 'w', tls, routes: [{ cutId: cut(2), hostname: LEDGER, port: 443, protocol: 'grpc', operations: [LEDGER_METHOD], model: { kind: 'replay', transport: 'grpc', checkpoint: grpcCheckpoint({ key: randomBytes(32), authority: LEDGER, method: LEDGER_METHOD, request: LEDGER_REQUEST, response: LEDGER_RESPONSE }) } }] };
  await assert.rejects(startNetworkWorldGateway({ config, keys: KEYS, host: '127.0.0.1', dnsPort: 0, log: () => {}, bind: () => 0 }), /not authenticated by this host key/);
});

test('ClientHello and DNS parsing are bounded and exact', () => {
  assert.deepEqual(clientHelloServerName(Buffer.from([0x16, 3, 1, 0, 10])), { complete: false });
  assert.equal(parseDnsQuery(Buffer.alloc(4)), null);
  assert.equal(parseDnsQuery(Buffer.from([0, 1, 0x81, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 97, 0, 0, 1, 0, 1])), null, 'a response is not a query');
});
