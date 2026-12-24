import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { assuranceDigest } from '@thewrkr/worlds';
import { sealBoundaryInventory } from '@thewrkr/worlds/boundary-inventory';
import { sealWorldExecutionReceipt } from '@thewrkr/worlds/world-receipt';
import { admitNetworkWorldPlan } from '@thewrkr/worlds/network-world';
import { NETWORK_BOUNDARY_ADAPTER } from '@thewrkr/worlds/network-boundary-discovery';
import { admitServiceWorld, serviceInstanceDigest } from '@thewrkr/worlds/service-world';
import { networkTier } from '@thewrkr/worlds/world-composition';
import { WorldsDaemonExecutionPort } from '../dist/service/resolve-worlds-executor.js';
import { trustedProcessWorldAdapter } from '../dist/service/process-world-verification.js';
import { admitServiceWorldIntent, anchorServiceWorld, serviceRequestCount, verifyServiceWorldExecution } from '../dist/service/service-world-verification.js';

const digest = letter => `sha256:${letter.repeat(64)}`;
const revision = 'a'.repeat(40);
const text = 'import os, datetime, uuid\nGREETING = os.environ["GREETING"]\n';
const sourceDigest = `sha256:${createHash('sha256').update(text).digest('hex')}`;
const source = { repository: 'repo-a', revision };
const anchor = line => ({ path: 'server.py', startLine: line, endLine: line, sourceDigest });
const candidate = (coordinate, line, operations, capabilities, tier = 'process', extra = {}) => ({ tier, coordinate, anchors: [anchor(line)], operations, capabilities, completeness: 'exact', openFindings: [], ...extra });
const trusted = trustedProcessWorldAdapter();
const processInventory = (adapter = trusted, entry = 'server.py') => sealBoundaryInventory({ source, entry: { path: entry, symbol: null }, adapter,
  gaps: [{ code: 'external-code-unscanned', detail: 'Standard-library code is not scanned.', anchors: [] }],
  candidates: [
    candidate({ kind: 'process', channel: 'env', name: 'GREETING' }, 2, ['os.environ'], ['supply']),
    candidate({ kind: 'clock', source: 'wall' }, 2, ['datetime.now'], ['supply']),
    candidate({ kind: 'random', source: 'secure' }, 2, ['uuid.uuid4'], ['supply']),
    candidate({ kind: 'random', source: 'pseudo' }, 2, ['random.random'], ['seed'], 'process', { completeness: 'open', openFindings: [{ code: 'dynamic-seed', detail: 'Seeded from a computed value.' }] }),
  ] });
const networkInventory = () => sealBoundaryInventory({ source, entry: { path: 'server.py', symbol: null }, adapter: NETWORK_BOUNDARY_ADAPTER, gaps: [],
  candidates: [candidate({ kind: 'network', protocol: 'https', authority: 'api.rates.example.com:443' }, 2, ['/v1/rates'], ['observe', 'respond'], 'network')] });
const mechanisms = { process: 'process-input', clock: 'preload-clock', random: 'preload-random' };
const id = (inventory, kind, source) => inventory.candidates.find(item => item.coordinate.kind === kind && (source === undefined || item.coordinate.source === source)).id;
const processPlan = (inventory, env = 'hi') => ({ kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest,
  inputs: { arguments: [], argv: [], env: { GREETING: env }, stdin: null, files: [] },
  cuts: [
    { candidateId: id(inventory, 'process'), operations: ['os.environ'], capabilities: ['supply'], controlId: null },
    { candidateId: id(inventory, 'clock'), operations: ['datetime.now'], capabilities: ['supply'], controlId: null },
    { candidateId: id(inventory, 'random', 'secure'), operations: ['uuid.uuid4'], capabilities: ['supply'], controlId: null },
  ], controls: null, networkModels: [], clock: { start: '2024-01-01T00:00:00.000Z', stepMs: 0 }, randomSeed: 7 });
const networkPlan = inventory => ({ kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
  cuts: [{ candidateId: inventory.candidates[0].id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }], controls: null, networkModels: [{ id: 'rates', kind: 'state-machine', reference: digest('9') }], clock: null, randomSeed: null });

