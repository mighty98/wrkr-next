import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnedTlsMaterial } from '../src/core/owned-tls.mjs';
import { hostAdmissionKeyId, verifyHostAdmission } from '../src/core/host-admission.mjs';
import {
  admitDomainPreservingSimulatorGateway, startDomainPreservingSimulatorGateway, verifyDomainPreservingSimulatorGatewayAdmission,
  prepareDomainPreservingSimulatorWorld, restoreDomainPreservingSimulatorWorld,
} from '../src/core/domain-preserving-simulator-gateway.mjs';

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const bytes = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const seal = body => ({ ...body, digest: sha(body) });
const unseal = ({ digest, ...body }) => body;
// Host admissions carry a key id and HMAC; strip them to compare the body.
const admitted = ({ digest, keyId, hmacSha256, ...body }) => body;
const canonical = value => JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
// What anyone holding an admission can do: edit it and recompute its digest.
const reseal = ({ digest, ...record }, patch) => { const body = { ...record, ...patch }; return { ...body, digest: bytes(canonical(body)) }; };
const KEY = randomBytes(32), OTHER_KEY = randomBytes(32);
const HOST = 'api.payments.example.com';

const root = await mkdtemp(join(tmpdir(), 'pw-domain-gateway-'));
test.after(() => rm(root, { recursive: true, force: true }));
async function identity(worldId, hostnames) {
  const material = await createOwnedTlsMaterial({ directory: join(root, 'tls'), worldId, hostnames });
  return { tls: { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') }, ca: await readFile(material.caPath, 'utf8'), fingerprint: material.certificateFingerprint };
}
const primary = await identity('gateway-a', [HOST]);
const fresh = await identity('gateway-b', [HOST]);
const foreign = await identity('gateway-c', ['api.other.example.com']);

function sourceBinding(patch = {}) {
  return seal({ kind: 'SourceAuthorizedDomainBinding', version: 1, source: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) }, boundaryId: 'payments', hostname: HOST, transport: 'dns-tls-simulator-v1', contractDigest: sha('contract'), evidencePlanDigest: sha('plan'), ...patch });
}
// Mirrors the immutable file layout written by admitContractBoundSimulatorCheckpoint.
async function checkpointFor(binding, directory, { requestBody = '{"amount":5}', patch = {} } = {}) {
  const requestBase64 = Buffer.from(requestBody).toString('base64'), responseBase64 = Buffer.from('{"id":"ch_1","status":"succeeded"}').toString('base64');
  const record = {
    kind: 'ContractBoundSimulatorCheckpoint', version: 1, modelId: sha('model'), contractDigest: binding.contractDigest, evidencePlanDigest: binding.evidencePlanDigest,
    boundaryId: binding.boundaryId, providerId: 'payments-provider',
    operation: { client: 'fetch', origin: `https://${HOST}`, method: 'POST', pathTemplate: '/v1/charges', line: 12, source: { path: 'src/pay.js', digest: sha('file'), line: 12, client: 'fetch' } },
    request: { method: 'POST', path: '/v1/charges', bodyBase64: requestBase64, bodyDigest: bytes(Buffer.from(requestBase64, 'base64')) },
    response: { status: 201, headers: { 'content-type': 'application/json', 'x-simulated': 'checkpoint' }, bodyBase64: responseBase64, bodyDigest: bytes(Buffer.from(responseBase64, 'base64')) },
    replay: 'offline-exact-request-v1', ...patch,
  };
  const checkpoint = seal(record), path = join(directory, `provider-simulator-${checkpoint.digest.slice(7)}.json`);
  await mkdir(directory, { recursive: true }); await writeFile(path, JSON.stringify(checkpoint));
  return { ...checkpoint, path };
}
function credentialFor(binding, patch = {}) {
  return seal({ kind: 'WorldsSimulatorCredential', version: 1, subjectDigest: sha('subject'), sourceBindingDigest: binding.digest, scope: 'simulator-only', customer: false, ...patch });
}
async function fixture(t) {
  const directory = await mkdtemp(join(root, 'checkpoints-')), binding = sourceBinding(), checkpoint = await checkpointFor(binding, directory);
  return { directory, input: { privateWorld: { networkId: 'pw-world-net', internal: true }, sourceBinding: binding, checkpoint, credential: credentialFor(binding), tls: primary.tls, key: KEY } };
}
const startOptions = (input, directory) => ({ key: input.key, sourceBinding: input.sourceBinding, credential: input.credential, checkpointDirectory: directory, tls: input.tls });
function https(port, { host = HOST, servername = HOST, method = 'POST', path = '/v1/charges', body = '{"amount":5}', ca = primary.ca } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, servername, ca, method, path, headers: { host }, timeout: 5000 }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() })); res.on('error', reject);
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('gateway request timeout'))); req.end(body);
  });
}

