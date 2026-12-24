import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { assuranceDigest } from '@thewrkr/worlds';
import { sealBoundaryInventory } from '@thewrkr/worlds/boundary-inventory';
import { admitModuleTierWorld, moduleTierPeer, moduleTierPlanJsonSchema, moduleTierWorldEvidence, sealModuleTierReceipt } from '@thewrkr/worlds/module-tier';
import { admitProcessWorldPlan } from '@thewrkr/worlds/process-world';
import { createModuleAdapterRegistry } from '@thewrkr/worlds/module-adapter';
import { sealWorldExecutionReceipt } from '@thewrkr/worlds/world-receipt';
import { anchorModuleTier, trustedModuleAdapters, verifyModuleTierDiscovery, verifyModuleTierExecution } from '../dist/service/module-tier-verification.js';

const revision = 'a'.repeat(40);
const source = 'package main\n\nimport "example.com/shop/pay"\n\nfunc main() {\n\tpay.Charge(5)\n\tpay.Lookup("x")\n}\n';
const digest = `sha256:${createHash('sha256').update(source).digest('hex')}`;
const processAdapter = { id: 'process-world', version: '1.0.0', implementationDigest: `sha256:${'1'.repeat(64)}`, conformanceDigest: `sha256:${'2'.repeat(64)}` };
const moduleAdapter = { id: 'go-module', version: '1.0.0', implementationDigest: `sha256:${'3'.repeat(64)}`, conformanceDigest: `sha256:${'4'.repeat(64)}` };
const manifest = { kind: 'WorldsModuleAdapterManifest', version: 1, id: 'go-module', adapterVersion: '1.0.0', language: 'go', mechanism: 'build-overlay', sourceExtensions: ['.go'], entryHooks: ['go-build-overlay'],
  bindingForms: [{ code: 'package-function-call', detail: 'A call of an exported package-level function.' }], operationModes: ['sync'], portKinds: ['boundary'],
  openFindings: [{ code: 'go-function-value', detail: 'A function used as a value is not a proven call site.' }], conformance: ['control-runtime'] };
const registry = createModuleAdapterRegistry([{ manifest, identity: moduleAdapter }]);
const anchor = line => ({ path: 'main.go', startLine: line, endLine: line, sourceDigest: digest });
const processInventory = sealBoundaryInventory({ source: { repository: 'repo-a', revision }, entry: { path: 'main.go', symbol: null }, adapter: processAdapter, gaps: [],
  candidates: [{ tier: 'process', coordinate: { kind: 'process', channel: 'stdout', name: null }, anchors: [anchor(6)], operations: ['write'], capabilities: ['observe'], completeness: 'exact', openFindings: [] }] });
const moduleInventory = (adapter = moduleAdapter) => sealBoundaryInventory({ source: { repository: 'repo-a', revision }, entry: { path: 'main.go', symbol: null }, adapter,
  gaps: [{ code: 'go-unseen-call-sites', detail: 'Calls through the program\'s own interfaces are not inventoried.', anchors: [] }],
  candidates: [
    { tier: 'module', coordinate: { kind: 'module', language: 'go', importer: 'main.go', specifier: 'example.com/shop/pay', exportName: 'Charge' }, anchors: [anchor(6)], operations: ['Charge'], capabilities: ['fail', 'observe', 'respond'], completeness: 'exact', openFindings: [] },
    { tier: 'module', coordinate: { kind: 'module', language: 'go', importer: 'main.go', specifier: 'example.com/shop/pay', exportName: 'Lookup' }, anchors: [anchor(7)], operations: ['Lookup'], capabilities: ['fail', 'observe', 'respond'], completeness: 'open', openFindings: [{ code: 'go-function-value', detail: 'pay.Lookup is used as a value.' }] },
  ] });
