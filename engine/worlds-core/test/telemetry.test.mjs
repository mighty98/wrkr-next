import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TelemetryReceiver, parseTraceparent, parseOtlpJson } from '../src/telemetry/telemetry.mjs'
import { EvidenceStore, ClaimLedger } from '../src/evidence/evidence.mjs'
import { contentDigest } from '../src/state/state.mjs'

const traceId = '0123456789abcdef0123456789abcdef', spanId = '0123456789abcdef'
const attr = (key, value) => ({ key, value: { stringValue: value } })
const base = { worldId: 'world-a', runId: 'observations', planDigest: contentDigest('plan'), nodes: ['web', 'worker', 'cache', 'queue', 'unrelated'], edges: [{ from: 'web', to: 'worker' }], claimIds: ['delivery', 'unrelated'], services: { frontend: 'web', worker: 'worker', cache: 'cache' }, peers: { 'cache.internal': 'cache' }, destinations: { 'jobs.ready': 'queue' } }
const packet = (overrides = {}) => ({ resourceSpans: [{ resource: { attributes: [attr('service.name', 'worker'), attr('worlds.world_id', overrides.worldId ?? 'world-a'), attr('worlds.tenant_id', overrides.tenantId ?? 'tenant-a'), attr('worlds.actor_id', 'actor-a'), attr('secret', 'TOP-SECRET-DO-NOT-STORE')] }, scopeSpans: [{ scope: { name: 'private scope' }, spans: [{ traceId: overrides.traceId ?? traceId, spanId, kind: 3, name: 'password=TOP-SECRET-DO-NOT-STORE', attributes: [attr('server.address', 'cache.internal'), attr('db.statement', 'TOP-SECRET-DO-NOT-STORE')], ...overrides.span }] }] }] })
const register = receiver => { receiver.evidence.startCase('case-a'); return receiver.registerTrace({ traceId, caseId: 'case-a', claimIds: ['delivery'], tenantId: 'tenant-a', actorId: 'actor-a' }) }
function temp(t) { const directory = mkdtempSync(join(tmpdir(), 'worlds-telemetry-')); t.after(() => rmSync(directory, { recursive: true, force: true })); return directory }
const post = (url, route, token, value, headers = {}) => fetch(url + route, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: typeof value === 'string' ? value : JSON.stringify(value) })

 test('actual OTLP JSON HTTP expands omitted worker-cache edge, invalidates earlier proven verdict and persists across restart', async t => {
  const directory = temp(t), options = { ...base, directory }
  let receiver = new TelemetryReceiver(options); t.after(() => receiver.stop()); let endpoints = await receiver.start()
  const prior = new EvidenceStore({ directory: join(directory, 'prior'), runId: 'prior', planDigest: base.planDigest }); t.after(() => prior.close())
  prior.startCase('prior-case'); const assertion = prior.addArtifact({ kind: 'assertion', bytes: 'case passed', metadata: { caseId: 'prior-case', claimIds: ['delivery'] } })
  prior.finishCase('prior-case', { status: 'passed', artifacts: [assertion.id] }); prior.seal()
  const ledger = new ClaimLedger({ path: join(directory, 'claims'), evidenceStore: prior, plan: { digest: base.planDigest, claims: [{ id: 'delivery', requiredEvidenceKinds: ['assertion'] }] } }); t.after(() => ledger.close())
  receiver.graph.recordProof({ claimId: 'delivery', roots: ['web'], evidenceDigest: assertion.digest, coveredEdges: base.edges })
  receiver.graph.recordProof({ claimId: 'unrelated', roots: ['unrelated'], evidenceDigest: assertion.digest, coveredEdges: [] })
  assert.equal(ledger.evaluate('delivery', { caseIds: ['prior-case'], impactGraph: receiver.graph }).status, 'proven')
  assert.equal((await post(endpoints.admin, '/cases', endpoints.adminToken, { caseId: 'case-a' })).status, 201)
  const registered = await post(endpoints.admin, '/traces', endpoints.adminToken, { traceparent: `00-${traceId}-${spanId}-01`, caseId: 'case-a', claimIds: ['delivery'], tenantId: 'tenant-a', actorId: 'actor-a' }); assert.equal(registered.status, 201)
  const response = await post(endpoints.http, '/v1/traces', endpoints.dataToken, packet()); assert.equal(response.status, 200); assert.deepEqual(await response.json(), {})
  assert.deepEqual(receiver.graph.closure(['web']), ['cache', 'web', 'worker'])
  assert.equal(receiver.graph.proofStatus('delivery'), 'invalidated'); assert.equal(receiver.graph.proofStatus('unrelated'), 'current')
  assert.equal(ledger.evaluate('delivery', { caseIds: ['prior-case'], impactGraph: receiver.graph }).status, 'incomplete')
  const evidence = receiver.evidence.artifacts[0]; assert.equal(evidence.kind, 'runtime-trace'); assert.deepEqual(evidence.metadata.claimIds, ['delivery']); assert.equal(evidence.metadata.caseId, 'case-a')
  assert.equal(receiver.evidence.verifyArtifact(evidence.id), true)
  for (const file of readdirSync(receiver.directory, { recursive: true }).filter(name => !name.endsWith('.lock'))) { try { assert.equal(readFileSync(join(receiver.directory, file), 'utf8').includes('TOP-SECRET-DO-NOT-STORE'), false) } catch (error) { if (error.code !== 'EISDIR') throw error } }
  await receiver.stop(); receiver = new TelemetryReceiver(options); endpoints = await receiver.start()
  assert.equal(receiver.graph.proofStatus('delivery'), 'invalidated'); assert.equal(receiver.evidence.verifyArtifact(evidence.id), true)
  const status = await fetch(endpoints.admin + '/status', { headers: { authorization: `Bearer ${endpoints.adminToken}` } }); assert.equal((await status.json()).proofs.delivery, 'invalidated')
  assert.equal((await post(endpoints.http, '/traces', endpoints.dataToken, {})).status, 404)
  assert.equal((await post(endpoints.admin, '/traces', endpoints.dataToken, {})).status, 401)
  assert.equal((await post(endpoints.http, '/v1/traces', endpoints.adminToken, packet())).status, 401)
})

