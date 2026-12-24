import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { connect } from 'node:http2';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnedTlsMaterial } from '../src/core/owned-tls.mjs';
import { sealGrpcProtocolObservation, compileGrpcModelRequirement } from '../src/grpc/grpc-protocol-observation.mjs';
import { createGrpcReplayCheckpoint, verifyGrpcReplayCheckpoint, startGrpcReplayGateway, admitGrpcReplayModel } from '../src/grpc/grpc-replay-gateway.mjs';
import { persistGrpcReplayCheckpoint, loadGrpcReplayCheckpoint } from '../src/grpc/grpc-replay-checkpoint-store.mjs';
import { hostAdmissionKeyId } from '../src/core/host-admission.mjs';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

const sha = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const canonical = value => JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
const reseal = ({ digest, ...body }) => ({ ...body, digest: sha(canonical(body)) });
const AUTHORITY = 'grpc.payments.example.com', METHOD = '/payments.v1.Charges/Create';
// Length-prefixed gRPC messages: the gateway treats them as opaque bytes.
const frame = text => { const payload = Buffer.from(text); return Buffer.concat([Buffer.from([0, 0, 0, 0, payload.length]), payload]); };
const REQUEST = frame('amount=5'), RESPONSE = frame('id=ch_1');
const KEY = randomBytes(32), OTHER_KEY = randomBytes(32);
// Recompute a checkpoint whose payload digests are internally consistent: all
// an attacker without the host key can do.
const forgeResponse = (sealed, bytes) => reseal({ ...sealed, responseBase64: bytes.toString('base64'), responseDigest: sha(bytes) });

const root = await mkdtemp(join(tmpdir(), 'pw-grpc-replay-'));
test.after(() => rm(root, { recursive: true, force: true }));
const material = await createOwnedTlsMaterial({ directory: root, worldId: 'grpc-replay', hostnames: [AUTHORITY] });
const tls = { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') }, ca = await readFile(material.caPath, 'utf8');

function observation({ request = [REQUEST], response = [RESPONSE], kind = 'unary', requestMessages = request.length, responseMessages = response.length } = {}) {
  return sealGrpcProtocolObservation({
    source: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) }, boundaryId: 'payments', authority: AUTHORITY, method: METHOD,
    request: { frameDigests: request.map(sha), bytes: request.reduce((sum, item) => sum + item.length, 0) },
    response: { frameDigests: response.map(sha), bytes: response.reduce((sum, item) => sum + item.length, 0) },
    stream: { kind, requestMessages, responseMessages },
    network: { privateNetwork: true, publicEgressDenied: true, tls: true, httpVersion: '2' }, cleanup: { verified: true },
  });
}
const checkpoint = (patch = {}) => createGrpcReplayCheckpoint({ observation: observation(), requestBase64: REQUEST.toString('base64'), responseBase64: RESPONSE.toString('base64'), key: KEY, ...patch });
const verify = (value, key = KEY) => verifyGrpcReplayCheckpoint(value, { key });

function call(port, { authority = AUTHORITY, path = METHOD, method = 'POST', contentType = 'application/grpc', body = REQUEST } = {}) {
  return new Promise((resolve, reject) => {
    const client = connect(`https://127.0.0.1:${port}`, { ca, servername: AUTHORITY });
    client.on('error', reject);
    const stream = client.request({ ':method': method, ':path': path, ':authority': `${authority}:${port}`, 'content-type': contentType });
    const chunks = []; let headers, trailers = {};
    stream.on('response', value => { headers = value; });
    stream.on('trailers', value => { trailers = value; });
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('end', () => { client.close(); resolve({ headers, trailers, body: Buffer.concat(chunks) }); });
    stream.on('error', error => { client.close(); reject(error); });
    stream.end(method === 'GET' ? undefined : body);
  });
}