const empty = { arguments: [], argv: [], env: {}, stdin: null, files: [] };
function evidence({ adapter = moduleAdapter, calls = 1, installed = true, escapes = [], service = false } = {}) {
  const sealed = moduleInventory(adapter);
  const charge = sealed.candidates.find(item => item.coordinate.exportName === 'Charge');
  const processPlan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: processInventory.digest, inputs: empty, cuts: [{ candidateId: processInventory.candidates[0].id, operations: ['write'], capabilities: ['observe'], controlId: null }], controls: null, networkModels: [], clock: null, randomSeed: null };
  const modulePlan = { kind: 'WorldsWorldPlan', version: 1, inventoryDigest: sealed.digest, inputs: empty, cuts: [{ candidateId: charge.id, operations: ['Charge'], capabilities: ['respond'], controlId: 'payments' }],
    controls: { schemaVersion: 1, ports: [{ id: 'payments', kind: 'boundary', operations: { Charge: { mode: 'sync', outcomes: [{ kind: 'return', value: { id: 'ch_1' }, committed: true, ticks: 0 }] } } }] }, networkModels: [], clock: null, randomSeed: null };
  const processAdmission = admitProcessWorldPlan(processPlan, processInventory, { process: 'process-input' });
  const admitted = admitModuleTierWorld({ module: { inventory: sealed, plan: modulePlan }, peers: service ? [] : [moduleTierPeer('process', processAdmission, processInventory)] }, adapter === moduleAdapter ? registry : createModuleAdapterRegistry([{ manifest, identity: adapter }]));
  const event = sequence => ({ callSequence: sequence * 2, completionSequence: sequence * 2 + 1, stageId: 'execute', causes: [], controlId: 'payments', kind: 'boundary', operation: 'Charge', attempt: sequence + 1,
    argumentDigest: 'f'.repeat(64), argumentShape: { type: 'array', length: 1, items: ['number'] }, outcome: 'return', ambiguity: null, committed: true, value: { id: 'ch_1' }, error: null, calibration: null });
  const guestAudit = { kind: 'WorldsModuleGuestAudit', version: 1, planDigest: admitted.module.planDigest, guest: { language: 'go', mechanism: 'build-overlay', runtime: 'go1.22.12' },
    installed: installed ? [{ candidateId: charge.id, sites: 1, method: 'call-site-rewrite' }] : [], refused: installed ? [] : [{ candidateId: charge.id, reason: 'line 6 has no call of example.com/shop/pay.Charge that the type checker confirms' }],
    audit: { events: installed ? Array.from({ length: Math.min(calls, 1) }, (_, index) => event(index)) : [], unused: installed && calls === 0 ? [{ controlId: 'payments', operation: 'Charge', remainingOutcomes: 1 }] : [],
      unexpected: installed && calls > 1 ? [{ callSequence: 2, completionSequence: 3, stageId: 'execute', causes: [], controlId: 'payments', kind: 'boundary', operation: 'Charge', attempt: 2, argumentDigest: 'f'.repeat(64), argumentShape: { type: 'array', length: 1, items: ['number'] }, error: 'control plan exhausted' }] : [], pending: [] },
    escapes };
  const moduleReceipt = sealModuleTierReceipt({ admission: admitted.module, inventory: sealed, guestAudit });
  const processReceipt = sealWorldExecutionReceipt({ planDigest: processAdmission.planDigest, inventoryDigest: processInventory.digest, adapter: processAdapter,
    cuts: [{ candidateId: processInventory.candidates[0].id, mechanism: 'process-input', basis: 'live', calibration: null, installed: true, calls: 1, unused: [], unexpected: [], evidenceDigest: null }], escapes: [] }, processAdmission);
  const observation = { exitCode: 0, stdout: 'charged ch_1\n', stderr: '', writes: [] };
  const moduleTierEvidence = { kind: 'WorldsModuleTierEvidence', version: 1, inventory: sealed, plan: admitted.module.plan, receipt: moduleReceipt, guestAudit };
  if (service) return { telemetry: {}, moduleTier: moduleTierEvidence, moduleTierSet: moduleTierWorldEvidence({ admission: admitted, moduleReceipt }) };
  return { kind: 'WorldsRepositoryExecutionEvidence', version: 1, source: { repositoryId: 'repo-a', revision }, determinismRuns: 2,
    processWorld: { kind: 'WorldsProcessWorldEvidence', version: 1, inventory: processInventory, plan: processAdmission.plan, mechanisms: { process: 'process-input' }, receipt: processReceipt, observation, observationDigest: assuranceDigest(observation), control: null },
    moduleTier: { kind: 'WorldsModuleTierEvidence', version: 1, inventory: sealed, plan: admitted.module.plan, receipt: moduleReceipt, guestAudit },
    moduleTierSet: moduleTierWorldEvidence({ admission: admitted, moduleReceipt, peerReceipts: service ? {} : { process: processReceipt } }) };
}
const verify = (value, overrides = {}) => verifyModuleTierExecution({ evidence: value, revision, entryPath: 'main.go', now: Date.parse('2026-01-01T00:00:00Z'), registry, ...overrides });

