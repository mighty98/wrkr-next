import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { assuranceDigest } from '@thewrkr/worlds';
import { admitModuleWorldPlan, moduleWorldPlanJsonSchema } from '@thewrkr/worlds/module-adapter';
import { moduleWorldReceipt, rebindModuleWorld } from '@thewrkr/worlds/module-world';
import { discoverModuleBoundaries, moduleAdapterRegistry } from '@thewrkr/worlds/module-world-adapter';
import { admitModuleWorldIntent, anchorModuleWorld, moduleTargets, verifyModuleWorldDiscovery, verifyModuleWorldExecution, verifyModuleWorldRebinding } from '../dist/service/module-world-verification.js';
import { createAssuranceSpineHttpHandler } from '../dist/service/assurance-spine.js';

const revision = 'a'.repeat(40);
const files = {
  'shop/__init__.py': '',
  'shop/db.py': 'client = None\n',
  'shop/orders.py': 'from shop.db import client\nfrom shop.cache import store\n\n\ndef place_order(sku):\n    store.value = 1\n    return client.insert({"sku": sku})\n',
};
const sha = text => createHash('sha256').update(text).digest('hex');
const source = (overrides = {}) => { const all = { ...files, ...overrides }; return { files: Object.keys(all).sort(), read: file => Buffer.from(all[file]) }; };
const discover = (overrides, at = revision) => discoverModuleBoundaries({ repository: 'repo-a', revision: at, entryPath: 'shop/orders.py', symbol: 'place_order', source: source(overrides) });
const registry = moduleAdapterRegistry();
const discovered = discover();
const client = discovered.inventory.candidates.find(candidate => candidate.coordinate.exportName === 'client');
const plan = (operations = { insert: { mode: 'sync', outcomes: [{ kind: 'return', value: { id: 7 }, committed: true, ticks: 0 }] } }) => ({
  kind: 'WorldsWorldPlan', version: 1, inventoryDigest: discovered.inventory.digest, inputs: { arguments: ['A-1'], argv: [], env: {}, stdin: null, files: [] },
  cuts: [{ candidateId: client.id, operations: ['insert'], capabilities: ['respond'], controlId: 'db' }],
  controls: { schemaVersion: 1, ports: [{ id: 'db', kind: 'boundary', operations }] }, networkModels: [], clock: null, randomSeed: null,
});
const event = { callSequence: 0, completionSequence: 1, stageId: 'execute', causes: [], controlId: 'db', kind: 'boundary', operation: 'insert', attempt: 1, argumentDigest: 'b'.repeat(64), argumentShape: 'null', outcome: 'return', ambiguity: null, committed: true, value: { id: 7 }, error: null, calibration: null };
function evidence({ audit = { events: [event], unused: [], unexpected: [], pending: [] }, guest = { guest: 'python', loads: 1, installed: { [client.id]: 1 }, escapes: {} }, runs = 2, observation = { completed: true, value: { id: 7 }, error: null }, worldPlan = plan() } = {}) {
  const admission = admitModuleWorldPlan(worldPlan, discovered.inventory, registry);
  const receipt = moduleWorldReceipt(admission, discovered.inventory, audit, guest);
  const moduleWorld = { kind: 'WorldsModuleWorldEvidence', version: 1, language: 'python', inventory: discovered.inventory, plan: admission.plan, receipt, observation, observationDigest: assuranceDigest(observation), audit, guest, determinismRuns: runs };
  return { output: observation, evidence: { kind: 'WorldsRepositoryExecutionEvidence', version: 1, source: { repositoryId: 'repo-a', revision }, outputDigest: assuranceDigest(observation), moduleWorld, determinismRuns: runs } };
}
const node = (world = plan()) => ({ entryPath: 'shop/orders.py', symbol: 'place_order', world });
const verify = (built, input = node()) => verifyModuleWorldExecution({ ...built, revision, node: input, now: Date.now() });