test('a sealed unary observation plus its exact frames becomes a verifiable private checkpoint', () => {
  const observed = observation(), sealed = checkpoint();
  assert.equal(Object.isFrozen(sealed), true);
  assert.deepEqual({ ...sealed, digest: undefined, hmacSha256: undefined }, {
    kind: 'WorldsGrpcReplayCheckpoint', version: 1, transport: 'grpc-protobuf-opaque-v1', observationDigest: observed.digest,
    source: observed.source, boundaryId: 'payments', authority: AUTHORITY, method: METHOD, requestDigest: sha(REQUEST), responseDigest: sha(RESPONSE),
    requestBase64: REQUEST.toString('base64'), responseBase64: RESPONSE.toString('base64'), status: '0', keyId: hostAdmissionKeyId(KEY), hmacSha256: undefined, digest: undefined,
  });
  assert.match(sealed.hmacSha256, /^[a-f0-9]{64}$/);
  assert.equal(reseal(sealed).digest, sealed.digest);
  assert.doesNotMatch(JSON.stringify(sealed), new RegExp(KEY.toString('hex')));
  // The portable observation retains digests only, never payload bytes.
  assert.doesNotMatch(JSON.stringify(observed), new RegExp(REQUEST.toString('base64').replace(/[+/=]/g, '.')));
  const verified = verify(sealed);
  assert.deepEqual(verified, sealed); assert.notEqual(verified, sealed); assert.equal(Object.isFrozen(verified), true);
  assert.equal(checkpoint({ status: '5' }).status, '5');
});

test('checkpoint creation refuses unsealed, non-unary or mismatched observations and non-exact frames', () => {
  const create = patch => () => checkpoint(patch), sealedRequired = /Sealed unary gRPC observation required/;
  const observed = observation();
  assert.throws(create({ observation: { ...observed, method: '/payments.v1.Charges/Refund' } }), sealedRequired);
  assert.throws(create({ observation: undefined }), sealedRequired);
  assert.throws(create({ observation: reseal({ ...observed, status: 'inferred' }) }), sealedRequired);
  assert.throws(create({ observation: observation({ kind: 'server-stream', response: [RESPONSE, RESPONSE] }) }), sealedRequired);
  assert.throws(create({ observation: observation({ request: [REQUEST, REQUEST], kind: 'client-stream' }) }), sealedRequired);
  for (const status of ['abc', '123', '', '1\n', 0, 5]) assert.throws(create({ status }), /Exact gRPC frame payloads and status required/);
  for (const key of [undefined, randomBytes(31), KEY.toString('hex')]) assert.throws(create({ key }), /host-owned admission key of at least 32 bytes/);
  assert.throws(create({ requestBase64: undefined }), /Exact gRPC frame payloads/);
  assert.throws(create({ requestBase64: '' }), /Invalid or oversized/);
  assert.throws(create({ requestBase64: REQUEST.toString('base64').replace(/=+$/, '') }), /Invalid or oversized/);
  assert.throws(create({ requestBase64: `${REQUEST.toString('base64')}\n` }), /Invalid or oversized/);
  const oversized = Buffer.alloc(1024 * 1024 + 1, 1);
  assert.throws(create({ observation: observation({ request: [Buffer.alloc(8)] }), requestBase64: oversized.toString('base64') }), /Invalid or oversized/);
  assert.throws(create({ requestBase64: frame('amount=6').toString('base64') }), /do not match sealed observation digests/);
  assert.throws(create({ responseBase64: frame('id=forged').toString('base64') }), /do not match sealed observation digests/);
});

