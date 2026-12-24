import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { WorldRuntime } from '../src/core/runtime.mjs'
import { LeaseScheduler } from '../src/core/scheduler.mjs'
import { compileWorkloadPack } from '../src/core/workload.mjs'

const image = 'sha256:' + 'a'.repeat(64)
const plan = compileWorkloadPack({ apiVersion: 'worlds.dev/v1alpha1', kind: 'WorkloadPack', metadata: { name: 'engine-scope' }, revisions: { baseline: 'a', candidate: 'a' }, components: [{ id: 'app', image, provides: ['app'], resources: { memoryMb: 128, cpus: 0.5, pids: 64 } }], claims: [{ id: 'works', requiresCapabilities: ['app'] }] })
class Engine {
  constructor(id) { this.id = id; this.resources = new Map(); this.operations = [] }
  capabilities() { return { isolationClasses: ['trusted-product'], features: ['oci'], egress: 'deny-only' } }
  async identity() { if (this.identityError) throw new Error(this.identityError); return { kind: 'test-engine', id: this.id } }
  async resolve() { this.operations.push('resolve'); return image }
  async network(id) { this.beforeAllocation?.(); this.operations.push('network'); this.resources.set(id, { containers: [], networks: ['network'], volumes: [] }) }
  async create(id, component) { const cell = `${id}-${component.id}`; this.resources.get(id).containers.push(cell); return cell }
  async start() {}
  async inspect() { return { State: { Running: true } } }
  async endpoints() { return {} }
  async exec() { this.operations.push('exec'); return { exitCode: 0, stdout: 'ok', stderr: '' } }
  async inventory(id) { this.operations.push('inventory'); return structuredClone(this.resources.get(id) ?? { containers: [], networks: [], volumes: [] }) }
  async destroy(id) { this.operations.push('destroy'); this.resources.delete(id); return { verified: true, residue: { containers: [], networks: [], volumes: [] } } }
}
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pw-engine-scope-'))
  const scheduler = new LeaseScheduler({ directory: join(directory, 'scheduler'), capacity: { cpu: 2, memoryMb: 512 }, autoTickMs: 0 })
  t.after(() => { scheduler.close(); rmSync(directory, { recursive: true, force: true }) })
  return { directory: join(directory, 'runtime'), scheduler }
}

test('engine ownership is persisted before allocation and wrong engines cannot operate or release reservations', async t => {
  const options = fixture(t), a = new Engine('a'), b = new Engine('b')
  const runtime = new WorldRuntime({ ...options, backend: a })
  a.beforeAllocation = () => {
    assert.deepEqual(JSON.parse(readFileSync(join(options.directory, 'worlds.json'))).backendIdentity, { kind: 'test-engine', id: 'a' })
    assert.equal(options.scheduler.usage().leases, 1)
  }
  const world = await runtime.create(plan), wrong = new WorldRuntime({ ...options, backend: b })
  for (const operation of [() => wrong.destroy(world.id), () => wrong.exec(world.id, 'app', ['true']), () => wrong.snapshot(world.id), () => wrong.recover(), () => wrong.reap(), () => wrong.reconcileReservations(), () => wrong.create(plan)]) {
    await assert.rejects(operation, /backend identity mismatch/)
    assert.equal(options.scheduler.usage().leases, 1)
    assert.equal(wrong.get(world.id).status, 'ready')
  }
  assert.deepEqual(b.operations, [])
  assert.equal((await runtime.exec(world.id, 'app', ['true'])).exitCode, 0)
  await runtime.destroy(world.id); assert.equal(options.scheduler.usage().leases, 0); assert.equal(a.resources.size, 0)
  const reopened = new WorldRuntime({ ...options, backend: b })
  await assert.rejects(() => reopened.destroy(world.id), /backend identity mismatch/)
  await assert.rejects(() => reopened.create(plan), /backend identity mismatch/)
})

test('reservation-before-world-journal recovery remains held on another engine', async t => {
  const options = fixture(t), a = new Engine('a'), b = new Engine('b'), runtime = new WorldRuntime({ ...options, backend: a })
  await runtime.assertBackendIdentity()
  const id = `w-${randomUUID()}`
  await options.scheduler.reserve({ id, owner: runtime.schedulerOwner, cpu: 0.5, memoryMb: 128, resources: [{ path: `/world/${id}`, mode: 'write' }], ttlMs: 60000 })
  await a.network(id)
  const wrong = new WorldRuntime({ ...options, backend: b })
  await assert.rejects(() => wrong.reconcileReservations(), /backend identity mismatch/)
  assert.equal(options.scheduler.get(id).status, 'active'); assert.deepEqual(b.operations, [])
  const results = await runtime.reconcileReservations()
  assert.equal(results[0].orphan, true); assert.equal(results[0].reservationReleased, true)
  assert.equal(a.resources.size, 0); assert.equal(options.scheduler.get(id).status, 'released')
})

test('unavailable or removed identity capability cannot clear bound ownership', async t => {
  const options = fixture(t), backend = new Engine('a'), runtime = new WorldRuntime({ ...options, backend })
  const world = await runtime.create(plan)
  backend.identityError = 'Engine unavailable'
  await assert.rejects(() => runtime.destroy(world.id), /Engine unavailable/)
  assert.equal(runtime.get(world.id).status, 'ready'); assert.equal(options.scheduler.usage().leases, 1)
  backend.identityError = null
  const method = backend.identity; backend.identity = undefined
  await assert.rejects(() => runtime.destroy(world.id), /identity cannot be verified/)
  assert.equal(options.scheduler.usage().leases, 1)
  backend.identity = method
  await runtime.destroy(world.id)
})

test('legacy unbound live worlds and orphan leases require verified migration before adoption', async t => {
  const options = fixture(t), legacy = new Engine('a'); legacy.identity = undefined
  const runtime = new WorldRuntime({ ...options, backend: legacy }), world = await runtime.create(plan)
  const upgrade = new WorldRuntime({ ...options, backend: new Engine('a') })
  await assert.rejects(() => upgrade.destroy(world.id), /Legacy live ownership/)
  assert.equal(upgrade.state.backendIdentity, undefined); assert.equal(options.scheduler.usage().leases, 1)
  await runtime.destroy(world.id)
  const orphanId = `w-${randomUUID()}`
  await options.scheduler.reserve({ id: orphanId, owner: runtime.schedulerOwner, cpu: 0.5, memoryMb: 128, resources: [{ path: `/world/${orphanId}`, mode: 'write' }], ttlMs: 60000 })
  const orphanUpgrade = new WorldRuntime({ ...options, backend: new Engine('a') })
  await assert.rejects(() => orphanUpgrade.reconcileReservations(), /Legacy live ownership/)
  assert.equal(options.scheduler.get(orphanId).status, 'active')
})

test('invalid identity descriptors fail before image resolution or allocation', async t => {
  const options = fixture(t), backend = new Engine('a'), runtime = new WorldRuntime({ ...options, backend })
  for (const descriptor of [null, {}, { kind: 'test-engine', id: '' }, { kind: 'test engine', id: 'a' }, { kind: 'test-engine', id: 'a', credential: 'must-not-persist' }]) {
    backend.identity = async () => descriptor
    await assert.rejects(() => runtime.create(plan), /Invalid runtime backend identity/)
    assert.deepEqual(backend.operations, []); assert.equal(options.scheduler.usage().leases, 0)
    assert.equal(runtime.state.backendIdentity, undefined)
  }
})
