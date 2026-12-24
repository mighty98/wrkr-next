#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TelemetryReceiver } from '@thewrkr/worlds-core/telemetry/telemetry'

// Config contains graph identity and endpoint maps only. Tokens use private files.
const config = JSON.parse(readFileSync(process.env.WORLDS_TELEMETRY_CONFIG_FILE ?? '/config/telemetry.json', 'utf8'))
const directory = process.env.WORLDS_STATE_DIRECTORY ?? '/data'
const receiver = new TelemetryReceiver({ ...config, directory, worldId: process.env.WORLDS_WORLD_ID,
  ...(process.env.WORLDS_TELEMETRY_DATA_TOKEN_FILE ? { dataToken: readFileSync(process.env.WORLDS_TELEMETRY_DATA_TOKEN_FILE, 'utf8').trim() } : {}) })
const endpoints = await receiver.start({ dataHost: '0.0.0.0', httpPort: Number(process.env.WORLDS_TELEMETRY_HTTP_PORT ?? 4318), adminPort: Number(process.env.WORLDS_TELEMETRY_ADMIN_PORT ?? 9092) })
writeFileSync(join(directory, 'telemetry-admin-token'), endpoints.adminToken, { mode: 0o600 })
writeFileSync(join(directory, 'telemetry-data-token'), endpoints.dataToken, { mode: 0o600 })
console.log(JSON.stringify({ event: 'telemetry.ready', http: endpoints.http, admin: endpoints.admin }))
let stopping = false
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { if (stopping) return; stopping = true; await receiver.stop(); process.exit(0) })