test('admission binds one public DNS identity, checkpoint, contract and credential into a private world', async t => {
  const { input } = await fixture(t), admission = admitDomainPreservingSimulatorGateway(input);
  assert.equal(Object.isFrozen(admission), true);
  assert.deepEqual(admitted(admission), {
    kind: 'DomainPreservingSimulatorGatewayAdmission', version: 1, privateWorld: { networkId: 'pw-world-net', internal: true },
    sourceBindingDigest: input.sourceBinding.digest, hostname: HOST, dns: { [HOST]: 'gateway-private-ip-only' }, tlsIdentity: HOST,
    checkpointDigest: input.checkpoint.digest, contractDigest: input.sourceBinding.contractDigest, credentialDigest: input.credential.digest,
    egress: 'deny-all-except-private-gateway', state: 'checkpoint-bound',
  });
  assert.equal(admission.keyId, hostAdmissionKeyId(KEY)); assert.match(admission.hmacSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(verifyHostAdmission(admission, KEY), admitted(admission));
  assert.equal(verifyDomainPreservingSimulatorGatewayAdmission({ admission, key: KEY }), admission);
  assert.doesNotMatch(JSON.stringify(admission), /PRIVATE KEY|BEGIN CERTIFICATE/);
  assert.doesNotMatch(JSON.stringify(admission), new RegExp(`${KEY.toString('hex')}|${KEY.toString('base64').replace(/[+/]/g, '.')}`));
});

test('admission requires a host-owned key of at least 32 bytes', async t => {
  const { input } = await fixture(t);
  for (const key of [undefined, randomBytes(31), KEY.toString('hex'), [...KEY]])
    assert.throws(() => admitDomainPreservingSimulatorGateway({ ...input, key }), /host-owned admission key of at least 32 bytes/);
});

test('admission refuses non-internal worlds and unsealed, tampered or unknown-field source bindings', async t => {
  const { input } = await fixture(t), admit = patch => () => admitDomainPreservingSimulatorGateway({ ...input, ...patch });
  for (const privateWorld of [undefined, { networkId: 'n', internal: false }, { networkId: '', internal: true }, { networkId: 'n', internal: true, published: true }, { internal: true }])
    assert.throws(admit({ privateWorld }), /private world/);
  assert.throws(admit({ sourceBinding: { ...input.sourceBinding, hostname: 'api.attacker.example.com' } }), /Invalid source-authorized domain binding/);
  assert.throws(admit({ sourceBinding: { ...input.sourceBinding, extra: true } }), /Invalid source-authorized domain binding/);
  assert.throws(admit({ sourceBinding: seal({ ...unseal(input.sourceBinding), extra: true }) }), /Invalid source-authorized domain binding/);
  assert.throws(admit({ sourceBinding: seal({ ...unseal(input.sourceBinding), source: { commit: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'main' } }) }), /Invalid binding source/);
  for (const patch of [{ hostname: 'localhost' }, { hostname: 'db.internal' }, { hostname: 'printer.local' }, { hostname: '10.0.0.1' }, { hostname: 'singlelabel' }, { transport: 'plain-http' }, { version: 2 }, { boundaryId: '' }, { contractDigest: 'sha256:short' }, { source: { commit: 'main', tree: 'b'.repeat(40) } }])
    assert.throws(admit({ sourceBinding: sourceBinding(patch) }), /Invalid source-authorized domain binding/, JSON.stringify(patch));
});

test('admission refuses checkpoints and credentials not bound to the source binding', async t => {
  const { directory, input } = await fixture(t), admit = patch => () => admitDomainPreservingSimulatorGateway({ ...input, ...patch });
  const bound = /not bound to the source domain binding/;
  const { path, ...sealed } = input.checkpoint;
  assert.throws(admit({ checkpoint: { ...input.checkpoint, response: { ...input.checkpoint.response, status: 200 } } }), bound);
  assert.throws(admit({ checkpoint: sealed }), bound);
  assert.throws(admit({ checkpoint: { ...input.checkpoint, cache: 'warm' } }), /Invalid provider simulator checkpoint/);
  for (const patch of [{ contractDigest: sha('other-contract') }, { evidencePlanDigest: sha('other-plan') }, { boundaryId: 'billing' }, { replay: 'live-forward-v1' }, { version: 2 }])
    assert.throws(admit({ checkpoint: await checkpointFor(input.sourceBinding, directory, { patch }) }), bound, JSON.stringify(patch));
  const credential = /non-customer, source-bound simulator credential/;
  assert.throws(admit({ credential: { ...input.credential, customer: true } }), credential);
  assert.throws(admit({ credential: credentialFor(input.sourceBinding, { customer: true }) }), credential);
  assert.throws(admit({ credential: credentialFor(input.sourceBinding, { scope: 'production' }) }), credential);
  assert.throws(admit({ credential: credentialFor(sourceBinding({ boundaryId: 'billing' })) }), credential);
  assert.throws(admit({ credential: { ...input.credential, token: 'x' } }), /Invalid simulator credential/);
});

test('admission requires TLS material that preserves the authorised DNS identity', async t => {
  const { input } = await fixture(t), admit = tls => () => admitDomainPreservingSimulatorGateway({ ...input, tls });
  assert.throws(admit(foreign.tls), /does not preserve the source-authorized DNS identity/);
  assert.throws(admit({ certificatePem: primary.tls.certificatePem, privateKeyPem: fresh.tls.privateKeyPem }), /Invalid TLS identity material/);
  assert.throws(admit({ certificatePem: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n', privateKeyPem: primary.tls.privateKeyPem }), /Invalid TLS identity material/);
  assert.throws(admit({ certificatePem: primary.tls.certificatePem }), /TLS certificate and private key required/);
  assert.throws(admit({ ...primary.tls, ca: primary.ca }), /Invalid TLS identity/);
});

test('a started gateway replays only the exact admitted request for its one Host identity', async t => {
  const { directory, input } = await fixture(t), admission = admitDomainPreservingSimulatorGateway(input);
  const gateway = await startDomainPreservingSimulatorGateway({ admission, ...startOptions(input, directory) });
  t.after(() => gateway.close());
  assert.equal(gateway.hostname, HOST); assert.equal(Object.isFrozen(gateway), true);
  const replay = await https(gateway.port);
  assert.equal(replay.status, 201); assert.equal(replay.headers['x-simulated'], 'checkpoint');
  assert.deepEqual(JSON.parse(replay.body), { id: 'ch_1', status: 'succeeded' });
  assert.equal((await https(gateway.port, { host: `${HOST.toUpperCase()}:443` })).status, 201);
  assert.equal((await https(gateway.port, { host: 'api.other.example.com' })).status, 421);
  assert.equal((await https(gateway.port, { body: '{"amount":6}' })).status, 404);
  assert.equal((await https(gateway.port, { path: '/v1/refunds' })).status, 404);
  assert.equal((await https(gateway.port, { method: 'PUT' })).status, 404);
  // A checkpoint file altered after admission is never served.
  const stored = JSON.parse(await readFile(input.checkpoint.path, 'utf8'));
  stored.response.bodyBase64 = Buffer.from('{"status":"forged"}').toString('base64');
  await writeFile(input.checkpoint.path, JSON.stringify(stored));
  assert.equal((await https(gateway.port)).status, 404);
});

test('gateway start refuses tampered admissions, foreign TLS and public listeners', async t => {
  const { directory, input } = await fixture(t), admission = admitDomainPreservingSimulatorGateway(input);
  const start = options => startDomainPreservingSimulatorGateway({ admission, ...startOptions(input, directory), ...options });
  await assert.rejects(start({ admission: { ...admission, egress: 'allow-all' } }), /Invalid Gateway admission/);
  await assert.rejects(start({ admission: { ...admission, extra: 1 } }), /Invalid Gateway admission/);
  for (const patch of [{ egress: 'allow-all' }, { state: 'live-forward' }, { tlsIdentity: 'api.other.example.com' }, { extra: 1 }])
    await assert.rejects(start({ admission: reseal(admission, patch) }), /not authenticated by this host key/, JSON.stringify(patch));
  await assert.rejects(start({ tls: foreign.tls }), /does not preserve/);
  await assert.rejects(start({ checkpointDirectory: '' }), /Owned checkpoint directory required/);
  for (const host of ['192.168.1.10', '::', 'example.com']) await assert.rejects(start({ host }), /may bind only to loopback/);
  for (const port of [-1, 65536, 1.5, '0']) await assert.rejects(start({ port }), /port is invalid/);
});

test('gateway start refuses admissions forged or resealed without the host key', async t => {
  const { directory, input } = await fixture(t), admission = admitDomainPreservingSimulatorGateway(input);
  const start = options => startDomainPreservingSimulatorGateway({ admission, ...startOptions(input, directory), ...options });
  // A second, genuinely stored checkpoint is the most useful thing to point at.
  const other = await checkpointFor(input.sourceBinding, directory, { requestBody: '{"amount":500}' });
  await assert.rejects(start({ admission: reseal(admission, { checkpointDigest: other.digest }) }), /not authenticated by this host key/);
  await assert.rejects(start({ admission: reseal(admission, { keyId: hostAdmissionKeyId(OTHER_KEY) }) }), /not authenticated by this host key/);
  // An attacker's own key produces a well-formed admission this host refuses.
  const forged = admitDomainPreservingSimulatorGateway({ ...input, checkpoint: other, key: OTHER_KEY });
  await assert.rejects(start({ admission: forged }), /not authenticated by this host key/);
  await assert.rejects(start({ admission: { ...forged, keyId: admission.keyId } }), /Invalid Gateway admission/);
  await assert.rejects(start({ admission: reseal(forged, { keyId: admission.keyId }) }), /not authenticated by this host key/);
  // The right admission verified with the wrong key is refused too.
  await assert.rejects(start({ key: OTHER_KEY }), /not authenticated by this host key/);
  await assert.rejects(start({ key: undefined }), /host-owned admission key/);
});

test('gateway start re-verifies the source binding, stored checkpoint and credential', async t => {
  const { directory, input } = await fixture(t), admission = admitDomainPreservingSimulatorGateway(input);
  const start = options => startDomainPreservingSimulatorGateway({ admission, ...startOptions(input, directory), ...options });
  const notBound = /not bound to the presented source binding, checkpoint and credential/;
  await assert.rejects(start({ sourceBinding: undefined }), /Invalid source-authorized domain binding/);
  await assert.rejects(start({ sourceBinding: { ...input.sourceBinding, hostname: 'api.attacker.example.com' } }), /Invalid source-authorized domain binding/);
  const rebound = sourceBinding({ evidencePlanDigest: sha('other-plan') });
  await assert.rejects(start({ sourceBinding: rebound, credential: credentialFor(rebound) }), /not bound to the source domain binding/);
  const sibling = sourceBinding({ source: { commit: 'c'.repeat(40), tree: 'b'.repeat(40) } });
  await assert.rejects(start({ sourceBinding: sibling, credential: credentialFor(sibling) }), notBound);
  await assert.rejects(start({ credential: undefined }), /Invalid simulator credential/);
  await assert.rejects(start({ credential: credentialFor(input.sourceBinding, { customer: true }) }), /non-customer/);
  await assert.rejects(start({ credential: credentialFor(input.sourceBinding, { subjectDigest: sha('other-subject') }) }), notBound);
  // A checkpoint tampered after admission, with or without a recomputed
  // digest, never becomes a started gateway.
  const original = await readFile(input.checkpoint.path, 'utf8'), stored = JSON.parse(original);
  await writeFile(input.checkpoint.path, JSON.stringify({ ...stored, response: { ...stored.response, status: 200 } }));
  await assert.rejects(start(), /Simulator checkpoint integrity mismatch/);
  await writeFile(input.checkpoint.path, JSON.stringify(seal({ ...unseal(stored), response: { ...stored.response, status: 200 } })));
  await assert.rejects(start(), /Simulator checkpoint integrity mismatch/);
  await rm(input.checkpoint.path);
  await assert.rejects(start(), /Simulator checkpoint unavailable/);
  await writeFile(input.checkpoint.path, original);
  const gateway = await start(); await gateway.close();
});

test('prepared worlds retain the source/checkpoint/resource coordinate but never TLS private material', async t => {
  const { input } = await fixture(t), resources = { cpuMillis: 500, memoryBytes: 256 * 1024 * 1024, pidsLimit: 64 };
  const world = prepareDomainPreservingSimulatorWorld({ ...input, resources });
  assert.equal(Object.isFrozen(world), true); assert.equal(world.keyId, hostAdmissionKeyId(KEY));
  assert.deepEqual(Object.keys(verifyHostAdmission(world, KEY)).sort(), ['admission', 'kind', 'scope', 'version']);
  assert.deepEqual(world.scope, { networkId: 'pw-world-net', sourceBindingDigest: input.sourceBinding.digest, checkpointDigest: input.checkpoint.digest, contractDigest: input.sourceBinding.contractDigest, resources, tls: { mode: 'fresh-per-world-owned-tls-v1', hostname: HOST } });
  assert.doesNotMatch(JSON.stringify(world), /PRIVATE KEY|BEGIN CERTIFICATE/);
  for (const bad of [undefined, { cpuMillis: 0, memoryBytes: 1, pidsLimit: 1 }, { cpuMillis: 1_000_001, memoryBytes: 1, pidsLimit: 1 }, { cpuMillis: 1, memoryBytes: 2 ** 40 + 1, pidsLimit: 1 }, { cpuMillis: 1, memoryBytes: 1, pidsLimit: 1_000_001 }, { cpuMillis: 1.5, memoryBytes: 1, pidsLimit: 1 }, { ...resources, gpu: 1 }])
    assert.throws(() => prepareDomainPreservingSimulatorWorld({ ...input, resources: bad }), /gateway resource envelope/);
  assert.throws(() => prepareDomainPreservingSimulatorWorld({ ...input, credential: credentialFor(input.sourceBinding, { customer: true }), resources }), /non-customer/);
});

test('restore reuses only the identical coordinate and demands a fresh valid identity for the same DNS name', async t => {
  const { input } = await fixture(t), resources = { cpuMillis: 500, memoryBytes: 1 << 28, pidsLimit: 64 };
  const world = prepareDomainPreservingSimulatorWorld({ ...input, resources });
  const restored = restoreDomainPreservingSimulatorWorld({ world, scope: structuredClone(world.scope), tls: fresh.tls, key: KEY });
  assert.equal(restored.restored, true); assert.equal(restored.world, world);
  assert.deepEqual(restored.tlsIdentity, { hostname: HOST, certificateFingerprint: new X509Certificate(fresh.tls.certificatePem).fingerprint256, semantics: 'fresh-per-world-owned-tls-v1' });
  assert.equal(restored.tlsIdentity.certificateFingerprint, fresh.fingerprint);
  const restore = patch => () => restoreDomainPreservingSimulatorWorld({ world, scope: structuredClone(world.scope), tls: fresh.tls, key: KEY, ...patch });
  for (const scope of [{ ...world.scope, networkId: 'other-net' }, { ...world.scope, checkpointDigest: sha('other') }, { ...world.scope, resources: { ...resources, pidsLimit: 65 } }, { ...world.scope, tls: { mode: 'fresh-per-world-owned-tls-v1', hostname: 'api.other.example.com' } }])
    assert.throws(restore({ scope }), error => error.code === 'DOMAIN_GATEWAY_SCOPE_MISMATCH');
  assert.throws(restore({ scope: { ...world.scope, extra: 1 } }), /requested gateway restore scope/);
  assert.throws(restore({ tls: foreign.tls }), /does not preserve/);
  assert.throws(restore({ world: { ...world, scope: { ...world.scope, networkId: 'other-net' } } }), /Prepared domain-preserving simulator world is invalid/);
  assert.throws(restore({ world: reseal(world, { version: 2 }) }), /Prepared domain-preserving simulator world is invalid/);
  const reusedTls = reseal(world, { scope: { ...world.scope, tls: { mode: 'reuse-admission-tls', hostname: HOST } } });
  assert.throws(restore({ world: reusedTls, scope: structuredClone(reusedTls.scope) }), /not authenticated by this host key/);
  const widened = reseal(world, { scope: { ...world.scope, resources: { ...resources, memoryBytes: 2 ** 40 } } });
  assert.throws(restore({ world: widened, scope: structuredClone(widened.scope) }), /not authenticated by this host key/);
  assert.throws(restore({ key: OTHER_KEY }), /not authenticated by this host key/);
  // A world sealed by the host key cannot carry an admission it did not seal.
  const foreignWorld = prepareDomainPreservingSimulatorWorld({ ...input, resources, key: OTHER_KEY });
  assert.throws(restore({ world: foreignWorld, scope: structuredClone(foreignWorld.scope) }), /not authenticated by this host key/);
});

test('an upper-case source hostname is canonicalised once and used for TLS, DNS and Host checks', async t => {
  const directory = await mkdtemp(join(root, 'checkpoints-')), binding = sourceBinding({ hostname: 'API.Payments.Example.COM' });
  const checkpoint = await checkpointFor(binding, directory);
  const input = { privateWorld: { networkId: 'pw-world-net', internal: true }, sourceBinding: binding, checkpoint, credential: credentialFor(binding), tls: primary.tls, key: KEY };
  const admission = admitDomainPreservingSimulatorGateway(input);
  assert.equal(admission.hostname, HOST); assert.equal(admission.tlsIdentity, HOST); assert.deepEqual(admission.dns, { [HOST]: 'gateway-private-ip-only' });
  assert.equal(admission.sourceBindingDigest, binding.digest);
  const gateway = await startDomainPreservingSimulatorGateway({ admission, ...startOptions(input, directory) });
  t.after(() => gateway.close());
  assert.equal(gateway.hostname, HOST);
  assert.equal((await https(gateway.port)).status, 201);
});

test('a plain-HTTP binding is sealed with the same host key and replays only its exact request under its Host identity', async t => {
  const directory = await mkdtemp(join(root, 'plain-checkpoints-')), binding = sourceBinding({ transport: 'dns-http-simulator-v1' });
  const checkpoint = await checkpointFor(binding, directory, { patch: { operation: { client: 'fetch', origin: `http://${HOST}`, method: 'POST', pathTemplate: '/v1/charges', line: 12, source: { path: 'src/pay.js', digest: sha('file'), line: 12, client: 'fetch' } } } });
  const input = { privateWorld: { networkId: 'pw-world-net', internal: true }, sourceBinding: binding, checkpoint, credential: credentialFor(binding), key: KEY };
  const admission = admitDomainPreservingSimulatorGateway(input);
  assert.equal(admission.tlsIdentity, null);
  assert.equal(admission.keyId, hostAdmissionKeyId(KEY));
  assert.equal(verifyDomainPreservingSimulatorGatewayAdmission({ admission, key: KEY }), admission);
  assert.throws(() => verifyDomainPreservingSimulatorGatewayAdmission({ admission, key: OTHER_KEY }), /not authenticated by this host key/);
  // A plain-HTTP binding never carries a TLS identity, and a TLS binding always does.
  assert.throws(() => admitDomainPreservingSimulatorGateway({ ...input, tls: primary.tls }), /carries no TLS identity/);
  assert.throws(() => admitDomainPreservingSimulatorGateway({ ...input, sourceBinding: sourceBinding(), credential: credentialFor(sourceBinding()) }), /Invalid TLS identity/);
  const exchanges = [];
  const gateway = await startDomainPreservingSimulatorGateway({ admission, key: KEY, sourceBinding: binding, credential: input.credential, checkpointDirectory: directory, onExchange: value => exchanges.push(value) });
  t.after(() => gateway.close());
  const { request: plainRequest } = await import('node:http');
  const send = ({ host = HOST, body = '{"amount":5}' } = {}) => new Promise((resolve, reject) => {
    const req = plainRequest({ hostname: '127.0.0.1', port: gateway.port, method: 'POST', path: '/v1/charges', headers: { host }, timeout: 5000 }, res => { const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() })); });
    req.on('error', reject); req.end(body);
  });
  assert.deepEqual(await send(), { status: 201, body: '{"id":"ch_1","status":"succeeded"}' });
  assert.equal((await send({ host: 'api.other.example.com' })).status, 421);
  assert.equal((await send({ body: '{"amount":6}' })).status, 404);
  assert.deepEqual(exchanges.map(item => [item.status, item.matched]), [[201, true], [421, false], [404, false]]);
  // The started gateway re-admits under the same key; another key refuses.
  await assert.rejects(startDomainPreservingSimulatorGateway({ admission, key: OTHER_KEY, sourceBinding: binding, credential: input.credential, checkpointDirectory: directory }), /not authenticated by this host key/);
});
