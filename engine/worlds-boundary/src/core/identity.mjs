import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { DurableWorldStore, secret, authorized, json, body, server, listen, closeServer, integer } from '@thewrkr/worlds-boundary/core/boundary-store'

const hash = value => createHash('sha256').update(value).digest('base64url')
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
const required = (value, name) => { if (typeof value !== 'string' || !value.trim() || value.length > 1024) throw new Error(`${name} is required`); return value }

/** OAuth authorization-code/PKCE and first-party session test authority; not full OIDC. */
export class IdentityAuthority {
  constructor({ directory, worldId, target, revision, now = () => Date.now(), maxRecords = 10000, maxStateBytes = 8388608, oidc }) {
    required(target, 'target'); required(revision, 'revision'); integer(maxRecords, 'maxRecords', 100000)
    if (oidc) {
      const url = new URL(oidc.issuer)
      if ((url.protocol !== 'https:' && !(oidc.allowInsecureHttp === true && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('OIDC issuer must be an origin URL; HTTP requires explicit local emulator opt-in')
      oidc = { issuer: url.origin, allowInsecureHttp: oidc.allowInsecureHttp === true }
    }
    this.oidc = oidc
    this.store = new DurableWorldStore({ directory, worldId, kind: 'identity', maxBytes:maxStateBytes, initial: { target, revision, oidc: oidc ?? null, clients: {}, actors: {}, tickets: {}, codes: {}, revoked: [], audit: [] } })
    this.worldId = worldId; this.target = target; this.revision = revision; this.now = now; this.maxRecords = maxRecords; this.adminToken = secret()
    if (this.store.state.target !== target || this.store.state.revision !== revision) { this.store.close(); throw new Error('Identity target/revision mismatch') }
    if (JSON.stringify(this.store.state.oidc ?? null) !== JSON.stringify(oidc ?? null)) { this.store.close(); throw new Error('Persisted OIDC issuer configuration mismatch') }
    if (!this.store.state.privateKey) {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
      this.store.state.privateKey = privateKey.export({ type: 'pkcs8', format: 'pem' }); this.store.save()
    }
    // Every public identity operation mutates the in-memory document before
    // asking DurableWorldStore to publish it.  Restore the last published
    // snapshot if that publication is refused, so a caller cannot observe a
    // token, code, or actor that durable state rejected.
    const save = this.store.save.bind(this.store); let committed = structuredClone(this.store.state)
    this.store.save = () => { try { save(); committed = structuredClone(this.store.state) } catch (error) { this.store.state = structuredClone(committed); throw error } }
    this.key = createPrivateKey(this.store.state.privateKey); this.publicKey = createPublicKey(this.key)
    this.kid = hash(this.publicKey.export({ type: 'spki', format: 'der' }))
    this.issuer = oidc?.issuer ?? `urn:worlds:identity:${encode({ worldId, target, revision })}`
  }
  get state() { return this.store.state }
  seconds() { return Math.floor(this.now() / 1000) }
  record(event) {
    this.state.audit.push({ event, at: this.seconds() })
    if (this.state.audit.length > this.maxRecords) this.state.audit.shift()
  }
  prune() {
    for (const collection of [this.state.tickets, this.state.codes]) for (const [key, value] of Object.entries(collection)) if (value.expires <= this.seconds()) delete collection[key]
  }
  registerActor({ actor, tenant, roles = [] }) {
    required(actor, 'actor'); required(tenant, 'tenant')
    if (!Array.isArray(roles) || roles.some(role => typeof role !== 'string')) throw new Error('roles must be strings')
    const key = JSON.stringify([tenant, actor])
    if (!Object.hasOwn(this.state.actors, key) && Object.keys(this.state.actors).length >= this.maxRecords) throw new Error('Actor limit reached')
    this.state.actors[key] = { actor, tenant, roles: structuredClone(roles) }; this.record('actor.register'); this.store.save()
  }
  registerClient({ clientId, redirectUris, audience = clientId }) {
    required(clientId, 'clientId'); required(audience, 'audience')
    if (!Array.isArray(redirectUris) || !redirectUris.length || redirectUris.length > 20) throw new Error('Exact redirectUris required')
    for (const value of redirectUris) {
      const url = new URL(value)
      if (!['https:', 'http:'].includes(url.protocol) || (url.protocol === 'http:' && url.hostname !== '127.0.0.1') || url.username || url.password || url.hash) throw new Error('Redirect must use HTTPS or loopback HTTP with no credentials or fragment')
    }
    const key = hash(clientId)
    if (!Object.hasOwn(this.state.clients, key) && Object.keys(this.state.clients).length >= this.maxRecords) throw new Error('Client limit reached')
    this.state.clients[key] = { clientId, redirectUris: [...redirectUris], audience }; this.record('client.register'); this.store.save()
  }
  actor(actor, tenant) {
    const record = this.state.actors[JSON.stringify([tenant, actor])]
    if (!record) throw new Error('Unknown actor/tenant')
    return record
  }
  loginTicket({ actor, tenant, clientId }) {
    this.actor(actor, tenant); this.client(clientId); this.prune()
    if (Object.keys(this.state.tickets).length >= this.maxRecords) throw new Error('Ticket limit reached')
    const ticket = secret(); this.state.tickets[hash(ticket)] = { actor, tenant, clientId, authTime: this.seconds(), expires: this.seconds() + 60 }
    this.record('ticket.issue'); this.store.save(); return ticket
  }
  client(clientId) {
    const client = this.state.clients[hash(required(clientId, 'clientId'))]
    if (!client) throw new Error('Unknown client')
    return client
  }
  authorize({ clientId, redirectUri, codeChallenge, codeChallengeMethod, loginTicket, state, responseType = 'code', scope, nonce }) {
    const client = this.client(clientId)
    if (responseType !== 'code' || !client.redirectUris.includes(redirectUri)) throw new Error('Invalid authorization request')
    if (codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge ?? '')) throw new Error('S256 PKCE challenge required')
    const scopes = scope ? String(scope).split(/ +/).filter(Boolean) : []
    if (scopes.length && (!this.oidc || scopes.some(value => value !== 'openid'))) throw new Error('Unsupported identity scope')
    if (scopes.includes('openid')) required(nonce, 'OIDC nonce')
    this.prune(); const ticketKey = hash(required(loginTicket, 'loginTicket')); const ticket = this.state.tickets[ticketKey]
    if (!ticket || ticket.clientId !== clientId || ticket.expires <= this.seconds()) throw new Error('Invalid login ticket')
    if (Object.keys(this.state.codes).length >= this.maxRecords) throw new Error('Authorization code limit reached')
    const code = secret()
    this.state.codes[hash(code)] = { actor: ticket.actor, tenant: ticket.tenant, clientId, redirectUri, codeChallenge, scope: scopes.join(' '), nonce: scopes.includes('openid') ? nonce : undefined, authTime: ticket.authTime, expires: this.seconds() + 60 }
    delete this.state.tickets[ticketKey]; this.record('code.issue'); this.store.save()
    const redirect = new URL(redirectUri); redirect.searchParams.set('code', code)
    if (state !== undefined) redirect.searchParams.set('state', state)
    return { code, redirect: redirect.href }
  }
  exchange({ code, clientId, redirectUri, codeVerifier, grantType = 'authorization_code' }) {
    if (grantType !== 'authorization_code') throw new Error('Unsupported grant_type')
    const client = this.client(clientId); const key = hash(required(code, 'code')); const grant = this.state.codes[key]
    if (!grant || grant.expires <= this.seconds() || grant.clientId !== clientId || grant.redirectUri !== redirectUri || !client.redirectUris.includes(redirectUri)) throw new Error('Invalid authorization code')
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier ?? '') || hash(codeVerifier) !== grant.codeChallenge) throw new Error('Invalid PKCE verifier')
    delete this.state.codes[key]; this.record('code.consume'); this.store.save()
    const token = this.issue({ actor: grant.actor, tenant: grant.tenant, audience: client.audience, mode: 'protocol-emulator', scope: grant.scope, clientId })
    return { access_token: token, token_type: 'Bearer', expires_in: 300, ...(grant.scope ? { scope: grant.scope } : {}), ...(grant.scope?.split(' ').includes('openid') ? { id_token: this.idToken(grant, client, token) } : {}) }
  }
  issue({ actor, tenant, audience, ttlSeconds = 300, mode = 'first-party-session', scope, clientId }) {
    const record = this.actor(actor, tenant); required(audience, 'audience'); integer(ttlSeconds, 'ttlSeconds', 3600)
    if (ttlSeconds < 1 || !['first-party-session', 'protocol-emulator'].includes(mode)) throw new Error('Invalid token lifetime/mode')
    const claims = { iss: this.issuer, sub: scope?.split(' ').includes('openid') ? this.subject(actor, tenant) : actor, actor, token_use: 'access', ...(scope ? { scope, client_id: clientId } : {}), aud: audience, world: this.worldId, tenant, target: this.target, revision: this.revision, mode,
      roles: record.roles, iat: this.seconds(), nbf: this.seconds(), exp: this.seconds() + ttlSeconds, jti: secret() }
    const token = this.signClaims(claims)
    this.record(`token.issue.${mode}`); this.store.save(); return token
  }
  verify(token, { audience, actor, tenant, mode, tokenUse = 'access', worldId = this.worldId, target = this.target, revision = this.revision } = {}) {
    required(audience, 'expected audience'); required(actor, 'expected actor'); required(tenant, 'expected tenant')
    if (typeof token !== 'string' || token.length > 16384) throw new Error('Invalid token')
    const parts = token.split('.'); if (parts.length !== 3) throw new Error('Invalid token')
    const [headerPart, claimsPart, signature] = parts
    let header, claims
    try { header = JSON.parse(Buffer.from(headerPart, 'base64url')); claims = JSON.parse(Buffer.from(claimsPart, 'base64url')) } catch { throw new Error('Invalid token') }
    if (header.alg !== 'RS256' || header.typ !== 'JWT' || header.kid !== this.kid || !verify('RSA-SHA256', Buffer.from(`${headerPart}.${claimsPart}`), this.publicKey, Buffer.from(signature, 'base64url'))) throw new Error('Invalid token signature')
    if (claims.iss !== this.issuer || claims.world !== this.worldId || claims.world !== worldId || claims.target !== this.target || claims.target !== target || claims.revision !== this.revision || claims.revision !== revision || (claims.actor ?? claims.sub) !== actor || claims.tenant !== tenant || claims.aud !== audience || (mode && claims.mode !== mode)) throw new Error('Token scope mismatch')
    if (claims.token_use !== tokenUse) throw new Error('Token use mismatch')
    if (!Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.nbf) || claims.exp <= this.seconds() || claims.nbf > this.seconds() || this.state.revoked.includes(claims.jti)) throw new Error('Expired, premature, or revoked token')
    return structuredClone(claims)
  }
  subject(actor, tenant) { return hash(JSON.stringify([this.worldId, this.target, this.revision, tenant, actor])) }
  signClaims(claims) {
    if (this.oidc && new URL(this.issuer).port === '0') throw new Error('Start the authority before issuing local OIDC tokens')
    const input = `${encode({ alg: 'RS256', typ: 'JWT', kid: this.kid })}.${encode(claims)}`
    return `${input}.${sign('RSA-SHA256', Buffer.from(input), this.key).toString('base64url')}`
  }
  idToken(grant, client, accessToken) {
    if (!this.oidc) throw new Error('OIDC is not enabled')
    return this.signClaims({ iss: this.issuer, sub: this.subject(grant.actor, grant.tenant), aud: client.clientId,
      actor: grant.actor, tenant: grant.tenant, world: this.worldId, target: this.target, revision: this.revision,
      token_use: 'id', mode: 'protocol-emulator', nonce: grant.nonce, auth_time: grant.authTime,
      iat: this.seconds(), nbf: this.seconds(), exp: this.seconds() + 300, jti: secret(),
      at_hash: createHash('sha256').update(accessToken).digest().subarray(0, 16).toString('base64url') })
  }
  verifyIdToken(token, expected) {
    required(expected?.nonce, 'expected nonce')
    const claims = this.verify(token, { ...expected, tokenUse: 'id', mode: 'protocol-emulator' })
    if (claims.nonce !== expected.nonce) throw new Error('ID token nonce mismatch')
    return claims
  }
  userInfo(token) {
    if (!this.oidc || typeof token !== 'string' || token.length > 16384) throw new Error('OIDC access token required')
    let untrusted
    try { untrusted = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')) } catch { throw new Error('Invalid access token') }
    const client = this.client(untrusted.client_id)
    const claims = this.verify(token, { audience: client.audience, actor: untrusted.actor, tenant: untrusted.tenant, mode: 'protocol-emulator' })
    if (!claims.scope?.split(' ').includes('openid')) throw new Error('openid access scope required')
    return { sub: claims.sub, actor: claims.actor, tenant: claims.tenant, world: claims.world }
  }
  discovery() {
    if (!this.oidc) throw new Error('OIDC is not enabled')
    return { issuer: this.issuer, authorization_endpoint: `${this.issuer}/authorize`, token_endpoint: `${this.issuer}/token`,
      userinfo_endpoint: `${this.issuer}/userinfo`, jwks_uri: `${this.issuer}/jwks`, response_types_supported: ['code'],
      response_modes_supported: ['query'], grant_types_supported: ['authorization_code'], scopes_supported: ['openid'],
      subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'], claims_supported: ['iss', 'sub', 'aud', 'exp', 'iat', 'nonce', 'auth_time', 'at_hash', 'actor', 'tenant', 'world'],
      worlds_fidelity: 'protocol-emulator', worlds_authentication: 'control-issued synthetic login ticket' }
  }
  revoke(jti) {
    required(jti, 'jti'); if (this.state.revoked.length >= this.maxRecords) throw new Error('Revocation limit reached')
    this.state.revoked.push(jti); this.record('token.revoke'); this.store.save()
  }
  jwks() { return { keys: [{ ...this.publicKey.export({ format: 'jwk' }), kid: this.kid, alg: 'RS256', use: 'sig' }] } }
  async start({ dataHost = '127.0.0.1', httpPort = 0, adminPort = 0 } = {}) {
    if (!['127.0.0.1', '0.0.0.0'].includes(dataHost)) throw new Error('Unsupported identity bind host')
    integer(httpPort, 'httpPort', 65535); integer(adminPort, 'adminPort', 65535)
    if (this.http) throw new Error('Identity already started')
    this.http = server(async (request, response) => {
      const url = new URL(request.url, 'http://localhost')
      if (request.method === 'GET' && url.pathname === '/.well-known/openid-configuration' && this.oidc) return json(response, 200, this.discovery())
      if (['GET', 'POST'].includes(request.method) && url.pathname === '/userinfo' && this.oidc) {
        const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
        try { return json(response, 200, this.userInfo(token)) }
        catch { response.setHeader('www-authenticate', 'Bearer error="invalid_token"'); return json(response, 401, { error: 'invalid_token' }) }
      }
      if (request.method === 'GET' && url.pathname === '/jwks') return json(response, 200, this.jwks())
      if (request.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') return json(response, 200, {
        issuer: this.issuer, authorization_endpoint: `${this.endpoints.http}/authorize`, token_endpoint: `${this.endpoints.http}/token`, jwks_uri: `${this.endpoints.http}/jwks`,
        response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        worlds_fidelity: 'protocol-emulator', worlds_limitations: [this.oidc ? 'Local OIDC code-flow subset; no consent UI, password authentication, refresh grant, or real-provider assurance' : 'No OIDC ID token, consent UI, password authentication, refresh grant, or real-provider assurance'],
      })
      if (request.method === 'GET' && url.pathname === '/authorize') {
        const params = url.searchParams
        if ([...new Set(params.keys())].some(key => params.getAll(key).length !== 1) || (params.has('response_mode') && params.get('response_mode') !== 'query')) return json(response, 400, { error: 'invalid_request' })
        const result = this.authorize({ clientId: params.get('client_id'), redirectUri: params.get('redirect_uri'), codeChallenge: params.get('code_challenge'), codeChallengeMethod: params.get('code_challenge_method'), loginTicket: params.get('login_ticket'), state: params.get('state') ?? undefined, responseType: params.get('response_type'), scope: params.get('scope'), nonce: params.get('nonce') })
        response.writeHead(302, { location: result.redirect, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); return response.end()
      }
      if (request.method === 'POST' && url.pathname === '/token') {
        if (!(request.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) return json(response, 415, { error: 'unsupported_media_type' })
        const params = new URLSearchParams(await body(request, 16384))
        if ([...new Set(params.keys())].some(key => params.getAll(key).length !== 1)) return json(response, 400, { error: 'invalid_request' })
        try { return json(response, 200, this.exchange({ code: params.get('code'), clientId: params.get('client_id'), redirectUri: params.get('redirect_uri'), codeVerifier: params.get('code_verifier'), grantType: params.get('grant_type') })) }
        catch (error) { return json(response, 400, { error: params.get('grant_type') !== 'authorization_code' ? 'unsupported_grant_type' : 'invalid_grant', error_description: error.message }) }
      }
      return json(response, 404, { error: 'Unknown identity data endpoint' })
    })
    this.admin = server(async (request, response) => {
      if (!authorized(request, this.adminToken)) return json(response, 401, { error: 'Unauthorized' })
      if (request.method !== 'POST') return json(response, 404, { error: 'Unknown identity control endpoint' })
      const path = new URL(request.url, 'http://localhost').pathname; const input = JSON.parse(await body(request, 16384))
      const methods = { '/actor': () => this.registerActor(input), '/client': () => this.registerClient(input), '/login-ticket': () => this.loginTicket(input), '/session': () => this.issue({ ...input, mode: 'first-party-session' }), '/verify': () => this.verify(input.token, input.expected), '/revoke': () => this.revoke(input.jti) }
      if (!Object.hasOwn(methods, path)) return json(response, 404, { error: 'Unknown identity control endpoint' })
      return json(response, 200, { result: methods[path]() ?? null })
    })
    try {
      this.endpoints = { http: await listen(this.http, dataHost, httpPort), admin: await listen(this.admin, '127.0.0.1', adminPort), adminToken: this.adminToken }
      if (this.oidc && new URL(this.issuer).port === '0') {
        const issuer = new URL(this.issuer)
        if (!this.oidc.allowInsecureHttp || issuer.hostname !== '127.0.0.1' || dataHost !== '127.0.0.1') throw new Error('Automatic issuer port is supported only for explicit loopback tests')
        issuer.port = String(this.http.address().port); this.issuer = issuer.origin
      }
      return { ...structuredClone(this.endpoints), issuer: this.issuer }
    }
    catch (error) { await this.stop(); throw error }
  }
  async stop() { await Promise.all([closeServer(this.http), closeServer(this.admin)]); this.http = undefined; this.admin = undefined; this.store.close() }
}
