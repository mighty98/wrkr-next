import { join } from 'node:path'
import { DurableJournal, contentDigest } from '@thewrkr/worlds-core/state/state'

const copy = value => structuredClone(value)
const holding = status => status === 'active' || status === 'expired'
function text(value, name) { if (typeof value !== 'string' || !value || value.length > 256 || value.includes('\0')) throw new Error(`Invalid ${name}`); return value }
function integer(value, name, min = 0, max = Number.MAX_SAFE_INTEGER) { if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}`); return value }
function capacity(value) {
  if (!value || !Number.isFinite(value.cpu) || value.cpu < 0 || value.cpu > 100000 || Math.abs(value.cpu * 1000 - Math.round(value.cpu * 1000)) > 1e-7) throw new Error('CPU must be non-negative and expressible in millicores')
  integer(value.memoryMb, 'memoryMb', 0, 1073741824)
  return { cpu: Math.round(value.cpu * 1000) / 1000, cpuMillis: Math.round(value.cpu * 1000), memoryMb: value.memoryMb }
}
export function resourcePath(value) {
  const segments = Array.isArray(value) ? value : typeof value === 'string' ? (value === '/' ? [] : value.replace(/^\//, '').split('/')) : null
  if (!segments || segments.length > 32 || segments.some(segment => typeof segment !== 'string' || !segment || segment.length > 256 || ['.', '..', '*'].includes(segment) || /[\\/\0]/.test(segment))) throw new Error('Invalid hierarchical resource path')
  return `/${segments.join('/')}`
}
export function resourcesConflict(left, right) {
  const a = resourcePath(left.path), b = resourcePath(right.path)
  const overlaps = a === '/' || b === '/' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
  return overlaps && (left.mode === 'write' || right.mode === 'write')
}
function request(input) {
  const amounts = capacity(input)
  if (!Array.isArray(input.resources) || !input.resources.length || input.resources.length > 256) throw new Error('At least one bounded resource declaration is required')
  const resources = new Map()
  for (const item of input.resources) {
    if (!['read', 'write'].includes(item.mode) || (item.immutable !== undefined && typeof item.immutable !== 'boolean') || (item.immutable && item.mode !== 'read')) throw new Error('Invalid access mode; immutable resources permit reads only')
    const path = resourcePath(item.path), previous = resources.get(path)
    if (previous && ((previous.immutable && item.mode === 'write') || (item.immutable && previous.mode === 'write'))) throw new Error('Immutable resource has a write declaration')
    resources.set(path, { path, mode: previous?.mode === 'write' || item.mode === 'write' ? 'write' : 'read', immutable: item.immutable === true || previous?.immutable === true })
  }
  return { id: text(input.id, 'request id'), owner: text(input.owner, 'owner'), cpu: amounts.cpu, cpuMillis: amounts.cpuMillis, memoryMb: amounts.memoryMb,
    ttlMs: integer(input.ttlMs ?? 300000, 'ttlMs', 1, 86400000), resources: [...resources.values()].sort((a, b) => a.path.localeCompare(b.path)) }
}
export class AdmissionError extends Error {
  constructor(code, message, details = {}) { super(message); this.name = 'AdmissionError'; this.code = code; this.details = details }
}

/** Durable single-writer FIFO scheduler. Expiry never implies external cleanup. */
export class LeaseScheduler {
  constructor({ directory, capacity: configuredCapacity, now = () => Date.now(), autoTickMs = 1000, maxPending = 1024, maxActive = 4096, maxRequests = 100000, physicalFence } = {}) {
    this.capacity = capacity(configuredCapacity); this.now = now; this.lastTime = 0; this.closed = false
    this.maxPending = integer(maxPending, 'maxPending', 1, 100000); this.maxActive = integer(maxActive, 'maxActive', 1, 100000)
    this.maxRequests = integer(maxRequests, 'maxRequests', 1, 1000000); integer(autoTickMs, 'autoTickMs', 0, 60000)
    this.records = new Map(); this.waiters = new Map(); this.journal = new DurableJournal(join(directory, 'scheduler.jsonl'),{physicalFence,physicalWriter:'scheduler'})
    try {
      if (!this.journal.entries.length) this.append('scheduler.init', { capacity: this.capacity, at: this.time() })
      else for (const entry of this.journal.entries) this.apply(entry)
      this.expire()
      if (autoTickMs) { this.timer = setInterval(() => { try { this.expire() } catch (error) { this.lastError = error.message; this.close() } }, autoTickMs); this.timer.unref() }
    } catch (error) { this.journal.close(); throw error }
  }
  time() { const now = integer(this.now(), 'clock', 0); this.lastTime = Math.max(this.lastTime, now); return this.lastTime }
  assertOpen() { if (this.closed) throw new AdmissionError('CLOSED', 'Scheduler is closed') }
  append(type, data) { const entry = this.journal.append(type, data); this.apply(entry); return entry }
  apply(entry) {
    this.sequence = entry.seq
    const data = entry.data; this.lastTime = Math.max(this.lastTime, data.at ?? 0)
    if (entry.type === 'scheduler.init') {
      if (contentDigest(this.capacity) !== contentDigest(data.capacity)) throw new Error('Persisted scheduler capacity differs from configured capacity')
    } else if (entry.type === 'scheduler.queued') {
      this.records.set(data.request.id, { ...data.request, fingerprint: data.fingerprint, status: 'pending', requestedAt: data.at, waitUntil: data.waitUntil, queueSequence: entry.seq })
    } else if (entry.type === 'scheduler.granted') {
      this.records.set(data.request.id, { ...data.request, fingerprint: data.fingerprint, status: 'active', requestedAt: data.requestedAt ?? data.at,
        grantedAt: data.at, expiresAt: data.expiresAt, fence: data.fence, grantSequence: entry.seq })
    } else if (['scheduler.released', 'scheduler.expired', 'scheduler.cancelled', 'scheduler.renewed', 'scheduler.preemption-requested'].includes(entry.type)) {
      const record = this.records.get(data.id); if (!record) throw new Error('Scheduler journal references an unknown request')
      if (entry.type === 'scheduler.released') Object.assign(record, { status: 'released', releasedAt: data.at, cleanupVerified: true, cleanupEvidence: data.cleanupEvidence ?? null })
      if (entry.type === 'scheduler.expired') Object.assign(record, { status: 'expired', expiredAt: data.at })
      if (entry.type === 'scheduler.cancelled') Object.assign(record, { status: 'cancelled', cancelledAt: data.at, reason: data.reason })
      if (entry.type === 'scheduler.renewed') Object.assign(record, { expiresAt: data.expiresAt, renewedAt: data.at })
      // A preemption request never releases capacity. The owning runtime must
      // first destroy its owned resources and then release the fenced lease.
      // This makes the policy safe for stateful worlds: a queued replacement
      // cannot begin while the preempted world still owns external state.
      if (entry.type === 'scheduler.preemption-requested') Object.assign(record, { preemption: { reason: data.reason, requestedAt: data.at } })
    } else throw new Error('Unknown scheduler journal event')
  }
  active() { return [...this.records.values()].filter(record => holding(record.status)) }
  pending() { return [...this.records.values()].filter(record => record.status === 'pending').sort((a, b) => a.queueSequence - b.queueSequence) }
  usage() { const records = this.active(); return { cpu: records.reduce((sum, record) => sum + record.cpuMillis, 0) / 1000, memoryMb: records.reduce((sum, record) => sum + record.memoryMb, 0), leases: records.length } }
  blockers(candidate) {
    const active = this.active(), used = this.usage(), reasons = []
    if (Math.round(used.cpu * 1000) + candidate.cpuMillis > this.capacity.cpuMillis) reasons.push({ kind: 'cpu', used: used.cpu, requested: candidate.cpu, capacity: this.capacity.cpu })
    if (used.memoryMb + candidate.memoryMb > this.capacity.memoryMb) reasons.push({ kind: 'memory', used: used.memoryMb, requested: candidate.memoryMb, capacity: this.capacity.memoryMb })
    if (active.length >= this.maxActive) reasons.push({ kind: 'active-limit', capacity: this.maxActive })
    for (const lease of active) if (candidate.resources.some(a => lease.resources.some(b => resourcesConflict(a, b)))) reasons.push({ kind: 'resource', id: lease.id, owner: lease.owner, status: lease.status })
    return reasons
  }
  async reserve(input, { wait = false, signal, timeoutMs = 300000 } = {}) {
    this.assertOpen(); const candidate = request(input), fingerprint = contentDigest(candidate); this.expire()
    if (signal?.aborted) throw new AdmissionError('ABORTED', 'Reservation aborted')
    if (candidate.cpuMillis > this.capacity.cpuMillis || candidate.memoryMb > this.capacity.memoryMb) throw new AdmissionError('UNSATISFIABLE', 'Request exceeds scheduler capacity')
    const existing = this.records.get(candidate.id)
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new AdmissionError('ID_MISMATCH', 'Request id already belongs to a different reservation')
      if (existing.status === 'active') return copy(existing)
      if (existing.status !== 'pending') throw new AdmissionError('FINALIZED', `Request is ${existing.status}; it cannot allocate again`)
      if (!wait) throw new AdmissionError('PENDING', 'Reservation is pending')
      return this.waitFor(candidate.id, signal)
    }
    if (this.records.size >= this.maxRequests) throw new AdmissionError('REQUEST_LIMIT', 'Scheduler retained-request limit reached')
    const blockers = this.blockers(candidate), queued = this.pending()
    if (!queued.length && !blockers.length) return this.grant(candidate, fingerprint)
    if (!wait) throw new AdmissionError('BUSY', 'Reservation conflicts with resources, capacity, or earlier waiters', { blockers, queuedAhead: queued.map(item => item.id) })
    if (queued.length >= this.maxPending) throw new AdmissionError('QUEUE_FULL', 'Scheduler pending limit reached')
    integer(timeoutMs, 'timeoutMs', 1, 86400000); const at = this.time(), waitUntil = integer(at + timeoutMs, 'wait deadline')
    this.append('scheduler.queued', { request: candidate, fingerprint, at, waitUntil })
    const promise = this.waitFor(candidate.id, signal); this.pump(); return promise
  }
  grant(candidate, fingerprint, requestedAt) {
    const at = this.time(), expiresAt = integer(at + candidate.ttlMs, 'lease deadline')
    // A fresh fencing token is never reused, including after a crash or clock rollback.
    this.append('scheduler.granted', { request: candidate, fingerprint, at, requestedAt: requestedAt ?? at, expiresAt, fence: this.sequence + 1 })
    const lease = copy(this.records.get(candidate.id)); this.settle(candidate.id, null, lease); return lease
  }
  waitFor(id, signal) {
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, detach: () => signal?.removeEventListener('abort', abort) }
      const abort = () => { if (this.records.get(id)?.status === 'pending') this.cancel(id, { reason: 'aborted' }) }
      if (!this.waiters.has(id)) this.waiters.set(id, new Set())
      this.waiters.get(id).add(waiter); signal?.addEventListener('abort', abort, { once: true })
    })
  }
  settle(id, error, value) { for (const waiter of this.waiters.get(id) ?? []) { waiter.detach(); error ? waiter.reject(error) : waiter.resolve(copy(value)) }; this.waiters.delete(id) }
  pump() {
    while (true) {
      const next = this.pending()[0]
      if (!next || this.blockers(next).length) return
      const { id, owner, resources, cpu, cpuMillis, memoryMb, ttlMs } = next
      this.grant({ id, owner, resources, cpu, cpuMillis, memoryMb, ttlMs }, next.fingerprint, next.requestedAt)
    }
  }
  expire() {
    this.assertOpen(); const at = this.time(), expired = []
    for (const record of this.records.values()) {
      if (record.status === 'active' && record.expiresAt <= at) { this.append('scheduler.expired', { id: record.id, at }); expired.push(copy(this.records.get(record.id))) }
      else if (record.status === 'pending' && record.waitUntil <= at) {
        this.append('scheduler.cancelled', { id: record.id, at, reason: 'wait-timeout' })
        this.settle(record.id, new AdmissionError('WAIT_TIMEOUT', 'Reservation wait expired'))
      }
    }
    this.pump(); return expired
  }
  get(id) { this.assertOpen(); const record = this.records.get(id); if (!record) throw new AdmissionError('UNKNOWN', 'Unknown reservation'); return copy(record) }
  list() { this.assertOpen(); return [...this.records.values()].map(copy) }
  status() { this.assertOpen(); return { capacity: { cpu: this.capacity.cpu, memoryMb: this.capacity.memoryMb }, usage: this.usage(), active: this.active().map(copy), pending: this.pending().map(copy), journalHead: this.journal.head } }
  recover() { this.expire(); return this.active().map(record => ({ ...copy(record), requiresCleanup: true })) }
  renew(id, { fence, ttlMs = 300000 }) {
    this.assertOpen(); this.expire(); const record = this.get(id)
    if (record.fence !== fence) throw new AdmissionError('FENCE', 'Lease fencing token mismatch')
    if (record.status !== 'active') throw new AdmissionError('INACTIVE', 'Only an active unexpired lease can be renewed')
    integer(ttlMs, 'ttlMs', 1, 86400000); const at = this.time(), expiresAt = integer(at + ttlMs, 'lease deadline')
    this.append('scheduler.renewed', { id, at, expiresAt }); return this.get(id)
  }
  release(id, { fence, cleanupVerified, cleanupEvidence } = {}) {
    this.assertOpen(); const record = this.get(id)
    if (record.fence !== fence) throw new AdmissionError('FENCE', 'Lease fencing token mismatch')
    if (record.status === 'released') return record
    if (!holding(record.status)) throw new AdmissionError('INACTIVE', 'Reservation has no allocated lease')
    if (cleanupVerified !== true) throw new AdmissionError('CLEANUP_REQUIRED', 'Verified external cleanup is required before release')
    this.append('scheduler.released', { id, at: this.time(), cleanupEvidence: cleanupEvidence ?? null }); this.expire(); return this.get(id)
  }
  cancel(id, { reason = 'cancelled' } = {}) {
    this.assertOpen(); const record = this.get(id); text(reason, 'cancellation reason')
    if (record.status === 'cancelled') return record
    if (record.status !== 'pending') throw new AdmissionError('CLEANUP_REQUIRED', 'Allocated leases require verified cleanup, not cancellation')
    this.append('scheduler.cancelled', { id, at: this.time(), reason }); this.settle(id, new AdmissionError(reason === 'aborted' ? 'ABORTED' : 'CANCELLED', 'Pending reservation cancelled'))
    this.expire(); return this.get(id)
  }
  requestPreemption(id, { reason = 'cooperative-preemption' } = {}) {
    this.assertOpen(); const record = this.get(id); text(reason, 'preemption reason')
    if (record.status !== 'active') throw new AdmissionError('INACTIVE', 'Only an active lease can receive a preemption request')
    if (record.preemption) return record
    this.append('scheduler.preemption-requested', { id, at: this.time(), reason })
    return this.get(id)
  }
  close() {
    if (this.closed) return
    this.closed = true; clearInterval(this.timer)
    for (const id of this.waiters.keys()) this.settle(id, new AdmissionError('CLOSED', 'Scheduler closed; pending request remains durable'))
    this.journal.close()
  }
}
