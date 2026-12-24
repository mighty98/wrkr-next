import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { discoverNetworkBoundaryInventory } from '@thewrkr/worlds/network-boundary-discovery';
import { sealBoundaryInventory } from '@thewrkr/worlds/boundary-inventory';
import { admitWorldPlan } from '@thewrkr/worlds/world-plan';
import { sealWorldExecutionReceipt } from '@thewrkr/worlds/world-receipt';
import { NETWORK_WORLD_MECHANISMS } from '@thewrkr/worlds/network-world';
import { admitNetworkWorldIntent, verifyNetworkWorldDiscovery, verifyNetworkWorldResult } from '../dist/service/network-world-admission.js';
import { verifyComposedWorldResult } from '../dist/service/composed-world-verification.js';
import { admitComposedWorld, composedWorldEvidence } from '@thewrkr/worlds/composed-world';
import { admitProcessWorldPlan } from '@thewrkr/worlds/process-world';
import { assuranceDigest } from '@thewrkr/worlds';
import { admitNetworkCalibrationRequest, calibrationObservation, compareCalibrationCase, sealNetworkCalibrationReceipt } from '@thewrkr/worlds/network-calibration';

const digest = letter => `sha256:${letter.repeat(64)}`;
let root, inventory, plan, rates, revision;
test.before(async () => {
  root = await mkdtemp(join(tmpdir(), 'resolve-network-world-'));
  const files = { 'cmd/rates/main.go': 'package main\n\nfunc main() {\n\thttp.Get("https://api.rates.example.com/v1/rates")\n\thttp.Get("https://telemetry.vendor.example.io/collect")\n}\n' };
  for (const [path, body] of Object.entries(files)) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), body); }
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'fixture');
  revision = git('rev-parse', 'HEAD');
  inventory = discoverNetworkBoundaryInventory({ repository: root, revision, entry: { path: 'cmd/rates/main.go', symbol: null } });
  rates = inventory.candidates.find(candidate => candidate.coordinate.authority === 'api.rates.example.com:443');
  plan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: inventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
    cuts: [{ candidateId: rates.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }], controls: null,
    networkModels: [{ id: 'rates', kind: 'state-machine', reference: digest('9') }], clock: null, randomSeed: null };
});
test.after(async () => { await rm(root, { recursive: true, force: true }); });

const intent = (networkWorld, driverId = 'http-service') => ({ nodes: [{ id: 'request', driverId, input: { networkWorld } }] });
const graph = { fileReceipts: [], nodes: [{ id: 'endpoint:rates', kind: 'endpoint', name: 'GET:/v1/rates#request', owner: null, authority: 'https://api.rates.example.com', evidencePaths: [] }, { id: 'endpoint:other', kind: 'endpoint', name: 'x', owner: null, authority: 'https://other.example.com', evidencePaths: [] }] };
function evidence({ cut = {}, basis = 'synthetic', escapes = [] } = {}) {
  const admission = admitWorldPlan(plan, inventory, NETWORK_WORLD_MECHANISMS);
  const receipt = sealWorldExecutionReceipt({ planDigest: admission.planDigest, inventoryDigest: admission.inventoryDigest, adapter: admission.adapter,
    cuts: [{ candidateId: rates.id, mechanism: 'dns-gateway', basis, calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: digest('e'), ...cut }], escapes }, admission);
  return { networkWorld: { kind: 'WorldsNetworkWorldEvidence', version: 1, admittedDigest: digest('a'), planDigest: admission.planDigest, inventoryDigest: admission.inventoryDigest,
    routes: [{ cutId: rates.id, authority: 'api.rates.example.com:443', protocol: 'https', model: 'state-machine', artifactDigest: digest('9') }],
    trust: { kind: 'WorldsNetworkTrustInjection', version: 1, runtime: 'go', mechanisms: ['SSL_CERT_FILE'], systemStores: [], findings: [{ code: 'system-trust-store-absent', detail: 'scratch image' }], digest: digest('d') }, receipt, gatewayLogDigest: digest('c') } };
}

