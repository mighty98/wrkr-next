import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnedTlsMaterial } from '@thewrkr/worlds-boundary/core/owned-tls';
import { admitDomainPreservingSimulatorGateway, DOMAIN_SIMULATOR_GATEWAY_ADMISSION_KEY_PURPOSE } from '@thewrkr/worlds-boundary/core/domain-preserving-simulator-gateway';
import { prepareDomainSimulatorGatewayWorkload } from '@thewrkr/worlds-worker/core/domain-simulator-workload';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

const sha = value => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const bytes = value => `sha256:${createHash('sha256').update(value).digest('hex')}`;
const seal = body => ({ ...body, digest: sha(body) });
const KEY = randomBytes(32), OTHER_KEY = randomBytes(32), HOST = 'api.payments.example.com', WORLD = 'pw-world-net';
const root = await mkdtemp(join(tmpdir(), 'pw-domain-workload-'));
test.after(() => rm(root, { recursive: true, force: true }));

async function admission(key) {
  const material = await createOwnedTlsMaterial({ directory: root, worldId: 'workload', hostnames: [HOST] });
  const tls = { certificatePem: await readFile(material.certPath, 'utf8'), privateKeyPem: await readFile(material.keyPath, 'utf8') };
  const binding = seal({ kind: 'SourceAuthorizedDomainBinding', version: 1, source: { commit: 'a'.repeat(40), tree: 'b'.repeat(40) }, boundaryId: 'payments', hostname: HOST, transport: 'dns-tls-simulator-v1', contractDigest: sha('contract'), evidencePlanDigest: sha('plan') });
  const requestBase64 = Buffer.from('{}').toString('base64'), responseBase64 = Buffer.from('{"ok":true}').toString('base64');
  const checkpoint = { ...seal({ kind: 'ContractBoundSimulatorCheckpoint', version: 1, modelId: sha('model'), contractDigest: binding.contractDigest, evidencePlanDigest: binding.evidencePlanDigest, boundaryId: 'payments', providerId: 'payments', operation: { method: 'POST' }, request: { method: 'POST', path: '/v1', bodyBase64: requestBase64, bodyDigest: bytes(Buffer.from('{}')) }, response: { status: 200, headers: {}, bodyBase64: responseBase64, bodyDigest: bytes(Buffer.from('{"ok":true}')) }, replay: 'offline-exact-request-v1' }), path: join(root, 'unused.json') };
  const credential = seal({ kind: 'WorldsSimulatorCredential', version: 1, subjectDigest: sha('subject'), sourceBindingDigest: binding.digest, scope: 'simulator-only', customer: false });
  return admitDomainPreservingSimulatorGateway({ privateWorld: { networkId: WORLD, internal: true }, sourceBinding: binding, checkpoint, credential, tls, key });
}

test('a gateway workload is prepared only from an admission this host sealed', { skip: WIN_SKIP }, async () => {
  assert.equal(DOMAIN_SIMULATOR_GATEWAY_ADMISSION_KEY_PURPOSE, 'domain-simulator-gateway');
  const sealed = await admission(KEY);
  assert.throws(() => prepareDomainSimulatorGatewayWorkload({ worldId: WORLD, admission: sealed }), /host-owned admission key/);
  assert.throws(() => prepareDomainSimulatorGatewayWorkload({ worldId: WORLD, admission: sealed, key: OTHER_KEY }), /not authenticated by this host key/);
  const forged = { ...sealed, hostname: 'api.attacker.example.com', tlsIdentity: 'api.attacker.example.com' };
  assert.throws(() => prepareDomainSimulatorGatewayWorkload({ worldId: WORLD, admission: forged, key: KEY }), /Invalid Gateway admission|not authenticated/);
  // An authenticated admission passes the seal check and reaches the workload's own validation.
  assert.throws(() => prepareDomainSimulatorGatewayWorkload({ worldId: WORLD, admission: sealed, key: KEY }), /pinned provider-cell image/);
});
