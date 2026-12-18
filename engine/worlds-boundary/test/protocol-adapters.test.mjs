import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RecipeRunner, MutationLedger } from '@thewrkr/worlds-core/state/state'
import { createExecRecipeAdapter, createHttpRecipeAdapter } from '../src/core/protocol-adapters.mjs'

const predicates = { exists: { equals: 1 }, postcondition: { equals: { ref: 'input.value' } }, restored: { equals: 0 } }
const context = { worldId: 'world', leaseId: 'lease', idempotencyKey: 'world/lease/item', input: { value: 'hello' }, dependencies: {}, before: { exists: false }, receipt: null, recipe: { id: 'item' } }
const commands = { inspect: { argv: ['redis-cli', '--json', 'EXISTS', { ref: 'idempotencyKey' }] }, apply: { argv: ['redis-cli', '--json', 'SET', { ref: 'idempotencyKey' }, { ref: 'input.value' }] }, read: { argv: ['redis-cli', '--json', 'GET', { ref: 'idempotencyKey' }] }, compensate: { argv: ['redis-cli', '--json', 'DEL', { ref: 'idempotencyKey' }] }, verifyRestored: { argv: ['redis-cli', '--json', 'EXISTS', { ref: 'idempotencyKey' }] } }

test('exec adapter emits literal argv, validates runtime receipts and independently reads state', async () => {
  const calls = []; const receipts = []; const state = new Map()
  const runtime = { async exec(worldId, component, argv) {
    calls.push({ worldId, component, argv })
    const [,, command, key, value] = argv
    let result
    if (command === 'EXISTS') result = state.has(key) ? 1 : 0
    if (command === 'SET') { state.set(key, value); result = 'OK' }
    if (command === 'GET') result = state.get(key) ?? null
    if (command === 'DEL') result = state.delete(key) ? 1 : 0
    return { exitCode: 0, stdout: JSON.stringify(result), stderr: '', durationMs: 1 }
  } }
  const adapter = createExecRecipeAdapter({ runtime, worldId: 'world', component: 'redis', commands, ...predicates, onReceipt: receipt => receipts.push(receipt) })
  const literal = { ...context, input: { value: '$(should stay data); "quoted"' } }
  assert.equal((await adapter.inspect(literal)).exists, false)
  await adapter.apply(literal)
  assert.equal(await adapter.verify(await adapter.read(literal), literal), true)
  assert.equal(calls[1].argv.at(-1), literal.input.value)
  await adapter.compensate(literal)
  assert.equal(await adapter.verifyRestored(literal), true)
  assert.equal(receipts.length, 5)
  await assert.rejects(adapter.apply({ ...literal, worldId: 'another' }), /another world/)
})

test('exec adapter rejects unsupported declarations, invalid JSON, nonzero exits and oversized receipts', async () => {
  const make = result => createExecRecipeAdapter({ runtime: { async exec() { return result } }, worldId: 'world', component: 'redis', commands, ...predicates, maxOutputBytes: 16 })
  await assert.rejects(make({ exitCode: 0, stdout: 'not-json', stderr: '' }).read(context), /did not return JSON/)
  await assert.rejects(make({ exitCode: 9, stdout: '', stderr: 'failed' }).read(context), /exit 9/)
  await assert.rejects(make({ exitCode: 0, stdout: '"' + 'x'.repeat(32) + '"', stderr: '' }).read(context), /budget/)
  assert.throws(() => createExecRecipeAdapter({ runtime: { exec() {} }, worldId: 'world', component: 'redis', commands: { ...commands, apply: { argv: 'sh unsafe' } }, ...predicates }), /argv/)
})

async function serverFixture(t) {
  const state = new Map(); const calls = []; let mode = 'normal'
  const server = createServer(async (request, response) => {
    calls.push({ method: request.method, key: request.headers['idempotency-key'] })
    if (mode === 'redirect') { response.writeHead(302, { location: 'http://127.0.0.1:1/private' }); response.end(); return }
    if (mode === 'oversize') { response.end(JSON.stringify('x'.repeat(1000))); return }
    const key = request.headers['idempotency-key']; const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    if (request.method === 'PUT') { state.set(key, JSON.parse(Buffer.concat(chunks))); response.end(JSON.stringify({ accepted: true })); return }
    if (request.method === 'DELETE') { state.delete(key); response.end('{}'); return }
    response.end(JSON.stringify({ exists: state.has(key), value: state.get(key) ?? null }))
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const declarations = { inspect: { method: 'GET', path: '/state', statuses: [200] }, apply: { method: 'PUT', path: '/state', body: { ref: 'input.value' }, statuses: [200] }, read: { method: 'GET', path: '/state', statuses: [200] }, compensate: { method: 'DELETE', path: '/state', statuses: [200] }, verifyRestored: { method: 'GET', path: '/state', statuses: [200] } }
  const options = { origin, commands: declarations, exists: { path: '/exists', equals: true }, postcondition: { path: '/value', equals: { ref: 'input.value' } }, restored: { path: '/exists', equals: false } }
  return { state, calls, options, setMode(value) { mode = value } }
}

test('actual loopback HTTP recipe seeds, reads back and compensates with persistent ledger', async t => {
  const fixture = await serverFixture(t)
  const path = mkdtempSync(join(tmpdir(), 'worlds-protocol-')); t.after(() => rmSync(path, { recursive: true, force: true }))
  const ledger = new MutationLedger({ path: join(path, 'ledger'), worldId: 'world', leaseId: 'lease' }); t.after(() => ledger.close())
  const receipts = []
  const adapter = createHttpRecipeAdapter({ ...fixture.options, onReceipt: receipt => receipts.push(receipt) })
  const runner = new RecipeRunner({ ledger, adapters: { fixture: adapter } })
  const recipes = [{ id: 'item', adapter: 'fixture', version: 'v1', domain: 'http-provider', input: { value: { nested: ['hello', 42] } } }]
  assert.deepEqual((await runner.seed(recipes)).item.value, recipes[0].input.value)
  assert.equal(fixture.state.size, 1)
  assert.equal((await runner.rollback(recipes)).pristine, true)
  assert.equal(fixture.state.size, 0)
  assert.deepEqual(receipts.map(item => item.operation), ['inspect', 'apply', 'read', 'compensate', 'verifyRestored'])
  assert.ok(fixture.calls.every(call => call.key === 'world/lease/item'))
})

test('HTTP adapter rejects origin escapes, redirects and unbounded response data', async t => {
  const fixture = await serverFixture(t)
  assert.throws(() => createHttpRecipeAdapter({ ...fixture.options, origin: 'http://localhost:1234' }), /numeric loopback/)
  assert.throws(() => createHttpRecipeAdapter({ ...fixture.options, commands: { ...fixture.options.commands, apply: { method: 'PUT', path: '//another.invalid/path', statuses: [200] } } }), /relative path/)
  const adapter = createHttpRecipeAdapter({ ...fixture.options, maxOutputBytes: 100 })
  fixture.setMode('redirect')
  await assert.rejects(adapter.inspect(context), /HTTP 302/)
  fixture.setMode('oversize')
  await assert.rejects(adapter.inspect(context), /budget/)
})