test('a network world is admitted only from the trusted discovery, at the proof revision, and binds the Nerve resources of its authority', () => {
  const admitted = admitNetworkWorldIntent(intent({ inventory, plan }), { revision, graph });
  assert.deepEqual([...admitted.get('request').nerveNodeIds], [[rates.id, ['endpoint:rates']]]);
  assert.throws(() => admitNetworkWorldIntent(intent({ inventory, plan }), { revision: 'f'.repeat(40), graph }), /another revision/);
  assert.throws(() => admitNetworkWorldIntent(intent({ inventory, plan }), { revision, graph: { ...graph, fileReceipts: [{ path: 'cmd/rates/main.go', sha256: '0'.repeat(64), disposition: 'analyzed' }] } }), /differs from the analysed source/);
  assert.ok(admitNetworkWorldIntent(intent({ inventory, plan }), { revision, graph: { ...graph, fileReceipts: [{ path: 'cmd/rates/main.go', sha256: rates.anchors[0].sourceDigest.slice(7), disposition: 'analyzed' }] } }).has('request'));
  assert.throws(() => admitNetworkWorldIntent(intent({ inventory, plan }, 'controlled-module-world'), { revision, graph }), /only to http-service and repository-runtime/);
  const forged = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter: { ...inventory.adapter, implementationDigest: digest('1') }, candidates: inventory.candidates.map(({ id: _id, ...candidate }) => candidate), gaps: inventory.gaps });
  assert.throws(() => admitNetworkWorldIntent(intent({ inventory: forged, plan: { ...plan, inventoryDigest: forged.digest } }), { revision, graph }), /trusted network discovery/);
  assert.throws(() => admitNetworkWorldIntent(intent({ inventory, plan: { ...plan, cuts: [{ ...plan.cuts[0], candidateId: `BND-${'0'.repeat(32)}` }] } }), { revision, graph }), /not in the inventory/);
  assert.throws(() => admitNetworkWorldIntent(intent({ inventory, plan: { ...plan, inputs: { ...plan.inputs, argv: ['--live'] } } }), { revision, graph }), /network cuts only/);
});

test('after execution a network world is satisfied only by its own receipt, and escapes become gaps', () => {
  const node = intent({ inventory, plan }).nodes[0];
  const escape = { coordinate: { kind: 'network', protocol: 'tls', authority: 'telemetry.vendor.example.io:443' }, disposition: 'denied', attempts: 1, evidenceDigest: digest('f') };
  const verdict = verifyNetworkWorldResult({ node, adapterEvidence: evidence({ escapes: [escape] }), nerveNodeIds: new Map([[rates.id, ['endpoint:rates']]]), now: new Date() });
  assert.equal(verdict.status, 'satisfied');
  assert.deepEqual(verdict.cuts.map(cut => [cut.candidateId, cut.basis, cut.fidelity.label, cut.nerveNodeIds]), [[rates.id, 'synthetic', 'simulated', ['endpoint:rates']]]);
  assert.deepEqual(verdict.gaps.map(gap => [gap.code, gap.coordinate.authority, gap.disposition]), [['network-escape', 'telemetry.vendor.example.io:443', 'denied']]);
  assert.deepEqual(verdict.trustFindings.map(finding => finding.code), ['system-trust-store-absent']);
  const unused = verifyNetworkWorldResult({ node, adapterEvidence: evidence({ cut: { calls: 0, unused: [{ operation: '/v1/rates', remaining: 1 }] } }), nerveNodeIds: new Map(), now: new Date() });
  assert.equal(unused.status, 'unsatisfied'); assert.deepEqual(unused.cuts[0].reasons, ['never-called', 'unused:/v1/rates']);
  assert.throws(() => verifyNetworkWorldResult({ node, adapterEvidence: {}, nerveNodeIds: new Map(), now: new Date() }), /evidence has none/);
  assert.throws(() => verifyNetworkWorldResult({ node, adapterEvidence: evidence({ basis: 'live' }), nerveNodeIds: new Map(), now: new Date() }), /basis/);
  assert.equal(createHash('sha256').update(verdict.receiptDigest).digest('hex').length, 64);
});

