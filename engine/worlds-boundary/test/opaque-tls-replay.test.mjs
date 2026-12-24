import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { connect } from 'node:tls';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnedTlsMaterial } from '../src/core/owned-tls.mjs';
import { sealOpaqueTlsProtocolObservation, createOpaqueTlsReplayCheckpoint, verifyOpaqueTlsReplayCheckpoint, startOpaqueTlsReplayGateway, admitOpaqueTlsReplayModel, OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE } from '../src/core/opaque-tls-replay.mjs';
import { persistOpaqueTlsReplayCheckpoint, loadOpaqueTlsReplayCheckpoint } from '../src/core/opaque-tls-replay-checkpoint-store.mjs';

const sha = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const canonical = value => JSON.stringify(value, (_, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
const AUTHORITY = 'queue.payments.example.com';
const REQUEST = Buffer.from('PUBLISH charges 5\n'), RESPONSE = Buffer.from('ACK 1\n');
const KEY = randomBytes(32), OTHER_KEY = randomBytes(32);
const root = await mkdtemp(join(tmpdir(), 'pw-opaque-replay-'));
test.after(() => rm(root, { recursive: true, force: true }));

function observation() {
  return sealOpaqueTlsProtocolObservation({
    source: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) }, boundaryId: 'payments-queue', protocol: 'queue', authority: AUTHORITY,
    request: { digest: sha(REQUEST), bytes: REQUEST.length }, response: { digest: sha(RESPONSE), bytes: RESPONSE.length },
    network: { privateNetwork: true, publicEgressDenied: true, tls: true }, cleanup: { verified: true },
  });
}
const checkpoint = (key = KEY) => createOpaqueTlsReplayCheckpoint({ observation: observation(), requestBase64: REQUEST.toString('base64'), responseBase64: RESPONSE.toString('base64'), key });

test('opaque TLS replay checkpoints are sealed by the host key, like gRPC replay', () => {
  assert.equal(OPAQUE_TLS_REPLAY_ADMISSION_KEY_PURPOSE, 'opaque-tls-replay-checkpoint');
  assert.throws(() => createOpaqueTlsReplayCheckpoint({ observation: observation(), requestBase64: REQUEST.toString('base64'), responseBase64: RESPONSE.toString('base64') }), /host-owned admission key/);
  const sealed = checkpoint();
  assert.equal(verifyOpaqueTlsReplayCheckpoint(sealed, { key: KEY }).digest, sealed.digest);
  assert.throws(() => verifyOpaqueTlsReplayCheckpoint(sealed, { key: OTHER_KEY }), /not authenticated by this host key/);
  assert.throws(() => verifyOpaqueTlsReplayCheckpoint(sealed), /host-owned admission key/);
  // Someone without the key can recompute every content digest but not the HMAC.
  const forgedBytes = Buffer.from('ACK 999\n');
  const { digest: _, ...body } = { ...sealed, responseBase64: forgedBytes.toString('base64'), responseDigest: sha(forgedBytes) };
  assert.throws(() => verifyOpaqueTlsReplayCheckpoint({ ...body, digest: sha(canonical(body)) }, { key: KEY }), /not authenticated/);
  const { keyId: _k, hmacSha256: _h, digest: _d, ...unsigned } = sealed;
  assert.throws(() => verifyOpaqueTlsReplayCheckpoint({ ...unsigned, digest: sha(canonical(unsigned)) }, { key: KEY }), /not authenticated/);
  const model = admitOpaqueTlsReplayModel({ observation: observation(), checkpoint: sealed, key: KEY });
  assert.equal(model.checkpointDigest, sealed.digest);
  assert.throws(() => admitOpaqueTlsReplayModel({ observation: observation(), checkpoint: sealed, key: OTHER_KEY }), /not authenticated/);
});

test('the opaque checkpoint store re-verifies the host seal on persist and load', () => {
  const sealed = checkpoint(), directory = join(root, 'store');
  const artifact = persistOpaqueTlsReplayCheckpoint({ directory, checkpoint: sealed, key: KEY });
  assert.equal(artifact.checkpointDigest, sealed.digest);
  assert.equal(loadOpaqueTlsReplayCheckpoint({ directory, checkpointDigest: sealed.digest, key: KEY }).checkpoint.digest, sealed.digest);
  assert.throws(() => loadOpaqueTlsReplayCheckpoint({ directory, checkpointDigest: sealed.digest, key: OTHER_KEY }), /not authenticated/);
  assert.throws(() => persistOpaqueTlsReplayCheckpoint({ directory, checkpoint: checkpoint(OTHER_KEY), key: KEY }), /not authenticated/);
});

test('the opaque replay gateway serves only a host-sealed checkpoint and only its exact bytes', async () => {
  const material = await createOwnedTlsMaterial({ directory: root, worldId: 'opaque-replay', hostnames: [AUTHORITY] });
  const tls = { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') }, ca = await readFile(material.caPath, 'utf8');
  await assert.rejects(startOpaqueTlsReplayGateway({ checkpoint: checkpoint(), tls, key: OTHER_KEY }), /not authenticated/);
  const gateway = await startOpaqueTlsReplayGateway({ checkpoint: checkpoint(), tls, key: KEY });
  try {
    const exchange = bytes => new Promise((resolve, reject) => {
      const socket = connect({ host: '127.0.0.1', port: gateway.port, servername: AUTHORITY, ca }, () => socket.write(bytes));
      const chunks = []; socket.on('data', chunk => chunks.push(chunk)); socket.on('close', () => resolve(Buffer.concat(chunks))); socket.on('error', reject);
    });
    assert.deepEqual(await exchange(REQUEST), RESPONSE);
    assert.deepEqual(await exchange(Buffer.from('PUBLISH charges 6\n')), Buffer.alloc(0));
  } finally { await gateway.close(); }
});
