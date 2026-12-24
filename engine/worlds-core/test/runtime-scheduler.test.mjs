import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { WorldRuntime } from '../src/core/runtime.mjs'
import { LeaseScheduler } from '../src/core/scheduler.mjs'
import { compileWorkloadPack } from '../src/core/workload.mjs'
import { startDaemon } from '../src/core/daemon.mjs'

const image = `sha256:${'c'.repeat(64)}`, directories = []
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }) })
function plan(extra = {}) {
  return compileWorkloadPack({ apiVersion: 'worlds.dev/v1alpha1', kind: 'WorkloadPack', metadata: { name: 'scheduled-sample' }, revisions: { baseline: 'one', candidate: 'one' },
    components: [{ id: 'api', image, provides: ['api'], requiresCapabilities: ['db'], resources: { cpus: 1.5, memoryMb: 128 } }, { id: 'db', image, provides: ['db'] }],
    claims: [{ id: 'works', requiresCapabilities: ['api'] }], ...extra })
}
class Backend {
  constructor() { this.resources = new Map(); this.networkCalls = 0; this.failCreate = false; this.failCleanup = false; this.inventoryCalls = [] }
  capabilities() { return { isolationClasses: ['trusted-product'], features: ['oci'], egress: 'deny-only' } }
  async available() { return {} }
  async resolve() { return image }
  async network(id) { this.networkCalls++; await this.onNetwork?.(id); this.resources.set(id, { containers: [], networks: ['net'], volumes: [] }) }
  async volume(id, name) { this.resources.get(id).volumes.push(name) }
  async create(id, component) { const cid = `${id}-${component.id}`; this.resources.get(id).containers.push(cid); if (this.failCreate) throw new Error('injected create failure'); return cid }
  async start() {} async inspect() { return { State: { Running: true } } } async endpoints() { return {} }
  async exec() { return { exitCode: 0, stdout: 'ok', stderr: '' } }
  async logs() { return 'fixture log' }
  async inventory(id) { this.inventoryCalls.push(id); return structuredClone(this.resources.get(id) ?? { containers: [], networks: [], volumes: [] }) }
  async destroy(id) { if (this.failCleanup) return { verified: false, residue: await this.inventory(id) }; this.resources.delete(id); return { verified: true, residue: await this.inventory(id) } }
}
function fixture(t, capacity = { cpu: 2.5, memoryMb: 384 }, now = () => Date.now()) {
  const directory = mkdtempSync(join(tmpdir(), 'worlds-runtime-scheduler-')); directories.push(directory)
  const schedulerOptions = { directory: join(directory, 'scheduler'), capacity, autoTickMs: 0, now }
  const scheduler = new LeaseScheduler(schedulerOptions), backend = new Backend()
  const runtime = new WorldRuntime({ directory, backend, scheduler, now })
  t.after(async () => { backend.failCleanup = false; if (!scheduler.closed) await runtime.recover().catch(() => {}); scheduler.close() })
  return { directory, scheduler, schedulerOptions, backend, runtime, now }
}

test('world reservation and fence are durable before network allocation; workload totals enforce admission', async t => {
  const { directory, runtime, scheduler, backend } = fixture(t)
  backend.onNetwork = id => {
    const saved = JSON.parse(readFileSync(join(directory, 'worlds.json'), 'utf8')).worlds[id]
    const lease = scheduler.get(id)
    assert.equal(saved.reservation.fence, lease.fence); assert.equal(lease.status, 'active')
    assert.equal(lease.cpu, 2.5); assert.equal(lease.memoryMb, 384)
    assert.deepEqual(lease.resources, [{ path: `/world/${id}`, mode: 'write', immutable: false }])
  }
  const world = await runtime.create(plan()); assert.equal(world.status, 'ready')
  await assert.rejects(runtime.create(plan()), error => error.code === 'BUSY')
  assert.equal(backend.networkCalls, 1); assert.deepEqual(runtime.list().filter(w => w.id !== world.id).map(w => [w.status, w.cleanup?.verified]), [['destroyed', true]])
  assert.equal((await runtime.exec(world.id, 'api', ['true'])).stdout, 'ok')
  const oldExpiry = scheduler.get(world.id).expiresAt
  const renewed = runtime.heartbeat(world.id, 600000); assert.equal(renewed.expiresAt, scheduler.get(world.id).expiresAt); assert.ok(renewed.expiresAt > oldExpiry)
  await runtime.destroy(world.id); assert.equal(scheduler.get(world.id).status, 'released'); assert.equal(scheduler.usage().leases, 0)
})

