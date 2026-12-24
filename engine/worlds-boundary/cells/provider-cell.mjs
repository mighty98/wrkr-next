#!/usr/bin/env node
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProviderWorld } from '@thewrkr/worlds-boundary/provider/provider-contract'
import { verifyProviderPlan } from '@thewrkr/worlds-contracts/provider-contract'
import { createOwnedTlsMaterial, OwnedTlsProxy } from '@thewrkr/worlds-boundary/core/owned-tls'
import { server, listen, closeServer, authorized, secret, body, json } from '@thewrkr/worlds-boundary/core/boundary-store'

export async function startProviderCell({ env = process.env } = {}) {
  if (env.WORLDS_PARENT_WORLD_ID && !['owned-volume','migrated-volume'].includes(env.WORLDS_PROVIDER_RESTORE)) throw new Error('Provider volume restore requires explicit owned-volume scope rebind')
  if (env.WORLDS_PROVIDER_RESTORE === 'migrated-volume' && !env.WORLDS_PARENT_WORLD_ID) throw new Error('Migrated provider startup requires a source world')
  if (env.WORLDS_CHECKPOINT_MIGRATION_DIGEST && (!env.WORLDS_PARENT_WORLD_ID || !/^sha256:[a-f0-9]{64}$/.test(env.WORLDS_CHECKPOINT_MIGRATION_DIGEST))) throw new Error('Invalid provider checkpoint migration context')
  const contract = verifyProviderPlan(JSON.parse(env.WORLDS_PROVIDER_CONTRACT ?? 'null'))
  const hosts = JSON.parse(env.WORLDS_PROVIDER_HOSTS ?? '{}'), bindings = JSON.parse(env.WORLDS_PROVIDER_SECRET_BINDINGS ?? '{}')
  if (!hosts || Array.isArray(hosts) || !bindings || Array.isArray(bindings)) throw new Error('Invalid provider cell maps')
  const ids = contract.providers.map(provider => provider.id)
  if (Object.keys(hosts).length !== ids.length || ids.some(id => typeof hosts[id] !== 'string') || Object.keys(hosts).some(id => !ids.includes(id))) throw new Error('Every selected provider requires exactly one hostname')
  const declaredRefs = new Set()
  const collectResponseRefs = value => { if (value && typeof value === 'object' && !Object.hasOwn(value, '$literal')) { if (Object.hasOwn(value, '$secret')) declaredRefs.add(value.$secret); else Object.values(value).forEach(collectResponseRefs) } }
  for (const provider of contract.providers) for (const operation of provider.operations) {
    for (const auth of operation.auth ? (Array.isArray(operation.auth) ? operation.auth : [operation.auth]) : []) declaredRefs.add(auth.secretRef)
    collectResponseRefs(operation.response)
  }
  const refs = [...declaredRefs]
  if (Object.keys(bindings).length !== refs.length || Object.keys(bindings).some(ref => !refs.includes(ref)) || refs.some(ref => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(bindings[ref]) || typeof env[bindings[ref]] !== 'string' || !env[bindings[ref]].length)) throw new Error('Every provider secret reference requires an explicit nonempty environment binding')
  const runtimeDirectory = env.WORLDS_PROVIDER_RUNTIME_DIRECTORY ?? '/tmp/worlds-provider'
  const publicCaFile = env.WORLDS_PROVIDER_CA_FILE ?? '/ca/provider-ca.pem'
  await mkdir(runtimeDirectory, { recursive: true, mode: 0o700 })
  let world, tls, material, admin
  const tokenPath = join(runtimeDirectory, 'admin-token'), statusPath = join(runtimeDirectory, 'status.json')
  let stopping = false
  const close = async () => {
    if (stopping) return
    stopping = true
    const outcomes = await Promise.allSettled([admin && closeServer(admin), tls?.close(), world?.close()])
    await rm(tokenPath, { force: true }); await rm(statusPath, { force: true })
    if (material) await rm(material.directory, { recursive: true, force: true })
    const failure = outcomes.find(outcome => outcome.status === 'rejected')
    if (failure) throw failure.reason
  }
  try {
    if (env.WORLDS_PROVIDER_RESTORE === 'migrated-volume' && env.WORLDS_CHECKPOINT_MIGRATION_DIGEST) ProviderWorld.validateMigratedVolume({ directory: env.WORLDS_STATE_DIRECTORY ?? '/data', fromWorldId: env.WORLDS_PARENT_WORLD_ID, worldId: env.WORLDS_WORLD_ID, contract, sourceContractDigest: env.WORLDS_PROVIDER_SOURCE_CONTRACT_DIGEST, snapshotDigest: env.WORLDS_PROVIDER_SOURCE_SNAPSHOT_DIGEST })
    else if (env.WORLDS_PARENT_WORLD_ID) ProviderWorld.restoreOwnedVolume({ directory: env.WORLDS_STATE_DIRECTORY ?? '/data', fromWorldId: env.WORLDS_PARENT_WORLD_ID, worldId: env.WORLDS_WORLD_ID, contract })
    world = new ProviderWorld({ directory: env.WORLDS_STATE_DIRECTORY ?? '/data', worldId: env.WORLDS_WORLD_ID, contract, resolveSecret: ref => env[bindings[ref]] })
    const upstreams = await world.start({ host: '127.0.0.1' })
    material = await createOwnedTlsMaterial({ directory: runtimeDirectory, worldId: world.worldId, hostnames: Object.values(hosts), publicCaFile })
    tls = new OwnedTlsProxy({ routes: ids.map(id => ({ hostname: hosts[id], upstream: upstreams[id] })), key: await readFile(material.keyPath), cert: await readFile(material.certPath), maxBodyBytes: contract.maxBodyBytes })
    const data = await tls.start({ host: env.WORLDS_PROVIDER_DATA_HOST ?? '0.0.0.0', port: Number(env.WORLDS_PROVIDER_TLS_PORT ?? 443) })
    const adminToken = secret()
    const status = () => ({ worldId: world.worldId, contractDigest: contract.digest, coverage: world.coverage(), tls: { ...data, caFingerprint: material.caFingerprint, certificateFingerprint: material.certificateFingerprint, publicCaFile }, restoreMode: 'explicit-owned-volume-fresh-ca' })
    admin = server(async (request, response) => {
      if (request.headers.origin || !authorized(request, adminToken)) return json(response, 401, { error: 'Unauthorized' })
      if (request.method === 'GET' && request.url === '/status') return json(response, 200, status())
      if (request.method === 'GET' && request.url === '/observations') return json(response, 200, world.observationReport())
      if (request.method === 'GET' && request.url === '/inspect') return json(response, 200, world.inspect())
      if (request.method === 'POST' && request.url === '/fault') { const input = JSON.parse(await body(request, 16384)); world.setFault(input.operation, { status: input.status, remaining: input.remaining ?? 1 }); return json(response, 200, { configured: true }) }
      if (request.method === 'POST' && request.url === '/quiesce') return json(response, 200, world.quiesce())
      if (request.method === 'POST' && request.url === '/quiesce-coverage') { world.quiesce(); return json(response, 200, { ...world.coverage(), quiescent: true }) }
      if (request.method === 'POST' && request.url === '/resume') { world.resume(); return json(response, 200, { resumed: true }) }
      return json(response, 404, { error: 'Unknown control operation' })
    })
    const administrative = await listen(admin, '127.0.0.1', Number(env.WORLDS_PROVIDER_ADMIN_PORT ?? 9092))
    await writeFile(tokenPath, adminToken, { mode: 0o600 })
    await writeFile(statusPath, JSON.stringify({ ...status(), admin: administrative }), { mode: 0o600 })
    return { world, material, tls, admin: administrative, tokenPath, statusPath, publicCaFile, close }
  } catch (error) { await close(); throw error }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cell = await startProviderCell()
  console.log(JSON.stringify({ event: 'provider.ready', worldId: cell.world.worldId, contractDigest: cell.world.plan.digest, caFingerprint: cell.material.caFingerprint }))
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => cell.close().then(() => process.exit(0), () => process.exit(1)))
}
