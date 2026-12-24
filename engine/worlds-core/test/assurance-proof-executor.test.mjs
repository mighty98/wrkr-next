import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AssuranceProofExecutor } from '../src/assurance/assurance-proof-executor.mjs';
import { assuranceDigest, verifyAssuranceProofIntent } from '../src/assurance/assurance-intent.mjs';
import { startDaemon } from '../src/core/daemon.mjs';
import { registerAssuranceResource } from '@thewrkr/worlds-worker/assurance/assurance-request-scope';
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;

const REVISION = 'c'.repeat(40), hex = label => createHash('sha256').update(label).digest('hex');
const node = (id, role, driverId, patch = {}) => ({ id, role, driverId, component: 'app', fidelity: 'real', code: 'none', dependsOn: [], input: {}, ...patch });
function intentFor(nodes = [
  node('call', 'trigger', 'http-service', { code: 'executed', input: { path: '/refunds' } }),
  node('expected', 'oracle', 'value', { input: { value: 42 } }),
  node('check', 'assertion', 'equal', { dependsOn: ['call', 'expected'], input: { actual: 'call', expected: 'expected', observed: { $from: 'call', path: ['body', 'amount'] } } }),
  node('release', 'cleanup', 'release'),
], patch = {}) {
  const body = { schemaVersion: 1, kind: 'qa-proof-intent', graphDigest: `sha256:${hex('graph')}`, revision: REVISION, nodes, ...patch };
  return { ...body, digest: assuranceDigest(body) };
}
function envelopeFor({ tenantId = 'tenant-a', repositoryId = 'repo-a', requestId = 'request-1', intent = intentFor(), sourceAuthority, obligationIds = ['obligation-b', 'obligation-a'] } = {}) {
  const analysisDigest = `sha256:${hex('analysis')}`;
  return {
    request: { schemaVersion: 1, requestId, tenantId, repositoryId, revision: REVISION, analysisDigest, proofNodeIds: intent.nodes.map(item => item.id), proofIntent: intent, ...(sourceAuthority ? { sourceAuthority } : {}) },
    analysis: { digest: analysisDigest, repositoryId, revision: REVISION, graphDigest: hex('graph') },
    closure: { apiVersion: 'worlds.dev/v1alpha1', kind: 'CausalClosurePlan', digest: `sha256:${hex('closure')}` },
    obligationIds,
  };
}
/** Fakes stand only at the source-control and runtime-adapter edges. */
function harness({ behaviours = {}, dynamicGrants, grantGeneration = 1 } = {}) {
  const calls = [], sealed = new Map(), resolves = [], checks = [];
  const defaults = {
    'http-service': () => ({ status: 'passed', output: { body: { amount: 42 } }, traceIds: ['a'.repeat(32), 'a'.repeat(32)] }),
    value: ({ input }) => ({ status: 'passed', output: input.value }),
    equal: ({ input, dependencies }) => ({ status: input.observed === dependencies.get('expected') ? 'passed' : 'diverged', output: { matched: input.observed } }),
    release: () => ({ status: 'passed' }),
  };
  const sourceBroker = {
    ...(dynamicGrants ? { dynamicGrants: true, check: async request => { checks.push(request); return { status: 'active', grantGeneration: typeof grantGeneration === 'function' ? grantGeneration(checks.length) : grantGeneration }; } } : {}),
    resolve: async request => { resolves.push(request); return { ...request, repository: '/private/owned/checkout', sourceAccessRef: 'source-ref-1', grantGeneration: 1 }; },
  };
  const adapters = { resolve: async ({ node: target }) => {
    const behaviour = Object.hasOwn(behaviours, target.driverId) ? behaviours[target.driverId] : defaults[target.driverId];
    if (behaviour === null) return undefined;
    return { id: target.driverId, execute: async context => { calls.push({ id: target.id, input: context.input, signal: context.signal, dependencies: context.dependencies, source: context.source }); return behaviour(context); } };
  } };
  const seal = value => { const digest = assuranceDigest(value); sealed.set(digest, structuredClone(value)); return digest; };
  const executor = new AssuranceProofExecutor({ sourceBroker, adapters, seal, readEvidence: async digest => sealed.get(digest) });
  return { executor, calls, sealed, resolves, checks };
}

