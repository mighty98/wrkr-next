import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, writeFile, chmod, rename, rm } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { X509Certificate, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import { createServer } from 'node:https'
import { createSecureContext } from 'node:tls'
import { request as httpRequest } from 'node:http'

const execute = promisify(execFile)
const hostname = value => {
  if (typeof value !== 'string' || value.length > 253 || !value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw new Error('Invalid owned TLS hostname')
  return value
}
const bounded = (value, min, max) => { if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid owned TLS bound'); return value }

const DAY_MS = 86_400_000
/** How far before the earliest and after the latest covered instant the world's certificates stay valid. */
export const OWNED_TLS_VALIDITY = Object.freeze({ beforeMs: DAY_MS, afterMs: 30 * DAY_MS })
const asn1Time = ms => new Date(ms).toISOString().replace(/[-:T]/g, '').replace(/\.\d{3}Z$/, 'Z')

/**
 * Generates fresh local trust material; private keys never leave the owned
 * directory. The CA and leaf are valid from a day before the earliest to a
 * month after the latest of now and `validAt`: a world whose clock is cut to
 * another instant still verifies the certificates at that instant. `ca` may
 * shape the CA: `subject` (an OpenSSL -subj) and `key` ({ type: 'rsa', bits }
 * or { type: 'ec', curve: 'P-256' | 'P-384' }).
 */
export async function createOwnedTlsMaterial({ directory, worldId, hostnames, publicCaFile, validAt = [], ca: shape, openssl = 'openssl' }) {
  if (typeof worldId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(worldId)) throw new Error('Invalid TLS world identity')
  if (!Array.isArray(hostnames) || !hostnames.length || hostnames.length > 32 || new Set(hostnames).size !== hostnames.length) throw new Error('Invalid TLS hostname inventory')
  hostnames.forEach(hostname)
  const caArguments = caShapeArguments(shape)
  if (!Array.isArray(validAt) || validAt.length > 16) throw new Error('Invalid TLS validity instant list')
  const instants = validAt.map(value => {
    const ms = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) ? Date.parse(value) : NaN
    if (!Number.isFinite(ms) || ms < 0 || ms > Date.parse('9000-01-01T00:00:00.000Z')) throw new Error('Invalid TLS validity instant')
    return ms
  })
  const now = Date.now()
  const notBefore = asn1Time(Math.min(now, ...instants) - OWNED_TLS_VALIDITY.beforeMs), notAfter = asn1Time(Math.max(now, ...instants) + OWNED_TLS_VALIDITY.afterMs)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const privateDirectory = await mkdtemp(join(directory, 'owned-tls-'))
  const caPath = join(privateDirectory, 'ca.pem'), certPath = join(privateDirectory, 'server.pem'), keyPath = join(privateDirectory, 'server-key.pem')
  const run = args => execute(openssl, args, { timeout: 15000, maxBuffer: 65536, windowsHide: true })
  try {
    // OpenSSL reads backslashes in its config as escapes, so Windows paths go in with forward slashes.
    const slashes = path => path.replaceAll('\\', '/')
    const configuration = join(privateDirectory, 'openssl.cnf'), database = join(privateDirectory, 'ca-db')
    await mkdir(database, { mode: 0o700 })
    await writeFile(join(database, 'index.txt'), '', { mode: 0o600 })
    // `openssl ca` sets explicit validity dates on every OpenSSL 3 release; `x509 -days` cannot start before now.
    await writeFile(configuration, `[req]\nprompt=no\ndistinguished_name=dn\n[dn]\nCN=Worlds ${worldId}\n[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=${hostnames.map(name => `DNS:${name}`).join(',')}\n[issue]\ndatabase=${slashes(join(database, 'index.txt'))}\nnew_certs_dir=${slashes(database)}\ndefault_md=sha256\nrand_serial=yes\npolicy=any\nunique_subject=no\ncopy_extensions=none\nemail_in_dn=no\npreserve=yes\n[any]\norganizationName=optional\norganizationalUnitName=optional\nlocalityName=optional\ncommonName=supplied\n`, { mode: 0o600 })
    const caKeyPath = join(privateDirectory, 'ca-key.pem'), caRequest = join(privateDirectory, 'ca.csr'), csr = join(privateDirectory, 'server.csr')
    const issue = (request, extensions, signer, out) => run(['ca', '-batch', '-notext', '-config', configuration, '-name', 'issue', '-md', 'sha256', '-startdate', notBefore, '-enddate', notAfter,
      '-extfile', configuration, '-extensions', extensions, '-keyfile', caKeyPath, ...signer, '-in', request, '-out', out])
    await run(['req', '-new', ...caArguments, '-nodes', '-config', configuration, '-keyout', caKeyPath, '-out', caRequest])
    await issue(caRequest, 'ca', ['-selfsign'], caPath)
    // The leaf names its first host, not the CA: a leaf whose subject equals
    // its issuer is self-issued to strict path builders (the JVM's PKIX among
    // them), which then never chain it to the world CA.
    await run(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-config', configuration, '-subj', `/CN=${hostnames[0]}`, '-keyout', keyPath, '-out', csr])
    await issue(csr, 'server', ['-cert', caPath], certPath)
    await Promise.all([chmod(caKeyPath, 0o600), chmod(keyPath, 0o600)])
    const ca = new X509Certificate(await readFile(caPath)), cert = new X509Certificate(await readFile(certPath))
    if (!ca.ca || !cert.verify(ca.publicKey) || hostnames.some(name => !cert.checkHost(name)) || !cert.publicKey.equals(createPublicKey(createPrivateKey(await readFile(keyPath))))) throw new Error('Generated TLS identity verification failed')
    // Publish only the public CA, atomically, to an explicitly owned shared volume.
    if (publicCaFile) {
      await mkdir(dirname(publicCaFile), { recursive: true, mode: 0o755 })
      const temporary = `${publicCaFile}.${randomBytes(8).toString('hex')}.tmp`
      try { await writeFile(temporary, await readFile(caPath), { mode: 0o644, flag: 'wx' }); await rename(temporary, publicCaFile) }
      finally { await rm(temporary, { force: true }) }
    }
    return { worldId, hostnames: [...hostnames], directory: privateDirectory, caPath, certPath, keyPath, publicCaFile: publicCaFile ?? null, caFingerprint: ca.fingerprint256, certificateFingerprint: cert.fingerprint256, validFrom: ca.validFrom, validTo: ca.validTo }
  } catch (error) { await rm(privateDirectory, { recursive: true, force: true }); throw error }
}

function caShapeArguments(shape) {
  if (shape === undefined) return ['-newkey', 'rsa:2048']
  if (!shape || typeof shape !== 'object' || Object.keys(shape).some(key => !['subject', 'key'].includes(key))) throw new Error('Invalid owned TLS CA shape')
  if (typeof shape.subject !== 'string' || !/^(?:\/(?:CN|O|OU|L)=[A-Za-z0-9-]{1,64}){1,4}$/.test(shape.subject)) throw new Error('Invalid owned TLS CA subject')
  const key = shape.key
  if (key?.type === 'rsa' && [2048, 3072, 4096].includes(key.bits) && Object.keys(key).length === 2) return ['-newkey', `rsa:${key.bits}`, '-subj', shape.subject]
  if (key?.type === 'ec' && ['P-256', 'P-384'].includes(key.curve) && Object.keys(key).length === 2) return ['-newkey', 'ec', '-pkeyopt', `ec_paramgen_curve:${key.curve}`, '-subj', shape.subject]
  throw new Error('Invalid owned TLS CA key')
}

const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
function headers(input) {
  const excluded = new Set([...hopByHop, ...(input.connection ?? '').split(',').map(value => value.trim().toLowerCase())])
  return Object.fromEntries(Object.entries(input).filter(([key]) => !excluded.has(key.toLowerCase())))
}

/** TLS data plane with fixed loopback upstreams; no caller-controlled destination.
 * A route may name the request paths it admits (`paths`, where `/*` admits
 * every path); a request outside them is answered 404 and never forwarded.
 * `onExchange`, when given, receives one record per answered request. */
export class OwnedTlsProxy {
  constructor({ routes, key, cert, maxConnections = 64, maxBodyBytes = 1048576, maxResponseBytes = 16777216, timeoutMs = 10000, keepAliveMs = 5000, onExchange }) {
    if (!Array.isArray(routes) || !routes.length || routes.length > 32) throw new Error('TLS routes required')
    if (onExchange !== undefined && typeof onExchange !== 'function') throw new Error('TLS exchange observer must be a function')
    this.onExchange = onExchange
    this.routes = new Map()
    for (const route of routes) {
      hostname(route.hostname)
      const upstream = new URL(route.upstream)
      if (this.routes.has(route.hostname) || upstream.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(upstream.hostname) || !upstream.port || upstream.username || upstream.password || upstream.pathname !== '/' || upstream.search || upstream.hash) throw new Error('TLS upstream must be an exact loopback HTTP listener')
      if (route.paths !== undefined && (!Array.isArray(route.paths) || !route.paths.length || route.paths.length > 64 || route.paths.some(path => typeof path !== 'string' || !path.startsWith('/') || path.length > 1024))) throw new Error('TLS route paths must be a bounded list of absolute paths')
      this.routes.set(route.hostname, { host: upstream.hostname.replace(/^\[|\]$/g, ''), port: Number(upstream.port), ...(route.paths ? { paths: new Set(route.paths) } : {}) })
    }
    const certificate = new X509Certificate(cert)
    if ([...this.routes.keys()].some(name => !certificate.checkHost(name))) throw new Error('TLS certificate does not cover every declared hostname')
    this.maxConnections = bounded(maxConnections, 1, 256); this.maxBodyBytes = bounded(maxBodyBytes, 1, 16777216); this.maxResponseBytes = bounded(maxResponseBytes, 1, 67108864); this.timeoutMs = bounded(timeoutMs, 100, 60000); this.keepAliveMs = bounded(keepAliveMs, 1000, 3600000)
    this.sockets = new Set(); this.requests = new Set(); this.closed = false
    const context = createSecureContext({ key, cert, minVersion: 'TLSv1.2' })
    this.server = createServer({ key, cert, minVersion: 'TLSv1.2', maxHeaderSize: 16384, handshakeTimeout: this.timeoutMs, SNICallback: (name, callback) => callback(this.routes.has(name) ? null : new Error('Undeclared TLS hostname'), context) }, (request, response) => this.forward(request, response))
    this.server.maxConnections = this.maxConnections; this.server.maxRequestsPerSocket = 1000
    this.server.requestTimeout = this.timeoutMs; this.server.headersTimeout = this.timeoutMs; this.server.keepAliveTimeout = this.keepAliveMs
    this.server.on('connection', socket => { this.sockets.add(socket); socket.setTimeout(Math.max(this.timeoutMs, this.keepAliveMs), () => socket.destroy()); socket.on('close', () => this.sockets.delete(socket)) })
    this.server.on('connect', (_request, socket) => socket.destroy())
    this.server.on('upgrade', (_request, socket) => socket.destroy())
    this.server.on('tlsClientError', () => {})
  }
  report(request, status, reason) {
    try { this.onExchange?.({ hostname: request.socket.servername ?? null, method: request.method, path: request.url, status, reason }) } catch {}
  }
  forward(request, response) {
    const reject = (status, error, reason = 'rejected') => { this.report(request, status, reason); response.writeHead(status, { 'content-type': 'application/json', connection: 'close' }); response.end(JSON.stringify({ error })); request.resume() }
    const authority = request.headers.host
    const acceptedHosts = [request.socket.servername, `${request.socket.servername}:${this.port}`]
    if (this.closed || !this.routes.has(request.socket.servername) || typeof authority !== 'string' || !acceptedHosts.includes(authority)) return reject(421, 'TLS authority does not match a declared route')
    if (!request.url.startsWith('/') || request.url.startsWith('//')) return reject(400, 'Only origin-form requests are supported')
    const length = request.headers['content-length']
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > this.maxBodyBytes)) return reject(413, 'TLS request exceeds configured limit')
    const target = this.routes.get(request.socket.servername)
    if (target.paths && !target.paths.has('/*') && !target.paths.has(new URL(request.url, 'https://route.invalid').pathname)) return reject(404, 'Request path is outside the admitted route', 'path-not-admitted')
    const upstream = httpRequest({ hostname: target.host, port: target.port, path: request.url, method: request.method, headers: headers(request.headers), agent: false, maxHeaderSize: 16384 })
    this.requests.add(upstream)
    let incoming = 0, outgoing = 0
    const timer = setTimeout(() => { upstream.destroy(); response.destroy() }, this.timeoutMs)
    const finish = () => { clearTimeout(timer); this.requests.delete(upstream) }
    upstream.on('close', finish)
    upstream.on('error', () => { if (!response.headersSent) reject(502, 'Owned upstream unavailable'); else response.destroy() })
    request.on('data', chunk => { incoming += chunk.length; if (incoming > this.maxBodyBytes) { upstream.destroy(); response.destroy() } })
    request.on('aborted', () => upstream.destroy())
    response.on('close', () => { if (!response.writableFinished) upstream.destroy() })
    upstream.on('response', remote => {
      this.report(request, remote.statusCode, 'forwarded')
      response.writeHead(remote.statusCode, headers(remote.headers))
      remote.on('data', chunk => { outgoing += chunk.length; if (outgoing > this.maxResponseBytes) { remote.destroy(); upstream.destroy(); response.destroy() } })
      remote.on('error', () => response.destroy()); remote.pipe(response)
    })
    request.pipe(upstream)
  }
  async start({ host = '127.0.0.1', port = 0 } = {}) {
    if (this.closed || this.server.listening) throw new Error('TLS listener cannot start')
    bounded(port, 0, 65535)
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(port, host, () => { this.server.off('error', reject); resolve() }) })
    this.port = this.server.address().port
    return { host, port: this.port, hostnames: [...this.routes.keys()] }
  }
  async close() {
    if (this.closed) return
    this.closed = true
    const draining = [...this.requests, ...this.sockets].map(resource => {
      const closed = resource.closed ? Promise.resolve() : new Promise(resolve => resource.once('close', resolve))
      resource.destroy(); return closed
    })
    await Promise.all([...draining, new Promise((resolve, reject) => this.server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve()))])
  }
}
