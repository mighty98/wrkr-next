import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, cp, rm, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { compileProviderContract } from '@thewrkr/worlds-contracts/provider-contract'
import { ProviderWorld } from '../src/provider/provider-contract.mjs'

test('explicit copied-volume provider fork inherits entity state but clears proof coverage and isolates future writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'worlds-provider-fork-')), sourceDirectory = join(directory, 'source'), copiedDirectory = join(directory, 'copy')
  const contract = compileProviderContract({ apiVersion: 'worlds.dev/v1alpha1', kind: 'ProviderContract', metadata: { name: 'fork' }, entities: [{ id: 'users' }], providers: [{ id: 'directory', operations: [
    { id: 'get', method: 'GET', path: '/users/:id', response: { status: 200, body: { $lookup: { entity: 'users', key: { $ref: '/params/id' } } } } },
    { id: 'put', method: 'POST', path: '/users/:id', effects: [{ op: 'merge', entity: 'users', key: { $ref: '/params/id' }, value: { $ref: '/body' } }], response: { status: 200, body: { ok: true } } },
  ] }], claims: [{ id: 'update', requiresOperations: ['directory.get', 'directory.put'] }], seed: { users: { one: { name: 'Seed' } } } })
  let source, fork
  try {
    source = new ProviderWorld({ directory: sourceDirectory, worldId: 'source-world', contract })
    const endpoints = await source.start()
    assert.equal((await fetch(`${endpoints.directory}/users/one`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Checkpoint value' }) })).status, 200)
    assert.equal((await fetch(`${endpoints.directory}/users/one`)).status, 200)
    assert.equal(source.coverage().complete, true)
    await fetch(`${endpoints.directory}/unmodeled`)
    source.setFault('directory.put', { status: 503, remaining: 1 }); source.quiesce()
    const checkpointState = source.inspect(); await source.close(); source = null
    await cp(sourceDirectory, copiedDirectory, { recursive: true })
    const changed = structuredClone(contract); changed.seed.users.one.name = 'Different seed'
    assert.throws(() => ProviderWorld.restoreOwnedVolume({ directory: copiedDirectory, fromWorldId: 'source-world', worldId: 'fork-world', contract: changed }), /identity or semantics mismatch/)
    assert.throws(() => ProviderWorld.restoreOwnedVolume({ directory: copiedDirectory, fromWorldId: 'source-world', worldId: 'source-world', contract }), /Distinct/)
    const receipt = ProviderWorld.restoreOwnedVolume({ directory: copiedDirectory, fromWorldId: 'source-world', worldId: 'fork-world', contract })
    assert.equal(receipt.restored, true)
    assert.equal(ProviderWorld.restoreOwnedVolume({ directory: copiedDirectory, fromWorldId: 'source-world', worldId: 'fork-world', contract }).alreadyRestored, true)
    assert.equal((await readdir(copiedDirectory)).filter(name => name.endsWith('.json')).length, 1)
    fork = new ProviderWorld({ directory: copiedDirectory, worldId: 'fork-world', contract })
    assert.deepEqual(fork.inspect().entities, checkpointState.entities); assert.deepEqual(fork.inspect().faults, checkpointState.faults)
    assert.deepEqual(fork.inspect().observations, []); assert.equal(fork.inspect().quiescent, false)
    assert.equal(fork.coverage().complete, false); assert.equal(fork.coverage().unknownCount, 0)
    assert.equal(fork.inspect().restoredFrom.worldId, 'source-world'); assert.match(fork.inspect().restoredFrom.observationDigest, /^sha256:/)
    const forkEndpoints = await fork.start()
    const update = () => fetch(`${forkEndpoints.directory}/users/one`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Fork value' }) })
    assert.equal((await update()).status, 503); assert.equal((await update()).status, 200)
    source = new ProviderWorld({ directory: sourceDirectory, worldId: 'source-world', contract })
    assert.equal(source.inspect().entities.users.one.name, 'Checkpoint value'); assert.equal(source.coverage().unknownCount, 1)
    assert.equal(fork.inspect().entities.users.one.name, 'Fork value')
  } finally { await Promise.all([source?.close(), fork?.close()]); await rm(directory, { recursive: true, force: true }) }
})
