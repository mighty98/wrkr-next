import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { atomicWrite, exclusiveLock } from '@thewrkr/worlds-store/core/persistence'

const present = file => { try { fs.lstatSync(file); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
const regular = file => { const stat = fs.lstatSync(file); if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Browser storage entry must be a regular file'); return stat.size }

/** Persistent aggregate limit for browser-generated files. The allowance is
 * reserved before a producer creates its temporary or final artifact. */
export class BrowserStorageBudget {
  constructor({ directory, maxBytes, physicalFence } = {}) {
    if (typeof directory !== 'string' || !directory || !Number.isSafeInteger(maxBytes) || maxBytes < 65536) throw new Error('Browser storage directory and budget required')
    if (physicalFence !== undefined && typeof physicalFence.withAdmission !== 'function') throw new Error('Invalid browser storage physical directory fence')
    this.directory = path.resolve(directory); const existed=present(this.directory),create=()=>fs.mkdirSync(this.directory,{recursive:true,mode:0o700});if(!existed&&physicalFence)physicalFence.withAdmission({writer:'browser-storage-policy',maximumWriteBytes:4096},create);else create()
    this.file = path.join(this.directory, '.browser-storage-budget.json'); this.lock = this.file + '.lock'
    if (present(this.file)) { this.policy = this.load(); if (this.policy.maxBytes !== maxBytes) throw new Error('Browser storage policy differs') }
    else { this.policy = { kind: 'BrowserStorageBudget', version: 1, id: randomUUID(), maxBytes }; const publish=()=>atomicWrite(this.file, this.policy, { maxBytes: 1048576 }); if(physicalFence)physicalFence.withAdmission({writer:'browser-storage-policy',maximumWriteBytes:Buffer.byteLength(JSON.stringify(this.policy,null,2))},publish);else publish() }
  }
  load() { const policy = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (policy?.kind !== 'BrowserStorageBudget' || policy.version !== 1 || typeof policy.id !== 'string' || !Number.isSafeInteger(policy.maxBytes) || policy.maxBytes < 65536) throw new Error('Invalid browser storage policy'); return policy }
  files() { const rows = []; for (const name of fs.readdirSync(this.directory)) { if (name.startsWith('.')) continue; if (!/^[a-f0-9]{64}\.[a-f0-9]{64}\.(?:\d+\.[a-f0-9]{8}\.(?:png|jpeg)|[a-f0-9]{12}\.trace\.zip(?:\.enc)?|storage\.enc)(?:\.[a-f0-9]{12}\.tmp)?$/.test(name)) throw new Error('Unrecognized browser storage entry'); rows.push({ name, bytes: regular(path.join(this.directory, name)) }) } return rows }
  status() { const policy = this.load(), files = this.files(), retainedBytes = fs.statSync(this.file).size + files.reduce((sum, file) => sum + file.bytes, 0); return { id: policy.id, maxBytes: policy.maxBytes, files: files.length, retainedBytes, availableBytes: Math.max(0, policy.maxBytes - retainedBytes), overBudget: retainedBytes > policy.maxBytes, scope: 'Browser screenshot, trace, encrypted checkpoint and owned temporary bytes plus persisted policy; excludes in-memory frames, browser cache and process storage.' } }
  reserve(bytes) { if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > this.policy.maxBytes) throw new Error('Invalid browser storage allowance'); const release = exclusiveLock(this.lock); try { const status = this.status(); if (status.overBudget || bytes > status.availableBytes) throw Object.assign(new Error('Browser storage budget exhausted'), { code: 'BROWSER_STORAGE_FULL' }); return { ...status, reservedBytes: bytes } } finally { release() } }
}