test('checkpoint verification rejects unknown fields, tampered digests and tampered payloads', () => {
  const sealed = checkpoint(), refused = /Sealed gRPC replay checkpoint required/, unauthenticated = /not authenticated by this host key/;
  assert.throws(() => verify({ ...sealed, cache: 'warm' }), refused);
  assert.throws(() => verify(reseal({ ...sealed, cache: 'warm' })), refused);
  assert.throws(() => verify({ ...sealed, status: '2' }), refused);
  assert.throws(() => verify(null), refused);
  for (const patch of [{ transport: 'grpc-protobuf-stateful-v1' }, { authority: 'bad authority' }, { method: 'Create' }, { boundaryId: '../escape' }, { source: { commit: 'main', tree: 'b'.repeat(40) } }, { status: '100' }, { status: 0 }])
    assert.throws(() => verify(reseal({ ...sealed, ...patch })), refused, JSON.stringify(patch));
  // Resealing the outer digest cannot hide substituted payload bytes, even
  // when the attacker also recomputes the payload digests.
  assert.throws(() => verify(reseal({ ...sealed, responseBase64: frame('id=forged').toString('base64') })), /payload integrity mismatch/);
  assert.throws(() => verify(reseal({ ...sealed, requestBase64: `${sealed.requestBase64}\n` })), /payload integrity mismatch/);
  assert.throws(() => verify(forgeResponse(sealed, frame('id=forged'))), unauthenticated);
  for (const patch of [{ status: '2' }, { authority: 'grpc.other.example.com' }, { boundaryId: 'billing' }, { method: '/payments.v1.Charges/Refund' }])
    assert.throws(() => verify(reseal({ ...sealed, ...patch })), unauthenticated, JSON.stringify(patch));
});

test('checkpoints are admissible only under the host key that sealed them', () => {
  const sealed = checkpoint(), foreign = checkpoint({ key: OTHER_KEY }), unauthenticated = /not authenticated by this host key/;
  assert.throws(() => verify(sealed, OTHER_KEY), unauthenticated);
  assert.throws(() => verify(foreign), unauthenticated);
  assert.throws(() => verify(reseal({ ...foreign, keyId: sealed.keyId })), unauthenticated);
  assert.throws(() => verify(reseal({ ...foreign, hmacSha256: sealed.hmacSha256 })), unauthenticated);
  const { keyId, hmacSha256, ...unkeyed } = sealed;
  assert.throws(() => verify(reseal(unkeyed)), unauthenticated);
  for (const key of [undefined, randomBytes(16)]) assert.throws(() => verifyGrpcReplayCheckpoint(sealed, { key }), /host-owned admission key/);
  assert.throws(() => verifyGrpcReplayCheckpoint(sealed), /host-owned admission key/);
  assert.deepEqual(verify(foreign, OTHER_KEY), foreign);
});

test('the private checkpoint cache stores and reloads only host-keyed checkpoints', async () => {
  const directory = await mkdtemp(join(root, 'cache-')), sealed = checkpoint();
  const artifact = persistGrpcReplayCheckpoint({ directory, checkpoint: sealed, key: KEY });
  assert.deepEqual(loadGrpcReplayCheckpoint({ directory, checkpointDigest: sealed.digest, key: KEY }).checkpoint, sealed);
  assert.throws(() => loadGrpcReplayCheckpoint({ directory, checkpointDigest: sealed.digest, key: OTHER_KEY }), /not authenticated by this host key/);
  assert.throws(() => persistGrpcReplayCheckpoint({ directory, checkpoint: checkpoint({ key: OTHER_KEY }), key: KEY }), /not authenticated by this host key/);
  // A cache file rewritten in place, even with a recomputed digest, is refused.
  const forged = forgeResponse(sealed, frame('id=forged'));
  await writeFile(artifact.path, JSON.stringify({ ...forged, digest: sealed.digest }));
  assert.throws(() => loadGrpcReplayCheckpoint({ directory, checkpointDigest: sealed.digest, key: KEY }), /Sealed gRPC replay checkpoint required/);
  await writeFile(artifact.path, JSON.stringify(forged));
  assert.throws(() => loadGrpcReplayCheckpoint({ directory, checkpointDigest: sealed.digest, key: KEY }), /not authenticated by this host key/);
});

test('the replay gateway answers only the exact observed authority, method, content type and request frame', async t => {
  const gateway = await startGrpcReplayGateway({ checkpoint: checkpoint(), tls, key: KEY });
  t.after(() => gateway.close());
  assert.equal(gateway.authority, AUTHORITY); assert.equal(Object.isFrozen(gateway), true);
  const replay = await call(gateway.port);
  assert.equal(replay.headers[':status'], 200); assert.equal(replay.headers['grpc-status'], undefined); assert.equal(replay.trailers['grpc-status'], '0'); assert.equal(replay.headers['content-type'], 'application/grpc');
  assert.deepEqual(replay.body, RESPONSE);
  assert.equal((await call(gateway.port, { authority: AUTHORITY.toUpperCase(), contentType: 'application/grpc+proto' })).headers[':status'], 200);
  for (const options of [{ authority: 'grpc.other.example.com' }, { path: '/payments.v1.Charges/Refund' }, { contentType: 'application/json' }, { body: frame('amount=6') }, { body: Buffer.concat([REQUEST, REQUEST]) }, { method: 'GET' }]) {
    const refused = await call(gateway.port, options);
    assert.equal(refused.headers[':status'], 404, JSON.stringify(options)); assert.equal(refused.headers['grpc-status'], '12'); assert.equal(refused.body.length, 0);
  }
});

