import test from 'node:test'
import assert from 'node:assert/strict'
import { connect, createServer as createTcpServer } from 'node:net'
import { connect as tlsConnect, createServer as createTlsServer } from 'node:tls'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EgressProxy, isPublicAddress, clientHelloServerName } from '../src/core/egress.mjs'

async function openProxy(port, destination, authorization) {
  const socket = connect({ host: '127.0.0.1', port }); socket.on('error', () => {})
  await once(socket, 'connect')
  const result = new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const read = chunk => {
      buffer = Buffer.concat([buffer, chunk]); const end = buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      socket.off('data', read); socket.pause()
      if (buffer.length > end + 4) socket.unshift(buffer.subarray(end + 4))
      resolve({ socket, status: buffer.subarray(0, end).toString() })
    }
    socket.on('data', read); socket.once('error', reject)
  })
  socket.write(`CONNECT ${destination} HTTP/1.1\r\nHost: ${destination}\r\n${authorization ? `Proxy-Authorization: ${authorization}\r\n` : ''}\r\n`)
  return result
}
function hello(hostname) {
  const name = Buffer.from(hostname)
  const serverName = Buffer.alloc(5 + name.length); serverName.writeUInt16BE(3 + name.length, 0); serverName[2] = 0; serverName.writeUInt16BE(name.length, 3); name.copy(serverName, 5)
  const extension = Buffer.alloc(4 + serverName.length); extension.writeUInt16BE(0, 0); extension.writeUInt16BE(serverName.length, 2); serverName.copy(extension, 4)
  const content = Buffer.alloc(43 + extension.length); content[0] = 3; content[1] = 3; content[34] = 0; content.writeUInt16BE(2, 35); content.writeUInt16BE(0x1301, 37); content[39] = 1; content[40] = 0; content.writeUInt16BE(extension.length, 41); extension.copy(content, 43)
  const handshake = Buffer.alloc(4 + content.length); handshake[0] = 1; handshake.writeUIntBE(content.length, 1, 3); content.copy(handshake, 4)
  const record = Buffer.alloc(5 + handshake.length); record[0] = 22; record[1] = 3; record[2] = 1; record.writeUInt16BE(handshake.length, 3); handshake.copy(record, 5)
  return record
}

test('default address policy excludes private, reserved, mapped and non-global addresses', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '192.0.2.1', '198.51.100.1', '203.0.113.1', '224.1.1.1', '255.255.255.255', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '2001:db8::1', '2002::1', 'not-an-ip']) assert.equal(isPublicAddress(address), false, address)
  for (const address of ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888']) assert.equal(isPublicAddress(address), true, address)
})

test('CONNECT validates exact destinations and denies private DNS with default policy', async t => {
  const queried = []
  const proxy = new EgressProxy({ allowlist: [{ hostname: 'provider.test', port: 443 }], resolve: async host => { queried.push(host); return [{ address: '127.0.0.1', family: 4 }] } })
  const endpoint = await proxy.start(); t.after(() => proxy.stop())
  assert.equal((await fetch(endpoint.url)).status, 405)
  for (const destination of ['other.test:443', 'provider.test:444', '127.0.0.1:443', 'provider.test:443@other.test']) {
    const result = await openProxy(endpoint.port, destination); result.socket.destroy(); assert.match(result.status, /^HTTP\/1\.1 (400|403)/)
  }
  assert.equal(queried.length, 0)
  const result = await openProxy(endpoint.port, 'provider.test:443'); result.socket.destroy(); assert.match(result.status, /^HTTP\/1\.1 403/)
  assert.deepEqual(queried, ['provider.test'])
})

test('complete TLS connection traverses pinned loopback test fixture only with allowed SNI', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'worlds-tls-'))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'), '-subj', '/CN=provider.test', '-days', '1'], { stdio: 'ignore' })
  const provider = createTlsServer({ key: readFileSync(join(directory, 'key.pem')), cert: readFileSync(join(directory, 'cert.pem')) }, socket => socket.on('data', chunk => socket.write(Buffer.concat([Buffer.from('received:'), chunk]))))
  provider.on('tlsClientError', () => {})
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
  const providerPort = provider.address().port; const events = []; let resolutions = 0
  const proxy = new EgressProxy({ allowlist: [{ hostname: 'provider.test', port: providerPort }],
    resolve: async () => { resolutions++; return [{ address: '127.0.0.1', family: 4 }] }, addressPolicy: address => address === '127.0.0.1', onEvent: event => events.push(event) })
  const endpoint = await proxy.start()
  t.after(async () => { await proxy.stop(); await new Promise(resolve => provider.close(resolve)); rmSync(directory, { recursive: true, force: true }) })
  const tunnel = await openProxy(endpoint.port, `provider.test:${providerPort}`); assert.match(tunnel.status, /^HTTP\/1\.1 200/)
  const client = tlsConnect({ socket: tunnel.socket, servername: 'provider.test', rejectUnauthorized: false }); client.on('error', () => {})
  await once(client, 'secureConnect'); client.write('hello')
  assert.equal((await once(client, 'data'))[0].toString(), 'received:hello'); client.destroy()
  assert.equal(resolutions, 1); assert.ok(events.some(event => event.event === 'egress.admitted' && event.address === '127.0.0.1'))
  const wrong = await openProxy(endpoint.port, `provider.test:${providerPort}`)
  const closed = once(wrong.socket, 'close'); wrong.socket.write(hello('different.test')); wrong.socket.resume(); await closed
  assert.ok(events.some(event => event.reason === 'tls-name-denied'))
})

test('TLS admission tolerates fragmented input and rejects plain transport', () => {
  const record = hello('provider.test')
  assert.equal(clientHelloServerName(record.subarray(0, 5)), null)
  assert.equal(clientHelloServerName(record), 'provider.test')
  assert.throws(() => clientHelloServerName(Buffer.from('GET / HTTP/1.1\r\n')), /TLS/)
  assert.throws(() => clientHelloServerName(Buffer.alloc(65537)), /limit/)
})

test('proxy authentication and tunnel byte budgets are enforced against a local fixture', async t => {
  const provider = createTcpServer(socket => { socket.on('error', () => {}); socket.on('data', () => {}) })
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening')
  const destination = `provider.test:${provider.address().port}`; const events = []
  const proxy = new EgressProxy({ allowlist: [{ hostname: 'provider.test', port: provider.address().port }], proxyToken: 'test-only-secret',
    resolve: async () => [{ address: '127.0.0.1' }], addressPolicy: address => address === '127.0.0.1', maxTunnelBytes: 150, onEvent: event => events.push(event) })
  const endpoint = await proxy.start(); t.after(async () => { await proxy.stop(); await new Promise(resolve => provider.close(resolve)) })
  const denied = await openProxy(endpoint.port, destination); denied.socket.destroy(); assert.match(denied.status, /^HTTP\/1\.1 407/)
  const tunnel = await openProxy(endpoint.port, destination, `Basic ${Buffer.from('worlds:test-only-secret').toString('base64')}`)
  assert.match(tunnel.status, /^HTTP\/1\.1 200/)
  const closed = once(tunnel.socket, 'close'); tunnel.socket.write(Buffer.concat([hello('provider.test'), Buffer.alloc(100)])); tunnel.socket.resume(); await closed
  assert.ok(events.some(event => event.reason === 'byte-limit'))
})
