import { spawn } from 'node:child_process'
import { mkdirSync, existsSync, readdirSync, readFileSync, unlinkSync, lstatSync, realpathSync, openSync, fsyncSync, closeSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { hostBaseEnv, killProcessTree, syncDirectory } from '@thewrkr/worlds-core/core/host-platform'
import { DurableWorldStore, server, listen, closeServer, json } from '@thewrkr/worlds-boundary/core/boundary-store'

const sha = value => `sha256:${createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex')}`
const identifier = value => { if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw new Error('Invalid Git repository identifier'); return value }
const bound = (value, min, max) => { if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid Git boundary bound'); return value }
function declarations(repositories) {
  if (!Array.isArray(repositories) || !repositories.length || repositories.length > 64) throw new Error('Git repositories must be explicitly declared')
  const ids = new Set()
  return repositories.map(repository => {
    if (!repository || Object.keys(repository).some(key => !['id', 'allowPush'].includes(key))) throw new Error('Invalid Git repository declaration')
    identifier(repository.id)
    if (ids.has(repository.id) || repository.allowPush !== undefined && typeof repository.allowPush !== 'boolean') throw new Error('Duplicate or invalid Git repository')
    ids.add(repository.id); return { id: repository.id, allowPush: repository.allowPush === true }
  }).sort((a, b) => a.id.localeCompare(b.id))
}

/** Real Git smart HTTP, with a closed repository inventory and no caller-supplied executable. */
export class GitBoundary {
  constructor({ directory, worldId, repositories, gitBinary = 'git', maxProcesses = 2, maxRequestBytes = 8388608, maxResponseBytes = 33554432, timeoutMs = 30000, maxOperations = 10000, maxStateBytes = 8388608 }) {
    identifier(worldId); this.directory = resolve(directory); this.worldId = worldId; this.repositories = declarations(repositories); this.contractDigest = sha(this.repositories); this.gitBinary = gitBinary
    this.maxProcesses = bound(maxProcesses, 1, 16); this.maxRequestBytes = bound(maxRequestBytes, 1, 67108864); this.maxResponseBytes = bound(maxResponseBytes, 1024, 134217728); this.timeoutMs = bound(timeoutMs, 100, 120000); this.maxOperations = bound(maxOperations, 1, 100000)
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    this.directory = realpathSync(this.directory)
    const expected = `git-${sha(worldId).slice(7)}.json`
    if (readdirSync(this.directory).some(name => /^git-[a-f0-9]{64}\.json$/.test(name) && name !== expected)) throw new Error('Git volume requires explicit world scope restore')
    this.store = new DurableWorldStore({ directory: this.directory, worldId, kind: 'git', maxBytes:maxStateBytes, initial: { contractDigest: this.contractDigest, operations: [], quiescent: false } })
    if (this.store.state.contractDigest !== this.contractDigest) { this.store.close(); throw new Error('Git repository policy changed') }
    // A request record is staged before it is published.  Capacity refusal is
    // therefore an ordinary admission result, while an uncertain I/O failure
    // remains fail-closed through save().
    const save = this.store.save.bind(this.store); let committed = structuredClone(this.store.state)
    this.store.save = () => { try { save(); committed = structuredClone(this.store.state) } catch (error) { this.store.state = structuredClone(committed); throw error } }
    this.repositoryRoot = join(this.directory, 'repositories'); mkdirSync(this.repositoryRoot, { recursive: true, mode: 0o700 })
    this.jobs = new Set(); this.requests = new Set(); this.admitted = 0; this.closed = false; this.poisoned = false
  }
  static restoreOwnedVolume({ directory, fromWorldId, worldId, repositories }) {
    identifier(fromWorldId); identifier(worldId); if (fromWorldId === worldId) throw new Error('Distinct Git restore identities required')
    const contractDigest = sha(declarations(repositories)), file = id => join(directory, `git-${sha(id).slice(7)}.json`), sourceFile = file(fromWorldId), targetFile = file(worldId)
    const discardSource = () => { if (existsSync(sourceFile)) unlinkSync(sourceFile); if (existsSync(`${sourceFile}.lock`)) unlinkSync(`${sourceFile}.lock`); syncDirectory(directory) }
    if (existsSync(targetFile)) {
      const target = JSON.parse(readFileSync(targetFile)); if (target.worldId !== worldId || target.contractDigest !== contractDigest || target.restoredFrom?.worldId !== fromWorldId) throw new Error('Git destination restore lineage mismatch')
      if (existsSync(sourceFile) && sha(readFileSync(sourceFile)) !== target.restoredFrom.snapshotDigest) throw new Error('Git restore source changed')
      discardSource(); return { worldId, fromWorldId, alreadyRestored: true }
    }
    const bytes = readFileSync(sourceFile), source = JSON.parse(bytes)
    if (source.worldId !== fromWorldId || source.version !== 1 || source.contractDigest !== contractDigest) throw new Error('Git checkpoint scope or repository policy mismatch')
    if (!Array.isArray(source.operations) || source.operations.some(operation => operation.status !== 'completed')) throw new Error('Git checkpoint has unresolved operation outcomes')
    const restoredFrom = { worldId: fromWorldId, snapshotDigest: sha(bytes) }
    const destination = new DurableWorldStore({ directory, worldId, kind: 'git', initial: { contractDigest, operations: [], quiescent: false, restoredFrom } }); destination.close()
    discardSource()
    return { worldId, fromWorldId, restoredFrom }
  }
  check() { if (this.closed || this.poisoned) throw new Error('Git boundary unavailable') }
  save() { try { this.store.save() } catch (error) { if (error.message !== 'World store capacity exceeded') this.poisoned = true; throw error } }
  repository(id) {
    const path = join(this.repositoryRoot, `${id}.git`)
    if (existsSync(path) && (lstatSync(path).isSymbolicLink() || realpathSync(path) !== path)) throw new Error('Git repository path is not owned directly')
    return path
  }
  run(args, { input = Buffer.alloc(0), environment = {}, outputLimit = this.maxResponseBytes, timeoutMs = this.timeoutMs } = {}) {
    this.check()
    if (this.jobs.size >= this.maxProcesses) return Promise.reject(Object.assign(new Error('Git process capacity reached'), { status: 503 }))
    // POSIX pins a system PATH; Windows has no such fixed location for git.exe.
    const env = { ...hostBaseEnv(process.platform === 'win32' ? process.env.PATH : '/usr/local/bin:/usr/bin:/bin'), HOME: this.directory, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', ...environment }
    const child = spawn(this.gitBinary, ['-c', 'core.hooksPath=/dev/null', '-c', 'pack.threads=1', '-c', 'pack.windowMemory=16m', '-c', 'receive.fsckObjects=true', ...args], { cwd: this.directory, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const job = { child, done: null, closed: false, exited: new Promise(resolve => child.once('close', () => { job.closed = true; resolve() })), kill: () => {
      // The group may still own descendants and pipes after its leader exits.
      if (!child.pid || job.closed) return true
      try { killProcessTree(child.pid); return true }
      catch (error) {
        if (error.code === 'ESRCH') return true
        // A stream/timer callback must reject the operation, never throw outside its promise.
        // Keep the job owned until its actual close event; failed termination is not cleanup.
        this.poisoned = true; job.terminationError = error
        job.reject?.(new Error('Git process termination failed; cleanup unverified', { cause: error }))
        return false
      }
    } }; this.jobs.add(job)
    job.done = new Promise((resolveResult, reject) => {
      job.reject = reject
      const chunks = []; let bytes = 0, errorBytes = 0, failure, stderr = ''
      const timer = setTimeout(() => { failure = new Error('Git process timed out'); job.kill() }, timeoutMs)
      child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > outputLimit) { failure = new Error('Git response exceeded bound'); job.kill() } else chunks.push(chunk) })
      child.stderr.on('data', chunk => { errorBytes += chunk.length; if (errorBytes > 16384) { failure = new Error('Git diagnostic output exceeded bound'); job.kill() } else stderr += chunk })
      child.on('error', error => { failure = error }); child.stdin.on('error', error => { if (error.code !== 'EPIPE') failure = error })
      child.on('close', code => { clearTimeout(timer); this.jobs.delete(job); if (failure || job.cancelled || code !== 0) reject(failure ?? new Error(job.cancelled ? 'Git command failed: process stopped during cleanup' : `Git command failed (${code}): ${stderr.slice(0, 1024)}`)); else resolveResult(Buffer.concat(chunks)) })
      child.stdin.end(input)
    })
    return job.done
  }
  async initialize() {
    for (const repository of this.repositories) {
      const path = this.repository(repository.id)
      if (!existsSync(path)) await this.run(['init', '--bare', '--initial-branch=main', path], { outputLimit: 16384 })
      if ((await this.run(['--git-dir', path, 'rev-parse', '--is-bare-repository'], { outputLimit: 16384 })).toString().trim() !== 'true') throw new Error('Declared Git repository is not bare')
      for (const [key, value] of [['http.receivepack', String(repository.allowPush)], ['http.getanyfile', 'false'], ['http.uploadarchive', 'false']]) await this.run(['--git-dir', path, 'config', key, value], { outputLimit: 16384 })
    }
  }
  async start({ host = '127.0.0.1', port = 0 } = {}) {
    this.check(); if (this.listener) throw new Error('Git boundary already started')
    await this.initialize()
    this.listener = server((request, response) => this.handle(request, response)); this.listener.maxConnections = this.maxProcesses * 4; this.listener.requestTimeout = this.timeoutMs; this.listener.headersTimeout = Math.min(this.timeoutMs, 10000)
    return listen(this.listener, host, port)
  }
  async handle(request, response) {
    this.check()
    const match = /^\/([a-zA-Z0-9_-]{1,64})\.git\/(info\/refs\?service=(git-upload-pack|git-receive-pack)|(git-upload-pack|git-receive-pack))$/.exec(request.url)
    if (!match) return json(response, 404, { error: 'Undeclared Git route' })
    const repository = this.repositories.find(item => item.id === match[1]), service = match[3] ?? match[4], discovery = Boolean(match[3])
    if (!repository) return json(response, 404, { error: 'Undeclared Git repository' })
    if (request.method !== (discovery ? 'GET' : 'POST')) return json(response, 405, { error: 'Wrong Git service method' })
    if (service === 'git-receive-pack' && !repository.allowPush) return json(response, 403, { error: 'Repository is read-only' })
    if (!discovery && request.headers['content-type'] !== `application/x-${service}-request`) return json(response, 415, { error: 'Unsupported Git content type' })
    if (request.headers['content-encoding'] || request.headers['git-protocol'] && !/^version=[012]$/.test(request.headers['git-protocol'])) return json(response, 415, { error: 'Unsupported Git protocol encoding' })
    if (this.store.state.quiescent || this.admitted >= this.maxProcesses || this.store.state.operations.length >= this.maxOperations) return json(response, 503, { error: 'Git boundary is quiescent or at capacity' })
    this.repository(repository.id); this.admitted++; this.requests.add(request)
    const deadline = Date.now() + this.timeoutMs, timer = setTimeout(() => request.destroy(), this.timeoutMs)
    let operation
    try {
      let length = 0; const chunks = []
      for await (const chunk of request) { length += chunk.length; if (length > this.maxRequestBytes) throw Object.assign(new Error('Git request exceeded bound'), { status: 413 }); chunks.push(chunk) }
      if (this.store.state.quiescent) throw Object.assign(new Error('Git boundary quiescent'), { status: 503 })
      operation = { sequence: this.store.state.operations.length + 1, repository: repository.id, service, discovery, requestBytes: length, status: 'pending' }; this.store.state.operations.push(operation); this.save()
      const output = await this.run(['http-backend'], { input: Buffer.concat(chunks), timeoutMs: Math.max(1, deadline - Date.now()), environment: { GIT_PROJECT_ROOT: this.repositoryRoot, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: `/${repository.id}.git/${discovery ? 'info/refs' : service}`, QUERY_STRING: discovery ? `service=${service}` : '', REQUEST_METHOD: request.method, CONTENT_TYPE: request.headers['content-type'] ?? '', CONTENT_LENGTH: String(length), REMOTE_ADDR: '127.0.0.1', HTTP_GIT_PROTOCOL: request.headers['git-protocol'] ?? '' } })
      const separator = output.indexOf('\r\n\r\n'), alternate = output.indexOf('\n\n'), index = separator >= 0 ? separator : alternate, width = separator >= 0 ? 4 : 2
      if (index < 0 || index > 16384) throw new Error('Git CGI header boundary invalid')
      const headerLines = output.subarray(0, index).toString().split(/\r?\n/), resultHeaders = {}; let status = 200
      for (const line of headerLines) { const colon = line.indexOf(':'); if (colon < 1) throw new Error('Invalid Git CGI header'); const key = line.slice(0, colon).toLowerCase(), value = line.slice(colon + 1).trim(); if (key === 'status') status = Number(value.slice(0, 3)); else if (['content-type', 'cache-control', 'expires', 'pragma'].includes(key)) resultHeaders[key] = value }
      if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error('Invalid Git CGI response status')
      operation.status = 'completed'; operation.httpStatus = status; operation.responseBytes = output.length - index - width; this.save()
      response.writeHead(status, resultHeaders); response.end(output.subarray(index + width))
    } catch (error) { if (operation) { operation.status = 'ambiguous'; operation.error = 'Git request did not finish cleanly'; this.save() } if (!response.headersSent && !response.destroyed) json(response, error.status ?? 502, { error: 'Git operation failed or exceeded a bound' }); else response.destroy() }
    finally { clearTimeout(timer); this.admitted--; this.requests.delete(request) }
  }
  async quiesce() { this.check(); this.store.state.quiescent = true; this.save(); while (this.admitted) await new Promise(resolve => setTimeout(resolve, 10)); return this.inspect() }
  resume() { this.check(); this.store.state.quiescent = false; this.save() }
  async inspect() {
    this.check(); const repositories = []
    for (const repository of this.repositories) repositories.push({ ...repository, refs: (await this.run(['--git-dir', this.repository(repository.id), 'for-each-ref', '--format=%(refname) %(objectname)'], { outputLimit: 1048576 })).toString().trim().split('\n').filter(Boolean) })
    return { worldId: this.worldId, contractDigest: this.contractDigest, quiescent: this.store.state.quiescent, repositories, operations: structuredClone(this.store.state.operations), activeProcesses: this.jobs.size, ambiguousCount: this.store.state.operations.filter(operation => operation.status !== 'completed').length }
  }
  async close() {
    if (this.closed) return
    this.poisoned = true; this.requests.forEach(request => request.destroy()); const jobs = [...this.jobs]
    const terminated = jobs.map(job => { job.cancelled = true; return job.kill() })
    if (this.listener) await closeServer(this.listener)
    if (terminated.some(ok => !ok)) throw new Error('Git process cleanup unverified; owned jobs remain')
    await Promise.all(jobs.map(job => job.exited)); await Promise.allSettled(jobs.map(job => job.done))
    if (this.jobs.size) throw new Error('Git process cleanup unverified; owned jobs remain')
    this.store.close(); this.closed = true
  }
}
