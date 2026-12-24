import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { LeaseScheduler, resourcesConflict, resourcePath } from '../src/core/scheduler.mjs'
const directories = []
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }) })
function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'worlds-scheduler-')); directories.push(directory)
  const settings = { directory, capacity: { cpu: 4, memoryMb: 1024 }, autoTickMs: 0, ...options }
  const scheduler = new LeaseScheduler(settings); t.after(() => scheduler.close()); return { scheduler, settings, directory }
}
const request = (id, path = '/world/a/tenant/a/store/db', mode = 'read', amounts = {}) => ({ id, owner: `owner-${id}`, resources: [{ path, mode }], cpu: 1, memoryMb: 128, ttlMs: 10000, ...amounts })
const release = (scheduler, lease) => scheduler.release(lease.id, { fence: lease.fence, cleanupVerified: true, cleanupEvidence: { inventoryEmpty: true } })

test('resource conflicts respect segments, hierarchy, read sharing, and global writes', () => {
  assert.equal(resourcePath(['world', 'w1', 'tenant', 't1']), '/world/w1/tenant/t1')
  assert.equal(resourcesConflict({ path: '/world/w1', mode: 'write' }, { path: '/world/w1/tenant/t1', mode: 'read' }), true)
  assert.equal(resourcesConflict({ path: '/world/w1', mode: 'write' }, { path: '/world/w10', mode: 'write' }), false)
  assert.equal(resourcesConflict({ path: '/world/w1', mode: 'read' }, { path: '/world/w1/store/db', mode: 'read' }), false)
  assert.equal(resourcesConflict({ path: '/', mode: 'write' }, { path: '/provider/email', mode: 'read' }), true)
  assert.throws(() => resourcePath('/world//tenant'), /path/); assert.throws(() => resourcePath('/world/../tenant'), /path/)
})

test('capacity and idempotency prevent overcommit and double allocation', async t => {
  const { scheduler } = fixture(t, { capacity: { cpu: 1.5, memoryMb: 256 } })
  const input = request('one', '/world/a', 'read', { cpu: 1.5, memoryMb: 256 })
  const [one, repeated] = await Promise.all([scheduler.reserve(input), scheduler.reserve(input)])
  assert.equal(one.fence, repeated.fence); assert.deepEqual(scheduler.usage(), { cpu: 1.5, memoryMb: 256, leases: 1 })
  await assert.rejects(scheduler.reserve(request('two', '/world/b', 'read', { cpu: 0.1, memoryMb: 1 })), error => error.code === 'BUSY')
  await assert.rejects(scheduler.reserve({ ...input, memoryMb: 128 }), error => error.code === 'ID_MISMATCH')
  await assert.rejects(scheduler.reserve(request('impossible', '/world/z', 'read', { cpu: 2 })), error => error.code === 'UNSATISFIABLE')
  release(scheduler, one); assert.equal(scheduler.usage().leases, 0)
  await assert.rejects(scheduler.reserve(input), error => error.code === 'FINALIZED')
})

test('FIFO writer blocks later readers even when they would fit current capacity', async t => {
  const { scheduler } = fixture(t)
  const first = await scheduler.reserve(request('reader-one'))
  const order = []
  const writerPromise = scheduler.reserve(request('writer', '/world/a/tenant/a', 'write'), { wait: true }).then(lease => { order.push('writer'); return lease })
  const readerPromise = scheduler.reserve(request('reader-two'), { wait: true }).then(lease => { order.push('reader'); return lease })
  await Promise.resolve(); assert.deepEqual(order, [])
  await assert.rejects(scheduler.reserve(request('later-independent', '/world/other')), error => error.code === 'BUSY')
  assert.throws(() => scheduler.release(first.id, { fence: first.fence, cleanupVerified: false }), error => error.code === 'CLEANUP_REQUIRED')
  release(scheduler, first); const writer = await writerPromise; assert.deepEqual(order, ['writer'])
  release(scheduler, writer); const reader = await readerPromise; assert.deepEqual(order, ['writer', 'reader'])
  release(scheduler, reader)
})