test('declared shared resource access blocks conflicting worlds independently of CPU capacity', async t => {
  const { runtime, scheduler, backend } = fixture(t, { cpu: 10, memoryMb: 4096 })
  const shared = plan({ resourceAccess: [{ path: '/provider/account', mode: 'write' }] })
  const first = await runtime.create(shared)
  await assert.rejects(runtime.create(shared), error => error.code === 'BUSY' && error.details.blockers.some(item => item.kind === 'resource'))
  assert.equal(backend.networkCalls, 1); assert.equal(scheduler.usage().leases, 1)
  await runtime.destroy(first.id)
  const next = await runtime.create(shared); await runtime.destroy(next.id)
})

test('allocation failure releases only after cleanup; tainted destruction retains reservation across restart', async t => {
  const f = fixture(t); f.backend.failCreate = true; f.backend.failCleanup = true
  await assert.rejects(f.runtime.create(plan()), /injected/)
  const failed = f.runtime.list()[0]; assert.equal(failed.status, 'tainted'); assert.equal(f.scheduler.usage().leases, 1)
  await assert.rejects(f.runtime.create(plan()), error => error.code === 'BUSY')
  f.scheduler.close()
  const resumedScheduler = new LeaseScheduler(f.schedulerOptions); t.after(() => resumedScheduler.close())
  const resumed = new WorldRuntime({ directory: f.directory, backend: f.backend, scheduler: resumedScheduler })
  const failedRecovery = await resumed.recover(); assert.ok(failedRecovery.some(item => item.error)); assert.equal(resumedScheduler.usage().leases, 1)
  f.backend.failCleanup = false; await resumed.recover()
  assert.equal(resumedScheduler.get(failed.id).status, 'released'); assert.equal(resumed.get(failed.id).status, 'destroyed'); assert.equal(f.backend.resources.size, 0)
})

test('reservation-before-world-journal gap is reconciled through ownership inventory', async t => {
  const f = fixture(t, { cpu: 10, memoryMb: 4096 })
  const emptyId = `w-${randomUUID()}`, allocatedId = `w-${randomUUID()}`
  for (const id of [emptyId, allocatedId]) await f.scheduler.reserve({ id, owner: f.runtime.schedulerOwner, resources: [{ path: `/world/${id}`, mode: 'write' }], cpu: 1, memoryMb: 128 })
  await f.backend.network(allocatedId)
  assert.equal(f.runtime.list().length, 0)
  f.scheduler.close()
  const scheduler = new LeaseScheduler(f.schedulerOptions); t.after(() => scheduler.close())
  const runtime = new WorldRuntime({ directory: f.directory, backend: f.backend, scheduler })
  const recovered = await runtime.recover(); assert.equal(recovered.length, 2); assert.ok(recovered.every(item => item.orphan && item.cleanup.verified))
  assert.ok(f.backend.inventoryCalls.includes(emptyId)); assert.ok(f.backend.inventoryCalls.includes(allocatedId)); assert.equal(scheduler.usage().leases, 0)
  assert.equal(f.backend.resources.size, 0)
})

test('orphan inventory failure retains allocation, and recovery cannot touch another coordinator', async t => {
  const f = fixture(t, { cpu: 10, memoryMb: 4096 }), id = `w-${randomUUID()}`, foreign = `w-${randomUUID()}`
  const own = await f.scheduler.reserve({ id, owner: f.runtime.schedulerOwner, resources: [{ path: `/world/${id}`, mode: 'write' }], cpu: 1, memoryMb: 128 })
  const other = await f.scheduler.reserve({ id: foreign, owner: 'runtime:another-coordinator', resources: [{ path: `/world/${foreign}`, mode: 'write' }], cpu: 1, memoryMb: 128 })
  const inspect = f.backend.inventory.bind(f.backend); f.backend.inventory = async () => { throw new Error('inventory unavailable') }
  const result = await f.runtime.recover(); assert.equal(result[0].reservationReleased, false); assert.equal(f.scheduler.usage().leases, 2)
  f.backend.inventory = inspect; await f.runtime.recover(); assert.equal(f.scheduler.get(own.id).status, 'released'); assert.equal(f.scheduler.get(foreign).status, 'active')
  f.scheduler.release(foreign, { fence: other.fence, cleanupVerified: true })
})

test('expired runtime lease remains held until reaper cleanup succeeds', async t => {
  let now = 1000; const { runtime, scheduler, backend } = fixture(t, undefined, () => now)
  const world = await runtime.create(plan(), { ttlMs: 1000 }); now = 2001; backend.failCleanup = true
  await runtime.reap(); assert.equal(scheduler.get(world.id).status, 'expired'); assert.equal(scheduler.usage().leases, 1)
  await assert.rejects(runtime.exec(world.id, 'api', ['true']), /not ready|expired/)
  backend.failCleanup = false; await runtime.reap(); assert.equal(scheduler.get(world.id).status, 'released')
})