/** A passed http-service node in a service world, with or without its network world. */
export function serviceRun({ network = true, workflow = true, adapter = trusted, installed = true, unexpected = [], entry = 'server.py' } = {}) {
  const pInventory = processInventory(adapter, entry), nInventory = networkInventory();
  const pPlan = processPlan(pInventory), nPlan = networkPlan(nInventory);
  const requestClock = workflow ? ['2024-03-01T09:00:00.000Z', null] : ['2024-03-01T09:00:00.000Z'];
  const admission = admitServiceWorld({ process: { inventory: pInventory, plan: pPlan, mechanisms }, requestClock, tiers: network ? [networkTier({ inventory: nInventory, plan: nPlan })] : [] });
  const nAdmission = admitNetworkWorldPlan(nPlan, nInventory);
  const cut = (candidateId, mechanism, calls, letter) => ({ candidateId, mechanism, basis: 'synthetic', calibration: null, installed, calls: installed ? calls : 0, unused: [], unexpected, evidenceDigest: digest(letter) });
  const processReceipt = sealWorldExecutionReceipt({ planDigest: admission.process.planDigest, inventoryDigest: pInventory.digest, adapter: pInventory.adapter,
    cuts: [cut(id(pInventory, 'process'), 'process-input', 1, '6'), cut(id(pInventory, 'clock'), 'preload-clock', 3, '7'), cut(id(pInventory, 'random', 'secure'), 'preload-random', 2, '8')],
    escapes: [{ coordinate: { kind: 'filesystem', path: '/tmp/cache', access: 'write' }, disposition: 'uncontrolled', attempts: 1, evidenceDigest: digest('e') }] }, admission.process);
  const networkReceipt = sealWorldExecutionReceipt({ planDigest: nAdmission.planDigest, inventoryDigest: nInventory.digest, adapter: nInventory.adapter,
    cuts: [{ candidateId: nInventory.candidates[0].id, mechanism: 'dns-gateway', basis: 'synthetic', calibration: null, installed: true, calls: 2, unused: [], unexpected: [], evidenceDigest: digest('7') }],
    escapes: [{ coordinate: { kind: 'network', protocol: 'https', authority: 'telemetry.example.io:443' }, disposition: 'denied', attempts: 2, evidenceDigest: digest('d') }] }, nAdmission);
  const output = workflow ? { status: 200, body: { at: '2024-03-01T09:00:00Z' }, steps: [{ status: 201, body: {} }, { status: 200, body: { at: '2024-03-01T09:00:00Z' } }] } : { status: 200, body: { greeting: 'hi' } };
  const observation = { outputDigest: assuranceDigest(output), writes: [{ path: '/tmp/cache', change: 'added', digest: digest('f'), bytes: 2, content: 'ok' }] };
  const observationDigest = assuranceDigest(observation);
  const instance = { observationDigest, outsideDigest: network ? digest('b') : null };
  const segment = (phase, index, clock) => ({ phase, index, clock, wallReads: 1, wallAnswers: 1, monotonicReads: 0, monotonicAnswers: 0, randomCalls: 1, randomBytes: 16 });
  const receipts = [{ tier: 'process', planDigest: admission.process.planDigest, digest: processReceipt.digest }, ...(network ? [{ tier: 'network', planDigest: nAdmission.planDigest, digest: networkReceipt.digest }] : [])];
  const serviceWorld = { kind: 'WorldsServiceWorldEvidence', version: 1, admissionDigest: admission.digest, inventory: pInventory, plan: admission.process.plan, mechanisms, requestClock,
    receipt: processReceipt, observation, observationDigest, segments: [segment('startup', null, null), ...requestClock.map((clock, index) => segment('request', index, clock))],
    control: { loads: 1, wallReads: 3, monotonicReads: 0, randomCalls: 3, randomBytes: 48, randomDeviceOpens: 0, runtimeLoads: 0, wallAnswers: 3, monotonicAnswers: 0, runtimeRandomLoads: 0, runtimeRandomDraws: 0, runtimeRandomAnswers: 0 },
    instances: [{ ...instance, digest: serviceInstanceDigest(instance) }, { ...instance, digest: serviceInstanceDigest(instance) }], receipts };
  const evidence = { source: revision, sourcePath: 'server.py', outputDigest: observation.outputDigest, serviceWorld,
    ...(network ? { networkWorld: { kind: 'WorldsNetworkWorldEvidence', version: 1, admittedDigest: digest('a'), planDigest: nAdmission.planDigest, inventoryDigest: nInventory.digest,
      routes: [{ cutId: nInventory.candidates[0].id, authority: 'api.rates.example.com:443', protocol: 'https', model: 'state-machine', artifactDigest: digest('9') }],
      trust: { kind: 'WorldsNetworkTrustInjection', version: 1, runtime: 'python', mechanisms: ['SSL_CERT_FILE'], systemStores: [], findings: [], digest: digest('d') }, receipt: networkReceipt, gatewayLogDigest: digest('c') } } : {}) };
  const input = { revision, sourcePath: 'server.py',
    ...(workflow ? { workflow: [{ method: 'POST', path: '/greet', headers: {}, body: {} }, { method: 'GET', path: '/greet', headers: {} }] } : { method: 'GET', path: '/greet', headers: {}, body: null }),
    processWorld: { plan: pPlan, requestClock }, ...(network ? { networkWorld: { inventory: nInventory, plan: nPlan } } : {}) };
  return { evidence, output, input, pPlan, pInventory, requestClock };
}
const now = Date.parse('2026-01-01T00:00:00Z');
const verify = (run, overrides = {}) => verifyServiceWorldExecution({ input: run.input, evidence: run.evidence, output: run.output, revision, now, ...overrides });