test('immutable reads share and global write excludes every declared resource', async t => {
  const { scheduler } = fixture(t)
  const immutable = id => request(id, '/artifact/sha-one', 'read', { resources: [{ path: '/artifact/sha-one', mode: 'read', immutable: true }] })
  const a = await scheduler.reserve(immutable('a')), b = await scheduler.reserve(immutable('b'))
  await assert.rejects(scheduler.reserve(request('global', '/', 'write')), error => error.code === 'BUSY')
  await assert.rejects(scheduler.reserve(request('invalid', '/artifact/sha-one', 'write', { resources: [{ path: '/artifact/sha-one', mode: 'write', immutable: true }] })), /immutable/)
  release(scheduler, a); release(scheduler, b)
  const global = await scheduler.reserve(request('global', '/', 'write', { cpu: 0, memoryMb: 0 }))
  await assert.rejects(scheduler.reserve(request('provider', '/provider/mail')), error => error.code === 'BUSY')
  release(scheduler, global)
})

test('TTL expiry retains capacity until verified cleanup and rejects stale fencing tokens', async t => {
  let now = 1000; const { scheduler } = fixture(t, { now: () => now })
  const lease = await scheduler.reserve(request('one', '/world/a', 'write', { ttlMs: 100 }))
  assert.throws(() => scheduler.renew(lease.id, { fence: 'wrong', ttlMs: 1000 }), error => error.code === 'FENCE')
  now = 1050; const renewed = scheduler.renew(lease.id, { fence: lease.fence, ttlMs: 200 }); assert.equal(renewed.expiresAt, 1250)
  now = 1250; const expired = scheduler.expire(); assert.equal(expired.length, 1); assert.equal(expired[0].status, 'expired')
  assert.equal(scheduler.usage().leases, 1)
  await assert.rejects(scheduler.reserve(request('two', '/world/a', 'read')), error => error.code === 'BUSY')
  assert.throws(() => scheduler.renew(lease.id, { fence: lease.fence }), error => error.code === 'INACTIVE')
  assert.throws(() => scheduler.release(lease.id, { fence: 'wrong', cleanupVerified: true }), error => error.code === 'FENCE')
  release(scheduler, lease); const next = await scheduler.reserve(request('two', '/world/a')); release(scheduler, next)
})

test('queued timeout and abort cancel only unallocated reservations', async t => {
  let now = 1000; const { scheduler } = fixture(t, { now: () => now })
  const lease = await scheduler.reserve(request('one', '/', 'write'))
  const timed = scheduler.reserve(request('timed'), { wait: true, timeoutMs: 10 }); const timeoutCheck = assert.rejects(timed, error => error.code === 'WAIT_TIMEOUT')
  now = 1010; scheduler.expire(); await timeoutCheck
  const controller = new AbortController(), aborted = scheduler.reserve(request('aborted'), { wait: true, signal: controller.signal })
  const abortCheck = assert.rejects(aborted, error => error.code === 'ABORTED'); controller.abort(); await abortCheck
  assert.throws(() => scheduler.cancel(lease.id), error => error.code === 'CLEANUP_REQUIRED')
  assert.equal(scheduler.pending().length, 0); release(scheduler, lease)
})

test('restart preserves holders, queue order and cleanup obligations; incomplete journal tails recover', async t => {
  const { scheduler, settings, directory } = fixture(t)
  const lease = await scheduler.reserve(request('holder', '/', 'write'))
  const pending = scheduler.reserve(request('waiter'), { wait: true }); const closedCheck = assert.rejects(pending, error => error.code === 'CLOSED')
  scheduler.close(); await closedCheck
  appendFileSync(join(directory, 'scheduler.jsonl'), '{"partial":')
  const recovered = new LeaseScheduler(settings); t.after(() => recovered.close())
  assert.equal(recovered.recover()[0].id, 'holder'); assert.equal(recovered.usage().leases, 1)
  const resumed = recovered.reserve(request('waiter'), { wait: true })
  release(recovered, lease); const next = await resumed; assert.notEqual(next.fence, lease.fence); release(recovered, next)
  recovered.close()
  const again = new LeaseScheduler(settings); t.after(() => again.close())
  assert.equal(again.usage().leases, 0); assert.equal(again.get('holder').status, 'released')
})