test('IPv6-literal, ICMP and unserved gateway port crossings the world route observed are gaps too', () => {
  const node = intent({ inventory, plan }).nodes[0];
  const escape = (protocol, authority) => ({ coordinate: { kind: 'network', protocol, authority }, disposition: 'denied', attempts: 1, evidenceDigest: digest('f') });
  const escapes = [escape('tls', '[2001:db8::7]:443'), escape('icmp', '203.0.113.7:8'), escape('icmp', '[2001:db8::7]:128'), escape('tcp', '172.18.0.2:9999'), escape('udp', '172.18.0.2:9999')];
  const verdict = verifyNetworkWorldResult({ node, adapterEvidence: evidence({ escapes }), nerveNodeIds: new Map(), now: new Date() });
  assert.deepEqual(verdict.gaps.map(gap => [gap.code, gap.coordinate.protocol, gap.coordinate.authority]).sort(), escapes.map(item => ['network-escape', item.coordinate.protocol, item.coordinate.authority]).sort());
  assert.match(verdict.gaps.find(gap => gap.coordinate.authority === '203.0.113.7:8')?.detail, /ICMP type 8 message/);
});

function calibration({ artifact = digest('9'), calibratedAt = '2026-10-01T00:00:00Z', write = false } = {}) {
  const request = { kind: 'WorldsNetworkCalibrationRequest', version: 1, subject: { protocol: 'https', authority: 'api.rates.example.com:443', model: 'state-machine', reference: artifact },
    cases: [{ id: 'quote', method: 'GET', path: '/v1/rates', compare: 'shape' }, ...(write ? [{ id: 'lock', method: 'POST', path: '/v1/rates', compare: 'status', body: { base: 'EUR' } }] : [])], credential: null, maxAgeHours: 24, budget: { requests: 2, responseBytes: 4096, timeoutMs: 5000 },
    ...(write ? { writes: { mode: 'sandbox', authority: 'sandbox.rates.example.com:443', marker: null, operations: ['POST /v1/rates'] } } : {}) };
  const ok = calibrationObservation({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"rate":1.1}' });
  const extra = item => item.method === 'POST' ? { sent: digest('5'), declared: { mode: 'sandbox', authority: 'sandbox.rates.example.com:443' } } : {};
  return sealNetworkCalibrationReceipt({ request, artifactDigest: artifact, cases: admitNetworkCalibrationRequest(request).cases.map(item => compareCalibrationCase(item, ok, ok, ok, extra(item))), calibratedAt, used: { requests: 2, responseBytes: 24 } });
}

test('a calibrated network cut is accepted only with the calibration receipt of exactly its stand-in, and reads calibrated only while it holds', () => {
  const node = intent({ inventory, plan }).nodes[0];
  const receipt = calibration();
  const claimed = (calibrations, claim = { receiptDigest: receipt.digest, validUntil: receipt.validUntil }) => { const value = evidence({ cut: { calibration: claim } }); return { networkWorld: { ...value.networkWorld, ...(calibrations ? { calibrations } : {}) } }; };
  const during = verifyNetworkWorldResult({ node, adapterEvidence: claimed([receipt]), nerveNodeIds: new Map(), now: new Date('2026-10-01T12:00:00Z') });
  assert.deepEqual(during.cuts.map(cut => [cut.fidelity.label, cut.calibration?.current]), [['calibrated', true]]);
  assert.deepEqual(during.cuts[0].calibration.cases, [{ id: 'quote', method: 'GET', path: '/v1/rates', compare: 'shape', status: 'matched', declared: null }]);
  // A write was probed only where its declaration sent it, and the verdict says where.
  const written = calibration({ write: true });
  const sandboxed = verifyNetworkWorldResult({ node, adapterEvidence: claimed([written], { receiptDigest: written.digest, validUntil: written.validUntil }), nerveNodeIds: new Map(), now: new Date('2026-10-01T12:00:00Z') });
  assert.deepEqual(sandboxed.cuts[0].calibration.cases.map(item => [item.method, item.status, item.declared]), [['GET', 'matched', null], ['POST', 'matched', { mode: 'sandbox', authority: 'sandbox.rates.example.com:443' }]]);
  assert.equal(sandboxed.cuts[0].fidelity.label, 'calibrated');
  const after = verifyNetworkWorldResult({ node, adapterEvidence: claimed([receipt]), nerveNodeIds: new Map(), now: new Date('2026-10-03T00:00:00Z') });
  assert.deepEqual(after.cuts.map(cut => [cut.fidelity.label, cut.calibration?.current]), [['simulated', false]]);
  // A claim with no receipt, a receipt of another stand-in, or a receipt no cut claims is refused.
  assert.throws(() => verifyNetworkWorldResult({ node, adapterEvidence: claimed(undefined), nerveNodeIds: new Map(), now: new Date() }), /claims a calibration no carried receipt/);
  const other = calibration({ artifact: digest('8') });
  assert.throws(() => verifyNetworkWorldResult({ node, adapterEvidence: claimed([other], { receiptDigest: other.digest, validUntil: other.validUntil }), nerveNodeIds: new Map(), now: new Date() }), /claims a calibration no carried receipt/);
  assert.throws(() => verifyNetworkWorldResult({ node, adapterEvidence: { networkWorld: { ...evidence().networkWorld, calibrations: [receipt] } }, nerveNodeIds: new Map(), now: new Date() }), /calibration no cut claims/);
  assert.equal(verifyNetworkWorldResult({ node, adapterEvidence: evidence(), nerveNodeIds: new Map(), now: new Date() }).cuts[0].calibration, null);
});

test('a plain-HTTP candidate may be offered a recorded replay, and only of its own transport', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'resolve-plain-http-'));
  try {
    await mkdir(join(directory, 'cmd'), { recursive: true });
    await writeFile(join(directory, 'cmd/main.go'), 'package main\n\nfunc main() {\n\thttp.Get("http://archive.example.net:8081/v1/archive")\n}\n');
    const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'fixture');
    const plainRevision = git('rev-parse', 'HEAD');
    const plainInventory = discoverNetworkBoundaryInventory({ repository: directory, revision: plainRevision, entry: { path: 'cmd/main.go', symbol: null } });
    const [candidate] = plainInventory.candidates;
    assert.equal(candidate.coordinate.protocol, 'http');
    const answer = replays => ({ kind: 'WorldsNetworkWorldDiscovery', version: 1, inventory: plainInventory, mechanisms: { network: 'dns-gateway' },
      standIns: [{ candidateId: candidate.id, protocol: 'http', authority: candidate.coordinate.authority, operations: [...candidate.operations], stateMachine: true, emulators: [], replays }] });
    const verified = verifyNetworkWorldDiscovery(answer([{ reference: digest('b'), transport: 'http', operation: 'GET /v1/archive' }]), { revision: plainRevision, entryPath: 'cmd/main.go' });
    assert.deepEqual(verified.standIns[0].replays, [{ reference: digest('b'), transport: 'http', operation: 'GET /v1/archive' }]);
    assert.throws(() => verifyNetworkWorldDiscovery(answer([{ reference: digest('b'), transport: 'tls', operation: null }]), { revision: plainRevision, entryPath: 'cmd/main.go' }), /transport/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('boundary discovery network answers are trusted only from the bundled network discovery and re-checked against their inventory', () => {
  const answer = (overrides = {}) => ({ kind: 'WorldsNetworkWorldDiscovery', version: 1, inventory, mechanisms: { network: 'dns-gateway' },
    standIns: inventory.candidates.map(candidate => ({ candidateId: candidate.id, protocol: candidate.coordinate.protocol, authority: candidate.coordinate.authority, operations: [...candidate.operations], stateMachine: true,
      emulators: [{ reference: digest('a'), name: 'rates-world', operations: ['GET /v1/rates'] }], replays: [{ reference: digest('b'), transport: 'http', operation: 'GET /v1/rates' }] })), ...overrides });
  const request = { revision, entryPath: 'cmd/rates/main.go' };
  const verified = verifyNetworkWorldDiscovery(answer(), request);
  assert.equal(verified.inventory.digest, inventory.digest);
  assert.deepEqual(verified.standIns.map(item => item.authority).sort(), inventory.candidates.map(item => item.coordinate.authority).sort());
  assert.throws(() => verifyNetworkWorldDiscovery(answer(), { ...request, entryPath: 'other.go' }), /different entry or revision/);
  const forged = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter: { ...inventory.adapter, implementationDigest: digest('0') }, candidates: inventory.candidates.map(({ id: _id, ...candidate }) => candidate), gaps: inventory.gaps });
  assert.throws(() => verifyNetworkWorldDiscovery(answer({ inventory: forged }), request), /untrusted network discovery/);
  assert.throws(() => verifyNetworkWorldDiscovery(answer({ mechanisms: { network: 'module-loader' } }), request), /mechanism/);
  const [first] = answer().standIns;
  assert.throws(() => verifyNetworkWorldDiscovery(answer({ standIns: [{ ...first, candidateId: `BND-${'f'.repeat(32)}` }] }), request), /not an exact network candidate/);
  assert.throws(() => verifyNetworkWorldDiscovery(answer({ standIns: [{ ...first, authority: 'api.invented.example.com:443' }] }), request), /differs from its candidate/);
  assert.throws(() => verifyNetworkWorldDiscovery(answer({ standIns: [{ ...first, replays: [{ reference: digest('b'), transport: 'grpc', operation: '/x.Y/Z' }] }] }), request), /transport/);
  assert.throws(() => verifyNetworkWorldDiscovery(answer({ standIns: [first, first] }), request), /once/);
});

