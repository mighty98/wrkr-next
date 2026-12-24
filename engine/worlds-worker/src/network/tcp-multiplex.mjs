import { once } from 'node:events'

const OPEN = 1, DATA = 2, END = 3, CLOSE = 4, READY = 5, CONNECTED = 6, CREDIT = 7
const MAX_FRAME = 65536, MAX_CHANNEL = 8 * 1024 * 1024, MAX_STREAM = 256 * 1024
function frame(type, id, payload = Buffer.alloc(0)) {
  if (payload.length > MAX_FRAME) throw new Error('Relay frame too large')
  const header = Buffer.allocUnsafe(9); header[0] = type; header.writeUInt32BE(id, 1); header.writeUInt32BE(payload.length, 5)
  return Buffer.concat([header, payload])
}
class Decoder {
  constructor(receive) { this.receive = receive; this.pending = Buffer.alloc(0) }
  push(chunk) {
    this.pending = Buffer.concat([this.pending, chunk])
    while (this.pending.length >= 9) {
      const length = this.pending.readUInt32BE(5)
      if (length > MAX_FRAME) throw new Error('Invalid relay frame length')
      if (this.pending.length < 9 + length) break
      const type = this.pending[0], id = this.pending.readUInt32BE(1), payload = this.pending.subarray(9, 9 + length)
      this.pending = this.pending.subarray(9 + length); this.receive(type, id, payload)
    }
    if (this.pending.length > MAX_FRAME + 9) throw new Error('Relay parser limit exceeded')
  }
}