test('single writer and changed capacity fail closed', async t => {
  const { scheduler, settings } = fixture(t)
  assert.throws(() => new LeaseScheduler(settings), /live writer/)
  scheduler.close(); assert.throws(() => new LeaseScheduler({ ...settings, capacity: { cpu: 99, memoryMb: 1024 } }), /capacity differs/)
})

test('actual process death preserves allocated and waiting reservations', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'worlds-scheduler-crash-')); directories.push(directory)
  const source = `import{LeaseScheduler}from ${JSON.stringify(new URL('../src/core/scheduler.mjs',import.meta.url).href)};const s=new LeaseScheduler({directory:process.argv[1],capacity:{cpu:1,memoryMb:128},autoTickMs:0});await s.reserve({id:'holder',owner:'world-a',cpu:1,memoryMb:128,resources:[{path:'/',mode:'write'}]});s.reserve({id:'waiter',owner:'world-b',cpu:1,memoryMb:128,resources:[{path:'/world/b',mode:'read'}]},{wait:true}).catch(()=>{});console.log('ready');setInterval(()=>{},1000);`
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, directory], { stdio: ['ignore', 'pipe', 'pipe'] }); t.after(() => child.kill('SIGKILL'))
  await once(child.stdout, 'data'); child.kill('SIGKILL'); await once(child, 'exit')
  const recovered = new LeaseScheduler({ directory, capacity: { cpu: 1, memoryMb: 128 }, autoTickMs: 0 }); t.after(() => recovered.close())
  assert.equal(recovered.recover().length, 1); assert.equal(recovered.pending()[0].id, 'waiter')
  const holder = recovered.get('holder'); release(recovered, holder)
  assert.equal(recovered.get('waiter').status, 'active'); release(recovered, recovered.get('waiter'))
})


test('memory, pending queue and zero-cost active limits fail explicitly', async t => {
  const { scheduler } = fixture(t, { capacity: { cpu: 4, memoryMb: 128 }, maxPending: 1 })
  const holder = await scheduler.reserve(request('memory-holder', '/world/a', 'read', { cpu: 0, memoryMb: 128 }))
  await assert.rejects(scheduler.reserve(request('memory-blocked', '/world/b', 'read', { cpu: 0, memoryMb: 1 })), error => error.code === 'BUSY' && error.details.blockers.some(reason => reason.kind === 'memory'))
  const pending = scheduler.reserve(request('queued', '/world/b', 'read', { cpu: 0, memoryMb: 1 }), { wait: true })
  await assert.rejects(scheduler.reserve(request('queue-overflow', '/world/c', 'read', { cpu: 0, memoryMb: 1 }), { wait: true }), error => error.code === 'QUEUE_FULL')
  release(scheduler, holder); release(scheduler, await pending)
  const other = fixture(t, { maxActive: 1 }).scheduler
  const zero = await other.reserve(request('zero', '/world/a', 'read', { cpu: 0, memoryMb: 0 }))
  await assert.rejects(other.reserve(request('second-zero', '/world/b', 'read', { cpu: 0, memoryMb: 0 })), error => error.code === 'BUSY' && error.details.blockers.some(reason => reason.kind === 'active-limit'))
  release(other, zero)
})

test('async contender portfolio respects capacity and reports measured admission cost', async t => {
  const { scheduler } = fixture(t, { capacity: { cpu: 4, memoryMb: 512 } })
  let running = 0, peak = 0; const start = performance.now()
  const results = await Promise.all(Array.from({ length: 24 }, (_, index) => (async () => {
    const lease = await scheduler.reserve(request(`contender-${index}`, `/world/${index}`, 'write'), { wait: true })
    running++; peak = Math.max(peak, running)
    assert.ok(scheduler.usage().cpu <= 4); assert.ok(scheduler.usage().memoryMb <= 512)
    await new Promise(resolve => queueMicrotask(resolve)); running--; release(scheduler, lease); return lease
  })()))
  assert.equal(peak, 4); assert.equal(scheduler.usage().leases, 0)
  assert.equal(new Set(results.map(lease => lease.fence)).size, 24)
  assert.ok(results.every((lease, index) => !index || lease.fence > results[index - 1].fence))
  t.diagnostic(JSON.stringify({ kind: 'scheduler-contender-measurement', requests: results.length, peakConcurrent: peak, elapsedMs: performance.now() - start, durableJournalEvents: scheduler.journal.entries.length }))
})