test('a verified service world names its cuts with receipt fidelity, its request segments, both instances and the gaps of every tier', () => {
  const world = verify(serviceRun());
  assert.equal(world.kind, 'ResolveVerifiedServiceWorld');
  assert.equal(world.entryPath, 'server.py');
  assert.equal(world.instances, 2);
  assert.equal(world.clockMode, 'frozen');
  assert.equal(world.requests, 2);
  assert.deepEqual(world.segments.map(segment => [segment.phase, segment.index, segment.clock, segment.wallReads]), [['startup', null, null, 1], ['request', 0, '2024-03-01T09:00:00.000Z', 1], ['request', 1, null, 1]]);
  assert.deepEqual(world.receipts.map(receipt => receipt.tier), ['process', 'network']);
  assert.deepEqual(world.cuts.map(cut => [cut.coordinate.kind, cut.mechanism, cut.fidelity.label]).sort(), [['clock', 'preload-clock', 'simulated'], ['process', 'process-input', 'simulated'], ['random', 'preload-random', 'simulated']]);
  assert.deepEqual(world.gaps.map(gap => [gap.tier, gap.code]).sort(), [['network', 'network-escape'], ['process', 'dynamic-seed'], ['process', 'external-code-unscanned'], ['process', 'uncontrolled-filesystem']]);
  assert.ok(world.gaps.every(gap => typeof gap.detail === 'string' && gap.detail.length > 0));
  const single = verify(serviceRun({ network: false, workflow: false }));
  assert.equal(single.requests, 1);
  assert.deepEqual(single.receipts.map(receipt => receipt.tier), ['process']);
});