test('unknown, expired, wrong tenant/world/actor and completed case correlations reject whole packet without evidence', async t => {
  let now = 1000; const receiver = new TelemetryReceiver({ ...base, directory: temp(t), now: () => now }); t.after(() => receiver.stop()); register(receiver)
  for (const value of [packet({ traceId: 'f'.repeat(32) }), packet({ worldId: 'world-b' }), packet({ tenantId: 'tenant-b' }), packet({ span: { attributes: [attr('worlds.actor_id', 'actor-b')] } })]) assert.throws(() => receiver.ingest(value), /correlation|Conflicting/)
  const missing = packet(); missing.resourceSpans[0].resource.attributes = missing.resourceSpans[0].resource.attributes.filter(item => item.key !== 'worlds.world_id'); assert.throws(() => receiver.ingest(missing), /world_id/)
  const batch = packet(); batch.resourceSpans.push(...packet({ tenantId: 'tenant-b', span: { spanId: 'f'.repeat(16) } }).resourceSpans); assert.throws(() => receiver.ingest(batch), /scope mismatch/)
  now += 300001; assert.throws(() => receiver.ingest(packet()), /expired/); assert.equal(receiver.evidence.artifacts.length, 0)
  assert.throws(() => receiver.registerTrace({ traceId: 'b'.repeat(32), caseId: 'case-a', claimIds: ['unknown'], tenantId: 'tenant-a' }), /Unknown trace claim/)
  assert.throws(() => receiver.registerTrace({ traceId: 'b'.repeat(32), traceparent: `00-${traceId}-${spanId}-01`, caseId: 'case-a', claimIds: ['delivery'], tenantId: 'tenant-a' }), /Conflicting trace/)
  now = 1000; receiver.evidence.finishCase('case-a', { status: 'skipped' }); assert.throws(() => receiver.ingest(packet()), /no longer running/)
})

