import { syncDirectory } from '@thewrkr/worlds-core/core/host-platform'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fchmodSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, truncateSync, unlinkSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalJson } from '@thewrkr/worlds-core/core/kernel'

export function jsonValue(value) {
  const visit = item => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return
    if (typeof item === 'number' && Number.isFinite(item)) return
    if (Array.isArray(item)) { for (const child of item) visit(child); return }
    if (item && (Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null)) { for (const child of Object.values(item)) visit(child); return }
    throw new Error('Only finite JSON values can be persisted')
  }
  visit(value)
  return structuredClone(value)
}
export const contentDigest = value => `sha256:${createHash('sha256').update(canonicalJson(jsonValue(value))).digest('hex')}`
const nonempty = (value, label) => { if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be nonempty`); return value }

/** Synchronous fsync is intentional: a caller never receives an undurable receipt. */
export class DurableJournal {
  #fd; #lock; #token; #entries = []; #closed = false; #beforeAppend; #physicalFence; #physicalWriter
  constructor(path, {beforeAppend,maxReadBytes,physicalFence,physicalWriter} = {}) {
    if(maxReadBytes!==undefined&&(!Number.isSafeInteger(maxReadBytes)||maxReadBytes<1))throw new Error('Invalid journal read bound')
    if(beforeAppend!==undefined&&typeof beforeAppend!=='function')throw new Error('Journal admission hook must be a function')
    if(physicalFence!==undefined&&typeof physicalFence.withAdmission!=='function')throw new Error('Journal physical fence must support admission')
    if(physicalFence!==undefined&&(typeof physicalWriter!=='string'||!/^[a-z][a-z0-9-]{1,63}$/.test(physicalWriter)))throw new Error('Journal physical writer identifier required')
    this.#beforeAppend = beforeAppend
    this.#physicalFence=physicalFence;this.#physicalWriter=physicalWriter
    this.path = path
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.#lock = `${path}.lock`
    this.#token = randomUUID()
    this.#acquireLock()
    try {
      this.#fd = openSync(path, 'a+', 0o600)
      fchmodSync(this.#fd, 0o600)
      if(maxReadBytes!==undefined&&fstatSync(this.#fd).size>maxReadBytes)throw new Error('Journal exceeds read bound')
      const bytes = readFileSync(path)
      const end = bytes.lastIndexOf(10) + 1
      // Only an incomplete trailing record is recoverable. Complete corruption fails closed.
      const lines = bytes.subarray(0, end).toString('utf8').split('\n').filter(Boolean)
      for (const line of lines) {
        const entry = JSON.parse(line)
        const { digest, ...body } = entry
        if (body.seq !== this.#entries.length + 1 || body.previous !== this.head || digest !== contentDigest(body)) throw new Error('Journal hash chain is corrupt')
        nonempty(body.type, 'event type')
        this.#entries.push(entry)
      }
      if (end !== bytes.length) { truncateSync(path, end); fsyncSync(this.#fd) }
      syncDirectory(dirname(path))
    } catch (error) { if (this.#fd !== undefined) closeSync(this.#fd); this.#releaseLock(); throw error }
  }
  #acquireLock() {
    const writeLock = () => {
      const fd = openSync(this.#lock, 'wx', 0o600)
      try { writeSync(fd, JSON.stringify({ pid: process.pid, token: this.#token })); fsyncSync(fd) } finally { closeSync(fd) }
      syncDirectory(dirname(this.#lock))
    }
    try { writeLock(); return } catch (error) { if (error.code !== 'EEXIST') throw error }
    const owner = JSON.parse(readFileSync(this.#lock, 'utf8'))
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw new Error('Invalid journal lock; operator recovery required')
    try { process.kill(owner.pid, 0); throw new Error('Journal already has a live writer') } catch (error) { if (error.code !== 'ESRCH') throw error }
    // Serialize stale-owner recovery; never unlink an owner acquired by another recovery.
    const guard = `${this.#lock}.recovery`
    const fd = openSync(guard, 'wx', 0o600)
    try {
      const current = JSON.parse(readFileSync(this.#lock, 'utf8'))
      if (current.token !== owner.token || current.pid !== owner.pid) throw new Error('Journal lock changed during recovery')
      unlinkSync(this.#lock)
      writeLock()
    } finally { closeSync(fd); unlinkSync(guard) }
  }
  #releaseLock() {
    if (existsSync(this.#lock) && JSON.parse(readFileSync(this.#lock, 'utf8')).token === this.#token) { unlinkSync(this.#lock); syncDirectory(dirname(this.#lock)) }
  }
  get head() { return this.#entries.at(-1)?.digest ?? null }
  get entries() { return structuredClone(this.#entries) }
  append(type, data) {
    if (this.#closed) throw new Error('Journal is closed')
    nonempty(type, 'event type')
    const body = { seq: this.#entries.length + 1, previous: this.head, type, data: jsonValue(data) }
    const entry = { ...body, digest: contentDigest(body) }
    const bytes = Buffer.from(`${canonicalJson(entry)}\n`)
    this.#beforeAppend?.({entry:structuredClone(entry),bytes:bytes.length})
    let offset = 0, writeStarted = false
    const write = () => {
      writeStarted = true
      while (offset < bytes.length) offset += writeSync(this.#fd, bytes, offset, bytes.length - offset)
      fsyncSync(this.#fd)
    }
    try {
      if(this.#physicalFence)this.#physicalFence.withAdmission({writer:this.#physicalWriter,maximumWriteBytes:bytes.length},write);else write()
    } catch (error) { if(writeStarted)this.close(); throw error }
    this.#entries.push(entry)
    return structuredClone(entry)
  }
  close() { if (!this.#closed) { this.#closed = true; if (this.#fd !== undefined) closeSync(this.#fd); this.#releaseLock() } }
}

export class MutationLedger {
  constructor({ path, worldId, leaseId }) {
    nonempty(worldId, 'worldId'); nonempty(leaseId, 'leaseId')
    this.journal = new DurableJournal(path)
    const identity = { worldId, leaseId }
    if (!this.journal.entries.length) this.journal.append('ledger.open', identity)
    else if (canonicalJson(this.journal.entries[0].data) !== canonicalJson(identity) || this.journal.entries[0].type !== 'ledger.open') {
      this.journal.close(); throw new Error('Ledger world/lease identity mismatch')
    }
    this.worldId = worldId; this.leaseId = leaseId
  }
  get mutations() {
    const states = new Map()
    for (const entry of this.journal.entries) {
      const { type, data } = entry
      if (type === 'mutation.intent') states.set(data.id, { ...data, status: 'pending', seq: entry.seq })
      else if (type.startsWith('mutation.')) {
        const state = states.get(data.id)
        if (!state) throw new Error('Mutation event has no intent')
        Object.assign(state, data, { status: type.slice('mutation.'.length) })
      }
    }
    return [...states.values()]
  }
  intent(data) {
    for (const field of ['id', 'domain', 'idempotencyKey', 'recipeDigest']) nonempty(data[field], field)
    if (this.mutations.some(item => item.id === data.id)) throw new Error(`Duplicate mutation ${data.id}`)
    this.journal.append('mutation.intent', data)
    return this.mutations.find(item => item.id === data.id)
  }
  transition(id, status, data = {}) {
    const current = this.mutations.find(item => item.id === id)
    const allowed = { pending: ['applied', 'compensating'], applied: ['verified', 'compensating'], verified: ['compensating'], compensating: ['restored', 'dirty'], dirty: ['compensating'], restored: [] }
    if (!current || !allowed[current.status]?.includes(status)) throw new Error(`Invalid mutation transition ${current?.status} -> ${status}`)
    this.journal.append(`mutation.${status}`, { ...data, id })
  }
  get pristine() { return this.mutations.every(item => item.status === 'restored') }
  close() { this.journal.close() }
}

function recipeOrder(recipes) {
  const byId = new Map()
  for (const recipe of recipes) {
    for (const field of ['id', 'version', 'domain', 'adapter']) nonempty(recipe[field], `recipe.${field}`)
    if (byId.has(recipe.id)) throw new Error(`Duplicate recipe ${recipe.id}`)
    jsonValue(recipe)
    byId.set(recipe.id, recipe)
  }
  const ordered = []; const visiting = new Set(); const done = new Set()
  const visit = id => {
    if (done.has(id)) return
    if (visiting.has(id)) throw new Error(`Recipe dependency cycle at ${id}`)
    const recipe = byId.get(id)
    if (!recipe) throw new Error(`Unknown recipe dependency ${id}`)
    visiting.add(id)
    for (const dependency of [...(recipe.dependsOn ?? [])].sort()) visit(dependency)
    visiting.delete(id); done.add(id); ordered.push(recipe)
  }
  for (const id of [...byId.keys()].sort()) visit(id)
  return ordered
}

/** Recipes are JSON; adapter functions belong to the trusted protocol/backend layer. */
export class RecipeRunner {
  constructor({ ledger, adapters }) { this.ledger = ledger; this.adapters = adapters }
  #adapter(recipe) {
    const adapter = this.adapters[recipe.adapter]
    for (const method of ['inspect', 'apply', 'read', 'verify', 'compensate', 'verifyRestored']) if (typeof adapter?.[method] !== 'function') throw new Error(`Adapter ${recipe.adapter} requires ${method}`)
    return adapter
  }
  #context(recipe, outputs, mutation) {
    return { worldId: this.ledger.worldId, leaseId: this.ledger.leaseId, recipe, input: recipe.input ?? {}, dependencies: Object.fromEntries((recipe.dependsOn ?? []).map(id => [id, outputs[id] ?? null])), idempotencyKey: mutation?.idempotencyKey ?? `${this.ledger.worldId}/${this.ledger.leaseId}/${recipe.id}`, before: mutation?.before ?? null, receipt: mutation?.receipt ?? null }
  }
  async seed(recipes, { rollbackOnFailure = true } = {}) {
    const ordered = recipeOrder(recipes); const outputs = Object.create(null)
    // Validate every adapter before creating the first side effect.
    for (const recipe of ordered) this.#adapter(recipe)
    try {
      for (const recipe of ordered) {
        const adapter = this.#adapter(recipe)
        const previous = this.ledger.mutations.find(item => item.id === recipe.id)
        if (previous && previous.recipeDigest !== contentDigest(recipe)) throw new Error(`Recipe changed since journal intent: ${recipe.id}`)
        if (previous && previous.status !== 'verified') throw new Error(`Recipe ${recipe.id} requires recovery or a fresh lease`)
        const context = this.#context(recipe, outputs, previous)
        if (previous) {
          const state = await adapter.read(context)
          if (await adapter.verify(state, context) !== true) throw new Error(`Recipe ${recipe.id} readback failed on resume`)
          outputs[recipe.id] = jsonValue(state); continue
        }
        const before = jsonValue(await adapter.inspect(context))
        if (typeof before.exists !== 'boolean') throw new Error('inspect must return an explicit exists boolean')
        if (before.exists) {
          const state = await adapter.read({ ...context, before })
          if (await adapter.verify(state, { ...context, before }) !== true) throw new Error(`Existing recipe ${recipe.id} violates postconditions`)
          outputs[recipe.id] = jsonValue(state)
          this.ledger.journal.append('recipe.borrowed', { id: recipe.id, recipeDigest: contentDigest(recipe), output: outputs[recipe.id] })
          continue
        }
        const mutation = this.ledger.intent({ id: recipe.id, domain: recipe.domain, recipeDigest: contentDigest(recipe), idempotencyKey: context.idempotencyKey, before, dependencies: recipe.dependsOn ?? [], dependencyOutputs: context.dependencies })
        const receipt = jsonValue(await adapter.apply({ ...context, before }))
        this.ledger.transition(recipe.id, 'applied', { receipt })
        const state = jsonValue(await adapter.read({ ...context, before, receipt }))
        if (await adapter.verify(state, { ...context, before, receipt }) !== true) throw new Error(`Recipe ${recipe.id} readback postcondition failed`)
        this.ledger.transition(recipe.id, 'verified', { after: state })
        outputs[recipe.id] = state
      }
      return outputs
    } catch (error) {
      if (!rollbackOnFailure) throw error
      const cleanup = await this.rollback(recipes)
      const failure = new Error(error.message, { cause: error })
      failure.cleanup = cleanup
      throw failure
    }
  }
  async rollback(recipes) {
    const byId = new Map(recipeOrder(recipes).map(recipe => [recipe.id, recipe]))
    const results = []; const failed = new Set()
    for (const mutation of [...this.ledger.mutations].reverse()) {
      if (mutation.status === 'restored') continue
      try {
        const blockedBy = this.ledger.mutations.find(item => failed.has(item.id) && (item.dependencies ?? []).includes(mutation.id))
        if (blockedBy) throw new Error(`Dependency retained after failed compensation: ${blockedBy.id}`)
        const recipe = byId.get(mutation.id)
        if (!recipe || contentDigest(recipe) !== mutation.recipeDigest) throw new Error(`Original recipe required for compensation: ${mutation.id}`)
        const adapter = this.#adapter(recipe)
        const context = { ...this.#context(recipe, {}, mutation), dependencies: mutation.dependencyOutputs }
        if (mutation.status !== 'compensating') this.ledger.transition(mutation.id, 'compensating')
        // Compensators must reconcile by idempotencyKey even when no receipt was durable.
        await adapter.compensate(context)
        if (await adapter.verifyRestored(context) !== true) throw new Error('Compensation residue verification failed')
        this.ledger.transition(mutation.id, 'restored')
        results.push({ id: mutation.id, restored: true })
      } catch (error) {
        failed.add(mutation.id)
        if (this.ledger.mutations.find(item => item.id === mutation.id)?.status === 'compensating') this.ledger.transition(mutation.id, 'dirty', { cleanupError: error.message })
        results.push({ id: mutation.id, restored: false, error: error.message })
      }
    }
    return { pristine: this.ledger.pristine, results }
  }
  async recover(recipes) { return this.rollback(recipes) }
}

function checkpointBody(manifest) { const { digest, ...body } = manifest; return body }
function validateManifest(manifest) {
  if (manifest?.kind !== 'CheckpointManifest' || manifest.digest !== contentDigest(checkpointBody(manifest))) throw new Error('Checkpoint manifest is corrupt')
  if (!Array.isArray(manifest.declaredDomains) || !manifest.declaredDomains.length || !Array.isArray(manifest.excludedDomains) || !manifest.domains || Array.isArray(manifest.domains)) throw new Error('Invalid checkpoint domains')
  const included = Object.keys(manifest.domains)
  const coverage = [...included, ...manifest.excludedDomains]
  if (new Set(coverage).size !== coverage.length || canonicalJson(coverage.sort()) !== canonicalJson([...manifest.declaredDomains].sort())) throw new Error('Checkpoint domain coverage mismatch')
}
export async function createCheckpoint({ name, worldId, domains, declaredDomains = Object.keys(domains), excludedDomains = [], metadata = {} }) {
  nonempty(name, 'checkpoint name'); nonempty(worldId, 'worldId')
  const body = { kind: 'CheckpointManifest', name, worldId, declaredDomains: [...declaredDomains].sort(), excludedDomains: [...excludedDomains].sort(), metadata: jsonValue(metadata), domains: {} }
  for (const name of Object.keys(domains).sort()) {
    if (await domains[name].quiesce() !== true) throw new Error(`State domain ${name} did not quiesce`)
  }
  for (const name of Object.keys(domains).sort()) {
    const snapshot = jsonValue(await domains[name].snapshot())
    const state = jsonValue(await domains[name].inspect())
    body.domains[name] = { snapshot, stateDigest: contentDigest(state) }
  }
  const manifest = { ...body, digest: contentDigest(body) }
  validateManifest(manifest)
  return manifest
}
export async function verifyCheckpoint(manifest, domains) {
  validateManifest(manifest)
  const results = []; const errors = new Map()
  // Quiesce all domains before reading any of them. Adapters must retain this
  // fence until the owner explicitly resumes the world after verification.
  for (const name of Object.keys(manifest.domains).sort()) {
    try {
      if (!domains[name]) throw new Error('State domain adapter unavailable')
      if (await domains[name].quiesce() !== true) throw new Error('State domain is not quiescent')
    } catch (error) { errors.set(name, error.message) }
  }
  for (const name of Object.keys(manifest.domains).sort()) {
    try {
      if (errors.has(name)) throw new Error(errors.get(name))
      const actualDigest = contentDigest(await domains[name].inspect())
      results.push({ domain: name, matches: actualDigest === manifest.domains[name].stateDigest, actualDigest })
    } catch (error) { results.push({ domain: name, matches: false, error: error.message }) }
  }
  const undeclared = Object.keys(domains).filter(name => !manifest.declaredDomains.includes(name))
  return { checkpointDigest: manifest.digest, pristine: manifest.excludedDomains.length === 0 && undeclared.length === 0 && results.every(item => item.matches), excludedDomains: manifest.excludedDomains, undeclaredDomains: undeclared, results }
}
export async function restoreCheckpoint(manifest, domains) {
  validateManifest(manifest)
  const errors = []
  for (const name of Object.keys(manifest.domains).sort()) {
    try { if (await domains[name]?.quiesce() !== true) throw new Error('State domain is not quiescent') } catch (error) { errors.push({ domain: name, error: error.message }) }
  }
  if (errors.length) return { pristine: false, checkpointDigest: manifest.digest, errors }
  for (const name of Object.keys(manifest.domains).sort()) {
    try { await domains[name].restore(jsonValue(manifest.domains[name].snapshot)) } catch (error) { errors.push({ domain: name, error: error.message }) }
  }
  const verification = await verifyCheckpoint(manifest, domains)
  return { ...verification, pristine: errors.length === 0 && verification.pristine, errors }
}

export function compareTwins(baseline, candidate) {
  for (const key of ['checkpointDigest', 'scenarioDigest', 'clock', 'identityDigest', 'boundaryStateDigest']) {
    if (baseline[key] === undefined || candidate[key] === undefined || canonicalJson(baseline[key]) !== canonicalJson(candidate[key])) return { comparable: false, reason: `Twin setup mismatch: ${key}`, differences: [] }
  }
  if (typeof baseline.revision !== 'string' || !baseline.revision || typeof candidate.revision !== 'string' || !candidate.revision) return { comparable: false, reason: 'Twin revision missing', differences: [] }
  if (baseline.observations === undefined || candidate.observations === undefined) return { comparable: false, reason: 'Twin observations missing', differences: [] }
  jsonValue(baseline.observations); jsonValue(candidate.observations)
  const differences = []
  const walk = (left, right, path) => {
    if (canonicalJson(left) === canonicalJson(right)) return
    const objects = left !== null && right !== null && typeof left === 'object' && typeof right === 'object' && Array.isArray(left) === Array.isArray(right)
    if (objects) for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) walk(left[key], right[key], `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`)
    else differences.push({ path: path || '/', baseline: left === undefined ? { missing: true } : { value: left }, candidate: right === undefined ? { missing: true } : { value: right } })
  }
  walk(baseline.observations, candidate.observations, '')
  return { comparable: true, baselineRevision: baseline.revision, candidateRevision: candidate.revision, equivalent: differences.length === 0, differences }
}
