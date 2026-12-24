import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IdentityAuthority } from '../src/core/identity.mjs'
const directories = []
after(async () => { for (const directory of directories) await rm(directory, { recursive: true, force: true }) })

function relyingPartyVerify(token, jwks, expected) {
  const [headerPart, bodyPart, signature] = token.split('.')
  const header = JSON.parse(Buffer.from(headerPart, 'base64url')), claims = JSON.parse(Buffer.from(bodyPart, 'base64url'))
  assert.equal(header.alg, 'RS256')
  const jwk = jwks.keys.find(key => key.kid === header.kid); assert.ok(jwk)
  assert.ok(verify('RSA-SHA256', Buffer.from(`${headerPart}.${bodyPart}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url')))
  assert.equal(claims.iss, expected.issuer); assert.equal(claims.aud, expected.clientId); assert.equal(claims.nonce, expected.nonce)
  assert.equal(claims.tenant, expected.tenant); assert.equal(claims.world, expected.world); assert.equal(claims.token_use, 'id')
  assert.ok(claims.exp > expected.now); assert.ok(claims.iat <= expected.now)
  return claims
}

test('opt-in OIDC: real relying-party callback verifies discovery, JWKS, nonce, scope and userinfo', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worlds-oidc-')); directories.push(directory)
  let now = 1700000000000
  const authority = new IdentityAuthority({ directory, worldId: 'oidc-world', target: 'sample', revision: 'sha-one', now: () => now,
    oidc: { issuer: 'http://127.0.0.1:0', allowInsecureHttp: true } })
  const endpoints = await authority.start(); t.after(() => authority.stop())
  let callback
  const rp = createServer((request, response) => { callback = new URL(request.url, 'http://localhost'); response.end('login callback received') })
  rp.listen(0, '127.0.0.1'); await once(rp, 'listening'); t.after(() => new Promise(resolve => rp.close(resolve)))
  const redirectUri = `http://127.0.0.1:${rp.address().port}/callback`
  authority.registerActor({ actor: 'alice', tenant: 'tenant-a' })
  authority.registerActor({ actor: 'alice', tenant: 'tenant-b' })
  authority.registerClient({ clientId: 'rp', audience: 'api', redirectUris: [redirectUri] })
  const metadata = await (await fetch(`${endpoints.http}/.well-known/openid-configuration`)).json()
  assert.equal(metadata.issuer, endpoints.issuer); assert.deepEqual(metadata.scopes_supported, ['openid'])
  assert.deepEqual(metadata.id_token_signing_alg_values_supported, ['RS256'])
  const ticket = authority.loginTicket({ actor: 'alice', tenant: 'tenant-a', clientId: 'rp' })
  const verifier = 'a'.repeat(43), nonce = 'rp-owned-nonce'
  const query = new URLSearchParams({ response_type: 'code', client_id: 'rp', redirect_uri: redirectUri, scope: 'openid', nonce,
    state: 'rp-owned-state', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', login_ticket: ticket })
  const authorize = await fetch(`${metadata.authorization_endpoint}?${query}`)
  assert.equal(authorize.status, 200); assert.equal(callback.searchParams.get('state'), 'rp-owned-state')
  const exchange = new URLSearchParams({ grant_type: 'authorization_code', code: callback.searchParams.get('code'), client_id: 'rp', redirect_uri: redirectUri, code_verifier: verifier })
  const response = await fetch(metadata.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: exchange })
  assert.equal(response.status, 200); const tokens = await response.json(); assert.equal(tokens.scope, 'openid')
  const jwks = await (await fetch(metadata.jwks_uri)).json()
  const expected = { issuer: metadata.issuer, clientId: 'rp', nonce, tenant: 'tenant-a', world: 'oidc-world', now: now / 1000 }
  const claims = relyingPartyVerify(tokens.id_token, jwks, expected)
  assert.equal(claims.at_hash, createHash('sha256').update(tokens.access_token).digest().subarray(0, 16).toString('base64url'))
  assert.throws(() => relyingPartyVerify(tokens.id_token, jwks, { ...expected, nonce: 'other' }))
  assert.throws(() => relyingPartyVerify(tokens.id_token, jwks, { ...expected, tenant: 'tenant-b' }))
  assert.throws(() => relyingPartyVerify(tokens.id_token, jwks, { ...expected, clientId: 'other' }))
  const userinfo = await (await fetch(metadata.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } })).json()
  assert.equal(userinfo.sub, claims.sub); assert.equal(userinfo.tenant, 'tenant-a')
  assert.notEqual(userinfo.sub, authority.subject('alice', 'tenant-b'))
  assert.equal((await fetch(metadata.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.id_token}` } })).status, 401)
  assert.throws(() => authority.verify(tokens.id_token, { actor: 'alice', tenant: 'tenant-a', audience: 'rp' }), /Token use/)
  assert.throws(() => authority.verifyIdToken(tokens.id_token, { actor: 'alice', tenant: 'tenant-b', audience: 'rp', nonce }), /scope/)
  const replay = await fetch(metadata.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: exchange })
  assert.equal(replay.status, 400); assert.equal((await replay.json()).error, 'invalid_grant')
  now += 300000
  assert.throws(() => relyingPartyVerify(tokens.id_token, jwks, { ...expected, now: now / 1000 }))
  assert.equal((await fetch(metadata.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } })).status, 401)
})

test('OIDC is opt-in, HTTP requires explicit local policy, and nonce is required for openid', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'worlds-oidc-policy-')); directories.push(directory)
  const options = { directory, worldId: 'policy', target: 'sample', revision: 'sha' }
  assert.throws(() => new IdentityAuthority({ ...options, oidc: { issuer: 'http://identity.invalid' } }), /HTTP requires/)
  const authority = new IdentityAuthority({ ...options, oidc: { issuer: 'https://identity.pw.invalid' } }); t.after(() => authority.stop())
  authority.registerActor({ actor: 'alice', tenant: 'tenant' }); authority.registerClient({ clientId: 'rp', redirectUris: ['https://rp.pw.invalid/callback'] })
  const request = { clientId: 'rp', redirectUri: 'https://rp.pw.invalid/callback', scope: 'openid', loginTicket: authority.loginTicket({ actor: 'alice', tenant: 'tenant', clientId: 'rp' }), codeChallenge: 'a'.repeat(43), codeChallengeMethod: 'S256' }
  assert.throws(() => authority.authorize(request), /nonce/)
  await authority.stop()
  assert.throws(() => new IdentityAuthority({ ...options, oidc: { issuer: 'https://different.pw.invalid' } }), /configuration mismatch/)
})