test('a script with a network world is verified as one composed world, and escapes of either tier are gaps', () => {
  const processInventory = sealBoundaryInventory({ source: inventory.source, entry: inventory.entry, adapter: { id: 'process-world', version: '1.0.0', implementationDigest: digest('1'), conformanceDigest: digest('2') }, gaps: [],
    candidates: [{ tier: 'process', coordinate: { kind: 'process', channel: 'stdout', name: null }, anchors: rates.anchors, operations: ['write'], capabilities: ['observe'], completeness: 'exact', openFindings: [] }] });
  const mechanisms = { process: 'process-input' };
  const processPlan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: processInventory.digest, inputs: { arguments: [], argv: [], env: {}, stdin: null, files: [] },
    cuts: [{ candidateId: processInventory.candidates[0].id, operations: ['write'], capabilities: ['observe'], controlId: null }], controls: null, networkModels: [], clock: null, randomSeed: null };
  const processAdmission = admitProcessWorldPlan(processPlan, processInventory, mechanisms);
  const processReceipt = sealWorldExecutionReceipt({ planDigest: processAdmission.planDigest, inventoryDigest: processInventory.digest, adapter: processInventory.adapter,
    cuts: [{ candidateId: processInventory.candidates[0].id, mechanism: 'process-input', basis: 'live', calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: digest('6') }],
    escapes: [{ coordinate: { kind: 'random', source: 'secure' }, disposition: 'uncontrolled', attempts: 3, evidenceDigest: null }] }, processAdmission);
  const escape = { coordinate: { kind: 'network', protocol: 'tls', authority: 'telemetry.vendor.example.io:443' }, disposition: 'denied', attempts: 1, evidenceDigest: digest('f') };
  const { networkWorld } = evidence({ escapes: [escape] });
  const observation = { exitCode: 0, stdout: '1.1\n', stderr: '', writes: [] };
  const admission = admitComposedWorld({ process: { inventory: processInventory, plan: processPlan, mechanisms }, network: { inventory, plan } });
  const execution = { kind: 'WorldsRepositoryExecutionEvidence', version: 1, networkWorld,
    processWorld: { kind: 'WorldsProcessWorldEvidence', version: 1, inventory: processInventory, plan: processPlan, mechanisms, receipt: processReceipt, observation, observationDigest: assuranceDigest(observation), control: null },
    world: composedWorldEvidence({ admission, processReceipt, networkReceipt: networkWorld.receipt }) };
  const node = { id: 'execute', driverId: 'repository-runtime', input: { scriptPath: 'cmd/rates/main.go', networkWorld: { inventory, plan } } };
  const verdict = verifyComposedWorldResult({ node, adapterEvidence: execution, now: new Date() });
  assert.equal(verdict.admissionDigest, admission.digest);
  assert.deepEqual(verdict.receipts.map(receipt => receipt.tier), ['process', 'network']);
  assert.deepEqual(verdict.gaps.map(gap => [gap.tier, gap.code]), [['process', 'uncontrolled-random'], ['network', 'network-escape']]);
  const { world: _world, ...uncomposed } = execution;
  assert.throws(() => verifyComposedWorldResult({ node, adapterEvidence: uncomposed, now: new Date() }), /receipt set/);
});

