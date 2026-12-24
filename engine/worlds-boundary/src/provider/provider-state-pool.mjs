import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWrite, exclusiveLock } from '@thewrkr/worlds-store/core/persistence'

const digest = /^sha256:[a-f0-9]{64}$/
const validWorld = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(value)

// Recovery is allowed to promote a crashed reservation only when the exact
// state object is plausibly a file published by the provider store.  A
// directory, symlink, socket, or over-budget byte stream is ambiguous: making
// it active would turn arbitrary filesystem presence into retained provider
// state and permanently hide the failed publication from recovery.
function recoveredState(path, maximumBytes) {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size < 1 || stat.size > maximumBytes) return 'unsafe'
    return 'present'
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent'
    throw error
  }
}

/**
 * A durable aggregate reservation for provider-world state.  It charges each
 * admitted world its declared maximum before the provider store creates a
 * state file, so a full aggregate cannot turn into an unbudgeted write.
 */
export class ProviderStatePool {
  constructor({ directory, maxBytes, physicalFence } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 65536 || maxBytes > 268435456) throw new Error('Invalid provider state pool capacity')
    if (physicalFence !== undefined && typeof physicalFence.withAdmission !== 'function') throw new Error('Invalid provider state physical directory fence')
    this.physicalFence = physicalFence
    this.directory = resolve(directory); this.file = join(this.directory, 'policy.json'); this.maxBytes = maxBytes
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    this.locked(() => {
      const policy = this.load()
      if (policy) {
        if (policy.maxBytes !== maxBytes) throw new Error('Provider state pool policy differs')
        this.id = policy.id
      } else {
        this.id = randomUUID(); this.save({ kind: 'ProviderStatePool', version: 1, id: this.id, maxBytes, reservations: {} })
      }
    })
  }
  locked(fn) { const release = exclusiveLock(join(this.directory, 'writer')); try { return fn() } finally { release() } }
  load() {
    if (!existsSync(this.file)) return null
    const policy = JSON.parse(readFileSync(this.file, 'utf8'))
    if (policy?.kind !== 'ProviderStatePool' || policy.version !== 1 || typeof policy.id !== 'string' || !Number.isSafeInteger(policy.maxBytes) || !policy.reservations || Array.isArray(policy.reservations)) throw new Error('Invalid provider state pool policy')
    for (const [worldId, value] of Object.entries(policy.reservations)) {
      if (!validWorld(worldId) || !digest.test(value.contractDigest) || !Number.isSafeInteger(value.maxBytes) || value.maxBytes < 1024 || value.maxBytes > 268435456 || value.status !== undefined && !['pending','active','releasing'].includes(value.status) || ['pending','releasing'].includes(value.status) && (!Number.isSafeInteger(value.ownerPid) || value.ownerPid < 1)) throw new Error('Invalid provider state reservation')
    }
    return policy
  }
  save(policy) { const publish = () => atomicWrite(this.file, policy, { maxBytes: 4 * 1024 * 1024 }); const existing = existsSync(this.file) ? readFileSync(this.file).length : 0; if (this.physicalFence) return this.physicalFence.withAdmission({ writer:'provider-state', maximumWriteBytes:Buffer.byteLength(JSON.stringify(policy)) + existing }, publish); return publish() }
  reserve({ worldId, contractDigest, maxBytes }) {
    if (!validWorld(worldId) || !digest.test(contractDigest) || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 268435456) throw new Error('Invalid provider state reservation')
    return this.locked(() => {
      const policy = this.load(), prior = policy.reservations[worldId]
      if (prior) {
        if (prior.contractDigest !== contractDigest || prior.maxBytes !== maxBytes) throw new Error('Provider state reservation differs')
        return { reused: true, poolId: policy.id, ...prior }
      }
      const reservedBytes = Object.values(policy.reservations).reduce((sum, item) => sum + item.maxBytes, 0)
      if (reservedBytes + maxBytes > policy.maxBytes) throw Object.assign(new Error('Provider state pool exhausted'), { code: 'PROVIDER_STATE_POOL_FULL' })
      const reservation = { contractDigest, maxBytes, status: 'pending', ownerPid: process.pid }
      policy.reservations[worldId] = reservation; this.save(policy)
      return { reused: false, poolId: policy.id, ...reservation }
    })
  }
  commit({ worldId, contractDigest, maxBytes }) {
    if (!validWorld(worldId) || !digest.test(contractDigest) || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 268435456) throw new Error('Invalid provider state reservation')
    return this.locked(() => {
      const policy = this.load(), prior = policy.reservations[worldId]
      if (!prior || prior.contractDigest !== contractDigest || prior.maxBytes !== maxBytes) throw new Error('Provider state reservation differs')
      if (prior.status === 'active' || prior.status === undefined) return { committed: false, poolId: policy.id, ...prior }
      policy.reservations[worldId] = { contractDigest, maxBytes, status: 'active' }; this.save(policy)
      return { committed: true, poolId: policy.id, ...policy.reservations[worldId] }
    })
  }
  beginRelease({ worldId, contractDigest, maxBytes }) {
    if (!validWorld(worldId) || !digest.test(contractDigest) || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 268435456) throw new Error('Invalid provider state reservation')
    return this.locked(() => { const policy = this.load(), prior = policy.reservations[worldId]; if (!prior || prior.contractDigest !== contractDigest || prior.maxBytes !== maxBytes || !['active', undefined].includes(prior.status)) throw new Error('Active provider state reservation required'); policy.reservations[worldId] = { contractDigest, maxBytes, status: 'releasing', ownerPid: process.pid }; this.save(policy); return { poolId: policy.id, ...policy.reservations[worldId] } })
  }
  finishRelease({ worldId, contractDigest, maxBytes, statePath }) {
    if (!validWorld(worldId) || !digest.test(contractDigest) || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 268435456 || typeof statePath !== 'string' || !statePath) throw new Error('Invalid provider state release')
    return this.locked(() => { const policy = this.load(), prior = policy.reservations[worldId]; if (!prior || prior.contractDigest !== contractDigest || prior.maxBytes !== maxBytes || prior.status !== 'releasing') throw new Error('Releasing provider state reservation required'); if (existsSync(statePath)) throw new Error('Provider state path remains during release'); delete policy.reservations[worldId]; this.save(policy); return { released: true, poolId: policy.id, ...prior } })
  }
  recoverPending({ statePath }) {
    if (typeof statePath !== 'function') throw new Error('Provider state recovery path required')
    return this.locked(() => {
      const policy = this.load(), reclaimed = [], retained = []
      for (const [worldId, reservation] of Object.entries(policy.reservations)) {
        if (!['pending','releasing'].includes(reservation.status)) continue
        let alive = false
        try { process.kill(reservation.ownerPid, 0); alive = true } catch (error) { if (error.code !== 'ESRCH') throw error }
        if (alive) { retained.push({ worldId, reason: 'owner-live' }); continue }
        const path = statePath(worldId)
        if (typeof path !== 'string' || !path) throw new Error('Invalid provider state recovery path')
        const recovered = recoveredState(path, reservation.maxBytes)
        if (recovered === 'present') { policy.reservations[worldId] = { contractDigest: reservation.contractDigest, maxBytes: reservation.maxBytes, status: 'active' }; retained.push({ worldId, reason: 'state-present' }); continue }
        if (recovered === 'unsafe') { retained.push({ worldId, reason: 'state-path-unsafe' }); continue }
        delete policy.reservations[worldId]; reclaimed.push(worldId)
      }
      if (reclaimed.length || retained.some(item => item.reason === 'state-present')) this.save(policy)
      return { poolId: policy.id, reclaimed: reclaimed.sort(), retained: retained.sort((a,b) => a.worldId.localeCompare(b.worldId)) }
    })
  }
  /** Undo only a reservation whose caller proved no provider state file was published. */
  discard({ worldId, contractDigest, maxBytes }) {
    if (!validWorld(worldId) || !digest.test(contractDigest) || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > 268435456) throw new Error('Invalid provider state reservation')
    return this.locked(() => {
      const policy = this.load(), prior = policy.reservations[worldId]
      if (!prior || prior.contractDigest !== contractDigest || prior.maxBytes !== maxBytes) throw new Error('Provider state reservation differs')
      delete policy.reservations[worldId]; this.save(policy)
      return { discarded: true, poolId: policy.id, ...prior }
    })
  }
  status() {
    return this.locked(() => {
      const policy = this.load(), reservedBytes = Object.values(policy.reservations).reduce((sum, item) => sum + item.maxBytes, 0)
      const phases = Object.values(policy.reservations).reduce((counts, item) => { counts[item.status ?? 'active']++; return counts }, { pending: 0, active: 0, releasing: 0 })
      return { id: policy.id, maxBytes: policy.maxBytes, worlds: Object.keys(policy.reservations).length, reservedBytes, availableBytes: policy.maxBytes - reservedBytes, phases, scope: 'Declared provider-world persistence envelopes reserved before state-file creation; excludes locks, temporary replacement copies and physical allocation' }
    })
  }
}
