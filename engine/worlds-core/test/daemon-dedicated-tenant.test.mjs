import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { assuranceDigest } from '../src/assurance/assurance-intent.mjs';
import { startDaemon } from '../src/core/daemon.mjs';
import { admitDedicatedTenantHost } from '@thewrkr/worlds-contracts/isolation';
const EE_SKIP = 'needs MicroVM placement, which is part of the wrkr cloud (ee/proof), not the open-source runner; skipped';

const REVISION = 'c'.repeat(40), hex = label => createHash('sha256').update(label).digest('hex');
const TENANT = 'tenant-dedicated', OTHER = 'tenant-other';
const node = (id, role, driverId, patch = {}) => ({ id, role, driverId, component: 'app', fidelity: 'real', code: 'none', dependsOn: [], input: {}, ...patch });
function intent() {
  const nodes = [
    node('call', 'trigger', 'http-service', { code: 'executed', input: { path: '/refunds' } }),
    node('expected', 'oracle', 'value', { input: { value: 42 } }),
    node('check', 'assertion', 'equal', { dependsOn: ['call', 'expected'], input: { actual: 'call', expected: 'expected' } }),
  ];
  const body = { schemaVersion: 1, kind: 'qa-proof-intent', graphDigest: `sha256:${hex('graph')}`, revision: REVISION, nodes };
  return { ...body, digest: assuranceDigest(body) };
}
function proof({ tenantId = TENANT, requestId = 'request-1', executionDeadline, fundingMode = 'dedicated-host' } = {}) {
  const proofIntent = intent(), analysisDigest = `sha256:${hex('analysis')}`;
  return {
    request: { schemaVersion: 1, requestId, tenantId, repositoryId: 'repo-a', revision: REVISION, analysisDigest, proofNodeIds: proofIntent.nodes.map(item => item.id), proofIntent,
      sourceAuthority: { sourceAccessRef: 'source-ref-1', grantGeneration: 1 },
      ...(executionDeadline ? { fundingMode, executionDeadline } : {}) },
    analysis: { digest: analysisDigest, repositoryId: 'repo-a', revision: REVISION, graphDigest: hex('graph') },
    closure: { apiVersion: 'worlds.dev/v1alpha1', kind: 'CausalClosurePlan', digest: `sha256:${hex('closure')}` },
    obligationIds: ['obligation-a'],
  };
}
const instant = ms => new Date(Date.now() + ms).toISOString();
class MemoryBackend {
  constructor(egress = 'deny-only') { this.egress = egress; }
  capabilities() { return { isolationClasses: ['trusted-product'], features: ['oci'], egress: this.egress, hostileCode: false }; }
  async available() { return {}; }
  async resolve() { return 'sha256:' + 'a'.repeat(64); }
  async destroy() { return { verified: true, residue: { containers: [], networks: [], volumes: [] } }; }
}
const loopbackControls = { version: 1, buildCpu: 2, buildMemoryMiB: 4096, serviceCpu: 1, serviceMemoryMiB: 1024, egress: 'denied', maxWallMs: 30 * 60 * 1000 };
const dedicatedControls = build => ({ ...loopbackControls, funding: 'dedicated-host', buildEgress: build });
/** Fakes stand only at the source-grant and runtime-adapter edges. */
function acquisition({ requestId = 'acquisition-1', executionDeadline } = {}) {
  const nodes = [node('acquire', 'observation', 'go-compiler-evidence', { code: 'extracted', input: { revision: REVISION, baselineNodeDigest: `sha256:${hex('baseline')}`, catalog: true } })];
  const body = { schemaVersion: 1, kind: 'qa-evidence-acquisition-intent', graphDigest: `sha256:${hex('graph')}`, revision: REVISION, nodes };
  const envelope = proof({ requestId });
  envelope.request = { ...envelope.request, proofNodeIds: ['acquire'], obligationIds: [], proofIntent: { ...body, digest: assuranceDigest(body) }, fundingMode: 'operator', executionDeadline };
  envelope.obligationIds = [];
  return envelope;
}
function executor({ controls } = {}) {
  const calls = [];
  const record = name => input => { calls.push([name, input]); return { status: 'active', tenantId: input?.tenantId, grantGeneration: 1, generation: 1 }; };
  const value = {
    calls,
    operatorProofControls: controls,
    capabilities: () => ({ adapters: [{ id: 'http-service' }], ...(controls ? { operatorProofControls: controls } : {}) }),
    sourceGrants: { issue: record('issue'), observe: record('observe'), revoke: record('revoke'), generation: 1 },
    checkSourceCapability: async input => record('check')(input),
    assertSourceAuthority: async request => { calls.push(['authority', request]); },
    async execute(envelope) {
      calls.push(['execute', envelope.request.tenantId]);
      if (envelope.request.proofIntent.kind === 'qa-evidence-acquisition-intent')
        return { purpose: 'evidence-acquisition', proofSatisfied: false, status: 'passed', evidenceDigest: `sha256:${hex('acquired')}`, proofNodeIds: envelope.request.proofNodeIds, receipt: { kind: 'WorldsEvidenceAcquisitionReceipt', version: 1, proofSatisfied: false } };
      return { status: 'passed', evidenceDigest: `sha256:${hex('evidence')}`, proofNodeIds: envelope.request.proofNodeIds, receipt: { kind: 'WorldsAssuranceExecutionReceipt', version: 1 } };
    },
    surface: async (...args) => record('surface')(args[1]),
    discoverModuleResources: async input => record('discover')(input),
    discoverBoundaries: async input => record('boundaries')(input),
    assessRepository: async input => record('assess')(input),
    rebindCandidate: async input => record('rebind')(input),
    admitCandidate: async input => record('admit')(input),
    admitDedicatedHostCandidate: async input => record('admit-dedicated')(input),
    prepareGuestCandidate: async input => record('prepare')(input),
    guestCandidateStatus: input => record('status')(input),
    exportGuestCandidateDelta: async input => record('export')(input),
    probeCandidateProjection: input => { calls.push(['projection', input]); return { kind: 'WorldsCandidateProjectionReadiness' }; },
  };
  return value;
}
/** The private MicroVM host-control edge: one live reusable base placement. */
const baseReadiness = scope => ({ kind: 'WorldsReusableBaseReadiness', version: 1, ready: true, hostileCodeCertified: false,
  placement: { placementId: 'placement-1', incarnation: 'incarnation-1', ...scope },
  artifact: { manifestSha256: `sha256:${hex('manifest')}`, rootfsSparseDigest: `sha256:${hex('rootfs')}`, logicalBytes: 10 * 1024 ** 3 },
  scope: 'operator-prepared-reusable-base-no-attempt-network-acquisition' });
