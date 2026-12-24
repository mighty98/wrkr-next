import { createServer } from 'node:http'
import { connect, isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import { timingSafeEqual } from 'node:crypto'

function ipv4Number(address) { return address.split('.').reduce((sum, value) => (sum << 8) + Number(value), 0) >>> 0 }
function v4In(value, network, bits) { return (value >>> (32 - bits)) === (ipv4Number(network) >>> (32 - bits)) }
function ipv6Number(address) {
  const halves = address.toLowerCase().split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const parts = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left
  if (parts.length !== 8 || parts.some(part => !/^[0-9a-f]{1,4}$/.test(part))) return null
  return parts.reduce((sum, value) => (sum << 16n) + BigInt(parseInt(value, 16)), 0n)
}
function v6In(value, network, bits) { return (value >> BigInt(128 - bits)) === (ipv6Number(network) >> BigInt(128 - bits)) }

/** Conservative globally routable address policy. No DNS names are accepted here. */
export function isPublicAddress(address) {
  if (isIP(address) === 4) {
    const number = ipv4Number(address)
    return ![['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
      ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]].some(([network, bits]) => v4In(number, network, bits))
  }
  if (isIP(address) !== 6 || address.includes('.') || address.includes('%')) return false
  const number = ipv6Number(address)
  return number !== null && v6In(number, '2000::', 3) && ![['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3ffe::', 16], ['3fff::', 20]].some(([network, bits]) => v6In(number, network, bits))
}
function endpoint(value) {
  if (typeof value !== 'string') throw new Error('CONNECT requires an exact hostname:port')
  const match = /^([a-zA-Z0-9](?:[a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?):([0-9]{1,5})$/.exec(value)
  if (!match || isIP(match[1]) || match[1].split('.').some(label => label.length > 63 || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label))) throw new Error('CONNECT requires a DNS hostname and explicit port')
  const port = Number(match[2]); if (!port || port > 65535) throw new Error('Invalid destination port')
  return { hostname: match[1].toLowerCase(), port }
}
function bounded(value, name, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`Invalid ${name}`)
  return value
}

/** Return SNI after a complete, bounded TLS ClientHello; null means more bytes needed. */
export function clientHelloServerName(input) {
  if (input.length > 65536) throw new Error('TLS ClientHello exceeds limit')
  let cursor = 0, handshake = Buffer.alloc(0)
  while (cursor + 5 <= input.length) {
    if (input[cursor] !== 22 || input[cursor + 1] !== 3 || input[cursor + 2] < 1 || input[cursor + 2] > 3) throw new Error('Only TLS ClientHello tunnels are permitted')
    const size = input.readUInt16BE(cursor + 3)
    if (size > 18432) throw new Error('TLS record exceeds limit')
    if (cursor + 5 + size > input.length) return null
    handshake = Buffer.concat([handshake, input.subarray(cursor + 5, cursor + 5 + size)]); cursor += 5 + size
    if (handshake.length < 4) continue
    if (handshake[0] !== 1) throw new Error('TLS ClientHello required')
    const length = handshake.readUIntBE(1, 3)
    if (length > 60000) throw new Error('TLS handshake exceeds limit')
    if (handshake.length < length + 4) continue
    const hello = handshake.subarray(4, length + 4)
    const need = (offset, count) => { if (offset + count > hello.length) throw new Error('Malformed TLS ClientHello') }
    let position = 34; need(position, 1); position += 1 + hello[position]
    need(position, 2); const cipherLength = hello.readUInt16BE(position); position += 2 + cipherLength
    need(position, 1); position += 1 + hello[position]
    need(position, 2); const extensionEnd = position + 2 + hello.readUInt16BE(position); position += 2
    if (extensionEnd !== hello.length) throw new Error('Malformed TLS extensions')
    let name
    while (position < extensionEnd) {
      need(position, 4); const type = hello.readUInt16BE(position), size = hello.readUInt16BE(position + 2); position += 4; need(position, size)
      if (type === 0xfe0d) throw new Error('Encrypted ClientHello is not supported by this hostname-constrained lane')
      if (type === 0) {
        if (name !== undefined || size < 5 || hello.readUInt16BE(position) !== size - 2 || hello[position + 2] !== 0 || hello.readUInt16BE(position + 3) !== size - 5) throw new Error('Invalid TLS server name')
        const nameBytes = hello.subarray(position + 5, position + size)
        if (nameBytes.some(byte => byte < 33 || byte > 126)) throw new Error('Invalid TLS server name bytes')
        name = nameBytes.toString('ascii').toLowerCase()
      }
      position += size
    }
    if (!name) throw new Error('TLS SNI is required')
    return name
  }
  return null
}

/** CONNECT-only, exact-destination, IP-pinned explicit egress lane. */
export class EgressProxy {
  constructor({ allowlist, resolve = hostname => lookup(hostname, { all: true, verbatim: true }), addressPolicy = isPublicAddress,
    maxConnections = 64, maxTunnelBytes = 64 * 1024 * 1024, maxTotalBytes = maxTunnelBytes, idleTimeoutMs = 30000, connectTimeoutMs = 5000, maxTunnelMs = 300000, proxyToken, onEvent = () => {} } = {}) {
    if (!Array.isArray(allowlist) || !allowlist.length || allowlist.length > 100) throw new Error('Explicit egress destination allowlist required')
    this.allowed = new Set(allowlist.map(item => { const parsed = endpoint(`${item.hostname}:${item.port ?? 443}`); return `${parsed.hostname}:${parsed.port}` }))
    this.resolve = resolve; this.addressPolicy = addressPolicy; this.maxConnections = bounded(maxConnections, 'maxConnections', 1, 1024)
    this.maxTunnelBytes = bounded(maxTunnelBytes, 'maxTunnelBytes'); this.maxTotalBytes = bounded(maxTotalBytes, 'maxTotalBytes'); this.totalBytes = 0
    this.idleTimeoutMs = bounded(idleTimeoutMs, 'idleTimeoutMs')
    this.connectTimeoutMs = bounded(connectTimeoutMs, 'connectTimeoutMs'); this.maxTunnelMs = bounded(maxTunnelMs, 'maxTunnelMs')
    this.proxyToken = proxyToken; this.onEvent = onEvent; this.connections = new Set(); this.sockets = new Set()
  }
  emit(event) { try { this.onEvent({ at: Date.now(), ...event }) } catch { /* Observability cannot override transport policy. */ } }
  async start({ host = '127.0.0.1', port = 0 } = {}) {
    if (this.server) throw new Error('Egress proxy already started')
    if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('Unsupported egress bind host')
    bounded(port, 'port', 0, 65535)
    this.server = createServer({ maxHeaderSize: 8192 }, (_request, response) => { response.writeHead(405, { connection: 'close' }); response.end('CONNECT required') })
    this.server.headersTimeout = 10000; this.server.requestTimeout = 10000; this.server.maxConnections = this.maxConnections + 16
    this.server.on('connection', socket => { this.sockets.add(socket); socket.on('close', () => this.sockets.delete(socket)); socket.setTimeout(10000, () => socket.destroy()) })
    this.server.on('connect', (request, client, head) => this.tunnel(request, client, head))
    this.server.on('clientError', (_error, socket) => socket.destroy())
    try { await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(port, host, resolve) }) }
    catch (error) { await this.stop(); throw error }
    return { url: `http://${host}:${this.server.address().port}`, host, port: this.server.address().port }
  }
  async tunnel(request, client, head) {
    let upstream, timer, lifeTimer, destination, completed = false, bytes = 0
    const finish = (reason, code) => {
      if (completed) return
      completed = true; clearTimeout(timer); clearTimeout(lifeTimer); this.connections.delete(client)
      if (code && !client.destroyed) client.end(`HTTP/1.1 ${code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      else client.destroy()
      upstream?.destroy(); this.emit({ event: 'egress.close', destination, reason, bytes })
    }
    client.on('error', () => finish('client-error')); client.on('close', () => finish('client-close'))
    try {
      if (this.proxyToken) {
        const supplied = Buffer.from(request.headers['proxy-authorization'] ?? '')
        const expected = Buffer.from(`Basic ${Buffer.from(`worlds:${this.proxyToken}`).toString('base64')}`)
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return finish('authentication-required', '407 Proxy Authentication Required')
      }
      const parsed = endpoint(request.url); destination = `${parsed.hostname}:${parsed.port}`
      if (!this.allowed.has(destination)) return finish('destination-denied', '403 Forbidden')
      if (this.totalBytes >= this.maxTotalBytes) return finish('aggregate-byte-limit', '429 Too Many Requests')
      if (this.connections.size >= this.maxConnections) return finish('capacity', '503 Service Unavailable')
      this.connections.add(client); client.pause()
      timer = setTimeout(() => finish('connect-timeout', '504 Gateway Timeout'), this.connectTimeoutMs)
      const addresses = await this.resolve(parsed.hostname)
      if (completed) return
      if (!Array.isArray(addresses) || !addresses.length || addresses.some(item => !isIP(item.address) || !this.addressPolicy(item.address))) return finish('address-denied', '403 Forbidden')
      const address = addresses[0].address
      upstream = connect({ host: address, port: parsed.port, family: isIP(address) })
      upstream.on('error', () => finish('upstream-error', '502 Bad Gateway'))
      upstream.on('close', () => finish('upstream-close'))
      upstream.once('connect', () => {
        if (completed) return
        clearTimeout(timer)
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        client.setTimeout(this.idleTimeoutMs, () => finish('idle-timeout')); upstream.setTimeout(this.idleTimeoutMs, () => finish('idle-timeout'))
        timer = setTimeout(() => finish('client-hello-timeout'), this.connectTimeoutMs)
        lifeTimer = setTimeout(() => finish('lifetime'), this.maxTunnelMs)
        let buffered = Buffer.alloc(0), admitted = false
        // Count only payload actually admitted for forwarding. The cell-wide
        // allowance is shared across sequential and concurrent tunnels; no
        // unguarded stream pipe may forward the chunk that trips a limit.
        const fits = length => {
          if (bytes + length > this.maxTunnelBytes) { finish('byte-limit'); return false }
          if (this.totalBytes + length > this.maxTotalBytes) { finish('aggregate-byte-limit'); return false }
          return true
        }
        const forward = (source, target, chunk) => {
          if (completed || !fits(chunk.length)) return
          bytes += chunk.length; this.totalBytes += chunk.length
          if (!target.write(chunk)) {
            source.pause()
            target.once('drain', () => { if (!completed) source.resume() })
          }
        }
        const input = chunk => {
          if (completed) return
          if (admitted) { forward(client, upstream, chunk); return }
          if (!fits(buffered.length + chunk.length)) return
          buffered = Buffer.concat([buffered, chunk])
          try {
            const serverName = clientHelloServerName(buffered)
            if (serverName === null) return
            if (serverName !== parsed.hostname) return finish('tls-name-denied')
            admitted = true; clearTimeout(timer)
            forward(client, upstream, buffered); buffered = null
            this.emit({ event: 'egress.admitted', destination, address })
          } catch { finish('tls-client-hello-denied') }
        }
        client.on('data', input)
        upstream.on('data', chunk => {
          if (!admitted) { finish('upstream-before-tls-admission'); return }
          forward(upstream, client, chunk)
        })
        if (head.length) input(head)
        client.resume()
      })
    } catch { finish('invalid-request', '400 Bad Request') }
  }
  async stop() {
    for (const socket of this.sockets) socket.destroy()
    for (const socket of this.connections) socket.destroy()
    if (this.server?.listening) await new Promise(resolve => this.server.close(resolve))
    this.server = undefined
  }
}
