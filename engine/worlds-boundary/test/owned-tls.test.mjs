import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { X509Certificate } from 'node:crypto'
import { request } from 'node:https'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOwnedTlsMaterial, OwnedTlsProxy } from '../src/core/owned-tls.mjs'
import { processWallClockRange } from '@thewrkr/worlds-contracts/process-controls'
import { compileProviderContract } from '@thewrkr/worlds-contracts/provider-contract'
import { startProviderCell } from '../cells/provider-cell.mjs'
import { quiesceProviderCoverage } from '../src/provider/provider-cell-client.mjs'
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'worlds-tls-')), close = []
  t.after(async () => { try { for (const action of close.reverse()) await action() } finally { await rm(directory, { recursive: true, force: true }) } })
  return { directory, close }
}
function https(port, ca, { host = 'site.example.test', path = '/', method = 'GET', bytes, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, servername: 'site.example.test', ca, path, method, headers: { host, ...headers }, timeout: 3000 }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) })); res.on('error', reject)
    }); req.on('error', reject); req.on('timeout', () => req.destroy(new Error('TLS test timeout'))); req.end(bytes)
  })
}
test('owned certificates cover every instant the world will verify them at', async t => {
  const f = await fixture(t), day = 86_400_000, now = Date.now()
  const covers = (certificate, instant) => Date.parse(certificate.validFrom) <= instant && instant <= Date.parse(certificate.validTo)
  const plain = await createOwnedTlsMaterial({ directory: f.directory, worldId: 'world-now', hostnames: ['site.example.test'] })
  for (const file of [plain.caPath, plain.certPath]) assert.ok(covers(new X509Certificate(await readFile(file)), now), 'a world without a clock cut verifies at the real time')
  // A process world whose clock is cut to 2024 verifies TLS at 2024 and up to a month after its start.
  const cut = Date.parse('2024-01-01T00:00:00.000Z')
  const material = await createOwnedTlsMaterial({ directory: f.directory, worldId: 'world-cut', hostnames: ['site.example.test'], validAt: [new Date(cut).toISOString()] })
  const ca = new X509Certificate(await readFile(material.caPath)), leaf = new X509Certificate(await readFile(material.certPath))
  for (const certificate of [ca, leaf]) for (const instant of [cut, cut + 29 * day, now]) assert.ok(covers(certificate, instant), `${certificate.subject} covers ${new Date(instant).toISOString()}`)
  assert.ok(Date.parse(ca.validFrom) <= Date.parse(leaf.validFrom) && Date.parse(leaf.validTo) <= Date.parse(ca.validTo), 'the CA covers its leaf')
  assert.ok(leaf.verify(ca.publicKey))
  assert.ok(!covers(leaf, cut - 2 * day) && !covers(leaf, now + 32 * day), 'validity stays bounded around the covered instants')
  await assert.rejects(createOwnedTlsMaterial({ directory: f.directory, worldId: 'world-bad', hostnames: ['site.example.test'], validAt: ['yesterday'] }), /instant/)
  await assert.rejects(createOwnedTlsMaterial({ directory: f.directory, worldId: 'world-bad', hostnames: ['site.example.test'], validAt: ['1949-12-31T00:00:00.000Z'] }), /instant/)
})
test('owned certificates cover every read of a declared stepping clock, past a month', async t => {
  const f = await fixture(t), day = 86_400_000
  const covers = (certificate, instant) => Date.parse(certificate.validFrom) <= instant && instant <= Date.parse(certificate.validTo)
  // One day per read, 90 reads: the last read is 89 days after a start a year
  // from now, so the real time does not widen the window.
  const range = processWallClockRange({ start: new Date(Math.floor(Date.now() / day) * day + 365 * day).toISOString(), stepMs: day, reads: 90 })
  const material = await createOwnedTlsMaterial({ directory: f.directory, worldId: 'world-stepping', hostnames: ['site.example.test'], validAt: [range.first, range.last] })
  for (const file of [material.caPath, material.certPath]) {
    const certificate = new X509Certificate(await readFile(file))
    for (let read = 0; read < 90; read++) assert.ok(covers(certificate, Date.parse(range.first) + read * day), `read ${read} is covered`)
  }
  // Without the declared range only the start is known, and the window ends a month after it.
  const start = await createOwnedTlsMaterial({ directory: f.directory, worldId: 'world-start', hostnames: ['site.example.test'], validAt: [range.first] })
  assert.ok(!covers(new X509Certificate(await readFile(start.certPath)), Date.parse(range.last)), 'an undeclared range does not reach day 89')
})
test('owned certificates isolate trust worlds and expose only the public CA at the client path', { skip: WIN_SKIP }, async t => {
  const f = await fixture(t), options = { directory: f.directory, hostnames: ['site.example.test'], publicCaFile: join(f.directory, 'public', 'ca.pem') }
  const a = await createOwnedTlsMaterial({ ...options, worldId: 'world-a' }), b = await createOwnedTlsMaterial({ ...options, worldId: 'world-b' })
  assert.notEqual(a.caFingerprint, b.caFingerprint)
  const leaf = new X509Certificate(await readFile(a.certPath))
  assert.equal(leaf.subject, 'CN=site.example.test'); assert.notEqual(leaf.subject, leaf.issuer)
  assert.equal((await stat(a.keyPath)).mode & 0o777, 0o600)
  assert.equal((await stat(a.directory)).mode & 0o777, 0o700)
  assert.equal((await stat(options.publicCaFile)).mode & 0o777, 0o644)
  assert.deepEqual(await readFile(options.publicCaFile), await readFile(b.caPath))
  assert.doesNotMatch((await readFile(options.publicCaFile)).toString(), /PRIVATE KEY/)
  await assert.rejects(createOwnedTlsMaterial({ ...options, worldId: 'bad\nidentity' }), /identity/)
  await assert.rejects(createOwnedTlsMaterial({ ...options, worldId: 'world', hostnames: ['*.example.test'] }), /hostname/)
})