/** One child process and bounded aggregate streams per owned world. */
export class TcpMultiplexer {
  constructor(child, { maxConnections = 64, idleTimeoutMs = 120000, readyTimeoutMs = 30000 } = {}) {
    this.child = child; this.maxConnections = maxConnections; this.idleTimeoutMs = idleTimeoutMs; this.sockets = new Map(); this.connected = new Set(); this.nextId = 1; this.closed = false; this.streams = new Map(); this.closures = []; this.closureCount = 0
    let accept, reject
    this.ready = new Promise((resolve, fail) => { accept = resolve; reject = fail })
    this.ready.catch(() => {})
    const timer = setTimeout(() => this.close(new Error('Relay startup timeout')), readyTimeoutMs); timer.unref()
    const decoder = new Decoder((type, id, payload) => {
      if (type === READY && id === 0) { clearTimeout(timer); accept(); return }
      const socket = this.sockets.get(id); if (!socket) return
      if (type === CONNECTED) {
        if (this.connected.has(id)) throw new Error('Duplicate relay connection acknowledgement')
        if (payload.length !== 4 || payload.readUInt32BE(0) !== MAX_STREAM) throw new Error('Invalid relay initial stream credit')
        this.connected.add(id)
        this.streams.get(id).credit = MAX_STREAM
        const initial = Buffer.allocUnsafe(4); initial.writeUInt32BE(MAX_STREAM)
        this.send(CREDIT, id, initial)
        this.pump(id)
      } else if (type === CREDIT) {
        const stream = this.streams.get(id)
        if (!this.connected.has(id) || payload.length !== 4 || !stream) throw new Error('Invalid relay stream credit')
        const granted = payload.readUInt32BE(0)
        if (!granted || granted > MAX_STREAM || stream.credit + granted > MAX_STREAM) throw new Error('Relay stream credit exceeded its window')
        stream.credit += granted
        this.pump(id)
      } else if (type === DATA) {
        if (socket.writableLength + payload.length > MAX_STREAM) { this.record(id, 'host-stream-limit'); socket.destroy(); return }
        socket.write(payload, error => {
          if (error || this.sockets.get(id) !== socket) return
          const credit = Buffer.allocUnsafe(4); credit.writeUInt32BE(payload.length)
          this.send(CREDIT, id, credit)
        })
      } else if (type === END) socket.end()
      else if (type === CLOSE) { this.record(id, `guest-${payload.toString('utf8')}`); this.sockets.delete(id); this.connected.delete(id); socket.destroy() }
      else throw new Error('Invalid relay message')
    })
    child.stdout.on('data', chunk => { try { decoder.push(chunk) } catch (error) { this.close(error, 'host-relay-decode-error') } })
    child.stderr?.resume(); child.stdin.on('error', error => this.close(error, 'host-relay-stdin-error'))
    child.on('error', error => this.close(error, 'host-relay-process-error')); child.on('exit', () => this.close(new Error('Relay exited'), 'host-relay-exit'))
    this.rejectReady = error => { clearTimeout(timer); reject(error) }
    child.stdin.on('drain', () => { for (const id of this.sockets.keys()) this.pump(id) })
  }
  record(id, reason) {
    const stream = this.streams.get(id); if (!stream || stream.recorded) return
    stream.recorded = true; this.closureCount++
    this.closures.push({ id, host: stream.host, at: new Date().toISOString(), reason: /^[a-z-]{1,48}$/.test(reason) ? reason : 'guest-invalid-close-reason' })
    if (this.closures.length > 32) this.closures.shift()
  }
  diagnostics(host) { const closures = this.closures.filter(item => item.host === host).map(({host: _host, ...item}) => item); return { kind: 'WorldsTcpGatewayObservation', version: 1, closureCount: this.closureCount, retained: this.closures.length, closures }; }
  pump(id) {
    const socket = this.sockets.get(id), stream = this.streams.get(id)
    if (!socket || !stream || !this.connected.has(id) || this.closed) return
    while (stream.credit > 0 && !this.child.stdin.writableNeedDrain) {
      const available = socket.readableLength
      // read(n) with n equal to what is buffered never emits 'end', even when the peer already closed: a request
      // half-closed before the connection was acknowledged would then never be forwarded as END. read() with nothing
      // buffered does.
      if (!available) { socket.read(); break }
      const chunk = socket.read(Math.min(MAX_FRAME, stream.credit, available))
      if (!chunk) break
      const accepted = this.send(DATA, id, chunk)
      if (this.closed) return
      stream.credit -= chunk.length
      if (!accepted) break
    }
  }
  send(type, id, payload) {
    if (this.closed) return false
    const bytes = frame(type, id, payload)
    if (this.child.stdin.writableLength + bytes.length > MAX_CHANNEL) { this.close(new Error('Relay channel limit exceeded'), 'host-channel-limit'); return false }
    return this.child.stdin.write(bytes)
  }
  open(socket, destination) {
    if (this.closed || this.sockets.size >= this.maxConnections || this.nextId > 0xffffffff) { socket.destroy(); return false }
    const id = this.nextId++; this.sockets.set(id, socket); this.streams.set(id, { host: destination.host, recorded: false, credit: 0 }); socket.setNoDelay(true); socket.setTimeout(this.idleTimeoutMs, () => { this.record(id, 'host-idle-timeout'); socket.destroy() })
    socket.on('readable', () => this.pump(id))
    socket.on('end', () => this.send(END, id)); socket.on('error', () => this.record(id, 'host-socket-error'))
    socket.on('close', () => { this.record(id, 'host-peer-close'); this.connected.delete(id); this.streams.delete(id); if (this.sockets.delete(id)) this.send(CLOSE, id) })
    // Leave application bytes in the bounded socket stream until the peer has
    // connected. A refused TCP handshake can then be retried without replaying bytes.
    socket.pause()
    this.send(OPEN, id, Buffer.from(JSON.stringify(destination))); return true
  }
  close(error = new Error('Relay closed'), reason = 'host-relay-close') {
    if (this.closed) return
    this.closed = true; this.rejectReady?.(error); for (const id of this.sockets.keys()) this.record(id, reason)
    for (const socket of this.sockets.values()) socket.destroy()
    this.sockets.clear(); this.connected.clear(); this.child.stdin.destroy(); this.child.kill()
  }
  async stop() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) { this.close(); return }
    const ended = once(this.child, 'exit').catch(() => {})
    this.close(); await Promise.race([ended, new Promise(resolve => { const timer = setTimeout(resolve, 3000); timer.unref() })])
  }
}

