import test from 'node:test'
import assert from 'node:assert/strict'
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci'

const image = `sha256:${'a'.repeat(64)}`
test('OCI overhead counts one gateway, proxy and serial archive slot independently of number of ports/volumes', () => {
  const backend = new DockerBackend()
  assert.deepEqual(backend.resourceOverhead({ components: [], egress: { mode: 'deny' } }), { cpu: 0, memoryMb: 0, helpers: [] })
  const resources = backend.resourceOverhead({ components: [{ ports: [{}], volumes: [{}, {}] }, { ports: [{}], volumes: [{}] }], egress: { mode: 'allowlist' } })
  assert.equal(resources.cpu, 1.5); assert.equal(resources.memoryMb, 384)
  assert.deepEqual(resources.helpers.map(item => item.kind), ['gateway', 'egress', 'archive'])
})

test('same-world archive/probe operations serialize while different worlds remain independent, including failure release', async () => {
  const backend = new DockerBackend({ helperImage: image }), events = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  backend.archiveWithinSlot = async (world, name) => { events.push(name); if (name === 'first') await gate; if (name === 'fail') throw new Error('injected'); return name }
  backend.checkArchiveSupportWithinSlot = async () => { events.push('probe') }
  const first = backend.archive('world-a', 'first'), second = backend.archive('world-a', 'second'), probe = backend.checkArchiveSupport('world-a')
  await backend.archive('world-b', 'independent'); assert.deepEqual(events, ['first', 'independent'])
  release(); await Promise.all([first, second, probe]); assert.deepEqual(events, ['first', 'independent', 'second', 'probe'])
  await assert.rejects(backend.archive('world-a', 'fail'), /injected/); await backend.archive('world-a', 'after-failure'); assert.equal(backend.archiveSlots.size, 0)
})

test('archive capability probe applies the declared bounded CPU, memory and process policy', async () => {
  const backend = new DockerBackend({ helperImage: image }); let args
  backend.run = async input => { args = input; return 'GNU tar --xattrs --acls' }
  await backend.checkArchiveSupport('world-a')
  assert.equal(args[args.indexOf('--cpus') + 1], '0.5'); assert.equal(args[args.indexOf('--memory') + 1], '128m'); assert.equal(args[args.indexOf('--pids-limit') + 1], '32')
  assert.equal(args[args.indexOf('--network') + 1], 'none')
  assert.equal(args[args.indexOf('--memory-swap') + 1], '128m')
})

test('workload memory budget does not silently permit additional swap', async () => {
  const backend = new DockerBackend(); let args
  backend.run = async input => { args = input; return 'owned-container' }
  await backend.create('world-a', { id: 'app', image, resources: { cpus: 0.25, memoryMb: 128, pids: 24 } }, image)
  assert.equal(args[args.indexOf('--memory') + 1], '128m')
  assert.equal(args[args.indexOf('--memory-swap') + 1], '128m')
})

test('runtime world networks stay internal and egress-denied without a pinned egress proxy', async () => {
  const backend = new DockerBackend(), commands = []
  backend.run = async input => { commands.push(input); return 'owned-network' }
  assert.equal(backend.capabilities().egress, 'deny-only')
  await backend.network('world-a', { egress: { mode: 'deny' } })
  assert.deepEqual(commands, [['network', 'create', '--internal', '--label', 'dev.worlds.world=world-a', 'pw-world-a']])
  await assert.rejects(backend.network('world-b', { egress: { mode: 'allowlist', destinations: ['example.com:443'] } }), /Pinned egress proxy image required/)
  assert.equal(commands.filter(args => args[0] === 'network' && args[1] === 'create' && !args.includes('--internal')).length, 0)
  assert.equal(new DockerBackend({ egressProxyImage: image }).capabilities().egress, 'allowlisted-tls-connect')
})