test('the replay gateway refuses tampered checkpoints and non-private listeners before binding', async () => {
  const start = options => startGrpcReplayGateway({ checkpoint: checkpoint(), tls, key: KEY, ...options });
  await assert.rejects(start({ checkpoint: { ...checkpoint(), status: '2' } }), /Sealed gRPC replay checkpoint required/);
  await assert.rejects(start({ tls: { certificatePem: tls.certificatePem } }), /Private TLS listener required/);
  await assert.rejects(start({ tls: undefined }), /Private TLS listener required/);
  for (const host of ['192.168.1.10', '::', 'localhost']) await assert.rejects(start({ host }), /Private TLS listener required/);
  for (const port of [-1, 65536, 1.5]) await assert.rejects(start({ port }), /Private TLS listener required/);
});

test('the replay gateway starts only for a checkpoint sealed by its own host key', async () => {
  const sealed = checkpoint(), start = options => startGrpcReplayGateway({ checkpoint: sealed, tls, key: KEY, ...options });
  await assert.rejects(start({ checkpoint: forgeResponse(sealed, frame('id=forged')) }), /not authenticated by this host key/);
  await assert.rejects(start({ checkpoint: reseal({ ...sealed, authority: 'grpc.other.example.com' }) }), /not authenticated by this host key/);
  await assert.rejects(start({ checkpoint: checkpoint({ key: OTHER_KEY }) }), /not authenticated by this host key/);
  await assert.rejects(start({ key: OTHER_KEY }), /not authenticated by this host key/);
  await assert.rejects(start({ key: undefined }), /host-owned admission key/);
});

test('an admitted replay model claims record-replay fidelity only and binds its exact requirement', () => {
  const observed = observation(), requirement = compileGrpcModelRequirement({ observation: observed }), sealed = checkpoint();
  const model = admitGrpcReplayModel({ requirement, checkpoint: sealed, key: KEY });
  assert.equal(Object.isFrozen(model), true); assert.equal(reseal(model).digest, model.digest);
  assert.equal(model.status, 'admitted'); assert.equal(model.fidelity, 'record-replay');
  assert.equal(model.checkpointDigest, sealed.digest); assert.equal(model.observationDigest, observed.digest);
  assert.equal(model.cacheKey, sha(canonical({ transport: 'grpc-protobuf-opaque-v1', checkpointDigest: sealed.digest })));
  assert.equal(model.runtime.publicEgress, 'denied');
  assert.ok(model.limitations.some(item => /Stateful simulation requires/.test(item)));
  assert.doesNotMatch(JSON.stringify(model), new RegExp(sealed.requestBase64.replace(/[+/=]/g, '.')));
});