test('lease expiry during readiness cannot return a ready world; failed cleanup retains capacity', async t => {
  for (const failCleanup of [false, true]) {
    let now = 1000
    const { runtime, scheduler, backend } = fixture(t, undefined, () => now)
    backend.inspect = async () => { now += 1001; return { State: { Running: true } } }
    backend.failCleanup = failCleanup
    await assert.rejects(runtime.create(plan(), { ttlMs: 1000 }), /lease expired during allocation/)
    const world = runtime.list()[0]
    assert.equal(world.status, failCleanup ? 'tainted' : 'destroyed')
    assert.equal(runtime.eventLog().events.some(event => event.type === 'world.ready'), false)
    assert.equal(scheduler.usage().leases, failCleanup ? 1 : 0)
    assert.equal(backend.resources.size, failCleanup ? 1 : 0)
    backend.failCleanup = false; await runtime.reap()
    assert.equal(scheduler.get(world.id).status, 'released')
  }
})

test('daemon rejects busy admission immediately and still processes teardown; scheduler closes on shutdown', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'worlds-daemon-scheduler-')); directories.push(directory)
  const backend = new Backend(); const daemon = await startDaemon({ directory, backend, schedulerCapacity: { cpu: 2.5, memoryMb: 384 } })
  t.after(() => daemon.close())
  const call = (method, route, body) => fetch(`${daemon.info.url}${route}`, { method, headers: { authorization: `Bearer ${daemon.info.token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(3000) })
  const world = await (await call('POST', '/v1/worlds', { plan: plan() })).json()
  const denied = await call('POST', '/v1/worlds', { plan: plan() }); assert.equal(denied.status, 409); assert.equal((await denied.json()).code, 'BUSY')
  assert.equal((await call('DELETE', `/v1/worlds/${world.id}`)).status, 200)
  const status = await (await call('GET', '/v1/scheduler')).json(); assert.equal(status.usage.leases, 0)
  await daemon.close()
  const restarted = await startDaemon({ directory, backend, schedulerCapacity: { cpu: 2.5, memoryMb: 384 } }); await restarted.close()
})

test('daemon shutdown closes scheduler writer after failed cleanup and restart safely reclaims it', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'worlds-daemon-tainted-')); directories.push(directory)
  const backend = new Backend(), capacity = { cpu: 2.5, memoryMb: 384 }
  const daemon = await startDaemon({ directory, backend, schedulerCapacity: capacity })
  t.after(async () => { backend.failCleanup = false; if (!daemon.scheduler.closed) await daemon.close() })
  const world = await daemon.runtime.create(plan()); backend.failCleanup = true
  await assert.rejects(daemon.close(), /retained resources/)
  assert.equal(daemon.scheduler.closed, true); assert.equal(backend.resources.size, 1)
  backend.failCleanup = false
  const restarted = await startDaemon({ directory, backend, schedulerCapacity: capacity })
  assert.equal(restarted.runtime.get(world.id).status, 'destroyed'); assert.equal(restarted.scheduler.usage().leases, 0)
  await restarted.close()
})

test('backend helper overhead is reserved durably and can refuse admission before any network', async t => {
  const rejected = fixture(t)
  rejected.backend.resourceOverhead = () => ({ cpu: 0.5, memoryMb: 128, helpers: [{ kind: 'archive', cpu: 0.5, memoryMb: 128 }] })
  await assert.rejects(rejected.runtime.create(plan()), error => error.code === 'UNSATISFIABLE')
  assert.equal(rejected.backend.networkCalls, 0); assert.equal(rejected.scheduler.usage().leases, 0)
  const accepted = fixture(t, { cpu: 3, memoryMb: 512 }); accepted.backend.resourceOverhead = rejected.backend.resourceOverhead
  const world = await accepted.runtime.create(plan())
  assert.equal(world.reservation.cpu, 3); assert.equal(world.reservation.memoryMb, 512); assert.equal(world.reservation.overhead.cpu, 0.5)
  accepted.backend.failCleanup = true; await assert.rejects(accepted.runtime.destroy(world.id), /residue/)
  assert.equal(accepted.scheduler.usage().cpu, 3); assert.equal(accepted.scheduler.usage().memoryMb, 512)
  accepted.backend.failCleanup = false; await accepted.runtime.destroy(world.id); assert.equal(accepted.scheduler.usage().leases, 0)
  rejected.backend.resourceOverhead = () => ({ cpu: -1, memoryMb: 0 }); await assert.rejects(rejected.runtime.create(plan()), /Invalid backend resource/)
})

test('zero-volume snapshots require no helper or support probe; duplicate snapshots are refused before probe allocation', async t => {
  const f = fixture(t), world = await f.runtime.create(plan()); let probes = 0, stops = 0
  f.backend.stop = async () => { stops++ }; f.backend.checkArchiveSupport = async () => { probes++; throw new Error('unexpected probe') }
  const empty = await f.runtime.snapshot(world.id); assert.deepEqual(empty.volumes, []); assert.equal(probes, 0)
  const withVolumes = plan({ components: [{ id: 'api', image, provides: ['api'], volumes: [{ name: 'state', mountPath: '/data' }] }] })
  await f.runtime.destroy(world.id); const volumeWorld = await f.runtime.create(withVolumes); f.backend.helperImage = image
  let rejectProbe; const blockedProbe = new Promise((_, reject) => { rejectProbe = reject }); f.backend.checkArchiveSupport = () => { probes++; return blockedProbe }
  const before = stops, first = f.runtime.snapshot(volumeWorld.id)
  try { await assert.rejects(f.runtime.snapshot(volumeWorld.id), /ready world/); assert.equal(probes, 1) }
  finally { rejectProbe(new Error('unsupported archive')); await assert.rejects(first, /unsupported archive/) }
  assert.equal(stops, before); assert.equal(f.runtime.get(volumeWorld.id).status, 'ready')
})

test('exec and startup probes are clamped to remaining world TTL, and expired startup is cleaned', async t => {
  let now = 1000; const f = fixture(t, undefined, () => now)
  const world = await f.runtime.create(plan(), { ttlMs: 1000 }); now = 1750
  let timeout; f.backend.exec = async (_id, _argv, options) => { timeout = options.timeoutMs; return { exitCode: 0, stdout: '', stderr: '' } }
  await f.runtime.exec(world.id, 'api', ['long'], { timeoutMs: 1800000 }); assert.equal(timeout, 250)
  await f.runtime.destroy(world.id); now = 3000
  const healthPlan = plan({ components: [{ id: 'api', image, provides: ['api'], health: { command: ['probe'], timeoutMs: 30000 } }] })
  f.backend.exec = async (_id, _argv, options) => { timeout = options.timeoutMs; now += 1001; return { exitCode: 0, stdout: '' } }
  await assert.rejects(f.runtime.create(healthPlan, { ttlMs: 1000 }), /lease expired/); assert.equal(timeout, 1000)
  assert.equal(f.runtime.list().at(-1).status, 'destroyed'); assert.equal(f.scheduler.usage().leases, 0)
})

test('failed additional plane cleanup still destroys OCI but holds durable reservation until explicit successful retry', async t => {
  const f = fixture(t), world = await f.runtime.create(plan())
  await assert.rejects(f.runtime.destroy(world.id, { additionalCleanup: { verified: false, browserErrors: ['redacted failure'] } }), /residue/)
  assert.equal(f.backend.resources.size, 0); assert.equal(f.scheduler.usage().leases, 1)
  assert.equal(f.runtime.get(world.id).cleanup.verified, false)
  assert.deepEqual(f.runtime.get(world.id).cleanup.residue, { containers: [], networks: [], volumes: [] })
  await f.runtime.recover(); assert.equal(f.scheduler.usage().leases, 1, 'runtime alone cannot clear failed browser cleanup')
  const result = await f.runtime.destroy(world.id, { additionalCleanup: { verified: true, browserErrors: [] } })
  assert.equal(result.status, 'destroyed'); assert.equal(f.scheduler.usage().leases, 0)
})

test('revision probe and expired in-flight exec cannot exceed or return success beyond remaining lease', async t => {
  let now = 1000; const f = fixture(t, undefined, () => now)
  const revisionPlan = plan({ components: [{ id: 'api', image, provides: ['api'], revisionProbe: { command: ['revision'], expected: 'rev' } }] })
  let seen
  f.backend.exec = async (_cid, _argv, options) => { seen = options.timeoutMs; return { exitCode: 0, stdout: 'rev', stderr: '' } }
  const world = await f.runtime.create(revisionPlan, { ttlMs: 1000 }); assert.equal(seen, 1000)
  now = 1900; f.backend.exec = async (_cid, _argv, options) => { seen = options.timeoutMs; now += 101; return { exitCode: 0, stdout: 'late' } }
  await assert.rejects(f.runtime.exec(world.id, 'api', ['work'], { timeoutMs: 30000 }), /expired during exec/); assert.equal(seen, 100)
})
