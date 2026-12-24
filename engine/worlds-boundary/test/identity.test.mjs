import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IdentityAuthority } from '../src/core/identity.mjs'
const directories = []
after(async () => { for (const directory of directories) await rm(directory, { recursive: true, force: true }) })

const expected = { actor: 'alice', tenant: 'tenant-a', audience: 'app' }
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'worlds-identity-')); let clock = 1700000000000
  const options = { directory, worldId: 'world-a', target: 'sample', revision: 'sha-one', now: () => clock }
  directories.push(directory)
  const authority = new IdentityAuthority(options)
  authority.registerActor({ actor: 'alice', tenant: 'tenant-a', roles: ['member'] })
  authority.registerClient({ clientId: 'app', redirectUris: ['http://127.0.0.1:43210/callback'] })
  t.after(() => authority.stop())
  return { authority, options, advance: milliseconds => { clock += milliseconds } }
}
const challenge = verifier => createHash('sha256').update(verifier).digest('base64url')

test('signed sessions bind world, target, revision, audience, actor, tenant, mode and expiry', async t => {
  const { authority, advance, options } = await fixture(t)
  const token = authority.issue(expected); const claims = authority.verify(token, expected)
  assert.equal(claims.mode, 'first-party-session'); assert.deepEqual(claims.roles, ['member'])
  for (const changed of [{ actor: 'bob' }, { tenant: 'tenant-b' }, { audience: 'other' }, { worldId: 'world-b' }, { target: 'other' }, { revision: 'sha-two' }, { mode: 'protocol-emulator' }]) assert.throws(() => authority.verify(token, { ...expected, ...changed }), /scope/)
  assert.throws(() => authority.verify(token), /expected audience/)
  const other = new IdentityAuthority({ ...options, worldId: 'world-b' }); t.after(() => other.stop())
  assert.throws(() => other.verify(token, expected), /signature/)
  const [header, payload, signature] = token.split('.')
  const key = createPublicKey({ key: authority.jwks().keys[0], format: 'jwk' })
  assert.ok(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, 'base64url')))
  advance(300000); assert.throws(() => authority.verify(token, expected), /Expired/)
})

test('session signing and revocation survive restart with target identity enforced', async t => {
  const { authority, options } = await fixture(t); const token = authority.issue(expected)
  const claims = authority.verify(token, expected); await authority.stop()
  assert.throws(() => new IdentityAuthority({ ...options, revision: 'different' }), /revision mismatch/)
  const recovered = new IdentityAuthority(options); t.after(() => recovered.stop())
  assert.equal(recovered.verify(token, expected).jti, claims.jti)
  recovered.revoke(claims.jti); assert.throws(() => recovered.verify(token, expected), /revoked/)
  await recovered.stop()
  const again = new IdentityAuthority(options); t.after(() => again.stop())
  assert.throws(() => again.verify(token, expected), /revoked/)
})

test('PKCE codes bind registered clients and exact redirects and are single use across restart', async t => {
  const { authority, options } = await fixture(t)
  const verifier = 'a'.repeat(43)
  const ticket = authority.loginTicket({ ...expected, clientId: 'app' })
  const request = { clientId: 'app', redirectUri: 'http://127.0.0.1:43210/callback', codeChallenge: challenge(verifier), codeChallengeMethod: 'S256', loginTicket: ticket, state: 'opaque' }
  assert.throws(() => authority.authorize({ ...request, redirectUri: 'http://127.0.0.1:43210/other' }), /Invalid authorization/)
  const { code, redirect } = authority.authorize(request)
  assert.equal(new URL(redirect).searchParams.get('state'), 'opaque')
  assert.throws(() => authority.authorize(request), /login ticket/)
  const exchange = { code, clientId: 'app', redirectUri: request.redirectUri, codeVerifier: verifier }
  assert.throws(() => authority.exchange({ ...exchange, codeVerifier: 'b'.repeat(43) }), /PKCE/)
  await authority.stop()
  const recovered = new IdentityAuthority(options); t.after(() => recovered.stop())
  const result = recovered.exchange(exchange)
  assert.equal(recovered.verify(result.access_token, { ...expected, mode: 'protocol-emulator' }).sub, 'alice')
  assert.throws(() => recovered.exchange(exchange), /authorization code/)
})

test('OAuth HTTP flow exposes only public protocol endpoints and keeps first-party issuance administrative', async t => {
  const { authority } = await fixture(t); const endpoints = await authority.start()
  assert.equal((await fetch(`${endpoints.http}/session`, { method: 'POST', body: '{}' })).status, 404)
  assert.equal((await fetch(`${endpoints.admin}/session`, { method: 'POST', body: JSON.stringify(expected) })).status, 401)
  const ticketResponse = await fetch(`${endpoints.admin}/login-ticket`, { method: 'POST', headers: { authorization: `Bearer ${endpoints.adminToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...expected, clientId: 'app' }) })
  const { result: ticket } = await ticketResponse.json()
  const verifier = 'a'.repeat(43)
  const query = new URLSearchParams({ client_id: 'app', redirect_uri: 'http://127.0.0.1:43210/callback', code_challenge: challenge(verifier), code_challenge_method: 'S256', login_ticket: ticket, response_type: 'code', state: 'nonce' })
  const authorization = await fetch(`${endpoints.http}/authorize?${query}`, { redirect: 'manual' }); assert.equal(authorization.status, 302)
  const code = new URL(authorization.headers.get('location')).searchParams.get('code')
  const tokenResponse = await fetch(`${endpoints.http}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: 'app', redirect_uri: 'http://127.0.0.1:43210/callback', code_verifier: verifier }) })
  assert.equal(tokenResponse.status, 200); const token = await tokenResponse.json()
  assert.equal(authority.verify(token.access_token, expected).mode, 'protocol-emulator')
  const metadata = await (await fetch(`${endpoints.http}/.well-known/oauth-authorization-server`)).json()
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']); assert.equal(metadata.worlds_fidelity, 'protocol-emulator')
  const jwks = await (await fetch(`${endpoints.http}/jwks`)).json(); assert.equal(jwks.keys[0].d, undefined)
})

test('expired login tickets and authorization codes cannot mint a session', async t => {
  const { authority, advance } = await fixture(t); const verifier = 'a'.repeat(43)
  const request = { clientId: 'app', redirectUri: 'http://127.0.0.1:43210/callback', codeChallenge: challenge(verifier), codeChallengeMethod: 'S256' }
  const ticket = authority.loginTicket({ ...expected, clientId: 'app' }); advance(60000)
  assert.throws(() => authority.authorize({ ...request, loginTicket: ticket }), /login ticket/)
  const { code } = authority.authorize({ ...request, loginTicket: authority.loginTicket({ ...expected, clientId: 'app' }) })
  advance(60000); assert.throws(() => authority.exchange({ code, clientId: 'app', redirectUri: request.redirectUri, codeVerifier: verifier }), /authorization code/)
})