test('durable evidence recovers graph invalidation after failure between artifact write and graph update', async t => {
  const options = { ...base, directory: temp(t) }; let receiver = new TelemetryReceiver(options); t.after(() => receiver.stop()); register(receiver)
  receiver.graph.recordProof({ claimId: 'delivery', roots: ['web'], evidenceDigest: contentDigest('proof'), coveredEdges: base.edges })
  receiver.graph.observe = () => { throw new Error('injected journal gap') }
  assert.throws(() => receiver.ingest(packet()), /journal gap/); const id = receiver.evidence.artifacts[0].id
  assert.equal(receiver.status().receipts.length, 0); await receiver.stop()
  receiver = new TelemetryReceiver(options)
  assert.equal(receiver.graph.proofStatus('delivery'), 'invalidated'); assert.equal(receiver.status().receipts[0].artifactId, id)
  assert.equal(receiver.status().receipts.length, 1)
})

test('JSON subset bounds transport, span counts, duplicate IDs and mapped endpoint semantics', async t => {
  const receiver = new TelemetryReceiver({ ...base, directory: temp(t), maxBodyBytes: 1024, maxSpans: 1, maxAttributes: 10, maxArtifacts: 1 }); t.after(() => receiver.stop()); register(receiver)
  const options = receiver.parser
  assert.equal(parseOtlpJson(packet({ span: { attributes: [attr('peer.service', 'cache'), attr('server.address', 'cache.internal'), attr('messaging.destination.name', 'jobs.ready')] } }), options)[0].edges.length, 2)
  assert.throws(() => parseOtlpJson(packet({ span: { kind: 'SPAN_KIND_CLIENT' } }), options), /numeric/)
  assert.throws(() => parseOtlpJson(packet({ span: { traceId: '0'.repeat(32) } }), options), /trace ID/)
  assert.throws(() => parseOtlpJson(packet({ span: { attributes: [attr('server.address', 'unknown.example')] } }), options), /Unmapped/)
  const duplicate = packet(); duplicate.resourceSpans[0].scopeSpans[0].spans.push(duplicate.resourceSpans[0].scopeSpans[0].spans[0]); assert.throws(() => parseOtlpJson(duplicate, { ...options, maxSpans: 2 }), /Duplicate span/)
  assert.throws(() => parseOtlpJson(duplicate, options), /bounded spans/)
  assert.deepEqual(parseTraceparent(`00-${traceId}-${spanId}-03`), { traceId, parentId: spanId, sampled: true })
  for (const input of [`00-${'0'.repeat(32)}-${spanId}-01`, `00-${traceId}-${'0'.repeat(16)}-01`, `ff-${traceId}-${spanId}-01`, `00-${traceId.toUpperCase()}-${spanId}-01`]) assert.throws(() => parseTraceparent(input))
  const endpoints = await receiver.start()
  assert.equal((await post(endpoints.http, '/v1/traces', endpoints.dataToken, packet(), { 'content-type': 'application/x-protobuf' })).status, 415)
  assert.equal((await post(endpoints.http, '/v1/traces', endpoints.dataToken, packet(), { 'content-encoding': 'gzip' })).status, 415)
  assert.equal((await post(endpoints.http, '/v1/traces', endpoints.dataToken, ' '.repeat(2048))).status, 413)
  receiver.ingest(packet()); assert.throws(() => receiver.ingest(packet()), /evidence limit/)
})

test('world directories, tokens and registration policies remain isolated', async t => {
  const directory = temp(t), first = new TelemetryReceiver({ ...base, directory }), second = new TelemetryReceiver({ ...base, directory, worldId: 'world-b' }); t.after(() => first.stop()); t.after(() => second.stop())
  register(first); register(second); assert.notEqual(first.directory, second.directory); assert.notEqual(first.dataToken, second.dataToken)
  first.ingest(packet()); assert.equal(second.evidence.artifacts.length, 0); assert.throws(() => second.ingest(packet()), /scope mismatch/)
  await first.stop(); assert.throws(() => new TelemetryReceiver({ ...base, directory, peers: { 'other.internal': 'cache' } }), /policy mismatch/)
})

test('corrupt observation evidence fails restart without leaking writer ownership', async t => {
  const options = { ...base, directory: temp(t) }, receiver = new TelemetryReceiver(options)
  register(receiver); receiver.ingest(packet())
  const artifact = receiver.evidence.artifacts[0], file = join(receiver.evidence.directory, 'blobs', artifact.digest.slice(7))
  await receiver.stop(); writeFileSync(file, 'tampered observation')
  assert.throws(() => new TelemetryReceiver(options), /evidence is corrupt/)
  assert.throws(() => new TelemetryReceiver(options), /evidence is corrupt/)
})
