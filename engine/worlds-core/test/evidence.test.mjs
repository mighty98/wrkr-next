import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contentDigest, MutationLedger, createCheckpoint } from '../src/state/state.mjs'
import { EvidenceStore, ClaimLedger, ImpactGraph, PristineAuthority, CertifiedPool } from '../src/evidence/evidence.mjs'

const temp = t => { const path = mkdtempSync(join(tmpdir(), 'worlds-evidence-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path }
const plan = { digest: contentDigest('plan'), claims: [{ id: 'deliver', requiresCapabilities: ['mail.send'], minimumBoundaryFidelity: { email: 'stateful-simulator' }, requiredEvidenceKinds: ['assertion', 'email'] }] }
function evidenceFixture(directory) {
  const store = new EvidenceStore({ directory, runId: 'run', planDigest: plan.digest })
  store.startCase('delivery')
  const artifacts = ['assertion', 'email'].map(kind => store.addArtifact({ kind, bytes: `${kind} result`, metadata: { caseId: 'delivery', claimIds: ['deliver'] } }))
  store.finishCase('delivery', { status: 'passed', artifacts: artifacts.map(item => item.id) })
  return { store, artifacts }
}
const complete = { caseIds: ['delivery'], runtimeFidelity: { email: 'stateful-simulator' }, observedCapabilities: ['mail.send'] }

test('incremental evidence survives restart and a later case failure without losing earlier proof', t => {
  const path = temp(t); let { store } = evidenceFixture(path)
  store.startCase('later-case'); store.close()
  store = new EvidenceStore({ directory: path, runId: 'run', planDigest: plan.digest }); t.after(() => store.close())
  assert.deepEqual(store.cases.map(item => item.status), ['passed', 'running'])
  store.finishCase('later-case', { status: 'failed', error: 'worker stopped' })
  const capsule = store.seal({ cleanup: { pristine: false, error: 'cleanup failed independently' } })
  assert.equal(store.verifyCapsule(capsule), true)
  assert.throws(() => store.startCase('after-seal'), /sealed/)
  const ledger = new ClaimLedger({ path: join(path, 'claims.jsonl'), plan, evidenceStore: store }); t.after(() => ledger.close())
  assert.equal(ledger.evaluate('deliver', complete).status, 'proven')
  assert.equal(ledger.evaluate('deliver', { ...complete, caseIds: ['later-case'] }).status, 'failed')
})

test('claim verdict fails closed for missing evidence, case binding, runtime capabilities and fidelity', t => {
  const path = temp(t); const { store } = evidenceFixture(path); t.after(() => store.close())
  const ledger = new ClaimLedger({ path: join(path, 'claims'), plan, evidenceStore: store }); t.after(() => ledger.close())
  assert.equal(ledger.evaluate('deliver', complete).status, 'incomplete', 'unsealed evidence')
  store.seal()
  assert.equal(ledger.evaluate('deliver').status, 'incomplete')
  assert.equal(ledger.evaluate('deliver', { ...complete, runtimeFidelity: { email: 'function-fake' } }).status, 'incomplete')
  assert.equal(ledger.evaluate('deliver', { ...complete, observedCapabilities: [] }).status, 'incomplete')
  assert.equal(ledger.evaluate('deliver', { ...complete, caseIds: ['not-run'] }).status, 'incomplete')
  assert.equal(ledger.evaluate('deliver', complete).status, 'proven')
})

test('blob tampering invalidates a sealed capsule and stronger verdicts', t => {
  const path = temp(t); const { store, artifacts } = evidenceFixture(path); t.after(() => store.close())
  const capsule = store.seal()
  writeFileSync(join(path, 'blobs', artifacts[0].digest.slice(7)), 'forged')
  assert.equal(store.verifyArtifact(artifacts[0].id), false)
  assert.equal(store.verifyCapsule(capsule), false)
  const ledger = new ClaimLedger({ path: join(path, 'claims'), plan, evidenceStore: store }); t.after(() => ledger.close())
  assert.equal(ledger.evaluate('deliver', complete).status, 'incomplete')
})

test('passed cases require intact evidence bound to that case; claim binding cannot be borrowed', t => {
  const path = temp(t)
  const store = new EvidenceStore({ directory: path, runId: 'run', planDigest: plan.digest }); t.after(() => store.close())
  store.startCase('delivery'); store.startCase('other')
  assert.throws(() => store.finishCase('delivery', { status: 'passed' }), /requires durable/)
  const unrelated = store.addArtifact({ kind: 'assertion', bytes: 'pass', metadata: { caseId: 'other', claimIds: ['deliver'] } })
  assert.throws(() => store.finishCase('delivery', { status: 'passed', artifacts: [unrelated.id] }), /another case/)
  const unbound = store.addArtifact({ kind: 'assertion', bytes: 'pass', metadata: { caseId: 'delivery', claimIds: ['different-claim'] } })
  store.finishCase('delivery', { status: 'passed', artifacts: [unbound.id] }); store.seal()
  const ledger = new ClaimLedger({ path: join(path, 'claims'), plan, evidenceStore: store }); t.after(() => ledger.close())
  assert.equal(ledger.evaluate('deliver', complete).status, 'incomplete')
})

test('runtime-discovered impact edge invalidates affected proof durably until expanded coverage is proven', t => {
  const path = temp(t); const declaration = { path: join(path, 'impact'), nodes: ['web', 'worker', 'cache', 'unrelated'], edges: [{ from: 'web', to: 'worker' }] }
  let graph = new ImpactGraph(declaration)
  graph.recordProof({ claimId: 'deliver', roots: ['web'], evidenceDigest: contentDigest('trace1'), coveredEdges: declaration.edges })
  graph.recordProof({ claimId: 'other', roots: ['unrelated'], evidenceDigest: contentDigest('trace2'), coveredEdges: [] })
  assert.equal(graph.proofStatus('deliver'), 'current')
  assert.deepEqual(graph.observe({ from: 'worker', to: 'cache', evidenceDigest: contentDigest('trace3') }), { expanded: true, invalidatedClaims: ['deliver'] })
  assert.equal(graph.proofStatus('other'), 'current')
  graph.close(); graph = new ImpactGraph(declaration); t.after(() => graph.close())
  assert.equal(graph.proofStatus('deliver'), 'invalidated')
  assert.throws(() => graph.recordProof({ claimId: 'deliver', roots: ['web'], evidenceDigest: contentDigest('trace4'), coveredEdges: declaration.edges }), /omits/)
  graph.recordProof({ claimId: 'deliver', roots: ['web'], evidenceDigest: contentDigest('trace5'), coveredEdges: graph.edges })
  assert.equal(graph.proofStatus('deliver'), 'current')
  const { store } = evidenceFixture(join(path, 'evidence')); t.after(() => store.close()); store.seal()
  const ledger = new ClaimLedger({ path: join(path, 'claims'), plan, evidenceStore: store }); t.after(() => ledger.close())
  assert.equal(ledger.evaluate('deliver', { ...complete, impactGraph: graph }).status, 'proven')
  graph.observe({ from: 'cache', to: 'new-service', evidenceDigest: contentDigest('trace6') })
  assert.equal(ledger.evaluate('deliver', { ...complete, impactGraph: graph }).status, 'incomplete')
})

async function poolFixture(t) {
  const path = temp(t); let now = 1000
  const state = { database: {}, queue: {}, cache: {}, object: {}, browser: {}, identity: {}, clock: {} }
  const domains = Object.fromEntries(Object.keys(state).map(name => [name, { async quiesce() { return true }, async snapshot() { return structuredClone(state[name]) }, async inspect() { return structuredClone(state[name]) }, async restore(value) { state[name] = value } }]))
  const checkpoint = await createCheckpoint({ name: 'clean', worldId: 'world', domains })
  const ledger = new MutationLedger({ path: join(path, 'mutations'), worldId: 'world', leaseId: 'seed' }); t.after(() => ledger.close())
  const keys = generateKeyPairSync('ed25519')
  const authority = new PristineAuthority({ ...keys, now: () => now })
  const bindings = Object.fromEntries(['artifactDigest', 'schemaDigest', 'recipeDigest', 'policyDigest', 'boundaryDigest'].map(key => [key, contentDigest(key)])); bindings.checkpointDigest = checkpoint.digest
  const issue = () => authority.issue({ worldId: 'world', bindings, checkpoint, domains, ledger, ttlMs: 1000 })
  return { path, state, domains, checkpoint, ledger, authority, bindings, issue, setNow: value => { now = value } }
}

test('signed pristine certificates bind every world input and reject tampering, dirty state and expiry', async t => {
  const f = await poolFixture(t); const certificate = await f.issue()
  const expected = { worldId: 'world', bindings: f.bindings, ledgerHead: f.ledger.journal.head }
  assert.equal(f.authority.verify(certificate, expected), true)
  assert.equal(f.authority.verify({ ...certificate, worldId: 'other' }, { ...expected, worldId: 'other' }), false)
  assert.equal(f.authority.verify(certificate, { ...expected, bindings: { ...f.bindings, schemaDigest: contentDigest('different') } }), false)
  for (const name of Object.keys(f.state)) { f.state[name].dirty = true; await assert.rejects(f.issue(), /verification failed/); delete f.state[name].dirty }
  f.setNow(2000)
  assert.equal(f.authority.verify(certificate, expected), false)
})

test('pool rechecks live state on checkout and never leases a mutated certified world', async t => {
  const f = await poolFixture(t); const certificate = await f.issue()
  const pool = new CertifiedPool({ path: join(f.path, 'pool'), authority: f.authority }); t.after(() => pool.close())
  await pool.admit({ ...f, certificate })
  f.state.cache.untrackedMutation = true
  await assert.rejects(pool.lease({ worldId: 'world', bindings: f.bindings }), /pristine verification failed/)
  await assert.rejects(pool.lease({ worldId: 'world', bindings: f.bindings }), /unavailable/)
})

test('pool certificate consumption survives restart and outstanding lease prevents alternate-certificate double lease', async t => {
  const f = await poolFixture(t); const certificate = await f.issue(); const alternate = await f.issue()
  let pool = new CertifiedPool({ path: join(f.path, 'pool'), authority: f.authority })
  await pool.admit({ ...f, certificate })
  const leased = await pool.lease({ worldId: 'world', bindings: f.bindings })
  assert.ok(leased.leaseId)
  pool.close(); pool = new CertifiedPool({ path: join(f.path, 'pool'), authority: f.authority }); t.after(() => pool.close())
  await assert.rejects(pool.admit({ ...f, certificate }), /already been consumed/)
  await assert.rejects(pool.admit({ ...f, certificate: alternate }), /outstanding pool lease/)
  await assert.rejects(pool.release({ ...f, worldId: 'world', leaseId: 'wrong', certificate: alternate }), /identity mismatch/)
  await assert.rejects(pool.release({ ...f, worldId: 'world', leaseId: leased.leaseId, certificate }), /fresh certificate/)
  await pool.release({ ...f, worldId: 'world', leaseId: leased.leaseId, certificate: alternate })
  assert.ok((await pool.lease({ worldId: 'world', bindings: f.bindings })).leaseId)
})

test('pool operations serialize one world during async live verification', async t => {
  const f = await poolFixture(t); const certificate = await f.issue()
  const pool = new CertifiedPool({ path: join(f.path, 'pool'), authority: f.authority }); t.after(() => pool.close())
  await pool.admit({ ...f, certificate })
  const outcomes = await Promise.allSettled([pool.lease({ worldId: 'world', bindings: f.bindings }), pool.lease({ worldId: 'world', bindings: f.bindings })])
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(outcomes.filter(item => item.status === 'rejected').length, 1)
})

test('certificate issuance refuses a ledger changed during asynchronous state verification', async t => {
  const f = await poolFixture(t)
  f.domains.queue.quiesce = async () => { f.ledger.journal.append('verification.concurrent-change', {}); return true }
  await assert.rejects(f.issue(), /ledger changed/)
})

test('pool checkout refuses ledger changes during asynchronous verification', async t => {
  const f = await poolFixture(t); const certificate = await f.issue()
  const pool = new CertifiedPool({ path: join(f.path, 'pool'), authority: f.authority }); t.after(() => pool.close())
  await pool.admit({ ...f, certificate })
  f.domains.queue.quiesce = async () => { f.ledger.journal.append('verification.concurrent-change', {}); return true }
  await assert.rejects(pool.lease({ worldId: 'world', bindings: f.bindings }), /pristine verification failed/)
})

test('claim identifiers must be exact arrays rather than substring matches', t => {
  const path = temp(t); const { store } = evidenceFixture(path); t.after(() => store.close()); store.seal()
  const ledger = new ClaimLedger({ path: join(path, 'claims'), plan, evidenceStore: store }); t.after(() => ledger.close())
  assert.throws(() => ledger.evaluate('deliver', { ...complete, observedCapabilities: 'prefix-mail.send-suffix' }), /arrays of identifiers/)
  assert.throws(() => ledger.evaluate('deliver', { ...complete, caseIds: 'delivery' }), /arrays of identifiers/)
})

test('pool checkout rejects a certificate expiring during asynchronous verification', async t => {
  const f = await poolFixture(t); const certificate = await f.issue()
  const pool = new CertifiedPool({ path: join(f.path, 'pool'), authority: f.authority }); t.after(() => pool.close())
  await pool.admit({ ...f, certificate })
  f.domains.queue.quiesce = async () => { f.setNow(2000); return true }
  await assert.rejects(pool.lease({ worldId: 'world', bindings: f.bindings }), /pristine verification failed/)
})

test('optional evidence world scope is durable and cannot be reassigned on restart', t => {
  const directory = temp(t)
  const options = { directory, runId: 'scoped-run', planDigest: contentDigest('scoped-plan'), worldId: 'world-a' }
  let store = new EvidenceStore(options)
  const capsule = store.seal()
  assert.equal(capsule.worldId, 'world-a')
  store.close()
  assert.throws(() => new EvidenceStore({ ...options, worldId: 'world-b' }), /identity mismatch/)
  assert.throws(() => new EvidenceStore({ directory, runId: options.runId, planDigest: options.planDigest }), /identity mismatch/)
  store = new EvidenceStore(options); t.after(() => store.close())
  assert.equal(store.worldId, 'world-a')
  assert.equal(store.verifyCapsule(capsule), true)
})

test('claim journal cannot mix scoped worlds with an identical run and plan ID', t => {
  const directory = temp(t)
  const makeStore = worldId => new EvidenceStore({ directory: join(directory, worldId), worldId, runId: 'same-run', planDigest: plan.digest })
  const first = makeStore('world-a'), second = makeStore('world-b')
  t.after(() => { first.close(); second.close() })
  const path = join(directory, 'claims')
  const ledger = new ClaimLedger({ path, plan, evidenceStore: first }); ledger.close()
  assert.throws(() => new ClaimLedger({ path, plan, evidenceStore: second }), /identity mismatch/)
})
test('evidence scope cannot be rebound after durable run opening',t=>{
 const directory=mkdtempSync(join(tmpdir(),'pw-evidence-scope-immutable-'));
 const store=new EvidenceStore({directory,runId:'run',planDigest:'sha256:'+'a'.repeat(64)});
 t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
 assert.throws(()=>{store.worldId='invented-world';},TypeError);
 assert.equal(store.worldId,undefined);
});
