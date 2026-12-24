import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SecretStore, Redactor, SecretFileHandle } from '../src/core/secrets.mjs'
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

const scope = { namespace: 'test/project', worldId: 'world-a', tenant: 'tenant-a', actor: 'alice', target: 'sample', revision: 'sha-one' }
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'worlds-secrets-')), key = randomBytes(32)
  const store = new SecretStore({ directory, key })
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, key, store }
}

test('SecretStore retains only authenticated ciphertext and opaque refs across restart', { skip: WIN_SKIP }, t => {
  const { directory, key, store } = fixture(t)
  const secret = 'pw-provider-token-unique-12345', name = 'provider/api-token'
  const ref = store.put({ name, value: secret, scope })
  assert.match(ref, /^pwsecret:v1:/); assert.equal(store.get(ref, { scope }), secret)
  const files = readdirSync(directory); assert.equal(files.length, 1)
  const atRest = readFileSync(join(directory, files[0]), 'utf8')
  for (const plaintext of [secret, name, scope.tenant, scope.worldId, scope.namespace, key.toString('hex'), key.toString('base64')]) assert.equal(atRest.includes(plaintext), false, plaintext)
  assert.equal(statSync(join(directory, files[0])).mode & 0o077, 0)
  assert.equal(JSON.stringify(store).includes(key.toString('hex')), false)
  store.close()
  const reopened = new SecretStore({ directory, key }); t.after(() => reopened.close())
  assert.equal(reopened.get(ref, { scope: { revision: 'sha-one', target: 'sample', actor: 'alice', tenant: 'tenant-a', worldId: 'world-a', namespace: 'test/project' } }), secret)
  assert.equal(reopened.metadata(ref, { scope }).name, name)
  assert.equal(reopened.list({ scope }).length, 1)
})

test('SecretStore rejects wrong key, scope, reference and ciphertext tampering', t => {
  const { directory, store } = fixture(t)
  const ref = store.put({ name: 'token', value: 'secret-value', scope })
  const other = new SecretStore({ directory, key: randomBytes(32) }); t.after(() => other.close())
  assert.throws(() => other.get(ref, { scope }), /authentication failed/)
  for (const patch of [{ worldId: 'world-b' }, { tenant: 'tenant-b' }, { actor: 'bob' }, { target: 'other' }, { revision: 'other' }, { namespace: 'other' }]) assert.throws(() => store.get(ref, { scope: { ...scope, ...patch } }), /scope mismatch/)
  assert.throws(() => store.get('../../secret', { scope }), /reference/)
  const file = join(directory, readdirSync(directory)[0]), envelope = JSON.parse(readFileSync(file, 'utf8'))
  const bytes = Buffer.from(envelope.ciphertext, 'base64'); bytes[0] ^= 1; envelope.ciphertext = bytes.toString('base64')
  writeFileSync(file, JSON.stringify(envelope)); assert.throws(() => store.get(ref, { scope }), /authentication failed/)
})

test('expiry and removal require the correct scope, including expired secrets', t => {
  const directory = mkdtempSync(join(tmpdir(), 'worlds-secret-expiry-')); let now = 1000
  const store = new SecretStore({ directory, key: randomBytes(32), now: () => now }); t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const ref = store.put({ name: 'token', value: 'temporary', scope, expiresAt: 2000 }); now = 2000
  assert.throws(() => store.get(ref, { scope }), /expired/)
  assert.throws(() => store.remove(ref, { scope: { ...scope, worldId: 'wrong' } }), /scope/)
  store.remove(ref, { scope }); assert.equal(readdirSync(directory).length, 0)
})

test('secret file and env-file handles keep bytes private and dispose deterministically', { skip: WIN_SKIP }, t => {
  const { directory, store } = fixture(t)
  const ref = store.put({ name: 'token', value: 'token=with spaces and $literal', scope })
  const handle = store.materializeEnvFile({ API_TOKEN: ref }, { scope, directory })
  assert.equal(readFileSync(handle.path, 'utf8'), 'API_TOKEN=token=with spaces and $literal\n')
  assert.equal(statSync(handle.path).mode & 0o077, 0); assert.equal(statSync(handle.directory).mode & 0o077, 0)
  assert.equal(JSON.stringify(handle).includes('token=with'), false)
  const file = handle.path; handle.close(); handle.close(); assert.equal(existsSync(file), false)
  const binary = Buffer.from([0, 1, 255, 10]), binaryRef = store.put({ name: 'certificate', value: binary, scope })
  const binaryHandle = store.materializeFile(binaryRef, { scope, directory }); assert.deepEqual(readFileSync(binaryHandle.path), binary); binaryHandle.close()
  const newline = store.put({ name: 'multiline', value: 'one\nINJECTED=two', scope })
  assert.throws(() => store.materializeEnvFile({ TOKEN: newline }, { scope, directory }), /CR, LF, or NUL/)
  assert.throws(() => store.materializeEnvFile({ 'BAD-NAME': ref }, { scope, directory }), /variable name/)
})