test('real TLS enforces CA and exact authority while forwarding bytes only to a configured loopback upstream', async t => {
  const f = await fixture(t), material = await createOwnedTlsMaterial({ directory: f.directory, worldId: 'world', hostnames: ['site.example.test'] })
  const wrong = await createOwnedTlsMaterial({ directory: f.directory, worldId: 'other-world', hostnames: ['site.example.test'] })
  let received, requests = 0
  const upstream = createServer((req, res) => { requests++; const chunks = []; req.on('data', chunk => chunks.push(chunk)); req.on('end', () => { received = { bytes: Buffer.concat(chunks), path: req.url, host: req.headers.host }; if (req.url === '/redirect') { res.writeHead(302, { location: 'https://elsewhere.invalid/path' }); res.end() } else res.end(received.bytes) }) })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); f.close.push(() => new Promise(resolve => upstream.close(resolve)))
  const tls = new OwnedTlsProxy({ key: await readFile(material.keyPath), cert: await readFile(material.certPath), routes: [{ hostname: 'site.example.test', upstream: `http://127.0.0.1:${upstream.address().port}` }], maxBodyBytes: 1024 }); f.close.push(() => tls.close())
  const { port } = await tls.start(), ca = await readFile(material.caPath)
  const bytes = Buffer.from([0, 255, 1, 13, 10, 42]), result = await https(port, ca, { method: 'POST', path: '/raw?one=two', bytes })
  assert.equal(result.status, 200); assert.deepEqual(result.bytes, bytes); assert.deepEqual(received, { bytes, path: '/raw?one=two', host: 'site.example.test' })
  await assert.rejects(https(port, await readFile(wrong.caPath)))
  await assert.rejects(https(port, undefined))
  assert.equal((await https(port, ca, { host: 'wrong.example.test' })).status, 421)
  assert.equal((await https(port, ca, { path: 'http://elsewhere.invalid/path' })).status, 400)
  assert.equal((await https(port, ca, { method: 'POST', bytes: Buffer.alloc(2048), headers: { 'content-length': '2048' } })).status, 413)
  assert.equal((await https(port, ca, { path: '/redirect' })).status, 302)
  assert.equal(requests, 2, 'no rejected request or redirect followed to another destination')
  await tls.close(); assert.equal(tls.sockets.size, 0); assert.equal(tls.requests.size, 0)
})