test('construction requires a source broker, adapter registry, sealer and valid build storage admission', () => {
  const sourceBroker = { resolve() {} }, adapters = { resolve() {} };
  assert.throws(() => new AssuranceProofExecutor(), /source capability broker/);
  assert.throws(() => new AssuranceProofExecutor({ sourceBroker, adapters: {} }), /owned runtime adapter registry/);
  assert.throws(() => new AssuranceProofExecutor({ sourceBroker, adapters, seal: 'digest' }), /evidence sealer/);
  for (const buildStorageAdmission of [null, { enabled: true }, { enabled: true, policySource: 'operator-explicit', scope: 'bounded-build-writes', minimumAvailableBytes: 1024 }, { enabled: false, reason: 'other' }, { enabled: false, reason: 'bounded-build-resources-not-configured', extra: 1 }])
    assert.throws(() => new AssuranceProofExecutor({ sourceBroker, adapters, buildStorageAdmission }), /Invalid build storage admission capability/);
  const executor = new AssuranceProofExecutor({ sourceBroker, adapters, buildStorageAdmission: { enabled: true, policySource: 'daemon-default', scope: 'bounded-build-writes', minimumAvailableBytes: 8 * 1024 ** 3 } });
  assert.equal(executor.capabilities().buildStorageAdmission.minimumAvailableBytes, 8 * 1024 ** 3);
});

test('a passing proof yields a sealed receipt bound to source, analysis, intent, closure, obligations and nodes', async () => {
  const { executor, calls, sealed, resolves } = harness(), envelope = envelopeFor(), result = await executor.execute(envelope);
  assert.equal(Object.isFrozen(result), true); assert.equal(result.status, 'passed');
  assert.deepEqual(resolves, [{ tenantId: 'tenant-a', repositoryId: 'repo-a', revision: REVISION }]);
  assert.deepEqual(calls.map(item => item.id), ['call', 'expected', 'check', 'release']);
  assert.deepEqual(result.proofNodeIds, ['call', 'expected', 'check', 'release']);
  // References resolve from sealed upstream outputs only.
  const check = calls.find(item => item.id === 'check');
  assert.equal(check.input.observed, 42); assert.equal(check.dependencies.get('expected'), 42);
  const { receipt } = result;
  assert.equal(receipt.kind, 'WorldsAssuranceExecutionReceipt'); assert.equal(receipt.version, 1); assert.equal(receipt.status, 'passed');
  assert.deepEqual(receipt.source, { repositoryId: 'repo-a', revision: REVISION });
  assert.doesNotMatch(JSON.stringify(result), /private\/owned\/checkout|source-ref-1/);
  assert.equal(receipt.analysisDigest, envelope.request.analysisDigest); assert.equal(receipt.proofIntentDigest, envelope.request.proofIntent.digest);
  assert.equal(receipt.closureDigest, envelope.closure.digest); assert.deepEqual(receipt.obligations, ['obligation-a', 'obligation-b']);
  assert.equal(receipt.sourceAuthority, undefined); assert.equal(Object.hasOwn(receipt, 'proofSatisfied'), false);
  assert.equal(result.evidenceDigest, assuranceDigest(receipt)); assert.deepEqual(sealed.get(result.evidenceDigest), receipt);
  assert.deepEqual(result.nodes, receipt.nodes);
  const trigger = receipt.nodes[0];
  assert.deepEqual(trigger.traceIds, ['a'.repeat(32)]);
  assert.equal(trigger.outputDigest, assuranceDigest({ body: { amount: 42 } }));
  assert.deepEqual(sealed.get(trigger.evidenceDigest), { source: { repositoryId: 'repo-a', revision: REVISION }, nodeId: 'call', status: 'passed', traceIds: ['a'.repeat(32)], outputDigest: trigger.outputDigest });
  assert.equal(receipt.nodes[3].outputDigest, undefined);
  assert.deepEqual(await executor.evidence(result.evidenceDigest), receipt);
});

test('a diverged product observation stops the proof, still runs cleanup, and reports diverged', async () => {
  const { executor, calls } = harness({ behaviours: { equal: () => ({ status: 'diverged', output: { matched: false } }) } });
  const result = await executor.execute(envelopeFor());
  assert.equal(result.status, 'diverged'); assert.deepEqual(calls.map(item => item.id), ['call', 'expected', 'check', 'release']);
  assert.deepEqual(result.nodes.map(item => [item.nodeId, item.status]), [['call', 'passed'], ['expected', 'passed'], ['check', 'diverged'], ['release', 'passed']]);
  const early = harness({ behaviours: { 'http-service': () => ({ status: 'diverged', output: { body: { amount: 41 } } }) } });
  const stopped = await early.executor.execute(envelopeFor());
  assert.equal(stopped.status, 'diverged'); assert.deepEqual(early.calls.map(item => item.id), ['call', 'release']);
  // A proof with unexecuted nodes can never be reported as passed.
  assert.deepEqual(stopped.proofNodeIds, ['call', 'release']);
});