test('redaction precedes byte truncation and merges overlapping secrets', () => {
  const redactor = new Redactor({ values: ['abcdef', 'defghi', 'token=12345'] })
  assert.equal(redactor.redact('start abcdefghi finish'), 'start [REDACTED] finish')
  assert.equal(redactor.redact('token=12345 suffix', { maxBytes: 6 }), '[REDAC')
  assert.equal(redactor.redact('prefix abcdefghi', { maxBytes: 10 }), 'prefix [RE')
  assert.equal(redactor.redact('abcdefghi', { maxBytes: 0 }), '')
})

test('every prefix/suffix chunk split produces the same safe redaction', () => {
  const redactor = new Redactor({ values: ['abcdef', 'defghi', '🔑password', 'a.b$[literal]'] })
  const input = 'before abcdefghi 🔑password a.b$[literal] after', expected = 'before [REDACTED] [REDACTED] [REDACTED] after'
  for (let split = 0; split <= input.length; split++) {
    const stream = redactor.stream(); const output = stream.write(input.slice(0, split)) + stream.write(input.slice(split)) + stream.end()
    assert.equal(output, expected, `text split ${split}`)
  }
  const bytes = Buffer.from(input)
  for (let split = 0; split <= bytes.length; split++) {
    const stream = redactor.stream(); assert.equal(stream.write(bytes.subarray(0, split)) + stream.write(bytes.subarray(split)) + stream.end(), expected, `UTF-8 split ${split}`)
  }
})

test('stream never emits a secret prefix before its matching suffix arrives', () => {
  const stream = new Redactor({ values: ['secret-123456'] }).stream({ maxBytes: 30 })
  let output = stream.write('prefix sec'); assert.equal(output.includes('sec'), false)
  output += stream.write('ret-123'); assert.equal(output.includes('secret'), false)
  output += stream.write('456 suffix') + stream.end()
  assert.equal(output, 'prefix [REDACTED] suffix')
  assert.equal(stream.outputBytes, Buffer.byteLength(output))
})

test('overlapping long streams remain bounded and Unicode byte budgets preserve codepoints', () => {
  const redactor = new Redactor({ values: ['aaaa', 'private'] }), stream = redactor.stream()
  let output = ''
  for (let index = 0; index < 10000; index++) { output += stream.write('aaaa'); assert.ok(stream.characters.length - stream.head <= 6); assert.ok(stream.intervals.length <= 1) }
  output += stream.end(); assert.equal(output, '[REDACTED]')
  assert.equal(redactor.redact('😊😊x', { maxBytes: 5 }), '😊')
  const capped = redactor.stream({ maxBytes: 4 }); assert.equal(capped.write('safe then private') + capped.end(), 'safe'); assert.equal(capped.truncated, true)
})

test('SecretStore derives stable, purpose-separated host admission keys without exposing its master key', t => {
  const { directory, key, store } = fixture(t)
  const grpc = store.admissionKey('grpc-replay-checkpoint'), domain = store.admissionKey('domain-simulator-gateway')
  assert.equal(grpc.byteLength, 32); assert.equal(domain.byteLength, 32)
  assert.notDeepEqual(grpc, domain); assert.notDeepEqual(grpc, key)
  const reopened = new SecretStore({ directory, key }); t.after(() => reopened.close())
  assert.deepEqual(reopened.admissionKey('grpc-replay-checkpoint'), grpc)
  const foreign = new SecretStore({ directory, key: randomBytes(32) }); t.after(() => foreign.close())
  assert.notDeepEqual(foreign.admissionKey('grpc-replay-checkpoint'), grpc)
  for (const purpose of ['', 'Upper', '../escape', 'a'.repeat(65), 7, undefined]) assert.throws(() => store.admissionKey(purpose), /admission key purpose/)
  store.close(); assert.throws(() => store.admissionKey('grpc-replay-checkpoint'), /closed/)
})