test('TLS route declarations reject arbitrary destinations before opening listeners', async t => {
  const f = await fixture(t), material = await createOwnedTlsMaterial({ directory: f.directory, worldId: 'world', hostnames: ['site.example.test'] })
  const key = await readFile(material.keyPath), cert = await readFile(material.certPath)
  for (const upstream of ['https://127.0.0.1:443', 'http://example.com:80', 'http://10.0.0.1:8080', 'http://127.0.0.1:8080/path', 'http://user:pass@127.0.0.1:8080', 'http://127.0.0.1:8080?destination=x']) assert.throws(() => new OwnedTlsProxy({ key, cert, routes: [{ hostname: 'site.example.test', upstream }] }), /loopback/)
  assert.throws(() => new OwnedTlsProxy({ key, cert, routes: [{ hostname: 'uncovered.test', upstream: 'http://127.0.0.1:8080' }] }), /certificate/)
})

test('provider cell separates admin, binds secret refs and keeps unknown-operation coverage across a CA-rotating restart', async t => {
  const f = await fixture(t), ref = 'pwsecret:v1:00000000-0000-4000-8000-000000000001'
  const contract = compileProviderContract({ apiVersion: 'worlds.dev/v1alpha1', kind: 'ProviderContract', metadata: { name: 'tls-cell' }, entities: [{ id: 'users' }], providers: [{ id: 'directory', operations: [{ id: 'get', method: 'GET', path: '/users/:id', auth: { source: '/headers/authorization', secretRef: ref, prefix: 'Basic ' }, response: { status: 200, body: { $lookup: { entity: 'users', key: { $ref: '/params/id' } } } } }] }], claims: [{ id: 'read', requiresOperations: ['directory.get'] }], seed: { users: { one: { name: 'One' } } } })
  const env = { WORLDS_WORLD_ID: 'world', WORLDS_STATE_DIRECTORY: join(f.directory, 'state'), WORLDS_PROVIDER_RUNTIME_DIRECTORY: join(f.directory, 'private'), WORLDS_PROVIDER_CA_FILE: join(f.directory, 'public', 'ca.pem'), WORLDS_PROVIDER_CONTRACT: JSON.stringify(contract), WORLDS_PROVIDER_HOSTS: JSON.stringify({ directory: 'site.example.test' }), WORLDS_PROVIDER_SECRET_BINDINGS: JSON.stringify({ [ref]: 'PW_AUTH' }), PW_AUTH: Buffer.from('synthetic:').toString('base64'), WORLDS_PROVIDER_TLS_PORT: '0', WORLDS_PROVIDER_ADMIN_PORT: '0', WORLDS_PROVIDER_DATA_HOST: '127.0.0.1' }
  await assert.rejects(startProviderCell({ env: { ...env, PW_AUTH: '' } }), /binding/)
  await assert.rejects(startProviderCell({ env: { ...env, WORLDS_PARENT_WORLD_ID: 'parent' } }), /restore/)
  let cell = await startProviderCell({ env }); f.close.push(() => cell.close())
  const originalCA = await readFile(env.WORLDS_PROVIDER_CA_FILE), token = await readFile(cell.tokenPath, 'utf8'), headers = { authorization: `Basic ${env.PW_AUTH}` }
  assert.equal((await https(cell.tls.port, originalCA, { path: '/users/one' })).status, 401)
  assert.equal((await https(cell.tls.port, originalCA, { path: '/users/one', headers })).status, 200)
  assert.equal((await fetch(`${cell.admin}/inspect`)).status, 401)
  const admin = async (path, input) => { const response = await fetch(`${cell.admin}${path}`, { method: input ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(input ? { body: JSON.stringify(input) } : {}) }); assert.equal(response.status, 200); return response.json() }
  assert.equal((await admin('/status')).coverage.complete, true)
  const quiescentCoverage = await quiesceProviderCoverage({ directory: env.WORLDS_PROVIDER_RUNTIME_DIRECTORY })
  assert.equal(quiescentCoverage.quiescent, true); assert.equal(quiescentCoverage.complete, true)
  assert.equal((await https(cell.tls.port, originalCA, { path: '/users/one', headers })).status, 503)
  await admin('/resume', {})
  await admin('/fault', { operation: 'directory.get', status: 503, remaining: 1 })
  assert.equal((await https(cell.tls.port, originalCA, { path: '/users/one', headers })).status, 503)
  await admin('/quiesce', {})
  assert.equal((await https(cell.tls.port, originalCA, { path: '/users/one', headers })).status, 503)
  await admin('/resume', {})
  assert.equal((await https(cell.tls.port, originalCA, { path: '/status', headers: { authorization: `Bearer ${token}` } })).status, 501, 'admin is never a data route')
  assert.equal((await admin('/status')).coverage.unknownCount, 1)
  const oldPrivateDirectory = cell.material.directory
  await cell.close(); await assert.rejects(stat(oldPrivateDirectory), /ENOENT/)
  cell = await startProviderCell({ env })
  await assert.rejects(https(cell.tls.port, originalCA, { path: '/users/one', headers }))
  assert.equal((await https(cell.tls.port, await readFile(env.WORLDS_PROVIDER_CA_FILE), { path: '/users/one', headers })).status, 200)
  assert.equal(cell.world.coverage().unknownCount, 1)
})