test('adapter failures become blocked receipts with portable codes and no raw diagnostics', async () => {
  const cases = [
    [{ 'http-service': () => { throw Object.assign(new Error('secret path /home/customer failed'), { code: 'UPSTREAM_TIMEOUT' }); } }, 'UPSTREAM_TIMEOUT'],
    [{ 'http-service': () => { throw Object.assign(new Error('boom'), { code: 'lower-case' }); } }, 'EXECUTION_FAILED'],
    [{ 'http-service': null }, 'ADAPTER_UNAVAILABLE'],
    [{ 'http-service': () => ({ status: 'maybe' }) }, 'ADAPTER_RESULT_INVALID'],
    [{ 'http-service': () => undefined }, 'ADAPTER_RESULT_INVALID'],
    [{ 'http-service': () => ({ status: 'passed', traceIds: ['not-a-trace'] }) }, 'ADAPTER_RESULT_INVALID'],
    [{ 'http-service': () => ({ status: 'passed', evidenceArtifacts: [] }) }, 'ADAPTER_RESULT_INVALID'],
  ];
  for (const [behaviours, code] of cases) {
    const { executor, calls, sealed } = harness({ behaviours }), result = await executor.execute(envelopeFor());
    assert.equal(result.status, 'blocked', code); assert.deepEqual(result.nodes.map(item => item.status), ['blocked', 'passed']);
    assert.deepEqual(calls.map(item => item.id).filter(id => id !== 'call'), ['release']);
    const output = [...sealed.values()].find(value => value?.failure);
    assert.deepEqual(output, { failure: { kind: 'adapter-error', code } });
    assert.doesNotMatch(JSON.stringify([...sealed.values()]), /secret path|customer/);
  }
});

test('a service world refused as nondeterministic names the differing fields, never their values', async () => {
  const refuse = differences => () => { throw Object.assign(new Error('differed in output.steps[0].body.id'), { code: 'SERVICE_WORLD_NONDETERMINISTIC', details: { kind: 'service-world-nondeterministic', differences } }); };
  for (const [differences, diagnostic] of [[['output.steps[0].body.id', 'writes[/app/x]'], { kind: 'service-world-nondeterministic', differences: ['output.steps[0].body.id', 'writes[/app/x]'] }], [['bad\nline'], undefined]]) {
    const { executor, sealed } = harness({ behaviours: { 'http-service': refuse(differences) } });
    await executor.execute(envelopeFor());
    const output = [...sealed.values()].find(value => value?.failure);
    assert.deepEqual(output, { failure: { kind: 'adapter-error', code: 'SERVICE_WORLD_NONDETERMINISTIC', ...(diagnostic ? { diagnostic } : {}) } });
  }
});

test('cancellation blocks the active node, skips later product nodes and still releases resources', async () => {
  const controller = new AbortController();
  const { executor, calls } = harness({ behaviours: { 'http-service': ({ signal }) => { controller.abort(new Error('operator cancelled')); signal.throwIfAborted(); } } });
  const result = await executor.execute(envelopeFor(), { signal: controller.signal });
  assert.equal(result.status, 'blocked'); assert.deepEqual(calls.map(item => item.id), ['call', 'release']);
  assert.equal(calls[1].signal, undefined, 'cleanup runs without the cancelled signal');
  const pre = harness(), aborted = AbortSignal.abort(new Error('already cancelled'));
  await assert.rejects(pre.executor.execute(envelopeFor(), { signal: aborted }), /already cancelled/);
  assert.equal(pre.resolves.length, 0);
});

test('unconfirmed cleanup is never converted into a receipt', async () => {
  const unconfirmed = () => { throw Object.assign(new Error('container still present'), { code: 'CLEANUP_UNCONFIRMED' }); };
  const cleanup = harness({ behaviours: { release: unconfirmed } });
  await assert.rejects(cleanup.executor.execute(envelopeFor()), error => error.code === 'CLEANUP_UNCONFIRMED');
  assert.equal([...cleanup.sealed.values()].some(value => value?.kind === 'WorldsAssuranceExecutionReceipt'), false);
  // A product node reporting unconfirmed cleanup aborts the proof but release still runs.
  const product = harness({ behaviours: { 'http-service': unconfirmed } });
  await assert.rejects(product.executor.execute(envelopeFor()), error => error.code === 'CLEANUP_UNCONFIRMED');
  assert.deepEqual(product.calls.map(item => item.id), ['call', 'release']);
});