test('a verified module tier carries receipt fidelity, the install method per cut and names open module boundaries as gaps', () => {
  const world = verify(evidence());
  assert.equal(world.kind, 'ResolveVerifiedModuleTier');
  assert.deepEqual(world.cuts.map(cut => [cut.coordinate.exportName, cut.mechanism, cut.method, cut.sites, cut.calls, cut.fidelity.label]), [['Charge', 'build-overlay', 'call-site-rewrite', 1, 1, 'simulated']]);
  assert.deepEqual(world.gaps.map(gap => gap.code).sort(), ['go-function-value', 'go-unseen-call-sites']);
  const escaped = verify(evidence({ escapes: [{ coordinate: moduleInventory().candidates.find(item => item.coordinate.exportName === 'Charge').coordinate, attempts: 2 }] }));
  assert.ok(escaped.gaps.some(gap => gap.code === 'uncontrolled-module' && /2 calls/.test(gap.detail)), 'a call that reached the real code is a gap');
});

test('a module tier from an untrusted adapter, an uninstalled cut, or unused and unexpected calls is refused', () => {
  assert.throws(() => verify(evidence({ adapter: { ...moduleAdapter, implementationDigest: `sha256:${'9'.repeat(64)}` } })), /trusted module adapter|does not trust by digest/);
  assert.throws(() => verify(evidence({ installed: false })), /was not installed: line 6 has no call/);
  assert.throws(() => verify(evidence({ calls: 0 })), /unused or unexpected/);
  assert.throws(() => verify(evidence({ calls: 2 })), /unused or unexpected/);
  const value = evidence();
  assert.throws(() => verify({ ...value, moduleTierSet: { ...value.moduleTierSet, admissionDigest: `sha256:${'8'.repeat(64)}` } }), /different admission/);
  assert.throws(() => verify(value, { entryPath: 'cmd/other.go' }), /different entry/);
  const { moduleTier: _dropped, ...withoutModule } = value;
  assert.throws(() => verify(withoutModule), /lacks its module tier receipt/);
});

test('a service session\'s module tier verifies without a process world, and evidence that drops a tier it ran with is refused', () => {
  const world = verify(evidence({ service: true }));
  assert.deepEqual(world.tiers, ['module']);
  assert.deepEqual(world.cuts.map(cut => cut.calls), [1]);
  assert.deepEqual(verify(evidence()).tiers, ['module', 'process']);
  const script = evidence();
  assert.throws(() => verify({ ...evidence({ service: true }), processWorld: script.processWorld }), /different admission/);
});

test('module cuts anchored outside the analysis are gaps, and changed bytes refute the world', () => {
  const world = verify(evidence());
  assert.ok(anchorModuleTier(world, new Map()).gaps.some(gap => gap.code === 'cut-outside-analysis'));
  assert.deepEqual(anchorModuleTier(world, new Map([['main.go', digest]])).gaps, world.gaps);
  assert.throws(() => anchorModuleTier(world, new Map([['main.go', 'e'.repeat(64)]])), /differs from the analysed source/);
});

test('module discovery is verified against the trusted adapter, its mechanism, manifest and rebuilt schema', () => {
  const inventory = moduleInventory();
  const answer = { kind: 'WorldsModuleTierDiscovery', version: 1, language: 'go', inventory, mechanisms: { module: 'build-overlay' }, manifest: registry.forLanguage('go').manifest, planSchema: moduleTierPlanJsonSchema(inventory, registry) };
  assert.equal(verifyModuleTierDiscovery(answer, { revision, entryPath: 'main.go' }, registry).inventory.digest, inventory.digest);
  assert.throws(() => verifyModuleTierDiscovery({ ...answer, mechanisms: { module: 'module-loader' } }, { revision, entryPath: 'main.go' }, registry), /mechanism its adapter does not install/);
  assert.throws(() => verifyModuleTierDiscovery({ ...answer, planSchema: {} }, { revision, entryPath: 'main.go' }, registry), /schema differs/);
  assert.throws(() => verifyModuleTierDiscovery({ ...answer, inventory: moduleInventory({ ...moduleAdapter, conformanceDigest: `sha256:${'7'.repeat(64)}` }) }, { revision, entryPath: 'main.go' }, registry), /does not trust/);
  assert.ok(trustedModuleAdapters().languages.includes('go'), 'this Resolve trusts the module adapters of its Worlds');
});
