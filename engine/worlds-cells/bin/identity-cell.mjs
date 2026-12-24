#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IdentityAuthority } from '@thewrkr/worlds-boundary/core/identity'

const directory = process.env.WORLDS_STATE_DIRECTORY ?? '/data'
const authority = new IdentityAuthority({ directory, worldId: process.env.WORLDS_WORLD_ID,
  target: process.env.WORLDS_IDENTITY_TARGET, revision: process.env.WORLDS_IDENTITY_REVISION,
  ...(process.env.WORLDS_IDENTITY_ISSUER ? { oidc: { issuer: process.env.WORLDS_IDENTITY_ISSUER,
    allowInsecureHttp: process.env.WORLDS_IDENTITY_ALLOW_HTTP === 'local-emulator' } } : {}),
})
const endpoints = await authority.start({ dataHost: '0.0.0.0', httpPort: Number(process.env.WORLDS_IDENTITY_HTTP_PORT ?? 8081), adminPort: Number(process.env.WORLDS_IDENTITY_ADMIN_PORT ?? 9091) })
writeFileSync(join(directory, 'identity-admin-token'), endpoints.adminToken, { mode: 0o600 })
console.log(JSON.stringify({ event: 'identity.ready', issuer: endpoints.issuer, http: endpoints.http, admin: endpoints.admin }))
let stopping = false
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  if (stopping) return
  stopping = true
  await authority.stop()
  process.exit(0)
})