test('malformed, tampered or non-covering proof intents are refused before source resolution', async () => {
  const refuse = async (envelope, pattern) => { const { executor, resolves, calls } = harness(); await assert.rejects(executor.execute(envelope), pattern); assert.equal(resolves.length, 0); assert.equal(calls.length, 0); };
  await refuse({}, /request is malformed/);
  const intent = intentFor();
  await refuse(envelopeFor({ intent: { ...intent, nodes: intent.nodes.map(item => item.id === 'expected' ? { ...item, input: { value: 41 } } : item) } }), /integrity check failed/);
  await refuse(envelopeFor({ intent: { ...intent, cache: true } }), /unsupported fields/);
  await refuse(envelopeFor({ intent: intentFor(undefined, { revision: 'd'.repeat(40) }) }), /invalid identity/);
  const partial = envelopeFor(); partial.request.proofNodeIds = ['call', 'expected', 'check'];
  await refuse(partial, /does not cover the requested nodes/);
  await refuse(envelopeFor({ intent: intentFor([node('call', 'trigger', 'http-service', { code: 'executed', input: { apiToken: 'hunter2' } }), node('expected', 'oracle', 'value'), node('check', 'assertion', 'equal', { dependsOn: ['call', 'expected'], input: { actual: 'call', expected: 'expected' } })]) }), /cannot carry credentials/);
  // An oracle derived from the product trigger is not independent evidence.
  await refuse(envelopeFor({ intent: intentFor([node('call', 'trigger', 'http-service', { code: 'executed' }), node('expected', 'oracle', 'value', { dependsOn: ['call'] }), node('check', 'assertion', 'equal', { dependsOn: ['call', 'expected'], input: { actual: 'call', expected: 'expected' } })]) }), /oracle depends on its product trigger/);
  await refuse(envelopeFor({ intent: intentFor([node('call', 'trigger', 'http-service', { code: 'executed' }), node('check', 'assertion', 'equal', { dependsOn: ['call'] })]) }), /product trigger and independent oracle/);
});

test('dynamic source authority is required, checked before and after resolution, and bound into the receipt', { skip: WIN_SKIP }, async () => {
  const sourceAuthority = { sourceAccessRef: 'source-ref-1', grantGeneration: 1 };
  const { executor, checks } = harness({ dynamicGrants: true }), result = await executor.execute(envelopeFor({ sourceAuthority }));
  assert.equal(checks.length, 2); assert.deepEqual(checks[0], { tenantId: 'tenant-a', repositoryId: 'repo-a', sourceAccessRef: 'source-ref-1', revision: REVISION });
  assert.deepEqual(result.receipt.sourceAuthority, sourceAuthority);
  await assert.rejects(harness({ dynamicGrants: true }).executor.execute(envelopeFor()), /source authority is missing or invalid/);
  await assert.rejects(harness({ dynamicGrants: true }).executor.execute(envelopeFor({ sourceAuthority: { ...sourceAuthority, extra: 1 } })), /source authority is missing or invalid/);
  const stale = harness({ dynamicGrants: true, grantGeneration: 2 });
  await assert.rejects(stale.executor.execute(envelopeFor({ sourceAuthority })), /inactive or its generation changed/);
  assert.equal(stale.resolves.length, 0);
  const rotated = harness({ dynamicGrants: true, grantGeneration: count => count === 1 ? 1 : 2 });
  await assert.rejects(rotated.executor.execute(envelopeFor({ sourceAuthority })), /inactive or its generation changed/);
  assert.equal(rotated.calls.length, 0);
});

test('a dedicated-host funded proof records its funding mode in the sealed receipt; other lanes are unchanged', async () => {
  const { executor, sealed } = harness(), envelope = envelopeFor();
  const funded = { ...envelope, request: { ...envelope.request, fundingMode: 'dedicated-host', executionDeadline: new Date(Date.now() + 60000).toISOString() } };
  const result = await executor.execute(funded);
  assert.equal(result.receipt.fundingMode, 'dedicated-host'); assert.equal(sealed.get(result.evidenceDigest).fundingMode, 'dedicated-host');
  const operator = await executor.execute({ ...envelope, request: { ...envelope.request, fundingMode: 'operator', executionDeadline: funded.request.executionDeadline } });
  assert.equal(Object.hasOwn(operator.receipt, 'fundingMode'), false);
  assert.equal(Object.hasOwn((await executor.execute(envelope)).receipt, 'fundingMode'), false);
});