test('replay model admission refuses stateful requirements, foreign checkpoints and tampering', () => {
  const observed = observation(), requirement = compileGrpcModelRequirement({ observation: observed }), sealed = checkpoint();
  const admit = patch => () => admitGrpcReplayModel({ requirement, checkpoint: sealed, key: KEY, ...patch });
  const requirementRefused = /Sealed exact-replay gRPC model requirement required/, checkpointRefused = /does not satisfy the exact gRPC model requirement/;
  // A descriptor-and-state contract requirement cannot be satisfied by a byte replay.
  assert.throws(admit({ requirement: compileGrpcModelRequirement({ observation: observed, stateContract: { digest: sha('state') } }) }), requirementRefused);
  assert.throws(admit({ requirement: { ...requirement, mode: 'descriptor-state-contract-required' } }), requirementRefused);
  assert.throws(admit({ requirement: reseal({ ...requirement, status: 'admitted' }) }), requirementRefused);
  assert.throws(admit({ requirement: undefined }), requirementRefused);
  const other = sealGrpcProtocolObservation({ ...Object.fromEntries(['source', 'boundaryId', 'authority', 'method', 'request', 'response', 'stream', 'network', 'cleanup'].map(key => [key, observed[key]])), boundaryId: 'billing' });
  assert.throws(admit({ checkpoint: createGrpcReplayCheckpoint({ observation: other, requestBase64: REQUEST.toString('base64'), responseBase64: RESPONSE.toString('base64'), key: KEY }) }), checkpointRefused);
  assert.throws(admit({ requirement: reseal({ ...requirement, method: '/payments.v1.Charges/Refund' }) }), checkpointRefused);
  assert.throws(admit({ requirement: reseal({ ...requirement, source: { commit: 'c'.repeat(40), tree: 'b'.repeat(40) } }) }), checkpointRefused);
  assert.throws(admit({ checkpoint: { ...sealed, status: '2' } }), checkpointRefused);
  assert.throws(admit({ checkpoint: reseal({ ...sealed, responseBase64: frame('id=forged').toString('base64') }) }), checkpointRefused);
  assert.throws(admit({ checkpoint: forgeResponse(sealed, frame('id=forged')) }), checkpointRefused);
  assert.throws(admit({ checkpoint: checkpoint({ key: OTHER_KEY }) }), checkpointRefused);
  assert.throws(admit({ key: OTHER_KEY }), checkpointRefused);
});

const CELL = fileURLToPath(new URL('../../../packages/worlds-cells/bin/grpc-replay-cell.mjs', import.meta.url));
const freePort = () => new Promise((resolve, reject) => { const server = createServer(); server.once('error', reject); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); });
// Run the owned replay cell as its runtime does: checkpoint, TLS and host key
// arrive as secret environment values. Resolves on readiness or exit.
function runCell(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CELL], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`cell timeout: ${stderr}`)); }, 15000);
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.includes('\n')) { clearTimeout(timer); child.once('exit', code => resolve({ ready: JSON.parse(stdout), code })); child.kill('SIGTERM'); } });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('exit', code => { clearTimeout(timer); if (!stdout) resolve({ code, stderr }); });
  });
}

test('the owned replay cell serves only a checkpoint sealed by the host replay key it is given', { skip: WIN_SKIP }, async () => {
  const sealed = checkpoint(), port = String(await freePort());
  const env = patch => ({ WORLDS_GRPC_REPLAY_CHECKPOINT: JSON.stringify(sealed), WORLDS_GRPC_TLS_CERTIFICATE_BASE64: Buffer.from(tls.certificatePem).toString('base64'), WORLDS_GRPC_TLS_PRIVATE_KEY_BASE64: Buffer.from(tls.privateKeyPem).toString('base64'), WORLDS_GRPC_TLS_PORT: port, WORLDS_GRPC_REPLAY_KEY_BASE64: KEY.toString('base64'), ...patch });
  const ready = await runCell(env());
  assert.equal(ready.ready.status, 'ready'); assert.equal(ready.ready.checkpointDigest, sealed.digest); assert.equal(ready.code, 0);
  const forged = await runCell(env({ WORLDS_GRPC_REPLAY_CHECKPOINT: JSON.stringify(forgeResponse(sealed, frame('id=forged'))) }));
  assert.equal(forged.code, 64); assert.match(forged.stderr, /not authenticated by this host key/);
  const wrongKey = await runCell(env({ WORLDS_GRPC_REPLAY_KEY_BASE64: OTHER_KEY.toString('base64') }));
  assert.equal(wrongKey.code, 64); assert.match(wrongKey.stderr, /not authenticated by this host key/);
  const { WORLDS_GRPC_REPLAY_KEY_BASE64: _omitted, ...keyless } = env();
  const missing = await runCell(keyless);
  assert.equal(missing.code, 64); assert.match(missing.stderr, /host replay key/);
});