test('a module world passes only with a trusted adapter, the reviewed plan, installed cuts and a clean audit', () => {
  const world = verify(evidence());
  assert.equal(world.kind, 'ResolveVerifiedModuleWorld');
  assert.deepEqual(world.cuts.map(cut => [cut.coordinate.exportName, cut.calls, cut.fidelity.label, cut.operations, cut.controlId]), [['client', 1, 'simulated', ['insert'], 'db']]);
  assert.deepEqual(world.observation, { completed: true, value: { id: 7 }, error: null });
  assert.deepEqual(world.gaps.map(gap => gap.code), ['receiver-attribute-write'], 'the open store binding is a named gap');
  assert.throws(() => verify(evidence({ runs: 1 })), /not replayed/u);
  assert.throws(() => verify(evidence({ guest: { guest: 'python', loads: 1, installed: {}, escapes: {} } })), /was not installed/u);
  assert.throws(() => verify(evidence({ audit: { events: [event], unused: [], unexpected: [{ callSequence: 2, completionSequence: 3, stageId: 'execute', causes: [], controlId: 'arg', kind: 'boundary', operation: 'x', error: 'operation not declared', argumentDigest: 'c'.repeat(64), argumentShape: 'null' }], pending: [] } })), /control audit reports/u, 'a port no cut owns still counts');
  const other = plan({ insert: { mode: 'sync', outcomes: [{ kind: 'return', value: { id: 8 }, committed: true, ticks: 0 }] } });
  assert.throws(() => verify(evidence(), node(other)), /different plan than the proof requested/u);
  const built = evidence();
  assert.throws(() => verify({ ...built, output: { completed: true, value: { id: 8 }, error: null } }), /output differs/u);
  const forged = evidence();
  forged.evidence.moduleWorld.receipt = moduleWorldReceipt(admitModuleWorldPlan(plan(), discovered.inventory, registry), discovered.inventory, { events: [event, { ...event, callSequence: 2, completionSequence: 3, attempt: 2 }], unused: [], unexpected: [], pending: [] }, { guest: 'python', loads: 1, installed: { [client.id]: 1 }, escapes: {} });
  assert.throws(() => verify(forged), /receipt differs from what the guest report proves/u);
});

test('escapes become gaps, and anchors must match the analysed bytes', () => {
  const world = verify(evidence({ guest: { guest: 'python', loads: 1, installed: { [client.id]: 1 }, escapes: { [client.id]: 2 } } }));
  assert.ok(world.gaps.some(gap => gap.code === 'uncontrolled-module' && /2 times by another binding/u.test(gap.detail)));
  const fileId = path => `file:${path}`;
  const graph = {
    fileReceipts: Object.entries(files).map(([path, text]) => ({ path, sha256: sha(text), disposition: 'analyzed' })),
    nodes: [{ id: fileId('shop/orders.py'), kind: 'file', name: 'shop/orders.py' }, { id: fileId('shop/db.py'), kind: 'file', name: 'shop/db.py' }],
    edges: [{ id: 'edge:db', kind: 'imports', from: fileId('shop/db.py'), to: fileId('shop/orders.py'), evidencePath: 'shop/orders.py', evidence: 'static' }],
  };
  assert.deepEqual(anchorModuleWorld(world, graph).cuts[0].nerveEdgeIds, ['edge:db']);
  assert.throws(() => anchorModuleWorld(world, { ...graph, fileReceipts: graph.fileReceipts.map(receipt => receipt.path === 'shop/orders.py' ? { ...receipt, sha256: 'f'.repeat(64) } : receipt) }), /differs from the analysed source/u);
  assert.ok(anchorModuleWorld(world, { ...graph, fileReceipts: [] }).gaps.some(gap => gap.code === 'cut-outside-analysis'));
  assert.deepEqual(moduleTargets('python', 'shop/orders.py', '.db'), ['shop/db.py', 'shop/db/__init__.py', 'src/shop/db.py', 'src/shop/db/__init__.py']);
  assert.deepEqual(moduleTargets('ruby', 'app.rb', 'lib/payments.rb'), ['lib/payments.rb']);
  assert.deepEqual(moduleTargets('ruby', 'app.rb', '::Stripe'), []);
});

test('a module-world proof has one trigger entering an analysed file', () => {
  const graph = { fileReceipts: [{ path: 'shop/orders.py' }] };
  admitModuleWorldIntent({ nodes: [{ id: 't', role: 'trigger', driverId: 'module-world', input: node() }, { id: 'o', role: 'oracle', driverId: 'value', input: { value: 1 } }] }, graph);
  assert.throws(() => admitModuleWorldIntent({ nodes: [{ id: 't', role: 'trigger', driverId: 'module-world', input: node() }] }, { fileReceipts: [] }), /did not read/u);
  assert.throws(() => admitModuleWorldIntent({ nodes: [{ id: 't', role: 'trigger', driverId: 'module-world', input: { ...node(), extra: 1 } }] }, graph), /one entry function/u);
  assert.throws(() => admitModuleWorldIntent({ nodes: [{ id: 't', role: 'trigger', driverId: 'module-world', input: node() }, { id: 'u', role: 'trigger', driverId: 'repository-runtime', input: {} }] }, graph), /exactly one module-world trigger/u);
});