test('a configuration-bound cut is admitted from the trusted discovery and its verdict names the key the world set', async () => {
  const bound = await mkdtemp(join(tmpdir(), 'resolve-bound-world-'));
  try {
    await writeFile(join(bound, 'app.py'), 'import os, requests\nBASE = os.environ["RATES_URL"]\nrequests.get(BASE + "/v1/rates")\nrequests.get(f"https://{os.environ[\'TENANT\']}.tenants.example.com/x")\n');
    const git = (...args) => execFileSync('git', ['-C', bound, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'fixture');
    const boundRevision = git('rev-parse', 'HEAD');
    const boundInventory = discoverNetworkBoundaryInventory({ repository: bound, revision: boundRevision, entry: { path: 'app.py', symbol: null } });
    const [candidate] = boundInventory.candidates;
    assert.deepEqual(candidate.bindings, [{ source: 'env', key: 'RATES_URL', value: 'https://rates-url.env.worlds.invalid' }]);
    const offer = { candidateId: candidate.id, protocol: 'https', authority: candidate.coordinate.authority, operations: [...candidate.operations], stateMachine: true, emulators: [], replays: [], bindings: candidate.bindings };
    const answer = standIns => ({ kind: 'WorldsNetworkWorldDiscovery', version: 1, inventory: boundInventory, mechanisms: { network: 'dns-gateway' }, standIns });
    const verified = verifyNetworkWorldDiscovery(answer([offer]), { revision: boundRevision, entryPath: 'app.py' });
    assert.deepEqual(verified.standIns[0].bindings, candidate.bindings);
    const { bindings: _bindings, ...unbound } = offer;
    assert.throws(() => verifyNetworkWorldDiscovery(answer([unbound]), { revision: boundRevision, entryPath: 'app.py' }), /other configuration bindings/);
    assert.throws(() => verifyNetworkWorldDiscovery(answer([{ ...offer, bindings: [{ ...candidate.bindings[0], key: 'OTHER_URL' }] }]), { revision: boundRevision, entryPath: 'app.py' }), /other configuration bindings/);
    const boundPlan = { ...plan, inventoryDigest: boundInventory.digest, cuts: [{ candidateId: candidate.id, operations: ['/v1/rates'], capabilities: ['respond'], controlId: 'rates' }] };
    const node = intent({ inventory: boundInventory, plan: boundPlan }).nodes[0];
    // A world-owned name is no Nerve resource, so the cut controls the world but discharges nothing.
    assert.deepEqual([...admitNetworkWorldIntent(intent({ inventory: boundInventory, plan: boundPlan }), { revision: boundRevision, graph }).get('request').nerveNodeIds], [[candidate.id, []]]);
    const admission = admitWorldPlan(boundPlan, boundInventory, NETWORK_WORLD_MECHANISMS);
    const escape = { coordinate: { kind: 'network', protocol: 'tls', authority: 'acme.tenants.example.com:443' }, disposition: 'denied', attempts: 2, evidenceDigest: digest('f') };
    const receipt = sealWorldExecutionReceipt({ planDigest: admission.planDigest, inventoryDigest: admission.inventoryDigest, adapter: admission.adapter,
      cuts: [{ candidateId: candidate.id, mechanism: 'dns-gateway', basis: 'synthetic', calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: digest('e') }], escapes: [escape] }, admission);
    const base = evidence().networkWorld;
    const adapterEvidence = { networkWorld: { ...base, planDigest: admission.planDigest, inventoryDigest: admission.inventoryDigest, receipt,
      routes: [{ cutId: candidate.id, authority: candidate.coordinate.authority, protocol: 'https', model: 'state-machine', artifactDigest: digest('9'), bindings: candidate.bindings }] } };
    const verdict = verifyNetworkWorldResult({ node, adapterEvidence, nerveNodeIds: new Map(), now: new Date() });
    assert.equal(verdict.status, 'satisfied');
    assert.deepEqual(verdict.cuts[0].bindings, [{ key: 'RATES_URL', value: 'https://rates-url.env.worlds.invalid' }]);
    // The refused tenant call is still a gap of this run, and a follow-up naming the dynamic call site.
    assert.deepEqual(verdict.gaps.map(gap => gap.coordinate.authority), ['acme.tenants.example.com:443']);
    assert.deepEqual(verdict.followUps.map(item => [item.authority, item.attempts, item.callers.map(caller => `${caller.path}:${caller.line}:${caller.match}`)]), [['acme.tenants.example.com:443', 2, ['app.py:4:named']]]);
    // A route that did not set the binding is refused.
    const { bindings: _routeBindings, ...bare } = adapterEvidence.networkWorld.routes[0];
    assert.throws(() => verifyNetworkWorldResult({ node, adapterEvidence: { networkWorld: { ...adapterEvidence.networkWorld, routes: [bare] } }, nerveNodeIds: new Map(), now: new Date() }), /bindings|missing or unknown/);
  } finally { await rm(bound, { recursive: true, force: true }); }
});
