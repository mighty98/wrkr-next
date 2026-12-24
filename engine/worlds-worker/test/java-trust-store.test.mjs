import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOwnedTlsMaterial } from '@thewrkr/worlds-boundary/core/owned-tls';
import { javaTrustStore, readJavaTrustStore } from '@thewrkr/worlds-worker/jvm/java-trust-store';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

test('the worker writes a JKS trust store of trusted certificate entries without OpenSSL or a JDK', { skip: WIN_SKIP }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pw-jks-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const material = await createOwnedTlsMaterial({ directory, worldId: 'jks', hostnames: ['api.example.com'] });
  const ca = await readFile(material.caPath, 'utf8');
  const store = javaTrustStore({ certificates: [ca], password: 'changeit' });
  assert.equal(store.readUInt32BE(0), 0xfeedfeed);
  assert.equal(store.readUInt32BE(4), 2);
  const entries = readJavaTrustStore(store, 'changeit');
  assert.deepEqual(entries.map(entry => [entry.alias, entry.certificate.fingerprint256]), [['worlds-0', material.caFingerprint]]);
  // The JVM refuses a store whose integrity digest does not match its password.
  assert.throws(() => readJavaTrustStore(store, 'other'), /integrity/);
  const tampered = Buffer.from(store); tampered[20] ^= 1;
  assert.throws(() => readJavaTrustStore(tampered, 'changeit'), /integrity/);
  assert.throws(() => javaTrustStore({ certificates: [], password: 'x' }), /one to sixty-four/);
  assert.throws(() => javaTrustStore({ certificates: [ca], password: '' }), /password/);
});