const microvmHost = () => ({ ...Object.fromEntries(['acquire', 'inspect', 'execute', 'settle', 'reconcile', 'provisionBegin', 'provisionChunk', 'provisionActivate'].map(name => [name, async () => { throw new Error(`unexpected ${name}`); }])), baseReadiness: async scope => baseReadiness(scope) });
async function daemon(t, { isolation, controls, backend = new MemoryBackend(), microvm = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-dedicated-daemon-')), proofs = executor({ controls });
  const started = await startDaemon({ directory, backend, assuranceExecutor: proofs, ...(isolation ? { isolation } : {}), ...(microvm ? { microvmPlacementProvider: microvmHost() } : {}) });
  t.after(async () => { try { await started.close(); } finally { fs.rmSync(directory, { recursive: true, force: true }); } });
  const token = route => route.includes('source-grants') || route.endsWith('/source-bundles/permits') ? fs.readFileSync(path.join(directory, '.daemon-source-grants-token'), 'utf8').trim() : started.info.token;
  const call = async (method, route, body) => {
    const response = await fetch(started.info.url + route, { method, headers: { authorization: `Bearer ${token(route)}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  return { ...proofs, directory, post: (route, body) => call('POST', route, body), get: route => call('GET', route) };
}
const dedicated = ({ build = 'dependency-install', expiresInMs = 3 * 60 * 60 * 1000 } = {}) => admitDedicatedTenantHost({ tenantId: TENANT, hostExpiresAt: instant(expiresInMs), buildEgress: build }, Date.now());

test('a dedicated tenant host refuses to start with an expired, too-distant or invalid isolation', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-dedicated-start-'));
  try {
    const attempt = (isolation, options = {}) => startDaemon({ directory, backend: options.backend ?? new MemoryBackend(), assuranceExecutor: executor(), ...options.extra, isolation });
    const base = dedicated();
    await assert.rejects(attempt({ ...base, hostExpiresAt: new Date(Date.now() - 1000).toISOString() }), error => error.code === 'DEDICATED_HOST_EXPIRY_INVALID');
    await assert.rejects(attempt({ ...base, hostExpiresAt: new Date(Date.now() + 25 * 60 * 60 * 1000).toISOString() }), error => error.code === 'DEDICATED_HOST_EXPIRY_INVALID');
    await assert.rejects(attempt({ ...base, hostileCode: true }), error => error.code === 'ISOLATION_INVALID');
    await assert.rejects(attempt({ ...base, egress: { runtime: 'allowlisted', build: 'denied' } }), error => error.code === 'ISOLATION_INVALID');
    await assert.rejects(attempt(base, { backend: new MemoryBackend('allowlisted-tls-connect') }), /runtime egress to be denied/);
    await assert.rejects(startDaemon({ directory, backend: new MemoryBackend(), isolation: base }), /requires an assurance executor/);
    // Refused startup never takes the daemon writer.
    const started = await startDaemon({ directory, backend: new MemoryBackend(), assuranceExecutor: executor(), isolation: base });
    await started.close();
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('capabilities report the dedicated isolation without claiming hostile-code isolation', async t => {
  const isolation = dedicated();
  const { get } = await daemon(t, { isolation });
  const capabilities = await get('/v1/assurance/capabilities');
  assert.equal(capabilities.status, 200);
  assert.deepEqual(capabilities.body.isolation, { class: 'dedicated-tenant-vm', tenantId: TENANT, hostExpiresAt: isolation.hostExpiresAt, egress: { runtime: 'denied', build: 'dependency-install' } });
  assert.equal(capabilities.body.hostileCode, false);
  assert.deepEqual(capabilities.body.isolationClasses, ['trusted-product']);
  assert.doesNotMatch(JSON.stringify(capabilities.body), /"hostileCode(Certified)?":true/);
  assert.deepEqual((await get('/v1/capabilities')).body.isolation, capabilities.body.isolation);
});

test('outside dedicated mode every capability surface reports trusted-product and other tenants are served', async t => {
  const { get, post, calls } = await daemon(t);
  assert.deepEqual((await get('/v1/assurance/capabilities')).body.isolation, { class: 'trusted-product' });
  assert.deepEqual((await get('/v1/capabilities')).body.isolation, { class: 'trusted-product' });
  const observed = await post('/v1/assurance/source-grants/observe', { tenantId: OTHER, repositoryId: 'repo-a', sourceAccessRef: 'source-ref-1', generation: 1 });
  assert.equal(observed.status, 200);
  assert.equal((await post('/v1/assurance/proofs', proof({ tenantId: OTHER }))).body.status, 'passed');
  assert.ok(calls.some(([name, tenant]) => name === 'execute' && tenant === OTHER));
  const readiness = await post('/v1/assurance/base-artifact-readiness', { tenantId: OTHER, repositoryId: 'repo-a', sourceAccessRef: 'source-ref-1', grantGeneration: 1 });
  assert.equal(readiness.status, 400); assert.match(readiness.body.error, /exact MicroVM source authority/);
});

test('every tenant-scoped assurance route refuses another or a missing tenant on a dedicated host', async t => {
  const { post, calls } = await daemon(t, { isolation: dedicated() });
  const scope = tenantId => ({ tenantId, repositoryId: 'repo-a', sourceAccessRef: 'source-ref-1' });
  const routes = [
    ['/v1/assurance/source-grants', tenantId => ({ ...scope(tenantId), generation: 1, revision: REVISION, root: '/srv/source' })],
    ['/v1/assurance/source-grants/observe', tenantId => ({ ...scope(tenantId), generation: 1 })],
    ['/v1/assurance/source-grants/revoke', tenantId => ({ ...scope(tenantId), generation: 1 })],
    ['/v1/assurance/source-capability/check', tenantId => ({ ...scope(tenantId), revision: REVISION })],
    ['/v1/assurance/proofs', tenantId => { const envelope = proof(); envelope.request.tenantId = tenantId; return envelope; }],
    ['/v1/assurance/evidence-acquisitions', tenantId => { const envelope = acquisition(); envelope.request.tenantId = tenantId; return envelope; }],
    ['/v1/assurance/proofs/request-1/cancel', tenantId => ({ tenantId, repositoryId: 'repo-a' })],
    ['/v1/assurance/proofs/request-1/reconcile', tenantId => ({ tenantId, repositoryId: 'repo-a' })],
    ['/v1/assurance/proofs/provenance', tenantId => ({ tenantId, repositoryId: 'repo-a', requestId: 'request-1' })],
    ['/v1/assurance/base-artifact-readiness', tenantId => ({ ...scope(tenantId), grantGeneration: 1 })],
    ['/v1/assurance/physical-host-cap-readiness', tenantId => ({ ...scope(tenantId), grantGeneration: 1, attemptId: 'a', leaseId: 'l', expiresAt: instant(60000) })],
    ['/v1/assurance/surfaces/capability', tenantId => ({ ...scope(tenantId), revision: REVISION })],
    ['/v1/assurance/module-resources/discover', tenantId => ({ ...scope(tenantId), revision: REVISION, entrypointPath: 'index.js' })],
    ['/v1/assurance/boundaries/discover', tenantId => ({ ...scope(tenantId), revision: REVISION, entryPath: 'cli.py' })],
    ['/v1/assurance/repository-assessment', tenantId => ({ ...scope(tenantId), revision: REVISION, grantGeneration: 1 })],
    ['/v1/assurance/candidates/rebind', tenantId => ({ ...scope(tenantId), revision: REVISION })],
    ['/v1/assurance/candidates/prepare', tenantId => ({ ...scope(tenantId), baseRevision: REVISION })],
    ['/v1/assurance/candidates/status', tenantId => ({ ...scope(tenantId), operationId: 'op-1' })],
    ['/v1/assurance/candidates/export', tenantId => ({ ...scope(tenantId), operationId: 'op-1', offset: 0 })],
    ['/v1/assurance/candidates', tenantId => ({ ...scope(tenantId), baseRevision: REVISION, patch: '', patchDigest: 'x' })],
    ['/v1/assurance/source-bundles/permits', tenantId => ({ manifest: scope(tenantId) })],
    ...['begin', 'chunk', 'activate'].map(step => [`/v1/assurance/source-bundles/${step}`, tenantId => ({ manifest: scope(tenantId) })]),
  ];
  for (const [route, body] of routes) {
    for (const refused of [body(OTHER), body(undefined), { ...body(TENANT), request: { tenantId: OTHER } }, { ...body(TENANT), candidateRequest: { tenantId: OTHER } }, { ...body(TENANT), manifest: { tenantId: OTHER } }]) {
      const before = calls.length, response = await post(route, refused);
      assert.equal(response.status, 403, `${route} ${JSON.stringify(refused).slice(0, 80)}`);
      assert.deepEqual(response.body, { error: 'This dedicated host serves one tenant only', code: 'DEDICATED_TENANT_MISMATCH' });
      assert.equal(calls.length, before, `${route} reached the executor`);
    }
  }
  // The owning tenant reaches the same routes; tenantless probes are not tenant-scoped.
  assert.equal((await post('/v1/assurance/source-grants/observe', { ...scope(TENANT), generation: 1 })).status, 200);
  assert.equal((await post('/v1/assurance/source-capability/check', { ...scope(TENANT), revision: REVISION })).status, 200);
  assert.equal((await post('/v1/assurance/candidate-projection/readiness', { probeId: 'p' })).status, 200);
  assert.equal((await post('/v1/assurance/boundaries/discover', { ...scope(TENANT), revision: REVISION, entryPath: 'cli.py' })).status, 200);
  assert.deepEqual(calls.at(-1), ['boundaries', { ...scope(TENANT), revision: REVISION, entryPath: 'cli.py' }]);
  assert.equal((await post('/v1/assurance/proofs', proof())).body.status, 'passed');
});

test('base readiness carries the host isolation so only a live tenant-pinned host can stand in for certification', { skip: EE_SKIP }, async t => {
  const scope = { tenantId: TENANT, repositoryId: 'repo-a', sourceAccessRef: 'source-ref-1', grantGeneration: 1 };
  const isolation = dedicated({ build: 'denied' });
  const onHost = await daemon(t, { isolation, microvm: true });
  const ready = await onHost.post('/v1/assurance/base-artifact-readiness', scope);
  assert.equal(ready.status, 200);
  assert.deepEqual(ready.body, { ...baseReadiness(scope), isolation });
  assert.equal(ready.body.hostileCodeCertified, false);
  assert.equal((await onHost.post('/v1/assurance/base-artifact-readiness', { ...scope, tenantId: OTHER })).body.code, 'DEDICATED_TENANT_MISMATCH');
  assert.equal((await onHost.post('/v1/assurance/base-artifact-readiness', { ...scope, extra: 1 })).status, 400);
  const trusted = await daemon(t, { microvm: true });
  assert.deepEqual((await trusted.post('/v1/assurance/base-artifact-readiness', scope)).body.isolation, { class: 'trusted-product' });
  // A Docker-only dedicated host has no reusable guest base to report.
  const dockerOnly = await daemon(t, { isolation });
  assert.match((await dockerOnly.post('/v1/assurance/base-artifact-readiness', scope)).body.error, /exact MicroVM source authority/);
});

const ledgerOf = (directory, requestId) => JSON.parse(fs.readFileSync(path.join(directory, 'assurance-executions', `${createHash('sha256').update(JSON.stringify([TENANT, 'repo-a', requestId])).digest('hex')}.json`), 'utf8'));

test('a dedicated host refuses execution whose deadline would pass the host expiry', async t => {
  const isolation = dedicated({ expiresInMs: 10 * 60 * 1000 });
  const { post, calls, directory } = await daemon(t, { isolation, controls: dedicatedControls('dependency-install') });
  const late = await post('/v1/assurance/proofs', proof({ requestId: 'late', executionDeadline: instant(20 * 60 * 1000) }));
  assert.equal(late.status, 400); assert.equal(late.body.code, 'EXECUTION_DEADLINE_PAST_HOST_EXPIRY');
  const lateAcquisition = await post('/v1/assurance/evidence-acquisitions', acquisition({ requestId: 'late-acquisition', executionDeadline: instant(20 * 60 * 1000) }));
  assert.equal(lateAcquisition.status, 400); assert.equal(lateAcquisition.body.code, 'EXECUTION_DEADLINE_PAST_HOST_EXPIRY');
  assert.equal(calls.some(([name]) => name === 'execute'), false);
  const passed = await post('/v1/assurance/proofs', proof({ requestId: 'in-time', executionDeadline: instant(5 * 60 * 1000) }));
  assert.equal(passed.status, 200); assert.equal(passed.body.status, 'passed');
  assert.ok(Date.parse(ledgerOf(directory, 'in-time').executionDeadline) <= Date.parse(isolation.hostExpiresAt));
  // Resolve's evidence acquisitions on a dedicated host remain operator-funded.
  const acquired = await post('/v1/assurance/evidence-acquisitions', acquisition({ executionDeadline: instant(5 * 60 * 1000) }));
  assert.equal(acquired.status, 200); assert.equal(acquired.body.purpose, 'evidence-acquisition');
  // An unfunded proof has no caller deadline; the host expiry still bounds its execution.
  await post('/v1/assurance/proofs', proof({ requestId: 'unfunded' }));
  assert.equal(ledgerOf(directory, 'unfunded').executionDeadline, isolation.hostExpiresAt);
});

test('dedicated-host funding requires a dedicated host, the pinned tenant, a 30-minute deadline and matching bounded controls', { skip: EE_SKIP }, async t => {
  const onHost = await daemon(t, { isolation: dedicated(), controls: dedicatedControls('dependency-install') });
  assert.equal((await onHost.post('/v1/assurance/proofs', proof({ executionDeadline: instant(10 * 60 * 1000) }))).body.status, 'passed');
  const far = await onHost.post('/v1/assurance/proofs', proof({ requestId: 'far', executionDeadline: instant(31 * 60 * 1000) }));
  assert.equal(far.status, 400); assert.equal(far.body.code, 'EXECUTION_DEADLINE_INVALID');
  assert.equal((await onHost.post('/v1/assurance/proofs', proof({ requestId: 'other', tenantId: OTHER, executionDeadline: instant(10 * 60 * 1000) }))).body.code, 'DEDICATED_TENANT_MISMATCH');
  // A dedicated host offers no loopback operator lane for proofs.
  const operator = await onHost.post('/v1/assurance/proofs', proof({ requestId: 'operator', fundingMode: 'operator', executionDeadline: instant(10 * 60 * 1000) }));
  assert.equal(operator.status, 400); assert.match(operator.body.error, /Operator-funded local proof lacks bounded built-in service controls/);
  const noDeadline = await onHost.post('/v1/assurance/proofs', { ...proof({ requestId: 'no-deadline' }), request: { ...proof({ requestId: 'no-deadline' }).request, fundingMode: 'dedicated-host' } });
  assert.equal(noDeadline.status, 400); assert.match(noDeadline.body.error, /Invalid assurance proof request/);
  const mismatched = await daemon(t, { isolation: dedicated({ build: 'denied' }), controls: dedicatedControls('dependency-install') });
  const refused = await mismatched.post('/v1/assurance/proofs', proof({ executionDeadline: instant(10 * 60 * 1000) }));
  assert.equal(refused.status, 400); assert.match(refused.body.error, /Dedicated-host proof lacks bounded built-in service controls/);
  const trusted = await daemon(t, { controls: dedicatedControls('dependency-install') });
  const unavailable = await trusted.post('/v1/assurance/proofs', proof({ executionDeadline: instant(10 * 60 * 1000) }));
  assert.equal(unavailable.status, 400); assert.equal(unavailable.body.code, 'DEDICATED_HOST_FUNDING_UNAVAILABLE');
  assert.equal(trusted.calls.some(([name]) => name === 'execute'), false);
  // The loopback operator-funded lane is unchanged and refuses dedicated-host controls.
  const loopback = await daemon(t, { controls: loopbackControls });
  assert.equal((await loopback.post('/v1/assurance/proofs', proof({ fundingMode: 'operator', executionDeadline: instant(10 * 60 * 1000) }))).body.status, 'passed');
  assert.match((await trusted.post('/v1/assurance/proofs', proof({ requestId: 'op', fundingMode: 'operator', executionDeadline: instant(10 * 60 * 1000) }))).body.error, /Operator-funded local proof lacks/);
});

test('a pull-request merge on a dedicated host is admitted only with dedicated-host funding, the pinned tenant and a deadline the host outlives', async t => {
  const merge = (overrides = {}) => ({ tenantId: TENANT, repositoryId: 'repo-a', sourceAccessRef: 'source-ref-1', baseRevision: REVISION, patch: 'diff --git a/a b/a\n',
    patchDigest: `sha256:${hex('patch')}`, expectedTree: 'd'.repeat(40), fundingMode: 'dedicated-host', executionDeadline: instant(5 * 60 * 1000), ...overrides });
  const onHost = await daemon(t, { isolation: dedicated({ expiresInMs: 60 * 60 * 1000 }) });
  const admitted = await onHost.post('/v1/assurance/candidates', merge());
  assert.equal(admitted.status, 200);
  const { fundingMode: _funding, executionDeadline: _deadline, ...candidate } = merge();
  assert.deepEqual(onHost.calls.at(-1), ['admit-dedicated', candidate], 'the executor gets the exact pair and expected tree, never the funding fields');
  for (const [overrides, code] of [[{ executionDeadline: instant(31 * 60 * 1000) }, 'EXECUTION_DEADLINE_INVALID'], [{ executionDeadline: instant(-1000) }, 'EXECUTION_DEADLINE_INVALID'],
    [{ executionDeadline: 'soon' }, 'EXECUTION_DEADLINE_INVALID'], [{ tenantId: OTHER }, 'DEDICATED_TENANT_MISMATCH']]) {
    const before = onHost.calls.length, refused = await onHost.post('/v1/assurance/candidates', merge(overrides));
    assert.equal(refused.body.code, code, JSON.stringify(overrides));
    assert.equal(onHost.calls.length, before, 'a refused merge reaches no source broker');
  }
  assert.equal((await onHost.post('/v1/assurance/candidates', merge({ fundingMode: 'paid' }))).status, 400);
  assert.equal((await onHost.post('/v1/assurance/candidates', merge({ expectedTree: undefined }))).status, 400);
  const expiring = await daemon(t, { isolation: dedicated({ expiresInMs: 3 * 60 * 1000 }) });
  assert.equal((await expiring.post('/v1/assurance/candidates', merge())).body.code, 'EXECUTION_DEADLINE_PAST_HOST_EXPIRY');
  // A host that is not a dedicated tenant VM has no dedicated-host lane; its legacy admission is unchanged.
  const trusted = await daemon(t);
  assert.equal((await trusted.post('/v1/assurance/candidates', merge())).body.code, 'DEDICATED_HOST_FUNDING_UNAVAILABLE');
  assert.equal(trusted.calls.some(([name]) => name === 'admit-dedicated'), false);
  const { expectedTree: _tree, ...legacy } = candidate;
  assert.equal((await trusted.post('/v1/assurance/candidates', legacy)).status, 200);
  assert.deepEqual(trusted.calls.at(-1), ['admit', legacy]);
});
