#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BoundaryLab } from '@thewrkr/worlds-boundary/core/boundary'

const directory = process.env.WORLDS_STATE_DIRECTORY ?? '/data'
const worldId = process.env.WORLDS_WORLD_ID
if (!worldId) throw new Error('WORLDS_WORLD_ID is required')
if (process.env.WORLDS_BOUNDARY_RESTORE === 'owned-volume' && process.env.WORLDS_PARENT_WORLD_ID) {
  BoundaryLab.restoreOwnedVolume({ directory, fromWorldId: process.env.WORLDS_PARENT_WORLD_ID, worldId })
}
const lab = new BoundaryLab({ directory, worldId, callbackHosts: process.env.WORLDS_CALLBACK_HOSTS?.split(',') ?? ['127.0.0.1'] })
const endpoints = await lab.start({ dataHost: '0.0.0.0', httpPort: Number(process.env.WORLDS_HTTP_PORT ?? 8080), smtpPort: Number(process.env.WORLDS_SMTP_PORT ?? 2525), adminPort: Number(process.env.WORLDS_ADMIN_PORT ?? 9090) })
writeFileSync(join(directory, 'admin-token'), endpoints.adminToken, { mode: 0o600 })
console.log(JSON.stringify({ event: 'boundary.ready', worldId, http: endpoints.http, smtp: endpoints.smtp, admin: endpoints.admin }))
let stopping = false
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, async () => {
  if (stopping) return
  stopping = true
  await lab.stop()
  process.exit(0)
})