test('a route admits only its listed paths and reports every answered request', async t => {
  const f = await fixture(t), material = await createOwnedTlsMaterial({ directory: f.directory, worldId: 'paths', hostnames: ['site.example.test'] })
  const upstream = createServer((req, res) => res.end(`upstream ${req.url}`))
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve)); f.close.push(() => new Promise(resolve => upstream.close(resolve)))
  const exchanges = []
  const proxy = new OwnedTlsProxy({ routes: [{ hostname: 'site.example.test', upstream: `http://127.0.0.1:${upstream.address().port}`, paths: ['/v1/rates'] }], key: await readFile(material.keyPath), cert: await readFile(material.certPath), onExchange: value => exchanges.push(value) })
  const { port } = await proxy.start(); f.close.push(() => proxy.close())
  const ca = await readFile(material.caPath)
  const admitted = await https(port, ca, { host: `site.example.test:${port}`, path: '/v1/rates?base=EUR' })
  assert.equal(admitted.status, 200); assert.equal(admitted.bytes.toString(), 'upstream /v1/rates?base=EUR')
  assert.equal((await https(port, ca, { host: `site.example.test:${port}`, path: '/v1/other' })).status, 404)
  assert.deepEqual(exchanges, [
    { hostname: 'site.example.test', method: 'GET', path: '/v1/rates?base=EUR', status: 200, reason: 'forwarded' },
    { hostname: 'site.example.test', method: 'GET', path: '/v1/other', status: 404, reason: 'path-not-admitted' },
  ])
  assert.throws(() => new OwnedTlsProxy({ routes: [{ hostname: 'site.example.test', upstream: 'http://127.0.0.1:1', paths: ['relative'] }], key: 'k', cert: 'c' }), /absolute paths/)
})

test('a TLS proxy keeps an idle connection for its declared keep-alive, bounded to an hour', async t => {
  const f = await fixture(t), material = await createOwnedTlsMaterial({ directory: f.directory, worldId: 'world', hostnames: ['site.example.test'] })
  const key = await readFile(material.keyPath), cert = await readFile(material.certPath), routes = [{ hostname: 'site.example.test', upstream: 'http://127.0.0.1:8080' }]
  assert.equal(new OwnedTlsProxy({ key, cert, routes }).server.keepAliveTimeout, 5000)
  const { NETWORK_WORLD_KEEP_ALIVE_MS } = await import('../src/core/network-world-gateway.mjs')
  assert.equal(new OwnedTlsProxy({ key, cert, routes, keepAliveMs: NETWORK_WORLD_KEEP_ALIVE_MS }).server.keepAliveTimeout, NETWORK_WORLD_KEEP_ALIVE_MS)
  assert.throws(() => new OwnedTlsProxy({ key, cert, routes, keepAliveMs: 7200000 }))
})
