import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compileProviderContract } from '@thewrkr/worlds-contracts/provider-contract'
import { ProviderWorld } from '@thewrkr/worlds-boundary/provider/provider-contract'
import { compileWorkloadPack, verifyPlan, stateCompatibilityDigest } from '../src/core/workload.mjs'
import { canonicalJson } from '../src/core/kernel.mjs'
import { digest } from '@thewrkr/worlds-store/core/persistence'
import { EvidenceStore, ClaimLedger } from '../src/evidence/evidence.mjs'

const input = () => ({
  apiVersion: 'worlds.dev/v1alpha1', kind: 'ProviderContract', metadata: { name: 'directory' },
  entities: [{ id: 'users' }], providers: [{ id: 'directory', operations: [
    { id: 'get', method: 'GET', path: '/users/:id', response: { status: 200, body: { $lookup: { entity: 'users', key: { $ref: '/params/id' } } } } },
    { id: 'health', method: 'GET', path: '/health', response: { status: 200, body: { ok: true } } },
    { id: 'unused', method: 'GET', path: '/unused', response: { status: 200, body: {} } },
  ] }], claims: [{ id: 'read', requiresOperations: ['directory.get', 'directory.health'] }],
  seed: { users: { one: { name: 'One' } } },
})
const pack = (contract = compileProviderContract(input())) => ({
  apiVersion: 'worlds.dev/v1alpha1', kind: 'WorkloadPack', metadata: { name: 'provider-test' }, revisions: { baseline: 'a', candidate: 'b' },
  components: [{ id: 'api', image: `sha256:${'a'.repeat(64)}`, provides: ['api'] }, { id: 'provider-cell', image: `sha256:${'b'.repeat(64)}`, provides: ['provider.transport'] }],
  boundaries: [{ id: 'directory', componentId: 'provider-cell', provides: ['directory.api'], requiresCapabilities: ['provider.transport'], fidelity: 'stateful-simulator', providerContract: contract }],
  claims: [{ id: 'read', requiresCapabilities: ['api'], requiredProviderOperations: { directory: ['directory.get'] }, minimumBoundaryFidelity: { directory: 'contract-mock' } }],
})
const temp = t => { const directory = mkdtempSync(join(tmpdir(), 'worlds-provider-integration-')); t.after(() => rmSync(directory, { recursive: true, force: true })); return directory }

test('provider operation requirements select the boundary and preserve its full immutable contract', () => {
  const source = pack()
  delete source.claims[0].minimumBoundaryFidelity
  const plan = compileWorkloadPack(source)
  assert.deepEqual(plan.boundaries[0].providerContract, source.boundaries[0].providerContract)
  assert.deepEqual(plan.claims[0].requiredProviderOperations, { directory: ['directory.get'] })
  assert.deepEqual(plan.components.map(c => c.id), ['api', 'provider-cell'])
  assert.ok(Object.isFrozen(plan.boundaries[0].providerContract.seed.users.one))
  assert.equal(verifyPlan(plan), plan)
  assert.equal(compileWorkloadPack(source).digest, plan.digest)
})

test('compiler rejects absent contracts, unselected operations and fidelity above the actual contract', () => {
  for (const operation of ['directory.unused', 'directory.missing', 'get']) {
    const source = pack(); source.claims[0].requiredProviderOperations.directory = [operation]
    assert.throws(() => compileWorkloadPack(source), /unselected or invalid provider operation/)
  }
  for (const requirement of [null, [], { directory: [] }, { absent: ['directory.get'] }]) {
    const source = pack(); source.claims[0].requiredProviderOperations = requirement
    assert.throws(() => compileWorkloadPack(source), /provider|Provider/)
  }
  const absent = pack(); delete absent.boundaries[0].providerContract
  assert.throws(() => compileWorkloadPack(absent), /provider contract/)
  for (const fidelity of ['record-replay', 'emulator', 'real-self-hosted', 'real-managed']) {
    const source = pack(); source.boundaries[0].fidelity = fidelity
    assert.throws(() => compileWorkloadPack(source), /exceeds its provider contract/)
  }
  const weaker = pack(); weaker.boundaries[0].fidelity = 'contract-mock'
  assert.doesNotThrow(() => compileWorkloadPack(weaker))
})

test('plan validation rejects nested contract tampering even with a recomputed outer digest', () => {
  const original = compileWorkloadPack(pack())
  for (const mutate of [
    p => { p.boundaries[0].providerContract.seed.users.one.name = 'Changed' },
    p => { p.boundaries[0].providerContract.selectedOperations.push('directory.unused') },
    p => { p.claims[0].requiredProviderOperations.directory = ['directory.unused'] },
  ]) {
    const plan = structuredClone(original); mutate(plan); delete plan.digest; plan.digest = digest(canonicalJson(plan))
    assert.throws(() => verifyPlan(plan), /provider|Provider/)
  }
})