test('discovery answers are re-derived: entry, trusted adapter, manifest and schema', () => {
  const answer = { kind: 'WorldsModuleWorldDiscovery', version: 1, language: 'python', inventory: discovered.inventory, manifest: discovered.manifest, planSchema: moduleWorldPlanJsonSchema(discovered.inventory, registry) };
  const request = { revision, entryPath: 'shop/orders.py', symbol: 'place_order' };
  assert.equal(verifyModuleWorldDiscovery(answer, request).inventory.digest, discovered.inventory.digest);
  assert.throws(() => verifyModuleWorldDiscovery({ ...answer, planSchema: {} }, request), /schema differs/u);
  assert.throws(() => verifyModuleWorldDiscovery(answer, { ...request, symbol: 'other' }), /different entry/u);
  assert.throws(() => verifyModuleWorldDiscovery({ ...answer, language: 'ruby' }, request), /untrusted module adapter/u);
});

test('a rebinding is recomputed from the candidate inventory, and refused when a cut binding changed', () => {
  const at = 'c'.repeat(40);
  const request = { revision: at, inventory: discovered.inventory, plan: plan() };
  const answer = inventory => { const rebound = rebindModuleWorld({ base: { inventory: discovered.inventory, plan: plan() }, candidate: { inventory }, registry }); return { kind: 'WorldsModuleWorldRebindingAnswer', version: 1, inventory, plan: rebound.plan, evidence: rebound.evidence }; };
  const moved = discover({ 'shop/orders.py': `# moved\n${files['shop/orders.py']}` }, at);
  const verified = verifyModuleWorldRebinding(answer(moved.inventory), request);
  assert.equal(verified.plan.inventoryDigest, moved.inventory.digest);
  assert.deepEqual(verified.plan.controls, admitModuleWorldPlan(plan(), discovered.inventory, registry).plan.controls);
  const tampered = answer(moved.inventory);
  tampered.plan = { ...tampered.plan, inputs: { ...tampered.plan.inputs, arguments: ['B-2'] } };
  assert.throws(() => verifyModuleWorldRebinding(tampered, request), /differs from what the unchanged bindings give/u);
  assert.throws(() => verifyModuleWorldRebinding(answer(moved.inventory), { ...request, revision: 'd'.repeat(40) }), /another candidate revision/u);
  const changed = discover({ 'shop/orders.py': files['shop/orders.py'].replace('client.insert', 'client.upsert') }, at);
  assert.throws(() => rebindModuleWorld({ base: { inventory: discovered.inventory, plan: plan() }, candidate: { inventory: changed.inventory }, registry }), /through other operations/u);
});

test('the spine serves module discovery and rebinding only with exact request fields', async () => {
  const calls = [];
  const handler = createAssuranceSpineHttpHandler({ spine: {}, authenticate: async () => true,
    moduleBoundaries: async body => { calls.push(['discover', body]); return { ok: true }; }, rebindModuleWorld: async body => { calls.push(['rebind', body]); return { ok: true }; } });
  const post = (path, body) => handler(new Request(`http://resolve${path}`, { method: 'POST', headers: { authorization: 'Bearer x', 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  const base = { tenantId: 't', repositoryId: 'r', sourceAccessRef: 's', revision };
  assert.equal((await post('/v1/assurance/module-boundaries/discover', { ...base, entryPath: 'shop/orders.py', symbol: 'place_order' })).status, 200);
  assert.notEqual((await post('/v1/assurance/module-boundaries/discover', { ...base, entryPath: '../x.py', symbol: 'place_order' })).status, 200);
  assert.notEqual((await post('/v1/assurance/module-boundaries/discover', { ...base, entryPath: 'shop/orders.py', symbol: 'a b' })).status, 200);
  assert.equal((await post('/v1/assurance/module-worlds/rebind', { ...base, inventory: {}, plan: {} })).status, 200);
  assert.deepEqual(calls.map(([kind]) => kind), ['discover', 'rebind']);
});
