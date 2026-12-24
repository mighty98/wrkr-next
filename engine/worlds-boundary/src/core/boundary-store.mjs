import { syncDirectory } from '@thewrkr/worlds-core/core/host-platform'
import { mkdirSync, readFileSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'

function processIdentity(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return `linux:${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
    // Some sandboxed macOS runners allow process liveness checks but deny
    // `ps`.  Preserve the safe behavior for a live lock instead of making
    // every durable provider unavailable: the marker matches only this PID,
    // so a reused/stale PID errs toward refusal rather than unsafe recovery.
    try {
      return `ps:${execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim()}`
    } catch {
      return `unavailable:${pid}`
    }
  }
}


export class DurableWorldStore {
  constructor({ directory, worldId, kind, initial, maxBytes = 67108864 }) {
    if (typeof worldId !== 'string' || !worldId.trim()) throw new Error('worldId is required')
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 268435456) throw new Error('Invalid world store byte limit')
    this.maxBytes = maxBytes
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.directory = directory
    this.path = join(directory, `${kind}-${createHash('sha256').update(worldId).digest('hex')}.json`)
    this.lockPath = `${this.path}.lock`
    try { this.lock = openSync(this.lockPath, 'wx', 0o600) }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      const owner = JSON.parse(readFileSync(this.lockPath, 'utf8'))
      const pid = typeof owner === 'number' ? owner : owner.pid
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid world store lock; manual inspection required')
      try {
        process.kill(pid, 0)
        if (!owner.identity || owner.identity === processIdentity(pid)) throw new Error('World store is already open')
      } catch (e) { if (e.code !== 'ESRCH') throw e }
      unlinkSync(this.lockPath)
      this.lock = openSync(this.lockPath, 'wx', 0o600)
    }
    writeFileSync(this.lock, JSON.stringify({ pid: process.pid, identity: processIdentity(process.pid) })); fsyncSync(this.lock)
    try {
      try {
        const bytes = readFileSync(this.path)
        if (bytes.length > this.maxBytes) throw new Error('World store capacity exceeded')
        this.state = JSON.parse(bytes.toString('utf8'))
      }
      catch (e) { if (e.code !== 'ENOENT') throw e; this.state = { version: 1, worldId, ...initial }; this.save() }
      if (this.state.worldId !== worldId || this.state.version !== 1) throw new Error('World store identity/version mismatch')
    } catch (e) { this.close(); throw e }
  }
  save() {
    if (this.lock === undefined) throw new Error('World store is closed')
    const text = JSON.stringify(this.state)
    if (Buffer.byteLength(text) > this.maxBytes) throw new Error('World store capacity exceeded')
    const temporary = `${this.path}.${randomBytes(8).toString('hex')}.tmp`
    const fd = openSync(temporary, 'wx', 0o600)
    try { writeFileSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(temporary, this.path)
    syncDirectory(this.directory)
  }
  close() {
    if (this.lock !== undefined) { closeSync(this.lock); this.lock = undefined; unlinkSync(this.lockPath) }
  }
}
export function secret() { return randomBytes(32).toString('base64url') }
export function authorized(request, token) {
  const a = Buffer.from(request.headers.authorization ?? '')
  const b = Buffer.from(`Bearer ${token}`)
  return a.length === b.length && timingSafeEqual(a, b)
}
export function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify(value))
}
export async function body(request, limit = 1048576) {
  let length = 0; const chunks = []
  for await (const chunk of request) {
    length += chunk.length
    if (length > limit) { const error = new Error('Request body limit exceeded'); error.status = 413; throw error }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
export function server(handler) {
  const result = createServer((request, response) => {
    Promise.resolve().then(() => handler(request, response)).catch(error => {
      if (!response.headersSent) json(response, error.status ?? 400, { error: error.message })
      else response.destroy()
    })
  })
  result.requestTimeout = 10000; result.headersTimeout = 10000; result.maxConnections = 128
  return result
}
export async function listen(listener, host = '127.0.0.1', port = 0) {
  await new Promise((resolve, reject) => {
    const fail = error => { listener.off('listening', ready); reject(error) }
    const ready = () => { listener.off('error', fail); resolve() }
    listener.once('error', fail); listener.once('listening', ready); listener.listen(port, host)
  })
  return `http://${host}:${listener.address().port}`
}
export async function closeServer(listener) {
  if (!listener?.listening) return
  listener.closeAllConnections?.()
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
}
export function integer(value, name, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(`${name} must be an integer from 0 to ${max}`)
  return value
}
