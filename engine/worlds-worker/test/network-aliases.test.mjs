import test from 'node:test'
import assert from 'node:assert/strict'
import { compileWorkloadPack, verifyPlan, stateCompatibilityDigest } from '@thewrkr/worlds-core/core/workload'
import { canonicalJson } from '@thewrkr/worlds-core/core/kernel'
import { digest } from '@thewrkr/worlds-store/core/persistence'
import { DockerBackend } from '@thewrkr/worlds-worker/container/oci'

const image = `sha256:${'a'.repeat(64)}`
const pack = () => ({ apiVersion: 'worlds.dev/v1alpha1', kind: 'WorkloadPack', metadata: { name: 'aliases' }, revisions: { baseline: 'a', candidate: 'b' }, components: [
  { id: 'client', image, provides: ['client'], requiresCapabilities: ['provider'] },
  { id: 'provider', image, provides: ['provider'], networkAliases: ['pw-owned.chargebee.com', 'directory.example.test'] },
], claims: [{ id: 'request', requiresCapabilities: ['client'] }] })

test('private DNS aliases are retained, canonical, and bound into plan and state compatibility', () => {
  const original = pack(), plan = compileWorkloadPack(original)
  assert.deepEqual(plan.components[1].networkAliases, ['directory.example.test', 'pw-owned.chargebee.com'])
  assert.equal(plan.egress.mode, 'deny'); assert.equal(verifyPlan(plan), plan)
  original.components[1].networkAliases.reverse()
  assert.equal(compileWorkloadPack(original).digest, plan.digest)
  original.components[1].networkAliases = ['another.example.test']
  assert.notEqual(stateCompatibilityDigest(compileWorkloadPack(original)), stateCompatibilityDigest(plan))
})

test('aliases reject malformed hosts, reserved helpers, repeated aliases and component collisions', () => {
  for (const aliases of ['site.example', ['UPPER.example'], ['*.example'], ['example.'], ['a..example'], ['127.0.0.1'], ['::1'], ['-bad.example'], ['bad_.example'], ['x'.repeat(64) + '.example'], ['localhost'], ['pw-egress'], ['host.docker.internal'], ['gateway.docker.internal'], Array.from({length: 33}, (_, i) => `alias${i}.test`), ['client'], ['provider'], ['same.test', 'same.test']]) {
    const source = pack(); source.components[1].networkAliases = aliases
    assert.throws(() => compileWorkloadPack(source), /alias/)
  }
  const source = pack(); source.components[0].networkAliases = ['pw-owned.chargebee.com']
  assert.throws(() => compileWorkloadPack(source), /duplicates/)
  const malformed = structuredClone(compileWorkloadPack(pack()))
  malformed.components[0].networkAliases = ['provider']; delete malformed.digest; malformed.digest = digest(canonicalJson(malformed))
  assert.throws(() => verifyPlan(malformed), /duplicates/)
})

test('Docker create binds aliases only on the declared owned network without publishing ports or enabling egress', async () => {
  const backend = new DockerBackend(); let argv
  backend.run = async args => { argv = args; return 'owned-cell' }
  const component = pack().components[1]
  await backend.create('owned-world', component, `sha256:${'b'.repeat(64)}`)
  assert.deepEqual(argv.flatMap((value, i) => value === '--network-alias' ? [argv[i + 1]] : []), ['provider', ...component.networkAliases])
  assert.equal(argv[argv.indexOf('--network') + 1], 'pw-owned-world')
  for (const forbidden of ['--publish', '-p', '--publish-all', '--add-host', 'HTTPS_PROXY=http://pw-egress:3128']) assert.equal(argv.includes(forbidden), false)
})
