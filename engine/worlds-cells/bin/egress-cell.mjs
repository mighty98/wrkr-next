#!/usr/bin/env node
import { EgressProxy } from '@thewrkr/worlds-boundary/core/egress'
const allowlist = JSON.parse(process.env.WORLDS_EGRESS_ALLOWLIST ?? 'null')
const proxy = new EgressProxy({ allowlist, proxyToken: process.env.WORLDS_EGRESS_TOKEN,
  maxTunnelBytes: Number(process.env.WORLDS_EGRESS_MAX_BYTES ?? 67108864),
  maxTotalBytes: Number(process.env.WORLDS_EGRESS_TOTAL_BYTES ?? process.env.WORLDS_EGRESS_MAX_BYTES ?? 67108864),
  onEvent: event => console.log(JSON.stringify(event)),
})
const endpoint = await proxy.start({ host: '0.0.0.0', port: Number(process.env.WORLDS_EGRESS_PORT ?? 3128) })
console.log(JSON.stringify({ event: 'egress.ready', port: endpoint.port, destinations: allowlist }))
let stopping = false
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { if (stopping) return; stopping = true; await proxy.stop(); process.exit(0) })
