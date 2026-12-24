import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { DurableJournal, MutationLedger, RecipeRunner, contentDigest, createCheckpoint, restoreCheckpoint, verifyCheckpoint, compareTwins } from '../src/state/state.mjs'

const temp = t => { const path = mkdtempSync(join(tmpdir(), 'worlds-state-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path }
const ledgerAt = path => new MutationLedger({ path: join(path, 'mutations.jsonl'), worldId: 'w', leaseId: 'l' })
function fixture() {
  const state = new Map(); const calls = []
  const adapter = {
    async inspect(c) { calls.push(`inspect:${c.recipe.id}`); return { exists: state.has(c.idempotencyKey), value: state.get(c.idempotencyKey) ?? null } },
    async apply(c) { calls.push(`apply:${c.recipe.id}`); const value = { id: c.recipe.id, dependencies: c.dependencies }; state.set(c.idempotencyKey, value); return { key: c.idempotencyKey } },
    async read(c) { calls.push(`read:${c.recipe.id}`); return state.get(c.idempotencyKey) ?? null },
    async verify(value, c) { return value?.id === c.recipe.id },
    async compensate(c) { calls.push(`compensate:${c.recipe.id}`); state.delete(c.idempotencyKey) },
    async verifyRestored(c) { return !state.has(c.idempotencyKey) },
  }
  const recipes = [
    { id: 'a', version: '1', domain: 'database', adapter: 'protocol' },
    { id: 'b', version: '1', domain: 'queue', adapter: 'protocol', dependsOn: ['a'] },
    { id: 'c', version: '1', domain: 'provider', adapter: 'protocol', dependsOn: ['b'] },
  ]
  return { state, calls, adapter, recipes }
}

test('journal excludes concurrent writer and recovers only a torn tail', t => {
  const path = join(temp(t), 'journal')
  const journal = new DurableJournal(path)
  const first = journal.append('example', { b: 2, a: 1 })
  assert.throws(() => new DurableJournal(path), /live writer/)
  journal.close()
  appendFileSync(path, '{"seq":2,"incomplete":')
  const recovered = new DurableJournal(path)
  assert.deepEqual(recovered.entries, [first])
  recovered.append('next', {})
  recovered.close()
  const bytes = readFileSync(path, 'utf8').replace('"b":2', '"b":3')
  writeFileSync(path, bytes)
  assert.throws(() => new DurableJournal(path), /corrupt/)
})

test('journal survives abrupt process exit with durable intent and stale lock recovery', t => {
  const path = join(temp(t), 'journal')
  const source = `import { DurableJournal } from ${JSON.stringify(new URL('../src/state/state.mjs',import.meta.url).href)}; const j = new DurableJournal(${JSON.stringify(path)}); j.append('intent', { key: 'owned' }); process.exit(0)`
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', source]).status, 0)
  const recovered = new DurableJournal(path)
  assert.equal(recovered.entries[0].type, 'intent')
  recovered.close()
})

test('journal rejects non-JSON receipts and wrong world/lease reuse', t => {
  const path = temp(t); const ledger = ledgerAt(path)
  assert.throws(() => ledger.journal.append('bad', { value: NaN }), /finite JSON/)
  ledger.close()
  assert.throws(() => new MutationLedger({ path: join(path, 'mutations.jsonl'), worldId: 'other', leaseId: 'l' }), /identity mismatch/)
})

test('recipe DAG reads back independent state, resumes without duplicate create, then compensates in reverse order', async t => {
  const path = temp(t); const f = fixture(); let ledger = ledgerAt(path)
  let runner = new RecipeRunner({ ledger, adapters: { protocol: f.adapter } })
  const outputs = await runner.seed([...f.recipes].reverse())
  assert.equal(outputs.c.dependencies.b.id, 'b')
  assert.deepEqual(f.calls.filter(call => call.startsWith('apply')), ['apply:a', 'apply:b', 'apply:c'])
  assert.equal(ledger.pristine, false)
  ledger.close(); ledger = ledgerAt(path); t.after(() => ledger.close())
  runner = new RecipeRunner({ ledger, adapters: { protocol: f.adapter } })
  await runner.seed(f.recipes)
  assert.equal(f.calls.filter(call => call.startsWith('apply')).length, 3)
  assert.equal((await runner.rollback(f.recipes)).pristine, true)
  assert.equal(f.state.size, 0)
  assert.deepEqual(f.calls.filter(call => call.startsWith('compensate')), ['compensate:c', 'compensate:b', 'compensate:a'])
})

for (const failAt of ['a', 'b', 'c']) test(`failure after ${failAt} external mutation but before receipt compensates all owned domains`, async t => {
  const f = fixture(); const ledger = ledgerAt(temp(t)); t.after(() => ledger.close())
  const apply = f.adapter.apply
  f.adapter.apply = async c => { const receipt = await apply(c); if (c.recipe.id === failAt) throw new Error('Lost response after create'); return receipt }
  const runner = new RecipeRunner({ ledger, adapters: { protocol: f.adapter } })
  await assert.rejects(runner.seed(f.recipes), error => error.message === 'Lost response after create' && error.cleanup.pristine)
  assert.equal(f.state.size, 0)
  assert.equal(ledger.pristine, true)
})

test('crash-window pending intent can reconcile without a receipt after restart', async t => {
  const path = temp(t); const f = fixture(); let ledger = ledgerAt(path)
  const recipe = f.recipes[0]; const key = 'w/l/a'
  ledger.intent({ id: 'a', domain: recipe.domain, recipeDigest: contentDigest(recipe), idempotencyKey: key, before: { exists: false, value: null }, dependencies: [], dependencyOutputs: {} })
  f.state.set(key, { id: 'a' })
  ledger.close(); ledger = ledgerAt(path); t.after(() => ledger.close())
  const result = await new RecipeRunner({ ledger, adapters: { protocol: f.adapter } }).recover(f.recipes)
  assert.equal(result.pristine, true)
  assert.equal(f.state.size, 0)
})

test('dishonest apply result cannot replace readback and cleanup failure preserves original failure', async t => {
  const f = fixture(); const ledger = ledgerAt(temp(t)); t.after(() => ledger.close())
  f.adapter.read = async () => ({ id: 'incorrect' })
  f.adapter.compensate = async () => { throw new Error('provider down') }
  const runner = new RecipeRunner({ ledger, adapters: { protocol: f.adapter } })
  await assert.rejects(runner.seed(f.recipes), error => /postcondition failed/.test(error.message) && !error.cleanup.pristine && error.cleanup.results[0].error === 'provider down')
  assert.equal(ledger.mutations[0].status, 'dirty')
})

test('borrowed data is verified but never owned or deleted; cyclic recipes do not mutate', async t => {
  const f = fixture(); const ledger = ledgerAt(temp(t)); t.after(() => ledger.close())
  f.state.set('w/l/a', { id: 'a' })
  const runner = new RecipeRunner({ ledger, adapters: { protocol: f.adapter } })
  await runner.seed([f.recipes[0]])
  await runner.rollback([f.recipes[0]])
  assert.equal(f.state.size, 1)
  assert.equal(ledger.mutations.length, 0)
  await assert.rejects(runner.seed([{ ...f.recipes[0], dependsOn: ['b'] }, f.recipes[1]]), /cycle/)
  assert.equal(ledger.mutations.length, 0)
})

function checkpointFixture() {
  const values = { database: { rows: [] }, queue: { messages: [] }, cache: {}, objects: {}, identity: {}, browser: {}, provider: {}, clock: { now: 1 } }
  const domains = Object.fromEntries(Object.keys(values).map(name => [name, {
    async quiesce() { return true }, async snapshot() { return structuredClone(values[name]) }, async inspect() { return structuredClone(values[name]) }, async restore(value) { values[name] = structuredClone(value) },
  }]))
  return { values, domains }
}

test('checkpoint detects every declared state-domain mutation and verifies restore', async () => {
  const { values, domains } = checkpointFixture()
  const checkpoint = await createCheckpoint({ name: 'clean', worldId: 'w', domains })
  assert.equal((await verifyCheckpoint(checkpoint, domains)).pristine, true)
  for (const domain of Object.keys(domains)) {
    values[domain].residue = 'dirty'
    assert.equal((await verifyCheckpoint(checkpoint, domains)).pristine, false, domain)
    assert.equal((await restoreCheckpoint(checkpoint, domains)).pristine, true, domain)
  }
  assert.equal((await verifyCheckpoint(checkpoint, { ...domains, undeclared: domains.cache })).pristine, false)
  checkpoint.domains.database.stateDigest = contentDigest({ forged: true })
  await assert.rejects(verifyCheckpoint(checkpoint, domains), /corrupt/)
})

test('excluded domains, non-quiescence and failed restore cannot claim pristine', async () => {
  const { domains } = checkpointFixture()
  const partial = await createCheckpoint({ name: 'partial', worldId: 'w', domains: { database: domains.database }, declaredDomains: ['database', 'queue'], excludedDomains: ['queue'] })
  assert.equal((await verifyCheckpoint(partial, { database: domains.database })).pristine, false)
  const checkpoint = await createCheckpoint({ name: 'clean', worldId: 'w', domains })
  domains.queue.quiesce = async () => false
  assert.equal((await restoreCheckpoint(checkpoint, domains)).pristine, false)
  await assert.rejects(createCheckpoint({ name: 'not-clean', worldId: 'w', domains }), /quiesce/)
})

test('counterfactual comparison isolates observation deltas and rejects setup drift', () => {
  const setup = { checkpointDigest: contentDigest('checkpoint'), scenarioDigest: contentDigest('input'), clock: 100, identityDigest: contentDigest('actors'), boundaryStateDigest: contentDigest('providers') }
  const baseline = { ...setup, revision: 'old', observations: { http: { status: 200 }, rows: [1] } }
  const candidate = { ...setup, revision: 'new', observations: { http: { status: 500 }, rows: [1] } }
  const result = compareTwins(baseline, candidate)
  assert.equal(result.comparable, true)
  assert.deepEqual(result.differences, [{ path: '/http/status', baseline: { value: 200 }, candidate: { value: 500 } }])
  assert.equal(compareTwins(baseline, { ...candidate, clock: 101 }).comparable, false)
})

test('failed child compensation retains dependencies while unrelated cleanup continues', async t => {
  const f = fixture(); const ledger = ledgerAt(temp(t)); t.after(() => ledger.close())
  const runner = new RecipeRunner({ ledger, adapters: { protocol: f.adapter } })
  const recipes = [...f.recipes, { id: 'independent', version: '1', domain: 'cache', adapter: 'protocol' }]
  await runner.seed(recipes)
  const compensate = f.adapter.compensate
  f.adapter.compensate = async c => { if (c.recipe.id === 'c') throw new Error('provider unavailable'); return compensate(c) }
  const result = await runner.rollback(recipes)
  assert.equal(result.pristine, false)
  assert.equal(f.state.has('w/l/independent'), false)
  assert.equal(f.state.has('w/l/a'), true)
  assert.equal(f.state.has('w/l/b'), true)
  assert.equal(f.state.has('w/l/c'), true)
  f.adapter.compensate = compensate
  assert.equal((await runner.recover(recipes)).pristine, true)
})

test('checkpoint requires a nonempty inventory and fences all domains before inspecting', async () => {
  await assert.rejects(createCheckpoint({ name: 'empty', worldId: 'w', domains: {} }), /Invalid checkpoint domains/)
  const calls = []
  const adapter = name => ({ async quiesce() { calls.push(`fence:${name}`); return true }, async snapshot() { return {} }, async inspect() { calls.push(`inspect:${name}`); return {} } })
  const domains = { a: adapter('a'), b: adapter('b') }
  const checkpoint = await createCheckpoint({ name: 'clean', worldId: 'w', domains })
  calls.length = 0
  assert.equal((await verifyCheckpoint(checkpoint, domains)).pristine, true)
  assert.deepEqual(calls, ['fence:a', 'fence:b', 'inspect:a', 'inspect:b'])
})