test('checkpoint compatibility retains provider semantics while permitting workload artifact revisions', () => {
  const base = compileWorkloadPack(pack()), changedArtifact = pack()
  changedArtifact.components[0].image = `sha256:${'c'.repeat(64)}`
  assert.equal(stateCompatibilityDigest(base), stateCompatibilityDigest(compileWorkloadPack(changedArtifact)))
  for (const mutate of [
    c => { c.seed.users.one.name = 'Different seed' },
    c => { c.providers[0].operations[0].response.body = { name: 'Different projection' } },
    c => { c.entities[0].references = [{ path: '/manager', entity: 'users', nullable: true }] },
  ]) {
    const contract = input(); mutate(contract)
    assert.notEqual(stateCompatibilityDigest(base), stateCompatibilityDigest(compileWorkloadPack(pack(compileProviderContract(contract)))))
  }
})

function evidence(t, directory, plan, worldId = 'world') {
  const store = new EvidenceStore({ directory: join(directory, 'evidence'), runId: 'run', planDigest: plan.digest, ...(worldId === null ? {} : { worldId }) })
  t.after(() => store.close())
  store.startCase('read')
  const artifact = store.addArtifact({ kind: 'assertion', bytes: 'independent readback succeeded', metadata: { caseId: 'read', claimIds: ['read'] } })
  store.finishCase('read', { status: 'passed', artifacts: [artifact.id] }); store.seal()
  const ledger = new ClaimLedger({ path: join(directory, 'claims'), plan, evidenceStore: store }); t.after(() => ledger.close())
  return ledger
}
const observed = { caseIds: ['read'], observedCapabilities: ['api'], runtimeFidelity: { directory: 'stateful-simulator' } }

test('claim coverage validates world, contract, full selected closure and unknown counts independently of complete', t => {
  const directory = temp(t), plan = compileWorkloadPack(pack()), ledger = evidence(t, directory, plan)
  const valid = { worldId: 'world', contractDigest: plan.boundaries[0].providerContract.digest, observedOperations: ['directory.get', 'directory.health'], complete: true, unknownCount: 0 }
  assert.equal(ledger.evaluate('read', observed).status, 'incomplete')
  for (const patch of [
    { worldId: 'other' }, { contractDigest: `sha256:${'f'.repeat(64)}` }, { observedOperations: [] },
    { observedOperations: ['directory.get'] }, { observedOperations: ['directory.get', 'directory.health', 'directory.unused'] },
    { observedOperations: ['directory.get', 'directory.health', 'directory.get'] }, { observedOperations: 'directory.get,directory.health' },
    { unknownCount: 1 }, { unknownCount: -1 }, { unknownCount: '0' }, { unknownCount: undefined }, { complete: false }, { complete: 'true' },
  ]) assert.equal(ledger.evaluate('read', { ...observed, providerCoverage: { directory: { ...valid, ...patch } } }).status, 'incomplete', JSON.stringify(patch))
  const verdict = ledger.evaluate('read', { ...observed, providerCoverage: { directory: valid } })
  assert.equal(verdict.status, 'proven'); assert.equal(verdict.worldId, 'world'); assert.deepEqual(verdict.providerCoverage.directory, valid)
  assert.equal(ledger.evaluate('read', { ...observed, runtimeFidelity: { directory: 'function-fake' }, providerCoverage: { directory: valid } }).status, 'incomplete')
  const unscoped = evidence(t, join(directory, 'unscoped'), plan, null)
  assert.equal(unscoped.evaluate('read', { ...observed, providerCoverage: { directory: valid } }).status, 'incomplete')
})

test('actual unknown provider request prevents renewed proof and stays incomplete after provider restart', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'worlds-provider-integration-')), plan = compileWorkloadPack(pack()), ledger = evidence(t, directory, plan)
  const options = { directory: join(directory, 'providers'), worldId: 'world', contract: plan.boundaries[0].providerContract }
  let world = new ProviderWorld(options); t.after(async () => { await world.close(); rmSync(directory, { recursive: true, force: true }) })
  const endpoints = await world.start()
  assert.equal((await fetch(`${endpoints.directory}/users/one`)).status, 200)
  assert.equal((await fetch(`${endpoints.directory}/health`)).status, 200)
  assert.equal(ledger.evaluate('read', { ...observed, providerCoverage: { directory: world.coverage() } }).status, 'proven')
  assert.equal((await fetch(`${endpoints.directory}/unused`)).status, 501)
  assert.equal(ledger.evaluate('read', { ...observed, providerCoverage: { directory: world.coverage() } }).status, 'incomplete')
  await world.close(); world = new ProviderWorld(options)
  assert.equal(world.coverage().unknownCount, 1)
  assert.equal(ledger.evaluate('read', { ...observed, providerCoverage: { directory: world.coverage() } }).status, 'incomplete')
})
