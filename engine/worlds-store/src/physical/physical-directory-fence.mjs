import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWrite, exclusiveLock } from '@thewrkr/worlds-store/core/persistence'

const writer = value => {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(value)) throw new Error('Physical directory writer identifier required')
  return value
}

/**
 * An opt-in physical admission boundary for several synchronous writers sharing
 * one owned directory. It measures filesystem free blocks while a common lock
 * is held; logical quotas remain a separate policy and are never presented as
 * disk reservation.
 */
export class PhysicalDirectoryFence {
  constructor({ directory, minFreeBytes = 0, maxEntries = 10000 } = {}) {
    if (typeof directory !== 'string' || !directory || !Number.isSafeInteger(minFreeBytes) || minFreeBytes < 0 || !Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 100000) throw new Error('Physical directory fence configuration required')
    fs.mkdirSync(directory, { recursive:true, mode:0o700 })
    this.directory = fs.realpathSync(directory); const stat = fs.lstatSync(this.directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Physical directory fence root must be regular')
    this.identity = { dev:stat.dev, ino:stat.ino }; this.minFreeBytes = minFreeBytes; this.maxEntries = maxEntries
    this.control = path.join(this.directory, '.worlds-physical-fence'); fs.mkdirSync(this.control, { recursive:true, mode:0o700 })
    const policy = path.join(this.control, 'policy.json')
    if (fs.existsSync(policy)) {
      const saved = JSON.parse(fs.readFileSync(policy, 'utf8'))
      if (saved?.kind !== 'PhysicalDirectoryFence' || saved.version !== 1 || saved.minFreeBytes !== minFreeBytes || saved.maxEntries !== maxEntries) throw new Error('Physical directory fence policy differs')
      this.id = saved.id
    } else {
      this.id = randomUUID(); atomicWrite(policy, { kind:'PhysicalDirectoryFence', version:1, id:this.id, minFreeBytes, maxEntries }, { maxBytes:4096 })
    }
  }
  check() {
    const stat = fs.lstatSync(this.directory)
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== this.identity.dev || stat.ino !== this.identity.ino) throw new Error('Physical directory fence root changed')
  }
  inspect() {
    this.check(); let entries = 0, retainedBytes = 0
    const walk = current => {
      for (const entry of fs.readdirSync(current, { withFileTypes:true })) {
        if (current === this.directory && entry.name === '.worlds-physical-fence') continue
        if (++entries > this.maxEntries) throw new Error('Physical directory inventory bound exceeded')
        const file = path.join(current, entry.name), stat = fs.lstatSync(file)
        if (stat.isSymbolicLink()) throw new Error('Physical directory contains symlink')
        if (stat.isDirectory()) walk(file)
        else if (stat.isFile()) retainedBytes += stat.size
        else throw new Error('Physical directory contains unsupported entry')
      }
    }
    walk(this.directory)
    const stats = fs.statfsSync(this.directory), availableBytes = Number(stats.bavail) * Number(stats.bsize)
    if (!Number.isSafeInteger(availableBytes) || availableBytes < 0) throw new Error('Physical filesystem capacity unavailable')
    return { id:this.id, directory:this.directory, minFreeBytes:this.minFreeBytes, entries, retainedBytes, availableBytes, blockBytes:Number(stats.bsize), scope:'Owned regular files below one shared root; excludes the fence control directory, logical reservations, host-wide capacity, and unregistered writers' }
  }
  withAdmission({ writer:writerId, maximumWriteBytes }, operation) {
    writer(writerId); if (!Number.isSafeInteger(maximumWriteBytes) || maximumWriteBytes < 1 || typeof operation !== 'function') throw new Error('Physical directory admission requires writer, maximum bytes, and operation')
    this.check(); const release = exclusiveLock(this.control)
    try {
      const before = this.inspect()
      if (before.availableBytes < this.minFreeBytes + maximumWriteBytes) throw Object.assign(new Error('Physical directory capacity unavailable'), { code:'PHYSICAL_DIRECTORY_FULL', details:{ writer:writerId, maximumWriteBytes, availableBytes:before.availableBytes, minFreeBytes:this.minFreeBytes } })
      const result = operation()
      const after = this.inspect()
      return { result, admission:{ writer:writerId, maximumWriteBytes, before, after } }
    } finally { release() }
  }
  async withAdmissionAsync({ writer:writerId, maximumWriteBytes }, operation) {
    writer(writerId); if (!Number.isSafeInteger(maximumWriteBytes) || maximumWriteBytes < 1 || typeof operation !== 'function') throw new Error('Physical directory admission requires writer, maximum bytes, and operation')
    this.check(); const release = exclusiveLock(this.control)
    try {
      const before = this.inspect()
      if (before.availableBytes < this.minFreeBytes + maximumWriteBytes) throw Object.assign(new Error('Physical directory capacity unavailable'), { code:'PHYSICAL_DIRECTORY_FULL', details:{ writer:writerId, maximumWriteBytes, availableBytes:before.availableBytes, minFreeBytes:this.minFreeBytes } })
      const result = await operation()
      const after = this.inspect()
      return { result, admission:{ writer:writerId, maximumWriteBytes, before, after } }
    } finally { release() }
  }
}
