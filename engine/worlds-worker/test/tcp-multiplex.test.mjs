import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { TcpMultiplexer, TCP_MULTIPLEX_RELAY } from '@thewrkr/worlds-worker/network/tcp-multiplex'
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port }
const close = async server => { server.closeAllConnections?.(); if (server.listening) await new Promise(resolve => server.close(resolve)) }
async function fixture(t, target, options) {
  const port = await listen(target), child = spawn(process.execPath, ['--max-old-space-size=48', '-e', TCP_MULTIPLEX_RELAY], { stdio: ['pipe', 'pipe', 'pipe'] }), mux = new TcpMultiplexer(child, options)
  await mux.ready
  const gateway = net.createServer({ allowHalfOpen: true }, socket => mux.open(socket, { host: '127.0.0.1', port })), gatewayPort = await listen(gateway)
  t.after(async () => { await mux.stop(); await close(gateway); await close(target) })
  return { mux, child, port: gatewayPort }
}

test('one relay handles concurrent HTTP keepalive requests and large binary bodies without per-connection children', async t => {
  const target = http.createServer(async (request, response) => { const chunks = []; for await (const chunk of request) chunks.push(chunk); response.end(Buffer.concat(chunks)) })
  const { mux, child, port } = await fixture(t, target)
  const agent = new http.Agent({ keepAlive: true, maxSockets: 16 }); t.after(() => agent.destroy())
  const send = bytes => new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method: 'POST', agent, headers: { 'content-length': bytes.length } }, response => { const chunks = []; response.on('data', chunk => chunks.push(chunk)); response.on('end', () => resolve(Buffer.concat(chunks))) })
    request.on('error', reject); request.setTimeout(5000, () => request.destroy(new Error('request timeout'))); request.end(bytes)
  })
  for (let wave = 0; wave < 3; wave++) await Promise.all(Array.from({ length: 16 }, async (_, index) => { const bytes = Buffer.alloc(1024 * 1024 + index, index + wave); assert.deepEqual(await send(bytes), bytes) }))
  assert.equal(child.exitCode, null); assert.ok(mux.sockets.size <= 16); assert.equal(mux.nextId, 17)
})

test('relay preserves half-close response and multiple bidirectional messages on one persistent socket', async t => {
  const target = net.createServer({ allowHalfOpen: true }, socket => { socket.on('data', bytes => socket.write(bytes)); socket.on('end', () => socket.end('finished')) })
  const { port } = await fixture(t, target)
  const socket = net.connect({ host: '127.0.0.1', port }); await once(socket, 'connect')
  socket.write('one'); assert.equal((await once(socket, 'data'))[0].toString(), 'one')
  socket.write('two'); assert.equal((await once(socket, 'data'))[0].toString(), 'two')
  const chunks = []; socket.on('data', chunk => chunks.push(chunk)); socket.end(); await once(socket, 'end'); assert.equal(Buffer.concat(chunks).toString(), 'finished')
})

test('aggregate connection cap refuses excess streams and cleanup closes clients and the single child', async t => {
  const target = net.createServer(socket => socket.on('error', () => {})), { mux, child, port } = await fixture(t, target, { maxConnections: 2 })
  const sockets = [net.connect(port, '127.0.0.1'), net.connect(port, '127.0.0.1')]; await Promise.all(sockets.map(socket => once(socket, 'connect')))
  const excess = net.connect(port, '127.0.0.1'); excess.on('error', () => {}); await once(excess, 'close'); assert.equal(mux.sockets.size, 2)
  const closed = sockets.map(socket => once(socket, 'close')); await mux.stop(); await Promise.all(closed); assert.equal(mux.sockets.size, 0); assert.ok(child.exitCode !== null || child.signalCode !== null)
})

test('relay waits for a refused initial connection without losing or replaying a half-closed request', { timeout: 10000 }, async t => {
  let connections = 0; const requests = []
  const target = net.createServer({ allowHalfOpen: true }, socket => {
    connections++; const chunks = []
    socket.on('data', chunk => chunks.push(chunk))
    socket.on('end', () => { const body = Buffer.concat(chunks).toString(); requests.push(body); socket.end('accepted:' + body) })
  })
  const { port } = await fixture(t, target), targetPort = target.address().port
  await close(target)
  const socket = net.connect(port, '127.0.0.1'), chunks = []
  socket.on('error', () => {}); socket.on('data', chunk => chunks.push(chunk))
  const finished = new Promise(resolve => socket.once('close', resolve))
  await once(socket, 'connect'); socket.end('one-mutation')
  await new Promise(resolve => setTimeout(resolve, 250))
  target.listen(targetPort, '127.0.0.1'); await once(target, 'listening')
  await finished
  assert.equal(Buffer.concat(chunks).toString(), 'accepted:one-mutation')
  assert.deepEqual(requests, ['one-mutation']); assert.equal(connections, 1)
})

test('relay never retries a connection after the peer accepted application bytes and lost its response', { timeout: 10000 }, async t => {
  let connections = 0; const requests = []
  const target = net.createServer(socket => {
    connections++
    socket.once('data', data => { requests.push(data.toString()); socket.destroy() })
    socket.on('error', () => {})
  })
  const { port } = await fixture(t, target)
  const socket = net.connect(port, '127.0.0.1'); socket.on('error', () => {})
  const finished = new Promise(resolve => socket.once('close', resolve))
  await once(socket, 'connect'); socket.end('apply-once')
  await finished; await new Promise(resolve => setTimeout(resolve, 400))
  assert.deepEqual(requests, ['apply-once']); assert.equal(connections, 1)
})

test('relay bounds persistent initial refusal and releases the stream', { timeout: 10000 }, async t => {
  const target = net.createServer(), { port, mux } = await fixture(t, target)
  await close(target)
  const started = performance.now(), socket = net.connect(port, '127.0.0.1')
  socket.on('error', () => {})
  const finished = new Promise(resolve => socket.once('close', resolve))
  await once(socket, 'connect'); socket.end('undelivered')
  await finished
  assert.ok(performance.now() - started < 7000)
  assert.equal(mux.sockets.size, 0)
})
