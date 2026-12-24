import { syncDirectoryAsync } from '@thewrkr/worlds-core/core/host-platform'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, chmod, rm, readdir, open, stat, lstat, link } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createReadStream } from 'node:fs'
import { WorldRuntime } from '@thewrkr/worlds-core/core/runtime'
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci'
import { BrowserStorageBudget } from '@thewrkr/worlds-store/core/browser-storage-budget'

const trustedBrowserBindings = new WeakSet()
const browserControlAuthorizations = new WeakMap()

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/
function checkId(id) { if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('Invalid browser scope identifier'); return id }
function scope(worldId, actorId) { return `${checkId(worldId)}/${checkId(actorId)}` }
function scopeFile(worldId, actorId) { return `${createHash('sha256').update(checkId(worldId)).digest('hex')}.${createHash('sha256').update(scope(worldId, actorId)).digest('hex')}` }
function digest(value) { return `sha256:${createHash('sha256').update(value).digest('hex')}` }
function bounded(value, min, max, label) { if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${label}`); return value }
function observedTarget(url) {
  try {
    const parsed = new URL(url)
    // Queries, fragments, credentials, and full route names can carry user data.
    // Evidence keeps only a safe origin and an irreversible pathname digest.
    return { origin: parsed.origin, pathDigest: digest(parsed.pathname) }
  } catch { return { origin: 'opaque', pathDigest: digest('opaque') } }
}
function failureDescriptor(error) {
  const message = error instanceof Error ? error.message : String(error)
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(error.name) ? error.name : 'Error'
  return { name, messageDigest: digest(message) }
}
function origin(url) { const u = new URL(url); if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('Only credential-free HTTP(S) browser origins are supported'); return u.origin }
function storageOrigins(values) {
  if (!Array.isArray(values) || values.length > 128) throw new Error('Explicit allowedOrigins array required')
  return new Set(values.map(value => { const parsed = origin(value); if (parsed !== value) throw new Error('allowedOrigins entries must be exact origins'); return parsed }))
}
function validateStorage(state, origins) {
  if (!state || !Array.isArray(state.cookies) || !Array.isArray(state.origins) || state.cookies.length > 256 || state.origins.length > 128 || Object.keys(state).some(key => !['cookies', 'origins'].includes(key))) throw new Error('Invalid state')
  for (const entry of state.origins) if (!origins.has(entry.origin)) throw new Error('Storage origin outside actor policy')
  for (const cookie of state.cookies) if (typeof cookie.domain !== 'string' || cookie.domain.startsWith('.') || ![...origins].some(value => new URL(value).hostname === cookie.domain)) throw new Error('Cookie domain outside actor policy')
}

/** Persistent browser process, isolated actor contexts, explicit origin policy.
 * HTTP/WebSocket routing is defense in depth; hostile pages need a browser in an
 * independently egress-restricted OCI cell. This host driver advertises that limit.
 */
export class BrowserPlane {
  constructor({ directory, encryptionKey, launchOptions = {}, launcher, remoteEndpoint, runtimeBinding,
    onEvidence = async () => {}, secretStore, encryptTraces = false, maxActors = 16, maxFrameBytes = 2_000_000,
    maxFrames = 8, maxEvents = 1000, maxActionTimelineEvents = 64, maxTraceBytes = 128_000_000, storageMaxBytes, physicalFence, actionTimeoutMs = 10_000, cleanupTimeoutMs = 10_000 } = {}) {
    if (typeof directory !== 'string' || !directory) throw new Error('Browser directory required')
    if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) throw new Error('Browser encryptionKey must be 32 bytes')
    this.directory = resolve(directory); this.key = Buffer.from(encryptionKey)
    if (typeof encryptTraces !== 'boolean') throw new Error('encryptTraces must be boolean')
    this.secretStore = secretStore; this.encryptTraces = encryptTraces
    if (runtimeBinding && !trustedBrowserBindings.has(runtimeBinding)) throw new Error('Untrusted browser runtime binding')
    if (runtimeBinding && (remoteEndpoint || launcher)) throw new Error('Runtime binding cannot be combined with a different browser endpoint or launcher')
    this.runtimeBinding = runtimeBinding
    this.launchOptions = launchOptions; this.launcher = launcher; this.remoteEndpoint = runtimeBinding?.remoteEndpoint ?? remoteEndpoint
    this.onEvidence = onEvidence; this.maxActors = bounded(maxActors, 1, 128, 'maxActors')
    this.maxFrameBytes = bounded(maxFrameBytes, 1024, 10_000_000, 'maxFrameBytes')
    this.maxTraceBytes = bounded(maxTraceBytes, 1024, 1_000_000_000, 'maxTraceBytes')
    if(physicalFence!==undefined&&typeof physicalFence.withAdmissionAsync!=='function')throw new Error('Browser physical directory fence must support async admission')
    this.physicalFence=physicalFence;this.storageBudget = storageMaxBytes === undefined ? undefined : new BrowserStorageBudget({ directory: this.directory, maxBytes: storageMaxBytes, physicalFence })
    this.maxFrames = bounded(maxFrames, 1, 64, 'maxFrames'); this.maxEvents = bounded(maxEvents, 1, 10_000, 'maxEvents')
    this.maxActionTimelineEvents = bounded(maxActionTimelineEvents, 1, 256, 'maxActionTimelineEvents')
    this.actionTimeoutMs = bounded(actionTimeoutMs, 100, 60_000, 'actionTimeoutMs')
    this.cleanupTimeoutMs = bounded(cleanupTimeoutMs, 10, 60_000, 'cleanupTimeoutMs')
    this.worldDestructions = new Map()
    this.actors = new Map(); this.pending = new Map(); this.destroyedWorlds = new Set(); this.closed = false
  }
  _reserveStorage(bytes) { return this.storageBudget?.reserve(bytes) }
  capabilities() {
    return { browser: 'chromium', actorContexts: true, persistentProcess: true, encryptedStorage: 'aes-256-gcm',
      traces: true, traceEncryption: this.encryptTraces ? 'aes-256-gcm' : null, scopedInitialStorage: true, encryptedCheckpointFork: true, screenshots: true, boundedFrames: true, networkPolicy: 'http-websocket-origin-filter',
      cacheStorage: this.runtimeBinding?.cacheStorage ?? { supported:false, reason:'Chromium disk cache is not attached to an owned browser-cell tmpfs' },
      cacheProcessStorage: this.runtimeBinding?.cacheProcessStorage ?? { supported:false, reason:'Chromium profile and process-state files are not currently owned, quota-enforced, or physically accounted by BrowserPlane' },
      causalTimeline: { supported: true, maxActorEvents: this.maxEvents, maxFailureEvidenceEvents: this.maxActionTimelineEvents, fields: ['type', 'origin', 'pathDigest', 'actionSequence', 'at', 'status'] },
      isolationClass: 'trusted-product', osEgressIsolation: Boolean(this.runtimeBinding),
      ...(this.runtimeBinding ? { placement: 'owned-oci-cell', boundWorldId: this.runtimeBinding.worldId, egress: 'deny-public', isolationEvidence: this.runtimeBinding.evidence } : { placement: this.remoteEndpoint ? 'unattested-remote-server' : 'host-process' }), crashRecovery: 'explicit-storage-checkpoints' }
  }
  async browser() {
    if (this.closed) throw new Error('Browser plane is closed')
    if (!this.browserPromise) {
      this.browserPromise = (async () => {
        const prepareDirectory = async () => { await mkdir(this.directory, { recursive: true, mode: 0o700 }); await chmod(this.directory, 0o700) }
        if (this.physicalFence) await this.physicalFence.withAdmissionAsync({ writer:'browser-directory', maximumWriteBytes:4096 }, prepareDirectory)
        else await prepareDirectory()
        if (this.launcher) return this.launcher(this.launchOptions)
        let chromium
        try { ({ chromium } = await import('playwright-core')) } catch { throw new Error('Browser capability unavailable: install playwright-core and Chromium') }
        if (this.remoteEndpoint) return this.runtimeBinding?.transport === 'cdp-relay-v1'
          ? chromium.connectOverCDP(this.remoteEndpoint, { headers: {authorization:browserControlAuthorizations.get(this.runtimeBinding)}, timeout: this.actionTimeoutMs })
          : chromium.connect(this.remoteEndpoint, { timeout: this.actionTimeoutMs })
        return chromium.launch({ headless: true, ...this.launchOptions,
          args: [...(this.launchOptions.args ?? []), '--disable-background-networking', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp'] })
      })().catch(error => { this.browserPromise = undefined; throw error })
    }
    return this.browserPromise
  }
  async createActor({ worldId, actorId, allowedOrigins, restore = false, initialStateRef } = {}) {
    const key = scope(worldId, actorId)
    if (this.runtimeBinding && this.runtimeBinding.worldId !== worldId) throw new Error('Actor world does not match its browser cell')
    if (this.closed || this.closing) throw new Error('Browser plane is closed')
    if (this.destroyedWorlds.has(worldId)) throw new Error('Browser world has been destroyed')
    if (this.actors.has(key) || this.pending.has(key)) throw new Error('Browser actor already exists')
    if (this.actors.size + this.pending.size >= this.maxActors) throw new Error('Browser actor limit reached')
    const origins = storageOrigins(allowedOrigins)
    if (initialStateRef !== undefined && (restore || !this.secretStore || !this.encryptTraces)) throw new Error('Initial browser storage requires a scoped secret store, encrypted traces and no restore')
    const creation = this._createActor({ key, worldId, actorId, origins, restore, initialStateRef })
    this.pending.set(key, creation)
    try { return await creation } finally { this.pending.delete(key) }
  }
  async _createActor({ key, worldId, actorId, origins, restore, initialStateRef }) {
    let state = restore ? await this._loadState(worldId, actorId) : undefined
    if (initialStateRef !== undefined) {
      try {
        const value = this.secretStore.get(initialStateRef, { scope: { namespace: 'browser-storage', worldId, actor: actorId } })
        if (Buffer.byteLength(value) > 1_000_000) throw new Error('State too large')
        state = JSON.parse(value)
        validateStorage(state, origins)
      } catch { throw new Error('Initial browser storage unavailable, invalid or outside actor scope') }
    }
    const browser = await this.browser()
    let context
    try { context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', acceptDownloads: false, storageState: state }) }
    catch (error) { if (initialStateRef !== undefined || restore) throw new Error('Browser rejected actor storage'); throw error }
    const actor = { worldId, actorId, key, context, origins, frames: [], frameBytes: 0, events: [], sequence: 0, actionSequence: 0, activeActionSequence: null, queue: Promise.resolve(), closed: false }
    const emit = (type, url, extras = {}) => {
      actor.events.push({ type, ...observedTarget(url), actionSequence: actor.activeActionSequence, at: Date.now(), ...extras })
      if (actor.events.length > this.maxEvents) actor.events.shift()
    }
    try {
      context.setDefaultTimeout(this.actionTimeoutMs)
      await context.route('**/*', async route => {
        const url = route.request().url()
        if (this._allowed(actor, url)) return route.continue()
        emit('network-denied', url); await route.abort('blockedbyclient')
      })
      if (typeof context.routeWebSocket !== 'function') throw new Error('Browser driver lacks WebSocket routing capability')
      await context.routeWebSocket('**/*', socket => {
        const url = socket.url().replace(/^ws:/, 'http:').replace(/^wss:/, 'https:')
        if (this._allowed(actor, url)) socket.connectToServer()
        else { emit('websocket-denied', url); socket.close() }
      })
      await context.tracing.start({ screenshots: true, snapshots: true, sources: false })
      actor.page = await context.newPage()
      context.on('page', page => { if (page !== actor.page) page.close().catch(() => {}) })
      context.on('request', request => emit('request', request.url()))
      context.on('response', response => emit('response', response.url(), { status: response.status() }))
      context.on('requestfailed', request => emit('requestfailed', request.url(), { failure: failureDescriptor({ name: 'RequestFailure', message: request.failure()?.errorText ?? 'unknown' }) }))
      this.actors.set(key, actor)
      return { worldId, actorId, capabilities: this.capabilities() }
    } catch (error) { await context.close().catch(() => {}); throw error }
  }
  _allowed(actor, url) { try { return actor.origins.has(origin(url)) } catch { return false } }
  _actor(worldId, actorId) { if (this.closed || this.closing) throw new Error('Browser plane is closed'); const actor = this.actors.get(scope(worldId, actorId)); if (!actor || actor.closed || actor.closing) throw new Error('Unknown or closed browser actor'); return actor }
  _serialize(actor, work) { const run = actor.queue.then(() => { if (actor.closed) throw new Error('Browser actor closed'); return work() }); actor.queue = run.catch(() => {}); return run }
  async action(worldId, actorId, command) {
    const actor = this._actor(worldId, actorId)
    return this._serialize(actor, async () => {
      const page = actor.page; const started = Date.now(); const actionSequence = ++actor.actionSequence
      const action = command && typeof command === 'object' && typeof command.type === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(command.type) ? command.type : 'invalid'
      actor.activeActionSequence = actionSequence
      try {
        let result
        if (!command || typeof command !== 'object') throw new Error('Browser action required')
        switch (command.type) {
          case 'goto': {
            if (!this._allowed(actor, command.url)) throw new Error('Browser destination denied by origin policy')
            const response = await page.goto(command.url, { waitUntil: 'domcontentloaded', timeout: this.actionTimeoutMs })
            result = { url: page.url(), status: response?.status() ?? null }; break
          }
          case 'click': await page.locator(selector(command.selector)).click(); result = { clicked: true }; break
          case 'fill':
            if (typeof command.value !== 'string' || command.value.length > 100_000) throw new Error('Invalid browser fill value')
            await page.locator(selector(command.selector)).fill(command.value); result = { filled: true }; break
          case 'text': result = { text: (await page.locator(selector(command.selector)).innerText()).slice(0, 100_000) }; break
          case 'storage': { if (!['get','set'].includes(command.operation) || typeof command.key !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/.test(command.key) || command.operation === 'set' && (typeof command.value !== 'string' || Buffer.byteLength(command.value) > 16_384)) throw new Error('Invalid browser storage action'); const value = await page.evaluate(({ operation, key, value }) => operation === 'get' ? localStorage.getItem(key) : (localStorage.setItem(key, value), value), command); result = { value }; break; }
          case 'screenshot': result = await this._screenshot(actor, 'png'); break
          case 'frame': result = await this._frame(actor); break
          default: throw new Error(`Unsupported browser action '${command.type}'`)
        }
        await this.onEvidence({ kind: 'browser-action', worldId, actorId, action, actionSequence, durationMs: Date.now() - started,
          ...(result?.digest ? { digest: result.digest, path: result.path } : {}) })
        return result
      } catch (error) {
        const timeline = actor.events.slice(-this.maxActionTimelineEvents)
        const evidence = { kind: 'browser-action-failed', worldId, actorId, action, actionSequence, durationMs: Date.now() - started, failure: failureDescriptor(error), timeline }
        try { await this.onEvidence(evidence) } catch { /* preserve the original action failure */ }
        throw error
      } finally { actor.activeActionSequence = null }
    })
  }
  async _screenshot(actor, type) {
    this._reserveStorage(this.maxFrameBytes)
    const bytes = await actor.page.screenshot({ type, ...(type === 'jpeg' ? { quality: 55 } : {}), fullPage: false, timeout: this.actionTimeoutMs })
    if (bytes.length > this.maxFrameBytes) throw new Error('Screenshot exceeds configured byte budget')
    const path = join(this.directory, `${scopeFile(actor.worldId, actor.actorId)}.${++actor.sequence}.${randomBytes(4).toString('hex')}.${type}`)
    const publish=()=>writeFile(path, bytes, { mode: 0o600, flag: 'wx' })
    if(this.physicalFence)await this.physicalFence.withAdmissionAsync({writer:'browser-screenshot',maximumWriteBytes:bytes.length},publish);else await publish()
    return { path, digest: digest(bytes), bytes: bytes.length, mimeType: type === 'png' ? 'image/png' : 'image/jpeg' }
  }
  async _frame(actor) {
    const bytes = await actor.page.screenshot({ type: 'jpeg', quality: 55, fullPage: false, timeout: this.actionTimeoutMs })
    if (bytes.length > this.maxFrameBytes) throw new Error('Frame exceeds configured byte budget')
    const frame = { sequence: ++actor.sequence, timestamp: Date.now(), mimeType: 'image/jpeg', bytes: bytes.length, data: bytes.toString('base64') }
    actor.frames.push(frame); actor.frameBytes += bytes.length
    while (actor.frames.length > this.maxFrames || actor.frameBytes > this.maxFrameBytes) actor.frameBytes -= actor.frames.shift().bytes
    return { sequence: frame.sequence, bytes: frame.bytes }
  }
  startFrames(worldId, actorId, { intervalMs = 500, durationMs = 30_000 } = {}) {
    bounded(intervalMs, 250, 10_000, 'frame interval'); bounded(durationMs, 250, 60_000, 'frame duration')
    const actor = this._actor(worldId, actorId); this.stopFrames(worldId, actorId)
    const deadline = Date.now() + durationMs
    actor.frameTimer = setInterval(() => {
      if (actor.frameBusy) return
      if (Date.now() >= deadline || actor.closed) { clearInterval(actor.frameTimer); return }
      actor.frameBusy = true
      this._serialize(actor, () => this._frame(actor)).catch(error => { actor.frameError = error.message; clearInterval(actor.frameTimer) }).finally(() => { actor.frameBusy = false })
    }, intervalMs)
    actor.frameTimer.unref?.()
    return { intervalMs, durationMs, maxFrames: this.maxFrames, maxBufferedBytes: this.maxFrameBytes }
  }
  stopFrames(worldId, actorId) { const actor = this._actor(worldId, actorId); clearInterval(actor.frameTimer); actor.frameTimer = undefined }
  frames(worldId, actorId, { after = 0 } = {}) {
    const actor = this._actor(worldId, actorId)
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('Invalid frame cursor')
    return { frames: structuredClone(actor.frames.filter(frame => frame.sequence > after)), bufferedBytes: actor.frameBytes, error: actor.frameError ?? null }
  }
  events(worldId, actorId) { return structuredClone(this._actor(worldId, actorId).events) }
  async traceSegment(worldId, actorId) {
    const actor = this._actor(worldId, actorId)
    return this._serialize(actor, async () => {
      this._reserveStorage(this.maxTraceBytes)
      const path = join(this.directory, `${scopeFile(worldId, actorId)}.${randomBytes(6).toString('hex')}.trace.zip`)
      let published = false
      try {
        const publish = async () => {
          try { await actor.context.tracing.stopChunk({ path }) }
          finally { await actor.context.tracing.startChunk() }
          return this._traceArtifact(path, actor.key, { admitted:true })
        }
        const receipt = this.physicalFence
          ? (await this.physicalFence.withAdmissionAsync({ writer:'browser-trace', maximumWriteBytes:this.maxTraceBytes * 2 }, publish)).result
          : await publish()
        published = true
        await this.onEvidence({ kind: 'browser-trace-segment', worldId, actorId, ...receipt })
        return receipt
      } finally { if (this.encryptTraces || !published) await rm(path, { force: true }) }
    })
  }
  async _traceArtifact(path, actorKey, { admitted = false } = {}) {
    await chmod(path, 0o600)
    const bytes = (await stat(path)).size
    if (bytes > this.maxTraceBytes) { await rm(path, { force: true }); throw new Error('Trace exceeds configured byte budget') }
    if (this.encryptTraces) {
      const encryptedPath = `${path}.enc`; let plaintext
      try {
        plaintext = await readFile(path)
        const aad = `worlds:browser-trace:v1:${actorKey}`
        const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv)
        cipher.setAAD(Buffer.from(aad))
        const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
        const envelope = Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
        const publish=()=>writeFile(encryptedPath, envelope, { mode: 0o600, flag: 'wx' })
        if(this.physicalFence&&!admitted)await this.physicalFence.withAdmissionAsync({writer:'browser-trace',maximumWriteBytes:envelope.length},publish);else await publish()
        return { path: encryptedPath, digest: digest(envelope), bytes: envelope.length, encryption: { algorithm: 'aes-256-gcm', format: 'iv12-tag16-ciphertext', aad } }
      } catch (error) { await rm(encryptedPath, { force: true }); throw error }
      finally { plaintext?.fill(0); await rm(path, { force: true }) }
    }
    const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk)
    return { path, digest: `sha256:${hash.digest('hex')}`, bytes }
  }
  _statePath(worldId, actorId) { scope(worldId, actorId); return join(this.directory, `${scopeFile(worldId, actorId)}.storage.enc`) }
  async checkpoint(worldId, actorId) {
    const actor = this._actor(worldId, actorId)
    return this._serialize(actor, async () => {
      this._reserveStorage(16_000_028)
      const state = await actor.context.storageState({ indexedDB: true })
      const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', this.key, iv); cipher.setAAD(Buffer.from(actor.key))
      const plaintext = JSON.stringify(state)
      if (Buffer.byteLength(plaintext) > 16_000_000) throw new Error('Browser checkpoint exceeds 16 MB budget')
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
      const envelope = Buffer.concat([iv, cipher.getAuthTag(), encrypted]); const path = this._statePath(worldId, actorId)
      const prior=await stat(path).catch(error=>error.code==='ENOENT'?null:Promise.reject(error))
      const publish=async()=>{const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;let committed=false;try {const handle = await open(temp, 'wx', 0o600);try { await handle.writeFile(envelope); await handle.sync() } finally { await handle.close() };await rename(temp, path);committed=true;await syncDirectoryAsync(this.directory)}finally{if(!committed)await rm(temp,{force:true})}}
      if(this.physicalFence)await this.physicalFence.withAdmissionAsync({writer:'browser-checkpoint',maximumWriteBytes:envelope.length+(prior?.size??0)},publish);else await publish()
      return { path, digest: digest(envelope), worldId, actorId, guarantee: 'cookies-localstorage-indexeddb', excludes: ['sessionStorage', 'in-flight-requests', 'javascript-heap'] }
    })
  }
  async _loadState(worldId, actorId) {
    const path = this._statePath(worldId, actorId)
    if ((await stat(path)).size > 16_000_028) throw new Error('Browser checkpoint exceeds 16 MB budget')
    const bytes = await readFile(path); if (bytes.length < 29) throw new Error('Invalid encrypted browser state')
    const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12)); decipher.setAuthTag(bytes.subarray(12, 28)); decipher.setAAD(Buffer.from(scope(worldId, actorId)))
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString())
  }
  async forkCheckpoint({ source, worldId, actorId, allowedOrigins } = {}) {
    const key = scope(worldId, actorId)
    if (this.closed || this.closing) throw new Error('Browser plane is closed')
    if (!this.encryptTraces) throw new Error('Checkpoint fork requires encrypted traces')
    if (this.runtimeBinding && this.runtimeBinding.worldId !== worldId) throw new Error('Actor world does not match its browser cell')
    if (this.destroyedWorlds.has(worldId)) throw new Error('Browser world has been destroyed')
    if (this.actors.has(key) || this.pending.has(key)) throw new Error('Browser actor already exists')
    if (this.pending.size >= this.maxActors) throw new Error('Browser checkpoint operation limit reached')
    const origins = storageOrigins(allowedOrigins)
    if (!source || typeof source.path !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(source.digest)) throw new Error('Invalid source browser checkpoint')
    const sourceKey = scope(source.worldId, source.actorId)
    if (key === sourceKey) throw new Error('Checkpoint fork needs a distinct target scope')
    const operation = this._forkCheckpoint({ source, sourceKey, worldId, actorId, key, origins })
    this.pending.set(key, operation)
    try { return await operation } finally { this.pending.delete(key) }
  }
  async _forkCheckpoint({ source, sourceKey, worldId, actorId, key, origins }) {
    let plaintext, state
    try {
      if ((await stat(source.path)).size > 16_000_028) throw new Error('Oversized state')
      const bytes = await readFile(source.path)
      if (bytes.length < 29 || bytes.length > 16_000_028 || digest(bytes) !== source.digest) throw new Error('State digest mismatch')
      const decipher = createDecipheriv('aes-256-gcm', this.key, bytes.subarray(0, 12))
      decipher.setAuthTag(bytes.subarray(12, 28)); decipher.setAAD(Buffer.from(sourceKey))
      plaintext = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
      state = JSON.parse(plaintext.toString()); validateStorage(state, origins)
    } catch {
      plaintext?.fill(0)
      throw new Error('Source browser checkpoint unavailable, invalid or outside target actor policy')
    }
    const path = this._statePath(worldId, actorId)
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`
    try {
      this._reserveStorage(16_000_028)
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', this.key, iv)
      cipher.setAAD(Buffer.from(key))
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
      const envelope = Buffer.concat([iv, cipher.getAuthTag(), encrypted])
      const publish = async () => {
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        await chmod(this.directory, 0o700)
        const handle = await open(temporary, 'wx', 0o600)
        try { await handle.writeFile(envelope); await handle.sync() } finally { await handle.close() }
        // Publish a complete checkpoint atomically, refusing an existing target.
        // FAT-style disposable volumes do not implement hard links; this plane's
        // target scope is serialized in-process and private to its owner, so its
        // checked rename fallback preserves that contract on those filesystems.
        try { await link(temporary, path) }
        catch (error) {
          if (!['EPERM', 'EOPNOTSUPP', 'ENOTSUP'].includes(error.code)) throw error
          try { await lstat(path); throw new Error('Browser checkpoint target already exists') }
          catch (present) { if (present.code !== 'ENOENT') throw present }
          await rename(temporary, path)
        }
        await syncDirectoryAsync(this.directory)
      }
      if (this.physicalFence) await this.physicalFence.withAdmissionAsync({ writer:'browser-checkpoint-fork', maximumWriteBytes:envelope.length + 4096 }, publish)
      else await publish()
      return { path, digest: digest(envelope), worldId, actorId, source: { worldId: source.worldId, actorId: source.actorId, digest: source.digest }, guarantee: 'cookies-localstorage-indexeddb', excludes: ['sessionStorage', 'in-flight-requests', 'javascript-heap', 'application-volumes'] }
    } finally { plaintext.fill(0); await rm(temporary, { force: true }) }
  }
  async destroyActor(worldId, actorId, { preserveCheckpoint = false } = {}) {
    const key = scope(worldId, actorId); await this.pending.get(key)
    const actor = this.actors.get(key)
    if (!actor) throw new Error('Unknown or closed browser actor')
    if (actor.destruction) return actor.destruction
    actor.closing = true; clearInterval(actor.frameTimer)
    actor.destruction = this._destroyActor(actor, preserveCheckpoint).then(receipt => {
      if (!receipt.destroyed) actor.destruction = undefined
      return receipt
    }, error => { actor.destruction = undefined; throw error })
    return actor.destruction
  }
  async _destroyActor(actor, preserveCheckpoint) {
    const { worldId, actorId, key } = actor
    await actor.queue; actor.closed = true
    let path = join(this.directory, `${scopeFile(worldId, actorId)}.${randomBytes(6).toString('hex')}.trace.zip`)
    let traceError; let traceDigest; let traceBytes; let traceEncryption
    if (!actor.traceReceipt) {
      try {
        this._reserveStorage(this.maxTraceBytes)
        const publish = async () => { await actor.context.tracing.stop({ path }); return this._traceArtifact(path, actor.key, { admitted:true }) }
        const artifact = this.physicalFence
          ? (await this.physicalFence.withAdmissionAsync({ writer:'browser-trace', maximumWriteBytes:this.maxTraceBytes * 2 }, publish)).result
          : await publish()
        path = artifact.path; traceDigest = artifact.digest; traceBytes = artifact.bytes; traceEncryption = artifact.encryption
      } catch (error) { traceError = error.message; await rm(path, { force: true }) }
      actor.traceReceipt = { path, traceError, traceDigest, traceBytes, traceEncryption }
    }
    ;({ traceError, traceDigest, traceBytes } = actor.traceReceipt)
    let closeError
    try { await actor.context.close() } catch (error) { closeError = error.message }
    actor.frames = []; actor.frameBytes = 0
    if (!preserveCheckpoint) await rm(this._statePath(worldId, actorId), { force: true })
    if (!closeError) this.actors.delete(key)
    const receipt = { worldId, actorId, destroyed: !closeError, tracePath: traceError ? null : actor.traceReceipt.path, traceDigest: traceError ? null : traceDigest, traceBytes: traceError ? null : traceBytes, ...(actor.traceReceipt.traceEncryption ? { traceEncryption: actor.traceReceipt.traceEncryption } : {}), traceError: traceError ?? null, closeError: closeError ?? null }
    await this.onEvidence({ kind: 'browser-destroyed', ...receipt })
    return receipt
  }
  async destroyWorld(worldId) {
    checkId(worldId)
    if (!this.worldDestructions.has(worldId)) {
      const work = this._destroyWorld(worldId).then(receipt => { if (!receipt.destroyed) this.worldDestructions.delete(worldId); return receipt }).catch(error => { this.worldDestructions.delete(worldId); throw error })
      this.worldDestructions.set(worldId, work)
    }
    return this._awaitCleanup(this.worldDestructions.get(worldId))
  }
  async _destroyWorld(worldId) {
    this.destroyedWorlds.add(worldId)
    await Promise.allSettled([...this.pending].filter(([key]) => key.startsWith(`${worldId}/`)).map(([, promise]) => promise))
    const receipts = await Promise.all([...this.actors.values()].filter(actor => actor.worldId === worldId).map(actor => this.destroyActor(worldId, actor.actorId)))
    const prefix = `${createHash('sha256').update(worldId).digest('hex')}.`
    const files = await readdir(this.directory).catch(error => { if (error.code === 'ENOENT') return []; throw error })
    await Promise.all(files.filter(file => file.startsWith(prefix) && (file.endsWith('.storage.enc') || file.endsWith('.tmp'))).map(file => rm(join(this.directory, file), { force: true })))
    if (this.emergencyClose) await this.emergencyClose
    return { worldId, destroyed: receipts.every(receipt => receipt.destroyed), actors: receipts }
  }
  async close() {
    if (this.closePromise) return this._awaitCleanup(this.closePromise)
    this.closing = true
    this.closePromise = this._close().catch(error => { this.closePromise = undefined; throw error })
    return this._awaitCleanup(this.closePromise)
  }
  async _awaitCleanup(work) {
    let timer
    try {
      return await Promise.race([work, new Promise((_, reject) => {
        timer = setTimeout(() => {
          // Do not discard the original work or erase keys while it can still write.
          // Closing the shared transport may unblock pending protocol operations.
          this.closing = true
          if (!this.emergencyClose) {
            this.emergencyClose = Promise.resolve(this.browserPromise).then(browser => browser?.close())
            this.emergencyClose.catch(() => {})
          }
          reject(new Error('Browser cleanup timed out; cleanup unverified and obligation retained'))
        }, this.cleanupTimeoutMs)
      })])
    } finally { clearTimeout(timer) }
  }
  async _close() {
    try {
      await Promise.allSettled(this.pending.values())
      const receipts = await Promise.allSettled([...this.actors.values()].map(actor => this.destroyActor(actor.worldId, actor.actorId)))
      const errors = receipts.flatMap(result => result.status === 'rejected' ? [result.reason] : result.value.destroyed ? [] : [new Error(result.value.closeError ?? 'Browser context cleanup incomplete')])
      try { const browser = await this.browserPromise; if (browser) await browser.close() } catch (error) { errors.push(error) }
      if (this.emergencyClose) { try { await this.emergencyClose } catch (error) { errors.push(error); this.emergencyClose = undefined } }
      if (errors.length) throw new AggregateError(errors, `Browser cleanup incomplete: ${errors.map(error => error.message).join('; ')}`)
      return receipts
    } finally { this.closed = true; this.key.fill(0) }
  }
}
function safeOrigin(url) { try { return new URL(url).origin } catch { return 'opaque' } }
function selector(value) { if (typeof value !== 'string' || !value || value.length > 4096) throw new Error('Invalid browser selector'); return value }