test('Resolve refuses an untrusted adapter, an uninstalled or partly used cut, another entry, another plan or clock, and an output its world did not observe', () => {
  assert.throws(() => verify(serviceRun({ adapter: { ...trusted, implementationDigest: digest('9') } })), /untrusted process-world adapter/);
  assert.throws(() => verify(serviceRun({ installed: false })), /was not installed/);
  assert.throws(() => verify(serviceRun({ unexpected: [{ operation: 'os.getenv', reason: 'not admitted', count: 1 }] })), /unused or unexpected/);
  const other = serviceRun({ entry: 'other.py', network: false });
  assert.throws(() => verify(other), /different entry/);
  const run = serviceRun();
  assert.throws(() => verify(run, { revision: 'b'.repeat(40) }), /another revision/);
  assert.throws(() => verify(run, { input: { ...run.input, entrypointPath: 'cmd/server.py' } }), /different entry/);
  assert.throws(() => verify(run, { input: { ...run.input, processWorld: { ...run.input.processWorld, plan: processPlan(run.pInventory, 'bye') } } }), /different world than the proof asked for/);
  assert.throws(() => verify(run, { input: { ...run.input, processWorld: { ...run.input.processWorld, requestClock: [null, null] } } }), /different world than the proof asked for/);
  assert.throws(() => verify(run, { input: { ...run.input, workflow: [...run.input.workflow, { method: 'GET', path: '/x', headers: {} }] } }), /do not match the node's requests/);
  assert.throws(() => verify(run, { output: { ...run.output, status: 500 } }), /output differs/);
  assert.throws(() => verify(run, { evidence: { ...run.evidence, serviceWorld: undefined } }), /lacks its service world/);
  const { networkWorld: _network, ...withoutNetwork } = run.input;
  assert.throws(() => verify(run, { input: withoutNetwork }), /asked for and run/);
  const disagree = structuredClone(run.evidence); const odd = { observationDigest: digest('0'), outsideDigest: digest('b') };
  disagree.serviceWorld.instances[1] = { ...odd, digest: serviceInstanceDigest(odd) };
  assert.throws(() => verify(run, { evidence: disagree }), /disagree/);
});

test('service cut anchors must match the analysed bytes; an unanalysed file leaves a process gap', () => {
  const world = verify(serviceRun());
  assert.equal(anchorServiceWorld(world, new Map([['server.py', sourceDigest.slice(7)]])).gaps.length, world.gaps.length);
  assert.throws(() => anchorServiceWorld(world, new Map([['server.py', 'b'.repeat(64)]])), /differs from the analysed source/);
  assert.ok(anchorServiceWorld(world, new Map()).gaps.some(gap => gap.code === 'cut-outside-analysis' && gap.tier === 'process'));
});

test('a service world is admitted before execution only on an http-service node it can honour, with one clock entry per request', () => {
  const run = serviceRun();
  const intent = input => ({ nodes: [{ id: 'request', driverId: 'http-service', input }] });
  assert.equal(serviceRequestCount(run.input), 2);
  assert.equal(serviceRequestCount({ method: 'GET', path: '/' }), 1);
  assert.equal(serviceRequestCount({ workflow: [{ method: 'GET', path: '/' }, { kind: 'restart' }, { method: 'GET', path: '/' }] }), 2);
  assert.deepEqual([...admitServiceWorldIntent(intent(run.input))], ['request']);
  assert.deepEqual([...admitServiceWorldIntent(intent({ ...run.input, processWorld: undefined }))], []);
  // A module tier runs inside the service world as one more tier.
  assert.deepEqual([...admitServiceWorldIntent(intent({ ...run.input, moduleTier: { kind: 'WorldsWorldPlan' } }))], ['request']);
  assert.throws(() => admitServiceWorldIntent(intent({ ...run.input, processWorld: { ...run.input.processWorld, requestClock: [null] } })), /one clock entry per request/);
  assert.throws(() => admitServiceWorldIntent(intent({ ...run.input, goCoverage: true })), /Go coverage/);
  assert.throws(() => admitServiceWorldIntent(intent({ ...run.input, workflow: [...run.input.workflow, { kind: 'restart' }] })), /restart/);
  assert.throws(() => admitServiceWorldIntent(intent({ ...run.input, processWorld: { ...run.input.processWorld, extra: 1 } })), /service world is invalid/);
  assert.throws(() => admitServiceWorldIntent(intent({ ...run.input, processWorld: { requestClock: run.requestClock } })), /service world is invalid/);
  assert.throws(() => admitServiceWorldIntent({ nodes: [{ id: 'x', driverId: 'repository-runtime', input: { processWorld: run.input.processWorld } }] }), /only to http-service/);
});

function proof(run, { status = 'passed' } = {}) {
  const objects = new Map();
  const put = value => { const key = assuranceDigest(value); objects.set(key, structuredClone(value)); return key; };
  const body = { schemaVersion: 1, kind: 'qa-proof-intent', graphDigest: digest('e'), revision,
    nodes: [{ id: 'request', role: 'trigger', driverId: 'http-service', component: 'repository-service', fidelity: 'real', code: 'executed', dependsOn: [], input: run.input },
      { id: 'oracle', role: 'oracle', driverId: 'value', component: 'accepted-requirement', fidelity: 'simulated', code: 'none', dependsOn: [], input: { value: run.output } },
      { id: 'compare', role: 'assertion', driverId: 'equal', component: 'comparison', fidelity: 'simulated', code: 'none', dependsOn: ['request', 'oracle'], input: { actual: 'request', expected: 'oracle' } }] };
  const intent = { ...body, digest: assuranceDigest(body) };
  const request = { schemaVersion: 1, requestId: 'request-1', tenantId: 't', repositoryId: 'repo-a', revision, analysisDigest: digest('a'), obligationIds: [], proofNodeIds: ['compare', 'oracle', 'request'], proofIntent: intent };
  const adapterEvidenceDigest = put(run.evidence), outputDigest = put(run.output);
  const nodeDigest = put({ source: { repositoryId: 'repo-a', revision }, nodeId: 'request', status, outputDigest, adapterEvidenceDigest, adapterEvidenceStored: true });
  const plain = (nodeId, value) => { const key = put(value); return { nodeId, status: 'passed', durationMs: 1, evidenceDigest: put({ source: { repositoryId: 'repo-a', revision }, nodeId, status: 'passed', outputDigest: key }), outputDigest: key }; };
  const nodes = [{ nodeId: 'request', driverId: 'http-service', status, durationMs: 5, evidenceDigest: nodeDigest, outputDigest }, { ...plain('oracle', run.output), driverId: 'value' }, { ...plain('compare', { actual: run.output, expected: run.output }), driverId: 'equal' }];
  const receipt = { kind: 'WorldsAssuranceExecutionReceipt', version: 1, status, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:01.000Z', source: { repositoryId: 'repo-a', revision },
    analysisDigest: request.analysisDigest, proofIntentDigest: intent.digest, obligations: [], nodes };
  const evidenceDigest = put(receipt);
  const port = new WorldsDaemonExecutionPort({ assuranceProof: async () => ({}), assuranceEvidence: async key => structuredClone(objects.get(key)) });
  return { port, request, value: { evidenceDigest, status, proofNodeIds: ['compare', 'oracle', 'request'], nodes, startedAt: receipt.startedAt, finishedAt: receipt.finishedAt } };
}

test('a passed http-service node in a service world carries Resolve’s verified service world beside its network world', async () => {
  const run = serviceRun({ workflow: false });
  const { port, request, value } = proof(run);
  const node = (await port.verifyResult(value, request, AbortSignal.timeout(10_000))).nodes.find(item => item.nodeId === 'request');
  assert.equal(node.serviceWorld.kind, 'ResolveVerifiedServiceWorld');
  assert.equal(node.serviceWorld.outputDigest, node.outputDigest);
  assert.equal(node.networkWorld.version, 1);
  assert.equal(node.processWorld, undefined);
});

test('a passed http-service node that asked for a service world cannot pass without verifiable evidence', async () => {
  const run = serviceRun({ workflow: false });
  const missing = proof({ ...run, evidence: { ...run.evidence, serviceWorld: undefined } });
  await assert.rejects(missing.port.verifyResult(missing.value, missing.request, AbortSignal.timeout(10_000)), /lacks its service world/);
  const uninstalled = serviceRun({ workflow: false, installed: false });
  const refused = proof(uninstalled);
  await assert.rejects(refused.port.verifyResult(refused.value, refused.request, AbortSignal.timeout(10_000)), /was not installed/);
});