// Runs only in the owned helper; it has no network listener or workload-facing control route.
function relayMain() {
  const net = require('node:net'), sockets = new Map(), paused = new Set()
  const maxConnections = 64, idleTimeoutMs = 120000, connectTimeoutMs = 5000
  const send = (type, id, payload, source) => {
    const bytes = frame(type, id, payload)
    if (process.stdout.writableLength + bytes.length > MAX_CHANNEL) process.exit(2)
    const accepted = process.stdout.write(bytes)
    if (!accepted && source) { source.pause(); paused.add(source) }
    return accepted
  }
  process.stdout.on('drain', () => { for (const socket of paused) socket.resume(); paused.clear(); for (const [id, entry] of sockets) pump(id, entry) })
  process.stdout.on('error', () => process.exit(0))
  const remove = (id, notify = true, reason = 'peer-close') => {
    const entry = sockets.get(id); if (!entry) return
    sockets.delete(id); clearTimeout(entry.deadlineTimer); clearTimeout(entry.retryTimer)
    if (entry.socket) { paused.delete(entry.socket); entry.socket.destroy() }
    if (notify) send(CLOSE, id, Buffer.from(reason))
  }
  const pump = (id, entry) => {
    if (!entry.connected || sockets.get(id) !== entry) return
    while (entry.credit > 0 && !process.stdout.writableNeedDrain) {
      const available = entry.socket.readableLength
      if (!available) { entry.socket.read(); break }
      const chunk = entry.socket.read(Math.min(MAX_FRAME, entry.credit, available))
      if (!chunk) break
      const accepted = send(DATA, id, chunk)
      entry.credit -= chunk.length
      if (!accepted) break
    }
  }
  const connect = (id, entry) => {
    if (sockets.get(id) !== entry) return
    entry.attempts++
    const socket = net.createConnection({ host: entry.host, port: entry.port, allowHalfOpen: true, highWaterMark: 16384 })
    entry.socket = socket; let refused = false
    socket.setNoDelay(true); socket.setTimeout(idleTimeoutMs, () => remove(id, true, 'idle-timeout'))
    socket.on('connect', () => {
      if (sockets.get(id) !== entry) { socket.destroy(); return }
      entry.connected = true; clearTimeout(entry.deadlineTimer)
      entry.error = null
      const credit = Buffer.allocUnsafe(4); credit.writeUInt32BE(MAX_STREAM)
      send(CONNECTED, id, credit)
    })
    socket.on('readable', () => pump(id, entry))
    socket.on('end', () => send(END, id))
    socket.on('error', error => { refused = !entry.connected && error.code === 'ECONNREFUSED'; entry.error = entry.connected ? 'socket-error' : 'connect-error' })
    socket.on('close', () => {
      paused.delete(socket)
      if (sockets.get(id) !== entry) return
      // Never retry after connection success, even if no response was observed.
      if (refused && entry.attempts < 8 && Date.now() < entry.deadline) {
        entry.retryTimer = setTimeout(() => connect(id, entry), Math.min(1000, 100 * 2 ** (entry.attempts - 1)))
      } else remove(id, true, entry.error ?? 'peer-close')
    })
  }
  const decoder = new Decoder((type, id, payload) => {
    if (type === OPEN) {
      if (!id || sockets.has(id) || sockets.size >= maxConnections || payload.length > 1024) { send(CLOSE, id, Buffer.from('open-refused')); return }
      const { host, port } = JSON.parse(payload)
      if (typeof host !== 'string' || !/^[a-zA-Z0-9_.-]{1,253}$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) { send(CLOSE, id, Buffer.from('destination-refused')); return }
      const entry = { host, port, socket: null, connected: false, credit: 0, attempts: 0, deadline: Date.now() + connectTimeoutMs }
      sockets.set(id, entry); entry.deadlineTimer = setTimeout(() => remove(id, true, 'connect-timeout'), connectTimeoutMs)
      connect(id, entry); return
    }
    const entry = sockets.get(id); if (!entry) return
    if (type === CLOSE) { remove(id, false); return }
    if (type === CREDIT) {
      if (!entry.connected || payload.length !== 4) { remove(id, true, 'invalid-credit'); return }
      const granted = payload.readUInt32BE(0)
      if (!granted || granted > MAX_STREAM || entry.credit + granted > MAX_STREAM) { remove(id, true, 'invalid-credit'); return }
      entry.credit += granted; pump(id, entry); return
    }
    // DATA and END must follow the successful connection acknowledgement.
    if (!entry.connected) { remove(id, true, 'protocol-refused'); return }
    const socket = entry.socket
    if (type === DATA) {
      if (socket.writableLength + payload.length > MAX_STREAM) { remove(id, true, 'stream-limit'); return }
      socket.write(payload, error => {
        if (error || sockets.get(id) !== entry) return
        const credit = Buffer.allocUnsafe(4); credit.writeUInt32BE(payload.length)
        send(CREDIT, id, credit)
      })
    }
    else if (type === END) socket.end()
    else throw new Error('Invalid relay message')
  })
  process.stdin.on('data', chunk => { try { decoder.push(chunk) } catch { process.exit(2) } })
  process.stdin.on('end', () => { for (const id of sockets.keys()) remove(id, false); process.exit(0) })
  process.stdin.on('error', () => process.exit(0)); send(READY, 0)
}
export const TCP_MULTIPLEX_RELAY = `const OPEN=1,DATA=2,END=3,CLOSE=4,READY=5,CONNECTED=6,CREDIT=7,MAX_FRAME=${MAX_FRAME},MAX_CHANNEL=${MAX_CHANNEL},MAX_STREAM=${MAX_STREAM};${frame.toString()};${Decoder.toString()};(${relayMain.toString()})();`