/** Bind only after checking a real owned runtime cell. Plain API JSON and a
 * remote endpoint alone cannot mint this in-process isolation attestation. */
export async function bindWorldBrowser(runtime, worldId, componentId = 'browser') {
  if (!(runtime instanceof WorldRuntime) || !(runtime.backend instanceof DockerBackend)) throw new Error('Browser binding requires an owned Docker WorldRuntime')
  checkId(worldId); checkId(componentId)
  const world = runtime.get(worldId)
  if (world.status !== 'ready' || world.expiresAt <= runtime.now()) throw new Error('Browser world must have an active lease')
  const component = world.plan.components.find(item => item.id === componentId)
  const containerId = world.containers[componentId]
  const endpoint = world.endpoints[componentId]?.control
  if (!component || !containerId || !endpoint || endpoint.host !== '127.0.0.1') throw new Error('Browser cell requires its owned loopback control endpoint')
  const cell = await runtime.backend.inspect(containerId)
  if (!cell.State.Running || cell.Config.Labels['dev.worlds.world'] !== worldId || cell.Config.Labels['dev.worlds.plan'] !== world.plan.digest) throw new Error('Browser cell ownership or liveness check failed')
  const attached = Object.keys(cell.NetworkSettings.Networks)
  if (attached.length !== 1 || attached[0] !== `pw-${worldId}`) throw new Error('Browser cell has an unexpected network attachment')
  const networks = JSON.parse(await runtime.backend.run(['network', 'inspect', attached[0]]))
  const network = networks[0]
  if (!network.Internal || network.Labels?.['dev.worlds.world'] !== worldId) throw new Error('Browser network lacks owned deny-egress isolation')
  // Private control material must not enter the world's recorded exec output.
  const handshakeBytes = await runtime.backend.run(['exec',containerId,'cat','/tmp/worlds-browser.json'],{maxBuffer:8192,timeout:Math.max(1,Math.min(5000,world.expiresAt-runtime.now()))})
  if (Buffer.byteLength(handshakeBytes)>8192) throw new Error('Browser cell handshake unavailable')
  const handshake = JSON.parse(handshakeBytes); const server = new URL(handshake.endpoint)
  if (handshake.controlAuth?.scheme!=='bearer' || !/^[a-f0-9]{64}$/.test(handshake.controlAuth.capability??'') || handshake.version !== 2 || handshake.transport !== 'cdp-relay-v1' || handshake.browser !== 'chromium' || server.protocol !== 'ws:' || server.username || server.password || Number(server.port) !== endpoint.containerPort || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(server.pathname)) throw new Error('Invalid browser cell handshake')
  const validTmpfs = value => value && value.kind === 'tmpfs' && value.root === '/tmp/worlds-chromium' && Number.isSafeInteger(value.tmpfsAvailableBytes) && value.tmpfsAvailableBytes >= 0 && Number.isSafeInteger(value.blockBytes) && value.blockBytes >= 1
  const cache = handshake.cacheStorage
  if (!validTmpfs(cache) || cache.cache !== '/tmp/worlds-chromium/cache' || !Number.isSafeInteger(cache.configuredCacheBytes) || cache.configuredCacheBytes < 1024) throw new Error('Invalid browser cache storage handshake')
  const process = handshake.cacheProcessStorage
  if (!validTmpfs(process) || process.profile !== '/tmp/worlds-chromium/profile' || !Number.isSafeInteger(process.configuredFloor) || process.configuredFloor < 1024 || process.configuredFloor > 64 * 1024 * 1024 || process.scope !== 'Owned Chromium profile and process-written state share the browser-cell tmpfs; the cell tmpfs is the physical quota') throw new Error('Invalid browser profile storage handshake')
  const [cacheCheck, profileCheck] = await Promise.all([runtime.exec(worldId, componentId, ['test', '-d', cache.cache]), runtime.exec(worldId, componentId, ['test', '-d', process.profile])])
  if (cacheCheck.exitCode !== 0 || profileCheck.exitCode !== 0) throw new Error('Browser owned storage directory unavailable')
  const cacheStorage = Object.freeze({ supported:true, kind:cache.kind, configuredCacheBytes:cache.configuredCacheBytes, tmpfsAvailableBytes:cache.tmpfsAvailableBytes, scope:'Owned browser-cell tmpfs disk-cache directory' })
  const cacheProcessStorage = Object.freeze({ supported:true, kind:process.kind, profile:process.profile, configuredFloor:process.configuredFloor, tmpfsAvailableBytes:process.tmpfsAvailableBytes, scope:process.scope })
  const binding = Object.freeze({ worldId, componentId, transport:handshake.transport, remoteEndpoint: `ws://127.0.0.1:${endpoint.port}${server.pathname}`, cacheStorage, cacheProcessStorage,
    evidence: Object.freeze({ backend: 'docker-oci', containerId, networkId: network.Id, planDigest: world.plan.digest, verifiedAt: Date.now(), publicEgress: false }) })
  browserControlAuthorizations.set(binding,`Bearer ${handshake.controlAuth.capability}`)
  trustedBrowserBindings.add(binding)
  return binding
}