test('retained evidence is returned only when its digest verifies', async () => {
  const store = new Map(), executor = new AssuranceProofExecutor({ sourceBroker: { resolve() {} }, adapters: { resolve() {} }, readEvidence: async digest => store.get(digest) });
  const value = { kind: 'retained', value: 1 }, digest = assuranceDigest(value);
  store.set(digest, value); assert.deepEqual(await executor.evidence(digest), value);
  store.set(digest, { ...value, value: 2 });
  await assert.rejects(executor.evidence(digest), /failed integrity verification/);
  await assert.rejects(executor.evidence('sha256:short'), /Retained assurance evidence is unavailable/);
  await assert.rejects(new AssuranceProofExecutor({ sourceBroker: { resolve() {} }, adapters: { resolve() {} } }).evidence(digest), /Retained assurance evidence is unavailable/);
});

// Daemon admission owns request idempotency, result sealing and cleanup confirmation.
class MemoryBackend {
  capabilities() { return { isolationClasses: ['trusted-product'], features: ['oci'], egress: 'deny-only' }; }
  async available() { return {}; }
  async resolve() { return 'sha256:' + 'a'.repeat(64); }
  async destroy() { return { verified: true, residue: { containers: [], networks: [], volumes: [] } }; }
}
async function daemonHarness(t, behaviours) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-assurance-daemon-')), proof = harness({ behaviours });
  const daemon = await startDaemon({ directory, backend: new MemoryBackend(), assuranceExecutor: proof.executor });
  t.after(async () => { try { await daemon.close(); } finally { fs.rmSync(directory, { recursive: true, force: true }); } });
  const post = async (route, body) => { const response = await fetch(daemon.info.url + route, { method: 'POST', headers: { authorization: `Bearer ${daemon.info.token}` }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  const ledger = envelope => JSON.parse(fs.readFileSync(path.join(directory, 'assurance-executions', `${createHash('sha256').update(JSON.stringify([envelope.request.tenantId, envelope.request.repositoryId, envelope.request.requestId])).digest('hex')}.json`), 'utf8'));
  return { ...proof, directory, post, ledger };
}
const reconcile = (post, envelope) => post(`/v1/assurance/proofs/${encodeURIComponent(envelope.request.requestId)}/reconcile`, { tenantId: envelope.request.tenantId, repositoryId: envelope.request.repositoryId });

test('daemon admission is idempotent by tenant, repository and request id plus input digest', async t => {
  const { post, calls, ledger } = await daemonHarness(t), envelope = envelopeFor();
  assert.deepEqual(await reconcile(post, envelope), { status: 200, body: { status: 'absent' } });
  const first = await post('/v1/assurance/proofs', envelope);
  assert.equal(first.status, 200); assert.equal(first.body.status, 'passed');
  assert.equal(calls.length, 4);
  const retained = ledger(envelope);
  assert.equal(retained.inputDigest, assuranceDigest(envelope)); assert.equal(retained.executionSettled, true); assert.deepEqual(retained.result, first.body);
  const replay = await post('/v1/assurance/proofs', envelope);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, { kind: 'WorldsAssuranceAdmission', version: 1, requestId: 'request-1', inputDigest: assuranceDigest(envelope), status: 'completed', executionSettled: true, result: first.body });
  assert.equal(calls.length, 4, 'a replayed request never re-executes');
  const changed = envelopeFor({ obligationIds: ['obligation-c'] });
  const conflict = await post('/v1/assurance/proofs', changed);
  assert.equal(conflict.status, 409); assert.equal(conflict.body.code, 'CONFLICT');
  assert.equal(calls.length, 4);
  const otherTenant = await post('/v1/assurance/proofs', envelopeFor({ tenantId: 'tenant-b' }));
  assert.equal(otherTenant.status, 200); assert.equal(otherTenant.body.status, 'passed'); assert.equal(calls.length, 8);
  assert.notEqual(otherTenant.body.evidenceDigest, undefined);
  assert.deepEqual((await reconcile(post, envelope)).body, { status: 'completed', executionSettled: true, result: first.body });
  const wrongPurpose = await post(`/v1/assurance/evidence-acquisitions/request-1/reconcile`, { tenantId: 'tenant-a', repositoryId: 'repo-a' });
  assert.equal(wrongPurpose.status, 400); assert.match(wrongPurpose.body.error, /purpose differs/);
});

test('daemon admission releases registered request resources before settling', async t => {
  let file;
  const { post, ledger } = await daemonHarness(t, { 'http-service': () => {
    file = path.join(os.tmpdir(), `pw-assurance-owned-${process.pid}-${Date.now()}`); fs.writeFileSync(file, 'owned');
    const stat = fs.statSync(file); registerAssuranceResource({ kind: 'temporary-file', path: file, device: stat.dev, inode: stat.ino });
    return { status: 'passed', output: { body: { amount: 42 } } };
  } });
  const envelope = envelopeFor(), result = await post('/v1/assurance/proofs', envelope);
  assert.equal(result.status, 200); assert.equal(result.body.status, 'passed');
  assert.equal(fs.existsSync(file), false);
  assert.equal(ledger(envelope).executionSettled, true);
});

// Windows can give a replaced file the same file id, so "the identity changed" is not reliably detectable there.
const WIN_REUSES_IDS = process.platform === 'win32' ? 'Windows can reuse a file id for a replaced file; skipped on Windows (runs on Linux or macOS)' : false
test('daemon admission seals the result before cleanup and never reports completion when cleanup is unconfirmed', { skip: WIN_REUSES_IDS }, async t => {
  let file;
  const { post, calls, ledger } = await daemonHarness(t, { 'http-service': () => {
    file = path.join(os.tmpdir(), `pw-assurance-swapped-${process.pid}-${Date.now()}`); fs.writeFileSync(file, 'owned');
    const stat = fs.statSync(file); registerAssuranceResource({ kind: 'temporary-file', path: file, device: stat.dev, inode: stat.ino });
    // Another writer replaces the owned file: its identity no longer matches.
    fs.rmSync(file); fs.writeFileSync(`${file}.tmp`, 'foreign'); fs.renameSync(`${file}.tmp`, file);
    return { status: 'passed', output: { body: { amount: 42 } } };
  } });
  t.after(() => fs.rmSync(file, { force: true }));
  const envelope = envelopeFor(), response = await post('/v1/assurance/proofs', envelope);
  assert.equal(response.status, 400); assert.equal(response.body.code, 'CLEANUP_UNCONFIRMED');
  assert.equal(fs.readFileSync(file, 'utf8'), 'foreign', 'a resource whose identity changed is never deleted');
  const retained = ledger(envelope);
  assert.equal(retained.phase, 'result-ready'); assert.equal(retained.executionSettled, false);
  assert.equal(retained.result.status, 'passed'); assert.equal(retained.result.evidenceDigest, assuranceDigest(retained.result.receipt));
  assert.deepEqual((await reconcile(post, envelope)).body, { status: 'interrupted', executionSettled: false });
  const again = await post('/v1/assurance/proofs', envelope);
  assert.equal(again.status, 200); assert.equal(again.body.status, 'interrupted'); assert.equal(again.body.result, undefined);
  assert.equal(calls.filter(item => item.id === 'call').length, 1);
});

test('process boundary discovery resolves the pinned source under its capability and advertises the process world', async () => {
  const seen = [];
  const sourceBroker = { async resolve(input) { return { repository: '/srv/source', revision: input.revision, sourceAccessRef: 'ref-1', repositoryId: input.repositoryId }; } };
  const executor = new AssuranceProofExecutor({ sourceBroker, adapters: { resolve() {}, capabilities: () => [] }, processDiscovery: (source, input) => { seen.push([source.repository, input]); return { kind: 'WorldsProcessWorldDiscovery' }; } });
  const request = { tenantId: 't', repositoryId: 'r', sourceAccessRef: 'ref-1', revision: 'a'.repeat(40), entryPath: 'cmd/cli/main.go' };
  assert.deepEqual(await executor.discoverBoundaries(request), { kind: 'WorldsProcessWorldDiscovery' });
  assert.deepEqual(seen, [['/srv/source', { entryPath: 'cmd/cli/main.go' }]]);
  assert.deepEqual(executor.capabilities().processWorld, { version: 1 });
  assert.deepEqual(executor.capabilities().serviceWorld, { version: 1 }, 'HTTP services run in process worlds too');
  await assert.rejects(executor.discoverBoundaries({ ...request, sourceAccessRef: 'ref-2' }), /capability mismatch/);
  for (const entryPath of ['/etc/passwd', '../x.py', 'a//b.py', 'a\\b.py']) await assert.rejects(executor.discoverBoundaries({ ...request, entryPath }), /Invalid process boundary discovery request/);
  await assert.rejects(executor.discoverBoundaries({ ...request, extra: 1 }), /Invalid process boundary discovery request/);
  const without = new AssuranceProofExecutor({ sourceBroker, adapters: { resolve() {}, capabilities: () => [] } });
  assert.equal(without.capabilities().processWorld, undefined);
  assert.equal(without.capabilities().serviceWorld, undefined);
  await assert.rejects(without.discoverBoundaries(request), /unavailable/);
});

test('module boundary discovery serves one function of the pinned entry and rebinding moves only an unchanged world', async () => {
  const sourceBroker = { async resolve(input) { return { repository: '/srv/source', revision: input.revision, sourceAccessRef: 'ref-1', repositoryId: input.repositoryId }; },
    async resolveCandidate() { return { base: { repository: '/srv/base', revision: 'b'.repeat(40) }, candidate: { repository: '/srv/candidate', revision: 'c'.repeat(40) } }; } };
  const seen = [];
  const executor = new AssuranceProofExecutor({ sourceBroker, adapters: { resolve() {}, capabilities: () => [] }, moduleDiscovery: (source, input) => { seen.push([source.repository, input]); return { kind: 'WorldsModuleWorldDiscovery' }; } });
  const request = { tenantId: 't', repositoryId: 'r', sourceAccessRef: 'ref-1', revision: 'a'.repeat(40), entryPath: 'shop/orders.py', symbol: 'place_order' };
  assert.deepEqual(await executor.discoverModuleBoundaries(request), { kind: 'WorldsModuleWorldDiscovery' });
  assert.deepEqual(seen, [['/srv/source', { entryPath: 'shop/orders.py', symbol: 'place_order' }]]);
  assert.deepEqual(executor.capabilities().moduleWorld, { version: 1, languages: ['php', 'python', 'ruby'] });
  await assert.rejects(executor.discoverModuleBoundaries({ ...request, sourceAccessRef: 'ref-2' }), /capability mismatch/);
  for (const change of [{ entryPath: '../x.py' }, { symbol: 'a.b' }, { symbol: undefined }, { extra: 1 }]) await assert.rejects(executor.discoverModuleBoundaries({ ...request, ...change }), /Invalid module boundary discovery request/);
  await assert.rejects(executor.rebindModuleWorld({ tenantId: 't', repositoryId: 'r', sourceAccessRef: 'ref-1', revision: 'c'.repeat(40), inventory: {}, plan: {} }), /inventory/i);
  const without = new AssuranceProofExecutor({ sourceBroker, adapters: { resolve() {}, capabilities: () => [] } });
  assert.equal(without.capabilities().moduleWorld, undefined);
  await assert.rejects(without.discoverModuleBoundaries(request), /unavailable/);
});

test('boundary discovery serves the network candidates and their stand-ins alongside the process inventory', async () => {
  const sourceBroker = { async resolve(input) { return { repository: '/srv/source', revision: input.revision, sourceAccessRef: 'ref-1', repositoryId: input.repositoryId }; } };
  const seen = [];
  const executor = new AssuranceProofExecutor({ sourceBroker, adapters: { resolve() {}, capabilities: () => [] }, processDiscovery: () => ({ kind: 'WorldsProcessWorldDiscovery', language: 'go' }),
    networkDiscovery: (source, input) => { seen.push([source.repository, input]); return { kind: 'WorldsNetworkWorldDiscovery' }; } });
  const request = { tenantId: 't', repositoryId: 'r', sourceAccessRef: 'ref-1', revision: 'a'.repeat(40), entryPath: 'cmd/cli/main.go' };
  assert.deepEqual(await executor.discoverBoundaries(request), { kind: 'WorldsProcessWorldDiscovery', language: 'go', network: { kind: 'WorldsNetworkWorldDiscovery' } });
  assert.deepEqual(seen, [['/srv/source', { entryPath: 'cmd/cli/main.go' }]]);
  // Reviewed observations of a previous run reach network discovery only.
  const observed = [{ protocol: 'https', authority: 'acme.tenants.example.com:443', receiptDigest: `sha256:${'e'.repeat(64)}`, attempts: 2, callers: [{ path: 'cmd/cli/main.go', line: 9 }] }];
  await executor.discoverBoundaries({ ...request, observed });
  assert.deepEqual(seen.at(-1), ['/srv/source', { entryPath: 'cmd/cli/main.go', observed }]);
  await assert.rejects(new AssuranceProofExecutor({ sourceBroker, adapters: { resolve() {}, capabilities: () => [] }, processDiscovery: () => ({}) }).discoverBoundaries({ ...request, observed }), /need network discovery/);
  assert.deepEqual(executor.capabilities().networkWorld, { version: 1 });
  assert.throws(() => new AssuranceProofExecutor({ sourceBroker, adapters: { resolve() {}, capabilities: () => [] }, networkDiscovery: () => ({}) }), /alongside process discovery/);
});

test('boundary discovery adds the module tier when a module-tier adapter owns the entry language', async () => {
  const sourceBroker = { async resolve(input) { return { repository: '/srv/source', revision: input.revision, sourceAccessRef: 'ref-1', repositoryId: input.repositoryId }; } };
  const executor = new AssuranceProofExecutor({ sourceBroker, adapters: { resolve() {}, capabilities: () => [] }, processDiscovery: () => ({ kind: 'WorldsProcessWorldDiscovery', language: 'go' }),
    moduleTierDiscovery: (source, input) => input.entryPath.endsWith('.go') ? { kind: 'WorldsModuleTierDiscovery', language: 'go' } : null, moduleTierLanguages: ['go'] });
  const request = { tenantId: 't', repositoryId: 'r', sourceAccessRef: 'ref-1', revision: 'a'.repeat(40), entryPath: 'cmd/cli/main.go' };
  assert.deepEqual(await executor.discoverBoundaries(request), { kind: 'WorldsProcessWorldDiscovery', language: 'go', moduleTier: { kind: 'WorldsModuleTierDiscovery', language: 'go' } });
  assert.deepEqual(await executor.discoverBoundaries({ ...request, entryPath: 'cli.py' }), { kind: 'WorldsProcessWorldDiscovery', language: 'go' });
  assert.deepEqual(executor.capabilities().moduleTier, { version: 1, languages: ['go'] });
  assert.throws(() => new AssuranceProofExecutor({ sourceBroker, adapters: { resolve() {}, capabilities: () => [] }, moduleTierDiscovery: () => null }), /alongside process discovery/);
});

test('network calibration is served only when the worker enables it', async () => {
  const sourceBroker = { async resolve() { return {}; } };
  const base = { sourceBroker, adapters: { resolve() {}, capabilities: () => [] }, processDiscovery: () => ({}), networkDiscovery: () => ({}) };
  const off = new AssuranceProofExecutor(base);
  assert.equal(off.capabilities().networkCalibration, undefined);
  await assert.rejects(off.calibrateNetwork({ request: {} }), /not enabled/);
  const seen = [];
  const on = new AssuranceProofExecutor({ ...base, networkCalibration: async input => { seen.push(input); return { kind: 'WorldsNetworkCalibrationReceipt' }; } });
  assert.deepEqual(on.capabilities().networkCalibration, { version: 1 });
  assert.deepEqual(await on.calibrateNetwork({ request: { kind: 'WorldsNetworkCalibrationRequest' } }), { kind: 'WorldsNetworkCalibrationReceipt' });
  assert.deepEqual(seen, [{ request: { kind: 'WorldsNetworkCalibrationRequest' }, stateMachines: {} }]);
  await assert.rejects(on.calibrateNetwork({ request: {}, token: 'x' }), /Invalid network calibration request/);
  assert.throws(() => new AssuranceProofExecutor({ sourceBroker, adapters: base.adapters, networkCalibration: () => ({}) }), /alongside network discovery/);
});

test('a storage seed may carry a synthetic hashed credential, but never a credential', () => {
  const bcrypt = `$2b$12$${'R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW'}`;
  const seeded = row => intentFor([node('call', 'trigger', 'http-service', { code: 'executed', input: { path: '/login', storageWorld: { datasets: { 'cand-1': { kind: 'sql-rows', tables: [{ name: 'users', rows: [{ email: 'ada@example.test', ...row }] }] } } } } }),
    node('expected', 'oracle', 'value', { input: { value: 200 } }), node('check', 'assertion', 'equal', { dependsOn: ['call', 'expected'], input: { actual: 'call', expected: 'expected' } })]);
  const verify = intent => verifyAssuranceProofIntent(intent, { revision: REVISION, proofNodeIds: intent.nodes.map(item => item.id) });
  assert.doesNotThrow(() => verify(seeded({ password_hash: bcrypt })));
  assert.doesNotThrow(() => verify(seeded({ encrypted_password: bcrypt })), 'Devise names its bcrypt column encrypted_password');
  assert.throws(() => verify(seeded({ password_hash: 'hunter2' })), /cannot carry credentials/, 'plaintext in a hash column is still a credential');
  assert.throws(() => verify(seeded({ password: bcrypt })), /cannot carry credentials/, 'a plaintext password column is never seeded');
  assert.throws(() => verify(seeded({ api_token_hash: 'sk_live_51H8x' })), /cannot carry credentials/);
  const outside = intentFor([node('call', 'trigger', 'http-service', { code: 'executed', input: { path: '/login', body: { password_hash: bcrypt } } }), node('expected', 'oracle', 'value'), node('check', 'assertion', 'equal', { dependsOn: ['call', 'expected'], input: { actual: 'call', expected: 'expected' } })]);
  assert.throws(() => verify(outside), /cannot carry credentials/, 'a hash outside a seeded record is refused');
});
